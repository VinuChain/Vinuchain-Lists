#!/usr/bin/env node

// Tells a person when testnet oracle updates fail or don't arrive. Called with
// `failure` or `success` by vns-oracle-update.yml, and with `failure` by
// vns-oracle-watch.yml:
//
// - The first failed run opens an issue and assigns it to the login in the
//   VNS_ORACLE_ALERT_ASSIGNEE repository variable.
// - Later failures add a comment for a new reason, after a recovery comment, or
//   after 12 quiet hours. Each failure retries assignment if nobody is assigned.
// - The next successful update closes the issue, so every outage gets its own.
// - What people were told is read from the issue and its comments, so a run that
//   failed partway is finished by the next one without telling anyone twice.
// - The updater's alert job and the watch share the concurrency group `vns-oracle-alert`, so two
//   runs never write to the alert at once, and the watch reads the oracle only when its turn comes.
// - A person's closed issue stays closed. If updates still fail, the next failure
//   opens a new issue.
//
// Only issues opened by the workflow itself are ever touched. Uses no
// dependencies, so it also works when `npm ci` is what failed.

const fs = require('fs');

const BOT = 'github-actions[bot]';
const LABEL = 'oracle-cron-failure';
const MARKER = '<!-- vns-oracle-alert chain=206 -->';
const COMMENT_MARKER = '<!-- vns-oracle-alert-comment chain=206 -->';
const REMINDER_MS = 12 * 60 * 60 * 1000;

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

async function openAlerts(api, marker) {
  const issues = await allPages(api, `/issues?state=open&creator=${encodeURIComponent(BOT)}&`);
  return issues.filter((issue) => !issue.pull_request && issue.user?.login === BOT && startsWithMarker(issue.body, marker));
}

// All comments, oldest first. Each workflow recognises its own reports.
function issueComments(api, { number }) {
  return allPages(api, `/issues/${number}/comments?`);
}

// Other workflows use the same bot. Accept a complete report linked to this repository,
// including the old single-line form from before the comment marker was introduced.
function reportedMessage(body, runUrl) {
  const text = body?.replace(/\r\n/g, '\n');
  const line = text?.startsWith(`${COMMENT_MARKER}\n`) ? text.slice(COMMENT_MARKER.length + 1) : text;
  const match = line?.match(/^(.*) (https?:\/\/\S+\/actions\/runs\/)\d+$/);
  if (!match || match[2] !== runUrl.replace(/\d+$/, '')) return;
  if (match[1] === `${RECOVERED}:`) return RECOVERED;
  return Object.values(REASONS).find((reason) => match[1] === `${reason} Latest run:`);
}

// A person's comment matters for a recovery, even when it quotes the bot verbatim.
const PERSON = Symbol('person');
async function readAlert(api, issue, runUrl) {
  // The comments endpoint can lag behind the issue. Check a fresh count, retry once,
  // and leave the issue alone if we still can't tell what people have seen.
  for (let attempt = 0; attempt < 2; attempt++) {
    const comments = await issueComments(api, issue);
    const current = await api('GET', `/issues/${issue.number}`);
    if (current.state === 'closed') return null;
    if (comments.length !== current.comments || comments.length < issue.comments) continue;
    const history = comments.map((c) => c.user?.login === BOT ? reportedMessage(c.body, runUrl) : PERSON)
      .filter((message) => message !== undefined);
    return { ...current, history };
  }
  throw new Error(`Issue #${issue.number} and its comment count still disagree`);
}

// Whether a person knows about this reason. An issue that is still open after its
// recovery comment, because closing it failed, counts from that comment.
function wasTold({ body, history }, text) {
  const recovery = history.lastIndexOf(RECOVERED);
  return (recovery < 0 && body.includes(text)) || history.slice(recovery + 1).includes(text);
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
  let issue;
  for (const candidate of await openAlerts(api, MARKER)) {
    issue = await readAlert(api, candidate, runUrl);
    if (issue) break;
  }
  let done = 'is already open for this outage';
  const isNew = issue && !wasTold(issue, text);
  if (isNew || (issue && now - Date.parse(issue.updated_at) >= REMINDER_MS)) {
    await api('POST', `/issues/${issue.number}/comments`, { body: `${COMMENT_MARKER}\n${text} Latest run: ${runUrl}` });
    done = isNew ? 'got a comment about this failure' : 'got a reminder';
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

// Closes one alert, and returns false if a person had closed it already.
async function closeAlert(api, issue, runUrl) {
  // A person's comment counts here: after "still broken", say again that updates work.
  const current = await readAlert(api, issue, runUrl);
  if (!current) return false;
  if (current.history.at(-1) !== RECOVERED) {
    await api('POST', `/issues/${issue.number}/comments`, { body: `${COMMENT_MARKER}\n${RECOVERED}: ${runUrl}` });
  }
  // A person may have closed it since it was listed: closing it again could replace their
  // name and reason with the workflow's.
  if ((await api('GET', `/issues/${issue.number}`)).state === 'closed') return false;
  await api('PATCH', `/issues/${issue.number}`, { state: 'closed', state_reason: 'completed' });
  return true;
}

async function reportSuccess({ api, runUrl }) {
  const closed = [];
  const left = [];
  const failed = [];
  // One alert that can't be closed must not keep the others open.
  for (const issue of await openAlerts(api, MARKER)) {
    try {
      ((await closeAlert(api, issue, runUrl)) ? closed : left).push(`#${issue.number}`);
    } catch (error) {
      failed.push(`#${issue.number}: ${error.message}`);
    }
  }
  const text = [
    closed.length && `Closed ${closed.join(', ')}.`,
    left.length && `Left ${left.join(', ')} as a person closed it.`,
    failed.length && `Could not finish ${failed.join('; ')}.`,
  ].filter(Boolean).join(' ');
  if (failed.length) throw new Error(text);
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
    const risk = process.argv[2] === 'failure' ? ', so maybe nobody was told' : '';
    text = `**The alert itself failed${risk}:** ${error.message}`;
    process.exitCode = 1;
  }
  if (!text) return;
  console.log(text);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `### Alert\n\n${text}\n`);
}

if (require.main === module) main();

module.exports = {
  BOT, MARKER, REASONS, githubApi, issueComments, openAlerts, reportFailure, reportSuccess, startsWithMarker,
};
