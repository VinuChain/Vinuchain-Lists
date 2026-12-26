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

// A GitHub that can assign only `assignable`, keeps comments, refuses the write
// `gh.broken`, and records every write.
function github(issues, { comments = [], assignable = 'someone', assignFails = false } = {}) {
  const gh = { writes: [], comments };
  gh.api = async (method, url, body) => {
    if (method === 'GET') return url.includes('/comments?') ? comments : issues;
    gh.writes.push(`${method} ${url}`);
    if (gh.broken === `${method} ${url}`) throw new Error('GitHub answered 502');
    if (url.endsWith('/comments')) comments.push({ user: BOT, ...body });
    if (url.endsWith('/assignees')) {
      if (assignFails) throw new Error('GitHub answered 422');
      return { assignees: body.assignees.filter((l) => l === assignable).map((login) => ({ login })) };
    }
    return method === 'POST' && url === '/issues' ? { number: 8, assignees: [] } : {};
  };
  return gh;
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
    const body = `${MARKER}\n${REASONS.unreadable}`;
    const writes = async (issue, comments) => {
      const gh = github([alert({ body, assignees: [{ login: 'someone' }], ...issue })], { comments });
      for (let run = 0; run < 2; run++) {
        await reportFailure({ api: gh.api, runUrl: 'RUN', reason: 'expired', now: NOW });
      }
      return gh.writes;
    };
    expect(await writes()).to.deep.equal(['POST /issues/7/comments']);
    // A person's comment that quotes the reason is not the workflow telling them.
    expect(await writes({}, [{ user: { login: 'someone' }, body: REASONS.expired }]))
      .to.deep.equal(['POST /issues/7/comments']);
    // An issue from before #202 lists later reasons in its own text.
    expect(await writes({ body: `${body}\n\n**Later:** ${REASONS.expired}` })).to.deep.equal([]);
  });

  it('finishes a recovery whose close failed without repeating the comment (#202)', async () => {
    const gh = github([alert()]);
    const succeed = () => reportSuccess({ api: gh.api, runUrl: 'RUN' });
    gh.broken = 'PATCH /issues/7';
    for (let run = 0; run < 2; run++) {
      expect(await succeed().catch((error) => error.message)).to.equal('GitHub answered 502');
    }
    gh.broken = null;
    expect(await succeed()).to.equal('Closed #7.');
    expect(gh.writes).to.deep.equal(['POST /issues/7/comments', ...Array(3).fill('PATCH /issues/7')]);
  });

  it('tells a person when updates fail again before the issue could be closed (#202)', async () => {
    const gh = github([alert({ assignees: [{ login: 'someone' }] })]);
    gh.broken = 'PATCH /issues/7';
    const succeed = () => reportSuccess({ api: gh.api, runUrl: 'RUN' }).catch(() => {});
    for (let outage = 0; outage < 2; outage++) {
      await succeed();
      expect(await fail(gh)).to.match(/#7 got a new reason/);
      expect(await fail(gh)).to.match(/#7 is already open/);
    }
    expect(gh.comments.map(({ body }) => body)).to.deep.equal([
      'Updates work again: RUN', `${REASONS.failed} Latest run: RUN`,
      'Updates work again: RUN', `${REASONS.failed} Latest run: RUN`,
    ]);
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
