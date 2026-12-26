#!/usr/bin/env node

/**
 * Keeps one open issue while the audit of main's dependencies fails (issue #151). Called by
 * audit.yml after `npm run audit:check`, with that check's output:
 *
 *   node scripts/audit-alert.js failure <output file>   open the issue, or update it when the
 *                                                       output changed
 *   node scripts/audit-alert.js success                 close it
 *
 * Only issues opened by the workflow itself are ever touched. The issue and each comment say on
 * their second line which result they report, so a run that failed partway is finished by the next
 * one without telling anyone twice.
 */

const crypto = require('crypto');
const fs = require('fs');
const { BOT, allPages, githubApi, openAlerts, startsWithMarker } = require('./vns-oracle-alert');

const MARKER = '<!-- audit-alert -->';
// GitHub refuses a body of more than 65,536 characters.
const MAX_REPORT = 20_000;

const heading = state => `${MARKER}\n<!-- result: ${state} -->`;
const resultIn = text => /^<!-- result: (\S+) -->$/.exec(text.split(/\r?\n/, 2)[1])?.[1];

/** The result that people were told last: in the newest comment, or in the issue if it has none. */
async function lastTold(api, issue) {
  const comments = await allPages(api, `/issues/${issue.number}/comments?`);
  const own = comments.filter(comment => comment.user?.login === BOT && startsWithMarker(comment.body, MARKER));
  return resultIn((own.at(-1) ?? issue).body);
}

/** Says why once, then closes the issue. */
async function close(api, issue, result, text, reason) {
  if (await lastTold(api, issue) !== result) {
    await api('POST', `/issues/${issue.number}/comments`, { body: `${heading(result)}\n${text}` });
  }
  await api('PATCH', `/issues/${issue.number}`, { state: 'closed', state_reason: reason });
}

async function reportFailure({ api, output, runUrl }) {
  const text = output.replace(/\r\n?/g, '\n').trim() || 'The audit step gave no output.';
  // Of the whole output, so a change after the cut below counts too.
  const result = crypto.createHash('sha256').update(text).digest('hex');
  const cut = text.length > MAX_REPORT;
  // Backticks would end the code block, which also keeps names in the output from notifying anyone.
  const report = `\`\`\`text\n${text.slice(0, MAX_REPORT).toWellFormed().replace(/`/g, "'")}\n\`\`\`${
    cut ? `\n\nOnly the first ${MAX_REPORT} of ${text.length} characters are shown. The run's log has the rest.` : ''}`;
  const body = `${heading(result)}
\`npm run audit:check\` fails on \`main\`:

${report}

- **Run:** ${runUrl}
- **What to do:** see "Security audit failures" in the README.

This issue closes by itself after the next audit of \`main\` that passes, whether scheduled or started by hand.`;
  // More than one is open when a person reopened an old one: the newest is kept.
  const [issue, ...others] = await openAlerts(api, MARKER);
  if (!issue) {
    const { number } = await api('POST', '/issues', { title: 'The dependency audit fails on main', labels: ['dependencies'], body });
    return `Opened #${number}.`;
  }
  const told = await lastTold(api, issue) === result;
  // A person may have edited the report.
  const current = resultIn(issue.body) === result && issue.body.replace(/\r\n/g, '\n').includes(report);
  if (!told) await api('POST', `/issues/${issue.number}/comments`, { body: `${heading(result)}\nThe audit's result changed:\n\n${report}\n\nRun: ${runUrl}` });
  if (!current) await api('PATCH', `/issues/${issue.number}`, { body });
  for (const other of others) await close(api, other, `duplicate:${issue.number}`, `Duplicate of #${issue.number}, which follows the audit.`, 'not_planned');
  return `${told && current ? `#${issue.number} already says this.` : `Updated #${issue.number}.`}${
    others.length ? ` Closed as duplicates: ${others.map(({ number }) => `#${number}`).join(', ')}.` : ''}`;
}

async function reportSuccess({ api, runUrl }) {
  const open = await openAlerts(api, MARKER);
  for (const issue of open) await close(api, issue, 'passes', `The audit passes again: ${runUrl}`, 'completed');
  return open.length ? `Closed ${open.map(({ number }) => `#${number}`).join(', ')}.` : 'No open audit issue.';
}

async function main() {
  const { env, argv: [, , result, file] } = process;
  const run = { api: githubApi(env), runUrl: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}` };
  if (result === 'success') return reportSuccess(run);
  if (result !== 'failure') throw new Error('usage: audit-alert.js failure <output file> | success');
  // No file means that the job failed before the audit ran.
  return reportFailure({ ...run, output: fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '' });
}

if (require.main === module) {
  main().then(console.log, error => {
    console.error(`The alert itself failed, so maybe nobody was told: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = { MARKER, MAX_REPORT, reportFailure, reportSuccess };
