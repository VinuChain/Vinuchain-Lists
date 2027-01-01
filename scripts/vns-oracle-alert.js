#!/usr/bin/env node

// Tells a person when testnet oracle updates fail or don't arrive. Called with
// `failure` or `success` by vns-oracle-update.yml, and with `failure` by
// vns-oracle-watch.yml:
//
// - The first failed run opens an issue and assigns it to the login in the
//   VNS_ORACLE_ALERT_ASSIGNEE repository variable.
// - Later failures add a comment for a new reason, after a recovery comment, or
//   after 12 quiet hours. Each failure retries assignment if nobody is assigned.
// - After a successful update, the alert job checks the price again before closing
//   every open alert. A watch may have failed while the job was waiting.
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

// Keep the wording shared with the reader below. Old comments must still be recognised.
const reportHeading = (text) => text === RECOVERED ? `${text}:` : `${text} Latest run:`;
const reportBody = (text, runUrl) => `${COMMENT_MARKER}\n${reportHeading(text)} ${runUrl}`;

// Other workflows use the same bot. Accept a complete report linked to this repository,
// including the old single-line form from before the comment marker was introduced.
function reportedMessage(body, runUrl) {
  const text = body?.replace(/\r\n/g, '\n');
  const line = text?.startsWith(`${COMMENT_MARKER}\n`) ? text.slice(COMMENT_MARKER.length + 1) : text;
  const match = line?.match(/^(.*) (https?:\/\/\S+\/actions\/runs\/)\d+$/);
  if (!match || match[2] !== runUrl.replace(/\d+$/, '')) return;
  return [RECOVERED, ...Object.values(REASONS)].find((message) => reportHeading(message) === match[1]);
}

// A person's comment matters for a recovery, even when it quotes the bot verbatim.
const PERSON = Symbol('person');
function commentEvent({ user, body }, runUrl) {
  if (user?.login === BOT) return reportedMessage(body, runUrl);
  if (user?.type === 'Bot' || user?.login?.endsWith('[bot]')) return;
  return PERSON;
}

async function readAlert(api, issue, runUrl) {
  // Either endpoint can lag. A retry that returns two older snapshots must not
  // erase evidence of a comment we saw on the first read.
  let highestCount = issue.comments;
  for (let attempt = 0; attempt < 2; attempt++) {
    const comments = await issueComments(api, issue);
    const current = await api('GET', `/issues/${issue.number}`);
    if (current.state === 'closed') return null;
    highestCount = Math.max(highestCount, comments.length, current.comments);
    if (comments.length !== highestCount || current.comments !== highestCount) continue;
    const history = comments.map((comment) => commentEvent(comment, runUrl))
      .filter((message) => message !== undefined);
    return { ...current, history };
  }
  throw new Error('could not verify the comment count after two reads');
}

// An operator can reopen an older issue. Check every alert so a problem with one
// cannot hide a renewed failure or prevent the others from closing.
async function forEachAlert({ api, runUrl }, visit) {
  const failed = [];
  for (const candidate of await openAlerts(api, MARKER)) {
    try {
      await visit(await readAlert(api, candidate, runUrl), `#${candidate.number}`);
    } catch (error) {
      failed.push(`#${candidate.number}: ${error.message}`);
    }
  }
  return failed;
}

function summarize(reports, failed) {
  const completed = reports.filter(Boolean);
  if (failed.length) {
    const error = new Error([...completed, `Could not finish ${failed.join('; ')}.`].join(' '));
    error.partial = completed.length > 0;
    throw error;
  }
  return completed.join(' ') || null;
}

// Whether a person knows about this reason. An issue that is still open after its
// recovery comment, because closing it failed, counts from that comment.
function wasTold({ body, history }, text) {
  const recovery = history.lastIndexOf(RECOVERED);
  return (recovery < 0 && body.includes(text)) || history.slice(recovery + 1).includes(text);
}

// Report only what GitHub confirmed. A failed request can have taken effect.
async function assign(api, issue, login) {
  const assigned = 'A person is assigned to it.';
  const setting = 'the repository variable `VNS_ORACLE_ALERT_ASSIGNEE`';
  if (issue.assignees?.length) return assigned;
  if (!login) return `**Nobody was assigned:** ${setting} is not set.`;
  try {
    // GitHub ignores a login that can't be assigned, so check the answer.
    const updated = await api('POST', `/issues/${issue.number}/assignees`, { assignees: [login] });
    if (updated.assignees.some((user) => user.login.toLowerCase() === login.toLowerCase())) return assigned;
    return `**Nobody was assigned:** GitHub can't assign the login in ${setting}.`;
  } catch {
    return '**Assignment unconfirmed.** Check the assignees on the issue.';
  }
}

