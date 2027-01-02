const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { expect } = require('chai');
const { MARKER, MAX_REPORT, reportFailure, reportSuccess } = require('../../scripts/audit-alert');
const oracle = require('../../scripts/vns-oracle-alert');
const { resolveBash } = require('../helpers/bash');

const BOT = { login: 'github-actions[bot]' };
const FAIL_A = 'FAIL advisory not accepted: GHSA-a (x)\n';

/**
 * A GitHub that keeps its issues and comments, so a later call sees what an earlier one wrote. Like
 * the real one it filters and pages its lists, newest issue first and oldest comment first, and
 * refuses a body of more than 65,536 characters. `broken` names a write that fails.
 */
function github(issues = []) {
  const gh = { issues, comments: {}, writes: [], broken: null };
  gh.api = async (method, url, body) => {
    const { pathname, searchParams: query } = new URL(url, 'https://github.example');
    const [, , number, sub] = pathname.split('/');
    if (method === 'GET') {
      const all = sub === 'comments' ? gh.comments[number] || []
        : gh.issues.filter(i => (i.state || 'open') === query.get('state') && i.user.login === query.get('creator'))
          .sort((a, b) => b.number - a.number);
      const size = Number(query.get('per_page') || 30);
      const start = (Number(query.get('page') || 1) - 1) * size;
      return all.slice(start, start + size);
    }
    const call = `${method} ${url}`;
    if (gh.broken === call) throw new Error(`GitHub answered 502 to ${call}`);
    if (body.body?.length > 65536) throw new Error(`GitHub answered 422 to ${call}`);
    gh.writes.push(call);
    if (sub === 'comments') return (gh.comments[number] ||= []).push({ user: BOT, ...body });
    if (method === 'PATCH') return Object.assign(gh.issues.find(i => i.number === Number(number)), body);
    const issue = { number: Math.max(7, ...gh.issues.map(i => i.number)) + 1, user: BOT, ...body };
    gh.issues.push(issue);
    return issue;
  };
  gh.calls = () => gh.writes.splice(0);
  return gh;
}
const fail = (gh, output) => reportFailure({ api: gh.api, output, runUrl: 'RUN' });
const pass = gh => reportSuccess({ api: gh.api, runUrl: 'RUN' });
const thrown = promise => promise.then(() => 'no error', error => error.message);
const COMMENT = 'POST /issues/8/comments';
const PATCH = 'PATCH /issues/8';

