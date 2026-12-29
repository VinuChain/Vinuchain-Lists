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
// - What people were told is read from the issue and its comments, so a run that
//   failed partway is finished by the next one without telling anyone twice.
// - The updater and the watch can run at the same time, so an issue that one closes while the
//   other reports a failure on it is opened again. If a request fails at that moment, a later run
//   finishes it, as long as one comes within two days. So a report that arrives after a later
//   success also opens it, until the update after. An issue that a person closed stays closed.
//
// Only issues opened by the workflow itself are ever touched. Uses no
// dependencies, so it also works when `npm ci` is what failed.

const fs = require('fs');

const BOT = 'github-actions[bot]';
const LABEL = 'oracle-cron-failure';
const MARKER = '<!-- vns-oracle-alert chain=206 -->';
const REMINDER_MS = 12 * 60 * 60 * 1000;
// A closed alert that was touched within this time is checked for an unfinished close.
const UNFINISHED_MS = 48 * 60 * 60 * 1000;

// Fixed sentences, because the text of the issue and its comments is also how a
// later run knows what a person has already been told.
const RECOVERED = 'Updates work again';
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

const isAlert = (marker) => (issue) =>
  !issue.pull_request && issue.user?.login === BOT && startsWithMarker(issue.body, marker);

async function openAlerts(api, marker) {
  const issues = await allPages(api, `/issues?state=open&creator=${encodeURIComponent(BOT)}&`);
  return issues.filter(isAlert(marker));
}

// The workflows' own comments on an issue, oldest first.
async function botComments(api, { number }) {
  const comments = await allPages(api, `/issues/${number}/comments?`);
  return comments.filter((comment) => comment.user?.login === BOT);
}

// The whole of each comment, so that another comment that only starts the same way doesn't count.
const RUN_URL = /^\S+\/actions\/runs\/\d+\s*$/;
const follows = (body, start) => Boolean(body?.startsWith(start)) && RUN_URL.test(body.slice(start.length));
const isRecovery = ({ body }) => follows(body, `${RECOVERED}: `);
const isFailure = ({ body }) => Object.values(REASONS).some((reason) => follows(body, `${reason} Latest run: `));

// The comments that this script wrote: other workflows comment as the same bot.
const alertComments = async (api, issue) => (await botComments(api, issue)).filter((c) => isRecovery(c) || isFailure(c));

// Whether the workflow closed the issue although a failure is the last thing said on it. Each
// side asks this after its own write, so if their requests succeed, one of them sees the other's.
async function isLeftClosed(api, issue) {
  // The state first: the comments read after it are at least as new, so a recovery isn't missed.
  const { state, closed_by: closer } = await api('GET', `/issues/${issue.number}`);
  if (state !== 'closed' || closer?.login !== BOT) return false;
  const last = (await alertComments(api, issue)).at(-1);
  return Boolean(last) && isFailure(last);
}

const reopen = (api, { number }) => api('PATCH', `/issues/${number}`, { state: 'open' });

// Alerts that a failed request left closed like that, newest first.
async function leftClosed(api, now) {
  const since = new Date(now - UNFINISHED_MS).toISOString();
  const closed = await allPages(api, `/issues?state=closed&creator=${encodeURIComponent(BOT)}&since=${since}&`);
  const left = [];
  for (const issue of closed.filter(isAlert(MARKER))) {
    if (await isLeftClosed(api, issue)) left.push(issue);
  }
  return left;
}

// Whether a person knows about this reason. An issue that is still open after its
// recovery comment, because closing it failed, counts from that comment.
async function wasTold(api, issue, text) {
  const comments = await alertComments(api, issue);
  const recovery = comments.findLastIndex(isRecovery);
  const since = recovery < 0 ? [issue, ...comments] : comments.slice(recovery + 1);
  return since.some(({ body }) => body.includes(text));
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
  if (!issue) {
    [issue] = await leftClosed(api, now);
    if (issue) {
      await reopen(api, issue);
      done = 'was opened again, because an earlier run could not finish';
    }
  }
  let commented = false;
  const isNew = issue && !(await wasTold(api, issue, text));
  if (isNew || (issue && now - Date.parse(issue.updated_at) >= REMINDER_MS)) {
    await api('POST', `/issues/${issue.number}/comments`, { body: `${text} Latest run: ${runUrl}` });
    done = isNew ? 'got a new reason' : 'got a reminder';
    commented = true;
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
  let unchecked = '';
  if (commented) {
    try {
      if (await isLeftClosed(api, issue)) await reopen(api, issue);
    } catch (error) {
      unchecked = ` **It could not be checked for a close meanwhile:** ${error.message}. A later run finishes it.`;
    }
  }
  return `Issue #${issue.number} ${done}.${
    problem ? ` **Nobody was assigned:** ${problem}.` : ' A person is assigned to it.'
  }${unchecked}`;
}

async function reportSuccess({ api, runUrl, now = Date.now() }) {
  const open = [...(await openAlerts(api, MARKER)), ...(await leftClosed(api, now))];
  const closed = [];
  const reopened = [];
  for (const issue of open) {
    const last = (await alertComments(api, issue)).at(-1);
    if (!last || !isRecovery(last)) {
      await api('POST', `/issues/${issue.number}/comments`, { body: `${RECOVERED}: ${runUrl}` });
    }
    await api('PATCH', `/issues/${issue.number}`, { state: 'closed', state_reason: 'completed' });
    if (await isLeftClosed(api, issue)) {
      await reopen(api, issue);
      reopened.push(issue);
    } else closed.push(issue);
  }
  const list = (issues) => issues.map(({ number }) => `#${number}`).join(', ');
  const text = [
    closed.length && `Closed ${list(closed)}.`,
    reopened.length && `Reopened ${list(reopened)}: a failure was reported while it was closing.`,
  ].filter(Boolean).join(' ');
  return text || null;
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
  MARKER, REASONS, botComments, githubApi, openAlerts, reportFailure, reportSuccess, startsWithMarker,
};