async function reportFailure(options) {
  const reports = [];
  const failed = await forEachAlert(options, async (issue) => {
    if (issue) reports.push(await notifyFailure(options, issue));
  });
  // Only open a replacement when we know there is no open alert.
  if (!reports.length && !failed.length) return notifyFailure(options);
  return summarize(reports, failed);
}

async function notifyFailure({ api, assignee, runUrl, reason = 'failed', now = Date.now() }, issue) {
  const text = REASONS[reason];
  let done = 'is already open for this outage';
  let commentError;
  const isNew = issue && !wasTold(issue, text);
  if (isNew || (issue && now - Date.parse(issue.updated_at) >= REMINDER_MS)) {
    try {
      await api('POST', `/issues/${issue.number}/comments`, { body: reportBody(text, runUrl) });
      done = isNew ? 'got a comment about this failure' : 'got a reminder';
    } catch (error) {
      // The write may have succeeded. Try assignment independently and let the
      // next run read the history before it decides whether to post again.
      commentError = error;
    }
  } else if (!issue) {
    issue = await api('POST', '/issues', {
      title: 'Testnet VNS price oracle needs attention',
      labels: [LABEL],
      body: `${MARKER}
${text} While the price is expired, \`.vinu\` registrations and renewals on testnet don't work.

- **Run:** ${runUrl}. Its summary or log gives the error and, for some errors, what to do.
- **Before you send an update by hand:** follow "When an update fails" in \`contracts/vns/README.md\`.

This issue closes after an update succeeds and the watch's price check passes again.`,
    });
    done = 'was opened';
  }
  const assignment = await assign(api, issue, assignee);
  if (commentError) {
    // An open issue can still say that updates work. Assignment alone does not
    // confirm that the person heard about this failure.
    throw new Error(
      `the issue is open. ${assignment} The failure comment is unconfirmed (${commentError.message})`,
    );
  }
  return `Issue #${issue.number} ${done}. ${assignment}`;
}

// Closes one alert, and returns false if a person had closed it already.
async function closeAlert({ api, runUrl }, issue) {
  // A person's comment counts here: after "still broken", say again that updates work.
  if (issue.history.at(-1) !== RECOVERED) {
    await api('POST', `/issues/${issue.number}/comments`, { body: reportBody(RECOVERED, runUrl) });
  }
  // A person may have closed it since it was listed: closing it again could replace their
  // name and reason with the workflow's.
  if ((await api('GET', `/issues/${issue.number}`)).state === 'closed') return false;
  await api('PATCH', `/issues/${issue.number}`, { state: 'closed', state_reason: 'completed' });
  return true;
}

async function reportSuccess(options) {
  const closed = [];
  const left = [];
  const failed = await forEachAlert(options, async (issue, label) => {
    if (issue && await closeAlert(options, issue)) closed.push(label);
    else left.push(label);
  });
  return summarize([
    closed.length && `Closed ${closed.join(', ')}.`,
    left.length && `Left ${left.join(', ')} as a person closed it.`,
  ], failed);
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

function formatAlertError(mode, error) {
  const risk = mode === 'failure' ? ', so maybe nobody was told' : '';
  const heading = error.partial ? 'Alert update incomplete' : `The alert itself failed${risk}`;
  return `**${heading}:** ${error.message}`;
}

async function main() {
  const { env } = process;
  const mode = process.argv[2];
  const report = { failure: reportFailure, success: reportSuccess }[mode];
  let text;
  try {
    text = await report({
      api: githubApi(env),
      assignee: env.VNS_ORACLE_ALERT_ASSIGNEE,
      reason: env.VNS_ORACLE_ALERT_REASON,
      runUrl: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${env.GITHUB_RUN_ID}`,
    });
  } catch (error) {
    text = formatAlertError(mode, error);
    process.exitCode = 1;
  }
  if (!text) return;
  console.log(text);
  if (env.GITHUB_STEP_SUMMARY) fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `### Alert\n\n${text}\n`);
}

if (require.main === module) main();

module.exports = {
  BOT, MARKER, REASONS, formatAlertError, githubApi, issueComments, openAlerts, reportFailure, reportSuccess, startsWithMarker,
};