describe('audit alert (#151)', () => {
  it('opens one issue, stays quiet while the result is the same, and closes it on a pass', async () => {
    const gh = github();
    expect(await fail(gh, FAIL_A)).to.equal('Opened #8.');
    expect(gh.issues[0].body).to.match(new RegExp(`^${MARKER}\n`)).and.include('```text\nFAIL advisory not accepted: GHSA-a (x)\n```').and.include('RUN');
    expect(gh.calls()).to.deep.equal(['POST /issues']);

    // GitHub may return a body with CRLF.
    gh.issues[0].body = gh.issues[0].body.replace(/\n/g, '\r\n');
    expect(await fail(gh, FAIL_A)).to.equal('#8 already says this.');
    expect(gh.calls()).to.deep.equal([]);

    expect(await pass(gh)).to.equal('Closed #8.');
    expect(gh.issues[0].state).to.equal('closed');
    expect(gh.calls()).to.deep.equal([COMMENT, PATCH]);
    expect(await pass(gh)).to.equal('No open audit issue.');
    // The next failure is a new outage, so it gets its own issue, also when a person closed the last.
    expect(await fail(gh, FAIL_A)).to.equal('Opened #9.');
  });

  it('comments and updates the issue each time the result changes, back to an earlier one included', async () => {
    const gh = github();
    await fail(gh, 'FAIL a\nFAIL b');
    gh.calls();
    for (const output of ['FAIL a', 'FAIL a\nFAIL b', 'FAIL a']) {
      expect(await fail(gh, output)).to.equal('Updated #8.');
      expect(gh.comments[8].at(-1).body).to.include(`\`\`\`text\n${output}\n\`\`\``);
      expect(gh.issues[0].body).to.include(`\`\`\`text\n${output}\n\`\`\``);
      expect(gh.calls()).to.deep.equal([COMMENT, PATCH]);
      expect(await fail(gh, output)).to.equal('#8 already says this.');
    }
  });

  it('finishes a write that failed partway without telling people twice', async () => {
    const gh = github();
    await fail(gh, 'FAIL a');
    gh.calls();

    // A changed result: the comment is written, the issue is not.
    gh.broken = PATCH;
    expect(await thrown(fail(gh, 'FAIL b'))).to.include('502');
    expect(gh.calls()).to.deep.equal([COMMENT]);
    gh.broken = null;
    expect(await fail(gh, 'FAIL b')).to.equal('Updated #8.');
    expect(gh.calls()).to.deep.equal([PATCH]);

    // Nothing was told, so the next run tells it.
    gh.broken = COMMENT;
    expect(await thrown(fail(gh, 'FAIL c'))).to.include('502');
    expect(gh.calls()).to.deep.equal([]);
    gh.broken = null;
    await fail(gh, 'FAIL c');
    expect(gh.calls()).to.deep.equal([COMMENT, PATCH]);

    // A pass: the comment is written, the issue stays open.
    gh.broken = PATCH;
    expect(await thrown(pass(gh))).to.include('502');
    expect(gh.calls()).to.deep.equal([COMMENT]);
    gh.broken = null;
    // If the audit fails again first, "passes again" must not stay the last word.
    expect(await fail(gh, 'FAIL c')).to.equal('Updated #8.');
    expect(gh.calls()).to.deep.equal([COMMENT]);
    gh.broken = PATCH;
    await thrown(pass(gh));
    gh.calls();
    gh.broken = null;
    expect(await pass(gh)).to.equal('Closed #8.');
    expect(gh.calls()).to.deep.equal([PATCH]);
  });

  it('never touches an issue or pull request that is not its own', async () => {
    const own = `${MARKER}\ntext`;
    const gh = github([
      { number: 1, user: { login: 'someone' }, body: own },
      { number: 2, user: BOT, body: 'another alert' },
      { number: 3, user: BOT, body: own, pull_request: {} },
      { number: 4, user: BOT, body: null },
      // Another alert of the same bot that quotes the marker.
      { number: 5, user: BOT, body: `<!-- other -->\n\`\`\`\n${MARKER}\n\`\`\`` },
    ]);
    expect(await pass(gh)).to.equal('No open audit issue.');
    expect(await fail(gh, 'FAIL a')).to.equal('Opened #8.');
    expect(gh.calls()).to.deep.equal(['POST /issues']);
  });

  it('is never closed by the oracle alert, nor closes it, whatever the reports quote', async () => {
    const gh = github();
    await fail(gh, `${oracle.MARKER}\nFAIL ${oracle.MARKER}`);
    expect(await oracle.reportSuccess({ api: gh.api, runUrl: 'RUN' })).to.equal(null);
    expect(gh.issues[0].state).to.equal(undefined);
    gh.issues.push({ number: 9, user: BOT, body: `${oracle.MARKER}\n${MARKER}\ntext` });
    expect(await pass(gh)).to.equal('Closed #8.');
    expect(gh.issues[1].state).to.equal(undefined);
  });

  it('finds its issue behind more than 100 newer ones, and the last comment behind 100 others', async () => {
    const gh = github();
    await fail(gh, 'FAIL a');
    for (let number = 9; number < 160; number++) gh.issues.push({ number, user: BOT, body: 'other', pull_request: {} });
    gh.comments[8] = Array.from({ length: 120 }, () => ({ user: { login: 'someone' }, body: `${MARKER}\n<!-- result: passes -->` }));
    expect(await fail(gh, 'FAIL a')).to.equal('#8 already says this.');
    await fail(gh, 'FAIL b');
    gh.calls();
    expect(await fail(gh, 'FAIL b')).to.equal('#8 already says this.');
    expect(gh.calls()).to.deep.equal([]);
    expect(await pass(gh)).to.equal('Closed #8.');
  });

  it('keeps following an issue that people renamed or commented on', async () => {
    const gh = github();
    await fail(gh, 'FAIL a');
    gh.issues[0].title = 'Renamed';
    gh.comments[8] = [{ user: { login: 'someone' }, body: 'Looking at it' }];
    expect(await fail(gh, 'FAIL a')).to.equal('#8 already says this.');
    expect(await pass(gh)).to.equal('Closed #8.');
  });

  it('puts back a report that a person edited, without telling people again', async () => {
    const gh = github();
    await fail(gh, 'FAIL a');
    gh.calls();
    for (const edit of [body => body.split('\n').slice(0, 2).join('\n'), body => body.replace('FAIL a', 'all fine')]) {
      gh.issues[0].body = edit(gh.issues[0].body);
      expect(await fail(gh, 'FAIL a')).to.equal('Updated #8.');
      expect(gh.issues[0].body).to.include('```text\nFAIL a\n```');
      expect(gh.calls()).to.deep.equal([PATCH]);
    }
  });

  it('keeps one issue open when a person reopened an old one, and closes all of them on a pass', async () => {
    const gh = github();
    await fail(gh, 'FAIL a');
    await pass(gh);
    await fail(gh, 'FAIL b');
    gh.calls();
    // Once while the result is the same, then while it changes. The second time it was told already.
    gh.issues[0].state = 'open';
    expect(await fail(gh, 'FAIL b')).to.equal('#9 already says this. Closed as duplicates: #8.');
    expect(gh.issues.map(i => i.state)).to.deep.equal(['closed', undefined]);
    expect(gh.issues[0].state_reason).to.equal('not_planned');
    expect(gh.comments[8].at(-1).body).to.include('Duplicate of #9');
    expect(gh.calls()).to.deep.equal([COMMENT, PATCH]);
    gh.issues[0].state = 'open';
    expect(await fail(gh, 'FAIL c')).to.equal('Updated #9. Closed as duplicates: #8.');
    expect(gh.calls()).to.deep.equal(['POST /issues/9/comments', 'PATCH /issues/9', PATCH]);
    gh.issues[0].state = 'open';
    expect(await pass(gh)).to.equal('Closed #9, #8.');
    expect(gh.issues.map(i => i.state)).to.deep.equal(['closed', 'closed']);
  });

  it('cuts a report that GitHub would refuse, says so, and still sees a change after the cut', async () => {
    const gh = github();
    // The emoji's two halves lie on either side of the cut.
    const long = `${'x'.repeat(MAX_REPORT - 1)}😀${'`'.repeat(100000)}`;
    expect(await fail(gh, long)).to.equal('Opened #8.');
    const { body } = gh.issues[0];
    expect(body.length).to.be.below(65536);
    expect(body.isWellFormed()).to.equal(true);
    expect(body).to.include(`Only the first ${MAX_REPORT} of ${long.length} characters are shown.`).and.include('RUN');
    expect(await fail(gh, long)).to.equal('#8 already says this.');
    gh.calls();
    // As long as before, so the issue shows the same text: only the recorded result changes.
    expect(await fail(gh, `${long.slice(0, -1)}!`)).to.equal('Updated #8.');
    expect(gh.calls()).to.deep.equal([COMMENT, PATCH]);
  });

  it('names the issue that is open now each time it closes an old one, once per issue', async () => {
    const gh = github();
    await fail(gh, 'FAIL a');
    await pass(gh);
    await fail(gh, 'FAIL b');
    const reopen = async () => { gh.issues[0].state = 'open'; gh.calls(); return fail(gh, 'FAIL b'); };
    const pointers = () => gh.comments[8].map(c => /Duplicate of (#\d+)/.exec(c.body)?.[1]).filter(Boolean);
    await reopen();
    await reopen();
    expect(pointers()).to.deep.equal(['#9']);

    // #9 is over, and #10 follows the next outage. Closing #8 fails after the comment.
    await pass(gh);
    await fail(gh, 'FAIL b');
    gh.broken = PATCH;
    expect(await thrown(reopen())).to.include('502');
    expect(pointers()).to.deep.equal(['#9', '#10']);
    gh.broken = null;
    expect(await reopen()).to.equal('#10 already says this. Closed as duplicates: #8.');
    expect(gh.calls()).to.deep.equal([PATCH]);
    expect(pointers()).to.deep.equal(['#9', '#10']);
    expect(gh.issues.map(i => i.state)).to.deep.equal(['closed', 'closed', undefined]);
  });

  it('stays quiet about a report with Windows line ends', async () => {
    const gh = github();
    await fail(gh, 'FAIL a\r\nFAIL b\r\n');
    gh.issues[0].body = gh.issues[0].body.replace(/\r?\n/g, '\r\n');
    expect(await fail(gh, 'FAIL a\r\nFAIL b\r\n')).to.equal('#8 already says this.');
  });

  it('keeps the output inside its code block, and says when there was none', async () => {
    const gh = github();
    await fail(gh, 'npm said ``` @someone');
    expect(gh.issues[0].body).to.include("```text\nnpm said ''' @someone\n```");
    const empty = github();
    await fail(empty, '');
    expect(empty.issues[0].body).to.include('The audit step gave no output.');
  });
});

describe('audit workflow (#151)', function () {
  // It starts a few bash processes, which can be slow on a busy machine.
  this.timeout(60000);

  const workflow = fs.readFileSync(path.join(__dirname, '../../.github/workflows/audit.yml'), 'utf8').replace(/\r\n/g, '\n');
  const step = name => workflow.split('\n      - name: ').find(s => s.startsWith(`${name}\n`));

  it('audits the newest main wherever it is started, one run at a time, with no more rights than it needs', () => {
    // A run from main, Main, another branch or a tag does the same: nothing depends on the ref.
    expect(workflow).to.not.match(/github\.(ref|sha|head_ref)|GITHUB_(REF|SHA|HEAD_REF)/);
    expect(workflow.match(/^    if:/gm)).to.equal(null);
    expect(workflow).to.include('\nconcurrency:\n  group: audit\n  cancel-in-progress: false\n');
    expect(workflow).to.include('\n    permissions:\n      contents: read\n      issues: write\n\n');
    expect(step('Checkout code')).to.include('\n          ref: refs/heads/main\n          persist-credentials: false\n');
    expect(step('Audit dependencies')).to.not.include('GH_TOKEN');
    expect(step('Open or update the issue')).to.include('\n        if: failure()\n');
    // With no condition of its own a step runs only when every step before it passed.
    expect(step('Close the issue')).to.not.include(' if:');
    expect(workflow).to.not.include('continue-on-error');
  });

  describe('the audit step', () => {
    let dir;
    beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-step-')); });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    // Runs the step's own script as GitHub does (bash -e), with npm and the clock replaced: each
    // try prints "report <n>" and ends with the next of `codes`.
    function run(codes, extra = '') {
      const script = step('Audit dependencies').split('run: |\n')[1].replace(/^ {10}/gm, '');
      fs.writeFileSync(path.join(dir, 'step.sh'), `codes=(${codes.join(' ')})
timeout() { while [ "$1" != npm ]; do shift; done; "$@"; }
npm() { echo x >> tries; local n; n=$(wc -l < tries); echo "report $((n))"; ${extra || ':'}; return "\${codes[$((n - 1))]}"; }
sleep() { echo "$1" >> sleeps; }
RUNNER_TEMP=.
${script}`);
      const { status, stdout } = spawnSync(resolveBash(), ['-e', 'step.sh'], { cwd: dir, encoding: 'utf8' });
      const lines = name => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf8').trim().split('\n') : []);
      return { status, stdout, tries: lines('tries').length, sleeps: lines('sleeps').length, report: lines('audit.txt') };
    }

    for (const [codes, status, tries] of [
      [[0], 0, 1], [[1], 1, 1], [[7], 7, 1], [[2, 0], 0, 2], [[2, 1], 1, 2], [[2, 2, 2], 2, 3],
      [[124, 0], 0, 2], [[137, 0], 0, 2], [[124, 137, 124], 124, 3], [[124, 124, 137], 137, 3],
    ]) {
      it(`ends with ${status} after ${tries} tries when npm ends with ${codes.join(', ')}`, () => {
        const result = run(codes);
        expect(result.status).to.equal(status);
        expect([result.tries, result.sleeps]).to.deep.equal([tries, tries - 1]);
        // The issue gets the last try's report.
        expect(result.report[0]).to.equal(`report ${tries}`);
        const why = { 124: ['The audit did not finish within 150 seconds.'], 137: ['The audit was killed (SIGKILL).'] };
        expect(result.report.slice(1)).to.deep.equal(why[status] || []);
      });
    }

    it('prints the report where GitHub reads no workflow commands', () => {
      const { stdout } = run([1], "printf '::error::from the registry'");
      const [, token] = /^::stop-commands::([0-9a-f]{32})$/m.exec(stdout);
      const [before, after] = stdout.replace(`::stop-commands::${token}\n`, '').split(`\n::${token}::\n`);
      expect(before).to.include('::error::from the registry');
      expect(after).to.equal('');
      expect(run([1]).stdout).to.not.include(token);
    });

    it('has time for three tries that all hang', () => {
      const [, grace, limit] = /timeout -k (\d+) (\d+) npm /.exec(step('Audit dependencies')).map(Number);
      const pause = Number(/ sleep (\d+)\n/.exec(step('Audit dependencies'))[1]);
      const minutes = Number(/\n        timeout-minutes: (\d+)\n/.exec(step('Audit dependencies'))[1]);
      expect(3 * (limit + grace) + 2 * pause).to.be.below(minutes * 60);
      expect(minutes).to.be.below(Number(/\n    timeout-minutes: (\d+)\n/.exec(workflow)[1]));
    });
  });
});
