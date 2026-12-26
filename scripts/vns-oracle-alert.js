#!/usr/bin/env node

// Tells a person when testnet oracle updates fail or don't arrive. Called with
// `failure` or `success` by vns-oracle-update.yml, and with `failure` by
// vns-oracle-watch.yml:
//
// - The first failed run opens an issue and assigns it to the login in the
//   VNS_ORACLE_ALERT_ASSIGNEE repository variable.
// - Later failures add a comment only for a new reason or after 12 quiet hours,
//   but each one tries again to assign a person if nobody is assigned yet.
// - The next successful update closes the issue, so every outage gets its own.
//
// Only issues opened by the workflow itself are ever touched. Uses no
// dependencies, so it also works when `npm ci` is what failed.

const fs = require('fs');

const BOT = 'github-actions[bot]';
const LABEL = 'oracle-cron-failure';
const MARKER = '<!-- vns-oracle-alert chain=206 -->';
const REMINDER_MS = 12 * 60 * 60 * 1000;

// Fixed sentences, because the issue's text is also how a later run knows which
// reasons a person has already been told about.
const REASONS = {
  failed: 'An update of the testnet VC/USD oracle failed.',
  overdue: 'No update of the testnet VC/USD price has arrived for half of the time that it stays valid.',
  expired: 'The testnet VC/USD price has expired.',
  invalid: 'The testnet VC/USD oracle gives an answer that fails the health check.',
  unreadable: 'The watch could not read the testnet VC/USD oracle, so its price may or may not be up to date.',
};

async function allPages(api, path) {
  const items = [];
  for (let page = 1; ; page++) {
    const batch = await api('GET', `${path}per_page=100&page=${page}`);
    items.push(...batch);
    if (batch.length < 100) return items;
  }
}

// The marker counts only as the first line: another alert may quote text that contains it.
const startsWithMarker = (body, marker) => body?.split(/\r?\n/, 1)[0] === marker;

async function openAlerts(api, marker) {
  const issues = await allPages(api, `/issues?state=open&creator=${encodeURIComponent(BOT)}&`);
  return issues.filter(
    (issue) => !issue.pull_request && issue.user?.login === BOT && startsWithMarker(issue.body, marker),
  );
}

// Returns why nobody was assigned, or null.
async function assign(api, issue, login) {
  if (issue.assignees?.length) return null;
  if (!login) return 'the repository variable `VNS_ORACLE_ALERT_ASSIGNEE` is not set';
  try {
    // GitHub ignores a login that can't be assigned, so check the answer.
    const updated = await api('POST', `/issues/${issue.number}/assignees`, { assignees: [login] });
    if (updated.assignees.some((user) => user.login.toLowerCase() === login.toLowerCase())) return null;
  } catch {
    // Reported below: the issue itself is open.
  }
  return "GitHub can't assign the login in the repository variable `VNS_ORACLE_ALERT_ASSIGNEE`";
}

async function reportFailure({ api, assignee, runUrl, reason = 'failed', now = Date.now() }) {
  const text = REASONS[reason];
  let [issue] = await openAlerts(api, MARKER);
  let done = 'is already open for this outage';
  const isNew = issue && !issue.body.includes(text);
  if (isNew || (issue && now - Date.parse(issue.updated_at) >= REMINDER_MS)) {
    await api('POST', `/issues/${issue.number}/comments`, { body: `${text} Latest run: ${runUrl}` });
    if (isNew) await api('PATCH', `/issues/${issue.number}`, { body: `${issue.body}\n\n**Later:** ${text}` });
    done = isNew ? 'got a new reason' : 'got a reminder';
  } else if (!issue) {
    issue = await api('POST', '/issues', {
      title: 'Testnet VNS price oracle needs attention',
      labels: [LABEL],
      body: `${MARKER}
${text} While the price is expired, \`.vinu\` registrations and renewals on testnet don't work.

- **Run:** ${runUrl}. Its summary or log gives the error and, for some errors, what to do.
- **Before you send an update by hand:** follow "When an update fails" in \`contracts/vns/README.md\`.

This issue closes by itself after the next successful update.`,
    });
    done = 'was opened';
  }
  const problem = await assign(api, issue, assignee);
  return `Issue #${issue.number} ${done}.${
    problem ? ` **Nobody was assigned:** ${problem}.` : ' A person is assigned to it.'
  }`;
}

async function reportSuccess({ api, runUrl }) {
  const open = await openAlerts(api, MARKER);
  for (const { number } of open) {
    await api('POST', `/issues/${number}/comments`, { body: `Updates work again: ${runUrl}` });
    await api('PATCH', `/issues/${number}`, { state: 'closed', state_reason: 'completed' });
  }
  return open.length ? `Closed ${open.map(({ number }) => `#${number}`).join(', ')}.` : null;
}

function githubApi({ GITHUB_API_URL, GITHUB_REPOSITORY, GH_TOKEN }) {
  return async (method, path, body) => {
    const response = await fetch(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}${path}`, {
      method,
      headers: { authorization: `Bearer ${GH_TOKEN}`, accept: 'application/vnd.github+json' },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) throw new Error(`GitHub answered ${response.status} to ${method} ${path}`);
    return response.json();
  };
}

async function main() {
  const { env } = process;
  const report = { failure: reportFailure, success: reportSuccess }[process.argv[2]];
  let text;
  try {
    text = await report({
      api: githubApi(env),
      assignee: env.VNS_ORACLE_ALERT_ASSIGNEE,
      reason: env.VNS_ORACLE_ALERT_REASON,
      runUrl: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`,
    });
  } catch (error) {
    text = `**The alert itself failed, so maybe nobody was told:** ${error.message}`;
    process.exitCode = 1;
  }
  if (!text) return;
  console.log(text);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `### Alert\n\n${text}\n`);
}

if (require.main === module) main();

module.exports = {
  BOT, MARKER, REASONS, allPages, githubApi, openAlerts, reportFailure, reportSuccess, startsWithMarker,
};
