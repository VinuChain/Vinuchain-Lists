const { expect } = require('chai');
const fs = require('fs');
const path = require('path');
const { MARKER, REASONS, reportFailure, reportSuccess } = require('../../scripts/vns-oracle-alert');

const BOT = { login: 'github-actions[bot]' };
const NOW = Date.parse('2026-12-25T12:00:00Z');
const hoursAgo = (hours) => new Date(NOW - hours * 3_600_000).toISOString();
const alert = (extra) => ({
  number: 7, user: BOT, body: `${MARKER}\n${REASONS.failed}`, assignees: [], updated_at: hoursAgo(1), ...extra,
});

// A GitHub that can assign only `assignable`, and records every write.
function github(issues, { assignable = 'someone', assignFails = false } = {}) {
  const writes = [];
  const api = async (method, url, body) => {
    if (method === 'GET') return issues;
    writes.push(`${method} ${url}`);
    if (url.endsWith('/assignees')) {
      if (assignFails) throw new Error('GitHub answered 422');
      return { assignees: body.assignees.filter((l) => l === assignable).map((login) => ({ login })) };
    }
    return method === 'POST' && url === '/issues' ? { number: 8, assignees: [] } : {};
  };
  return { api, writes };
}
const fail = (gh, assignee) => reportFailure({ api: gh.api, assignee, runUrl: 'RUN', now: NOW });

describe('VNS oracle failure alert (#161)', () => {
  it('opens one assigned issue per outage', async () => {
    const gh = github([]);
    expect(await fail(gh, 'someone')).to.equal('Issue #8 was opened. A person is assigned to it.');
    expect(gh.writes).to.deep.equal(['POST /issues', 'POST /issues/8/assignees']);
  });

  it('still opens the issue, and says so, when nobody can be assigned', async () => {
    for (const [login, options, reason] of [
      [undefined, {}, /Nobody was assigned:.* is not set/],
      ['', {}, /Nobody was assigned:.* is not set/],
      ['stranger', {}, /Nobody was assigned:.* can't assign/],
      ['someone', { assignFails: true }, /Nobody was assigned:.* can't assign/],
    ]) {
      const gh = github([], options);
      expect(await fail(gh, login)).to.match(reason);
      expect(gh.writes[0]).to.equal('POST /issues');
    }
  });

  it('adds nothing for later failures until 12 quiet hours have passed', async () => {
    const recent = github([alert({ updated_at: hoursAgo(11) })]);
    expect(await fail(recent, 'someone')).to.match(/#7 is already open.*A person is assigned/);
    // Assigning is tried again on every failure until someone is assigned.
    expect(recent.writes).to.deep.equal(['POST /issues/7/assignees']);
    const assigned = github([alert({ updated_at: hoursAgo(11), assignees: [{ login: 'other' }] })]);
    await fail(assigned, 'someone');
    expect(assigned.writes).to.deep.equal([]);

    const quiet = github([alert({ updated_at: hoursAgo(12) })]);
    expect(await fail(quiet, 'someone')).to.equal('Issue #7 got a reminder. A person is assigned to it.');
    expect(quiet.writes).to.deep.equal(['POST /issues/7/comments', 'POST /issues/7/assignees']);
  });

  it('tells a person at once when the reason is new, and only once (#164)', async () => {
    const writes = async (body) => {
      const gh = github([alert({ body, assignees: [{ login: 'someone' }] })]);
      await reportFailure({ api: gh.api, runUrl: 'RUN', reason: 'expired', now: NOW });
      return gh.writes;
    };
    const told = `${MARKER}\n${REASONS.unreadable}`;
    expect(await writes(told)).to.deep.equal(['POST /issues/7/comments', 'PATCH /issues/7']);
    expect(await writes(`${told}\n\n**Later:** ${REASONS.expired}`)).to.deep.equal([]);
  });

  it('closes only the issues the workflow opened for testnet', async () => {
    const gh = github([
      alert({ number: 1, user: { login: 'someone' } }),
      alert({ number: 2, body: 'no marker' }),
      alert({ number: 3, body: MARKER.replace('206', '207') }),
      alert({ number: 4, pull_request: {} }),
      alert({ number: 5 }),
      alert({ number: 6, body: `<!-- another alert -->\n${MARKER}` }),
    ]);
    expect(await reportSuccess({ api: gh.api, runUrl: 'RUN' })).to.equal('Closed #5.');
    expect(gh.writes).to.deep.equal(['POST /issues/5/comments', 'PATCH /issues/5']);
    expect(await reportSuccess({ api: github([]).api, runUrl: 'RUN' })).to.equal(null);
  });

  it('finds its issue behind more than 100 newer ones', async () => {
    const issues = [...Array.from({ length: 100 }, () => alert({ body: 'other' })), alert({ number: 5 })];
    const gh = github(issues);
    const api = async (method, url, body) => {
      const all = await gh.api(method, url, body);
      return method === 'GET' ? all.slice(100 * (new URL(url, 'https://github.example').searchParams.get('page') - 1)).slice(0, 100) : all;
    };
    expect(await reportSuccess({ api, runUrl: 'RUN' })).to.equal('Closed #5.');
  });

  it('cannot change the result of the run it reports on', () => {
    const workflow = fs
      .readFileSync(path.join(__dirname, '../../.github/workflows/vns-oracle-update.yml'), 'utf8')
      .replace(/\r\n/g, '\n');
    const steps = workflow.split('\n      - name: ').filter((step) => step.includes('vns-oracle-alert.js'));
    expect(steps).to.have.length(2);
    steps.forEach((step) => expect(step).to.include('continue-on-error: true'));
  });
});
