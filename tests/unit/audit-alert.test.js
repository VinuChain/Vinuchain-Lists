const { expect } = require('chai');
const { MARKER, reportFailure, reportSuccess } = require('../../scripts/audit-alert');

const BOT = { login: 'github-actions[bot]' };

// A GitHub that keeps its issues, so a later call sees what an earlier one wrote.
function github(issues = []) {
  const writes = [];
  const api = async (method, url, body) => {
    if (method === 'GET') return issues.filter(i => i.state !== 'closed');
    writes.push({ call: `${method} ${url}`, body });
    if (method === 'POST' && url === '/issues') {
      const issue = { number: 8, user: BOT, ...body };
      issues.push(issue);
      return issue;
    }
    if (method === 'PATCH') Object.assign(issues.find(i => url === `/issues/${i.number}`), body);
    return {};
  };
  return { api, writes, issues, calls: () => writes.splice(0).map(w => w.call) };
}
const fail = (gh, output) => reportFailure({ api: gh.api, output, runUrl: 'RUN' });
const pass = gh => reportSuccess({ api: gh.api, runUrl: 'RUN' });

describe('scheduled audit alert (#151)', () => {
  it('opens one issue, stays quiet while the result is the same, and closes it on a pass', async () => {
    const gh = github();
    expect(await fail(gh, 'FAIL advisory not accepted: GHSA-a (x)\n')).to.equal('Opened #8.');
    expect(gh.issues[0].body).to.include(MARKER).and.include('```text\nFAIL advisory not accepted: GHSA-a (x)\n```').and.include('RUN');
    expect(gh.calls()).to.deep.equal(['POST /issues']);

    // GitHub may return a body with CRLF.
    gh.issues[0].body = gh.issues[0].body.replace(/\n/g, '\r\n');
    expect(await fail(gh, 'FAIL advisory not accepted: GHSA-a (x)\n')).to.equal('#8 already says this.');
    expect(gh.calls()).to.deep.equal([]);

    expect(await pass(gh)).to.equal('Closed #8.');
    expect(gh.issues[0].state).to.equal('closed');
    expect(gh.calls()).to.deep.equal(['POST /issues/8/comments', 'PATCH /issues/8']);
    expect(await pass(gh)).to.equal('No open audit issue.');
  });

  it('comments and updates the issue when the result changes, a shorter one included', async () => {
    const gh = github();
    await fail(gh, 'FAIL a\nFAIL b');
    gh.calls();
    expect(await fail(gh, 'FAIL a')).to.equal('Updated #8.');
    expect(gh.writes[0].body.body).to.include('```text\nFAIL a\n```');
    expect(gh.calls()).to.deep.equal(['POST /issues/8/comments', 'PATCH /issues/8']);
    expect(await fail(gh, 'FAIL a')).to.equal('#8 already says this.');
  });

  it('never touches an issue or pull request that the workflow did not open', async () => {
    const others = () => [
      { number: 1, user: { login: 'someone' }, body: MARKER },
      { number: 2, user: BOT, body: 'another alert' },
      { number: 3, user: BOT, body: MARKER, pull_request: {} },
      { number: 4, user: BOT, body: null },
    ];
    const gh = github(others());
    expect(await pass(gh)).to.equal('No open audit issue.');
    expect(await fail(gh, 'FAIL a')).to.equal('Opened #8.');
    expect(gh.calls()).to.deep.equal(['POST /issues']);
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
