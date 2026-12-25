#!/usr/bin/env node

/**
 * Keeps one open issue while the scheduled dependency audit fails (issue #151). Called by
 * audit.yml after `npm run audit:check`, with that check's output:
 *
 *   node scripts/audit-alert.js failure <output file>   open the issue, or update it when the
 *                                                       output changed
 *   node scripts/audit-alert.js success                 close it
 *
 * Only issues opened by the workflow itself are ever touched.
 */

const fs = require('fs');
const { githubApi } = require('./vns-oracle-alert');

const BOT = 'github-actions[bot]';
const MARKER = '<!-- audit-alert -->';

async function openAlerts(api) {
  const issues = await api('GET', `/issues?state=open&creator=${encodeURIComponent(BOT)}&per_page=100`);
  return issues.filter(issue => !issue.pull_request && issue.user?.login === BOT && issue.body?.includes(MARKER));
}

async function reportFailure({ api, output, runUrl }) {
  // Backticks would end the code block, which also keeps names in the output from notifying anyone.
  const report = `\`\`\`text\n${output.replace(/`/g, "'").trim() || 'The audit step gave no output.'}\n\`\`\``;
  const body = `${MARKER}
\`npm run audit:check\` fails on \`main\`:

${report}

- **Run:** ${runUrl}
- **What to do:** see "Security audit failures" in the README.

This issue closes by itself after the next scheduled audit that passes.`;
  const [issue] = await openAlerts(api);
  if (!issue) {
    const { number } = await api('POST', '/issues', { title: 'The dependency audit fails on main', labels: ['dependencies'], body });
    return `Opened #${number}.`;
  }
  if (issue.body.replace(/\r\n/g, '\n').includes(report)) return `#${issue.number} already says this.`;
  // The comment first: if it fails, the next run still sees a changed report and tries again.
  await api('POST', `/issues/${issue.number}/comments`, { body: `The audit's result changed:\n\n${report}\n\nRun: ${runUrl}` });
  await api('PATCH', `/issues/${issue.number}`, { body });
  return `Updated #${issue.number}.`;
}

async function reportSuccess({ api, runUrl }) {
  const open = await openAlerts(api);
  for (const { number } of open) {
    await api('POST', `/issues/${number}/comments`, { body: `The audit passes again: ${runUrl}` });
    await api('PATCH', `/issues/${number}`, { state: 'closed', state_reason: 'completed' });
  }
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

module.exports = { MARKER, reportFailure, reportSuccess };
