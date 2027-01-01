const { expect } = require('chai');
const fs = require('fs');
const path = require('path');
const { MARKER, REASONS, formatAlertError, reportFailure, reportSuccess } = require('../../scripts/vns-oracle-alert');

const BOT = { login: 'github-actions[bot]' };
const NOW = Date.parse('2026-12-25T12:00:00Z');
const RUN = 'https://github.example/o/r/actions/runs/1';
const message = (text) => `<!-- vns-oracle-alert-comment chain=206 -->\n${text}`;
const hoursAgo = (hours) => new Date(NOW - hours * 3_600_000).toISOString();
const alert = (extra) => ({
  number: 7, user: BOT, body: `${MARKER}\n${REASONS.failed}`, assignees: [], updated_at: hoursAgo(1), ...extra,
});

// A GitHub that can assign only `assignable`, keeps each issue's comments and state, serves lists
// in pages of 100, refuses the request `gh.broken`, and records every write.
// `gh.before` runs something just before one request, such as a person closing the issue.
// `gh.fault` fails the request with that index: before it takes effect, or only its answer.
function github(issues, { comments = [], assignable = 'someone', assignFails = false } = {}) {
  const gh = {
    writes: [], comments: comments.map((comment) => ({ on: 7, ...comment })), state: {}, before: {}, requests: [],
  };
  const handle = async (method, url, body) => {
    const request = `${method} ${url.split('?')[0]}`;
    const other = gh.before[request];
    delete gh.before[request];
    await other?.();
    const [, number, list] = /^\/issues\/(\d+)(\/comments)?/.exec(url) ?? [];
    if (method !== 'GET') gh.writes.push(`${method} ${url}`);
    if (gh.broken === `${method} ${url}`) throw new Error('GitHub answered 502');
    if (method === 'GET') {
      const state = (n) => gh.state[n] ?? 'open';
      const count = (n) => gh.comments.filter(({ on }) => on === Number(n)).length;
      if (number && !list) {
        const issue = issues.find((i) => i.number === Number(number));
        return { ...issue, state: state(number), comments: count(number) };
      }
      const query = new URL(url, 'https://github.example').searchParams;
      // Issues newest first, comments oldest first.
      const all = list ? gh.comments.filter(({ on }) => on === Number(number))
        : issues
          .filter((issue) => state(issue.number) === query.get('state'))
          .map((issue) => ({ ...issue, comments: count(issue.number) }))
          .sort((a, b) => b.number - a.number);
      if (list && gh.lag > 0) {
        gh.lag--;
        all.pop(); // The issue counts the latest comment before the comments endpoint shows it.
      }
      const page = Number(query.get('page') ?? 1);
      return all.slice(100 * (page - 1), 100 * page);
    }
    if (list) {
      const comment = { on: Number(number), user: BOT, ...body };
      gh.comments.push(comment);
      return comment;
    }
    if (method === 'PATCH') gh.state[number] = body.state;
    if (url.endsWith('/assignees')) {
      if (assignFails) throw new Error('GitHub answered 422');
      const issue = issues.find((i) => i.number === Number(number));
      issue.assignees = body.assignees.filter((l) => l === assignable).map((login) => ({ login }));
      return issue;
    }
    if (method === 'POST' && url === '/issues') {
      gh.created = alert({ ...body, number: 8 });
      issues.push(gh.created);
      return gh.created;
    }
    return {};
  };
  gh.api = async (method, url, body) => {
    const fault = gh.fault?.at === gh.requests.length ? gh.fault : null;
    gh.requests.push(`${method} ${url}`);
    if (fault && !fault.applied) throw new Error('GitHub answered 502');
    const answer = await handle(method, url, body);
    if (fault) throw new Error('GitHub answered 502');
    return answer;
  };
  return gh;
}
const fail = (gh, assignee) => reportFailure({ api: gh.api, assignee, runUrl: RUN, now: NOW });
const succeed = (gh) => reportSuccess({ api: gh.api, runUrl: RUN });
const assigned = () => alert({ assignees: [{ login: 'someone' }] });
const person = (body) => ({ user: { login: 'someone' }, body });
const bot = (body) => ({ user: BOT, body });
const recovered = bot(`Updates work again: ${RUN}`);
const failure = bot(`${REASONS.failed} Latest run: ${RUN}`);
const expire = (gh, assignee) => reportFailure({ api: gh.api, assignee, runUrl: RUN, reason: 'expired', now: NOW });

// Locate the write without assuming a fixed number of reads before it.
async function expiryWriteIndex(request) {
  const probe = github([alert()]);
  await expire(probe, 'someone');
  const at = probe.requests.indexOf(request);
  expect(at, request).to.be.at.least(0);
  return at;
}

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
      ['someone', { assignFails: true }, /Assignment unconfirmed/],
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
    const alreadyAssigned = github([alert({ updated_at: hoursAgo(11), assignees: [{ login: 'other' }] })]);
    await fail(alreadyAssigned, 'someone');
    expect(alreadyAssigned.writes).to.deep.equal([]);

    const quiet = github([alert({ updated_at: hoursAgo(12) })]);
    expect(await fail(quiet, 'someone')).to.equal('Issue #7 got a reminder. A person is assigned to it.');
    expect(quiet.writes).to.deep.equal(['POST /issues/7/comments', 'POST /issues/7/assignees']);
  });

  it('tells a person at once when the reason is new, and only once (#164)', async () => {
    const body = `${MARKER}\n${REASONS.unreadable}`;
    const writes = async (issue, comments) => {
      const gh = github([alert({ body, assignees: [{ login: 'someone' }], ...issue })], { comments });
      for (let run = 0; run < 2; run++) {
        await expire(gh);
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
    gh.broken = 'PATCH /issues/7';
    for (let run = 0; run < 2; run++) {
      const error = await succeed(gh).catch((e) => e);
      expect(formatAlertError('success', error))
        .to.equal('**The alert itself failed:** Could not finish #7: GitHub answered 502.');
    }
    gh.broken = null;
    expect(await succeed(gh)).to.equal('Closed #7.');
    expect(gh.writes).to.deep.equal(['POST /issues/7/comments', ...Array(3).fill('PATCH /issues/7')]);
  });

  it('tells a person when updates fail again before the issue could be closed (#202)', async () => {
    const gh = github([assigned()]);
    gh.broken = 'PATCH /issues/7';
    for (let outage = 0; outage < 2; outage++) {
      expect(await succeed(gh).catch((error) => error.message)).to.include('Could not finish #7');
      expect(await fail(gh)).to.match(/#7 got a comment about this failure/);
      expect(await fail(gh)).to.match(/#7 is already open/);
    }
    expect(gh.comments.map(({ body }) => body)).to.deep.equal([
      message(`Updates work again: ${RUN}`), message(`${REASONS.failed} Latest run: ${RUN}`),
      message(`Updates work again: ${RUN}`), message(`${REASONS.failed} Latest run: ${RUN}`),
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
    expect(await succeed(gh)).to.equal('Closed #5.');
    expect(gh.writes).to.deep.equal(['POST /issues/5/comments', 'PATCH /issues/5']);
    expect(await succeed(github([]))).to.equal(null);
  });

  it('finds its issue behind more than 100 newer ones', async () => {
    const issues = [...Array.from({ length: 100 }, () => alert({ body: 'other' })), alert({ number: 5 })];
    const gh = github(issues);
    expect(await succeed(gh)).to.equal('Closed #5.');
  });

  it('marks its comments and recognises only reports linked to a run in this repository', async () => {
    for (const url of ['unrelated/actions/runs/1', RUN.replace('/o/r/', '/elsewhere/r/'), RUN.replace('github.', 'other.')]) {
      const comments = [
        bot(`Updates work again: ${url}`), bot(message(`Updates work again: ${url}`)),
        bot(`${REASONS.expired} Latest run: ${url}`), bot(message(`${REASONS.expired} Latest run: ${url}`)),
      ];
      const gh = github([assigned()], { comments });
      await expire(gh);
      expect(gh.comments.at(-1).body, url).to.equal(message(`${REASONS.expired} Latest run: ${RUN}`));
      const closing = github([assigned()], { comments });
      await succeed(closing);
      expect(closing.comments.at(-1).body, url).to.equal(message(`Updates work again: ${RUN}`));
    }
  });

  it('recognises earlier runs with and without the marker, including CRLF', async () => {
    const prior = RUN.replace(/1$/, '12345');
    for (const mark of [(s) => s, message, (s) => message(s).replace('\n', '\r\n')]) {
      const gh = github([assigned()], { comments: [bot(mark(`Updates work again: ${prior}`))] });
      await succeed(gh);
      expect(gh.writes).to.deep.equal(['PATCH /issues/7']);
      const failing = github([assigned()], { comments: [bot(mark(`${REASONS.expired} Latest run: ${prior}`))] });
      await expire(failing);
      expect(failing.writes).to.deep.equal([]);
    }
  });

  it('reads only its own comments, not a person\'s or another workflow\'s (#202)', async () => {
    const others = [
      bot(null), bot(`Note: ${REASONS.expired}`), bot(REASONS.expired), bot('Updates work again soon'),
      person(`Updates work again: ${RUN}`), person(`${REASONS.expired} Latest run: ${RUN}`),
    ];
    // None of them tells a person about the reason.
    const expired = github([assigned()], { comments: others });
    expect(await expire(expired)).to.match(/got a comment about this failure/);
    // None of them counts as the recovery comment.
    const open = github([assigned()], { comments: others });
    await succeed(open);
    expect(open.writes).to.deep.equal(['POST /issues/7/comments', 'PATCH /issues/7']);
    // And no other bot comment that follows the recovery comment hides it.
    const closing = github([assigned()], { comments: [recovered, ...others.filter(({ user }) => user === BOT)] });
    await succeed(closing);
    expect(closing.writes).to.deep.equal(['PATCH /issues/7']);
  });

  it('reads every page of comments', async () => {
    const gh = github([assigned()], { comments: [...Array.from({ length: 100 }, () => person('+1')), recovered] });
    await succeed(gh);
    expect(gh.writes).to.deep.equal(['PATCH /issues/7']);
  });

  it('does not repeat a recovery after an acknowledgement from another GitHub App', async () => {
    for (const user of [{ login: 'other[bot]', type: 'Bot' }, { login: 'other[bot]' }, { login: 'other', type: 'Bot' }]) {
      const gh = github([assigned()]);
      gh.broken = 'PATCH /issues/7';
      expect(await succeed(gh).catch((error) => error.message)).to.include('Could not finish #7');
      gh.comments.push({ on: 7, user, body: 'Acknowledged' });
      gh.broken = null;
      expect(await succeed(gh)).to.equal('Closed #7.');
      expect(gh.writes).to.deep.equal(['POST /issues/7/comments', 'PATCH /issues/7', 'PATCH /issues/7']);
    }
  });

  it('re-reads a lagging comment list before repeating a recovery or suppressing a renewed failure', async () => {
    for (const next of [succeed, fail]) {
      const gh = github([assigned()]);
      gh.broken = 'PATCH /issues/7';
      await succeed(gh).catch(() => {});
      gh.broken = null;
      gh.lag = 1;
      await next(gh);
      const expected = [message(`Updates work again: ${RUN}`)];
      if (next === fail) expected.push(message(`${REASONS.failed} Latest run: ${RUN}`));
      expect(gh.comments.map(({ body }) => body)).to.deep.equal(expected);
      expect(gh.state[7] ?? 'open').to.equal(next === fail ? 'open' : 'closed');
    }
  });

  it('leaves an inconsistent history alone, reports the error and retries on the next run', async () => {
    for (const next of [succeed, fail]) {
      const gh = github([assigned()], { comments: [recovered] });
      gh.lag = 2;
      expect(await next(gh).then(() => 'resolved', (error) => error.message)).to.include('comment count');
      expect(gh.writes).to.deep.equal([]);
      await next(gh);
      expect(gh.writes).to.deep.equal(next === fail ? ['POST /issues/7/comments'] : ['PATCH /issues/7']);
    }
  });

  it('uses the issue list as a lower bound when the individual issue and comments both lag', async () => {
    const gh = github([assigned()], { comments: [recovered] });
    const api = async (method, url, body) => {
      const result = await gh.api(method, url, body);
      if (url === '/issues/7' && gh.lag === 0 && method === 'GET') return { ...result, comments: 0 };
      return result;
    };
    gh.lag = 1;
    expect(await succeed({ api }).catch((error) => error.message)).to.include('comment count');
    expect(gh.writes).to.deep.equal([]);
    await succeed(gh);
    expect(gh.writes).to.deep.equal(['PATCH /issues/7']);
  });

  it('keeps the highest comment count seen even when both endpoints go backwards on retry', async () => {
    for (const firstToSeeRecovery of ['comments', 'issue']) {
      for (const next of [succeed, fail]) {
        const gh = github([assigned()], { comments: [recovered] });
        let reads = 0;
        const api = async (method, url, body) => {
          const result = await gh.api(method, url, body);
          if (method !== 'GET') return result;
          if (url.startsWith('/issues?')) return result.map((issue) => ({ ...issue, comments: 0 }));
          if (url.startsWith('/issues/7/comments?')) {
            return reads === 0 && firstToSeeRecovery === 'comments' ? result : [];
          }
          return { ...result, comments: reads++ === 0 && firstToSeeRecovery === 'issue' ? 1 : 0 };
        };
        const error = await next({ api }).catch((e) => e);
        expect(error, firstToSeeRecovery).to.be.an('error');
        expect(error.message, firstToSeeRecovery).to.include('could not verify the comment count');
        expect(reads).to.equal(2);
        expect(gh.writes).to.deep.equal([]);
        await next(gh);
        expect(gh.writes).to.deep.equal(next === fail ? ['POST /issues/7/comments'] : ['PATCH /issues/7']);
      }
    }
  });

  it('keeps the comments of two open issues apart', async () => {
    const gh = github([assigned(), alert({ number: 9 })]);
    await succeed(gh);
    expect(gh.writes).to.deep.equal([
      'POST /issues/9/comments', 'PATCH /issues/9', 'POST /issues/7/comments', 'PATCH /issues/7',
    ]);
  });

  it('waits for a new issue list if a comment was deleted during the read', async () => {
    const gh = github([assigned()], { comments: [person('gone')] });
    gh.before['GET /issues/7/comments'] = () => gh.comments.pop();
    expect(await succeed(gh).catch((error) => error.message)).to.include('could not verify the comment count');
    expect(gh.writes).to.deep.equal([]);
    expect(await succeed(gh)).to.equal('Closed #7.');
  });

  it('reports a renewed failure even if a newer open alert already describes it (#202)', async () => {
    const gh = github([assigned(), { ...assigned(), number: 9 }]);
    gh.state[9] = 'closed';
    gh.broken = 'PATCH /issues/7';
    expect(await succeed(gh).catch((error) => error.message)).to.include('Could not finish #7');
    gh.broken = null;
    gh.state[9] = 'open';
    await fail(gh);
    await fail(gh);
    expect(gh.comments.map(({ on, body }) => [on, body])).to.deep.equal([
      [7, message(`Updates work again: ${RUN}`)], [7, message(`${REASONS.failed} Latest run: ${RUN}`)],
    ]);
  });

  it('reports renewed failures on all affected issues even when one cannot be read', async () => {
    const gh = github([assigned(), { ...assigned(), number: 9 }], { comments: [recovered, { ...recovered, on: 9 }] });
    gh.broken = 'GET /issues/9';
    const error = await fail(gh).catch((e) => e);
    expect(error.partial).to.equal(true);
    expect(error.message).to.include('Could not finish #9: GitHub answered 502');
    expect(error.message).to.include('Issue #7 got a comment about this failure');
    gh.broken = null;
    await fail(gh);
    expect(gh.writes).to.deep.equal(['POST /issues/7/comments', 'POST /issues/9/comments']);
    expect(gh.comments.slice(2).every(({ body }) => body === message(`${REASONS.failed} Latest run: ${RUN}`))).to.equal(true);
  });

  it('reports a partial update when GitHub confirms only one of two failure comments', async () => {
    const gh = github([assigned(), { ...assigned(), number: 9 }]);
    gh.broken = 'POST /issues/7/comments';
    const error = await expire(gh).catch((e) => e);
    expect(formatAlertError('failure', error)).to.equal(
      '**Alert update incomplete:** Issue #9 got a comment about this failure. A person is assigned to it. ' +
      'Could not finish #7: the issue is open. A person is assigned to it. ' +
      'The failure comment is unconfirmed (GitHub answered 502).',
    );
    gh.broken = null;
    await expire(gh);
    expect(gh.comments.map(({ on }) => on)).to.deep.equal([9, 7]);
  });

  it('retries a failed assignment without repeating the new reason (#202)', async () => {
    const gh = github([alert()]);
    const notify = () => expire(gh, 'someone');
    gh.broken = 'POST /issues/7/assignees';
    expect(await notify()).to.include('Assignment unconfirmed');
    gh.broken = null;
    expect(await notify()).to.include('A person is assigned');
    await notify();
    expect(gh.writes).to.deep.equal(['POST /issues/7/comments', 'POST /issues/7/assignees', 'POST /issues/7/assignees']);
    expect(gh.comments.map(({ body }) => body)).to.deep.equal([message(`${REASONS.expired} Latest run: ${RUN}`)]);
  });

  it('tries assignment even when GitHub rejects the comment or loses its reply', async () => {
    const at = await expiryWriteIndex('POST /issues/7/comments');
    for (const applied of [false, true]) {
      for (const assignFails of [false, true]) {
        const issue = alert();
        const gh = github([issue], { assignFails });
        gh.fault = { at, applied };
        const error = await expire(gh, 'someone').catch((e) => e);
        const posts = () => gh.requests.filter((request) => request.startsWith('POST '));
        expect(posts()).to.deep.equal(['POST /issues/7/comments', 'POST /issues/7/assignees']);
        expect(issue.assignees).to.deep.equal(assignFails ? [] : [{ login: 'someone' }]);
        expect(error.partial).to.equal(false);
        expect(error.message).to.include('failure comment is unconfirmed');
        expect(error.message).not.to.include('already open for this outage');
        expect(error.message).to.include('GitHub answered 502');
        expect(error.message).to.include(assignFails ? 'Assignment unconfirmed' : 'A person is assigned');
        expect(gh.comments).to.have.length(Number(applied));
        gh.fault = null;
        await expire(gh, 'someone');
        expect(gh.comments.map(({ body }) => body)).to.deep.equal([message(`${REASONS.expired} Latest run: ${RUN}`)]);
        const retry = [];
        if (!applied) retry.push('POST /issues/7/comments');
        if (assignFails) retry.push('POST /issues/7/assignees');
        expect(posts().slice(2)).to.deep.equal(retry);
      }
    }
  });

  it('distinguishes a complete failure from one that left another issue updated', async () => {
    const gh = github([assigned()]);
    gh.broken = 'GET /issues/7';
    const error = await fail(gh).catch((e) => e);
    expect(error.partial).to.equal(false);
    expect(error.message).to.equal('Could not finish #7: GitHub answered 502.');
    expect(gh.writes).to.deep.equal([]);
  });

  it('warns that a renewed failure might have gone unheard when both writes fail', async () => {
    const gh = github([alert()], { comments: [recovered], assignFails: true });
    gh.broken = 'POST /issues/7/comments';
    const error = await fail(gh, 'someone').catch((e) => e);
    expect(error.partial).to.equal(false);
    expect(formatAlertError('failure', error))
      .to.equal(`**The alert itself failed, so maybe nobody was told:** ${error.message}`);
    expect(error.message).to.include('failure comment is unconfirmed');
    expect(error.message).to.include('Assignment unconfirmed');
    expect(gh.comments.map(({ body }) => body)).to.deep.equal([recovered.body]);
    expect(gh.writes).to.deep.equal(['POST /issues/7/comments', 'POST /issues/7/assignees']);
  });

  it('checks the assignment before retrying after a lost reply', async () => {
    const gh = github([alert()]);
    gh.fault = { at: await expiryWriteIndex('POST /issues/7/assignees'), applied: true };
    expect(await expire(gh, 'someone')).to.include('Assignment unconfirmed');
    gh.fault = null;
    expect(await expire(gh, 'someone')).to.include('A person is assigned');
    expect(gh.writes).to.deep.equal(['POST /issues/7/comments', 'POST /issues/7/assignees']);
  });

  it('still tells a person, without repeating a comment, whatever request fails (#202)', async () => {
    // The comments before the run: none, a failure, or a recovery whose close failed.
    for (const comments of [[], [failure], [failure, recovered]]) {
      for (const first of [succeed, expire]) {
        const run = async (fault) => {
          const gh = github([assigned()], { comments });
          gh.fault = fault;
          await first(gh).catch(() => {});
          gh.fault = null;
          return gh;
        };
        const { requests } = await run();
        if (first === succeed) expect(requests).to.include('PATCH /issues/7');
        if (first === expire || comments.at(-1) !== recovered) expect(requests).to.include('POST /issues/7/comments');
        const recovery = message(`Updates work again: ${RUN}`);
        const expiry = message(`${REASONS.expired} Latest run: ${RUN}`);
        for (const applied of [false, true]) {
          for (let at = 0; at < requests.length; at++) {
            // Requests before the fault took effect, as did the failed request if only its answer was lost.
            const committed = requests.slice(0, at + Number(applied));
            const open = !committed.includes('PATCH /issues/7');
            for (const next of [succeed, expire]) {
              const gh = await run({ at, applied });
              await next(gh);
              const where = `${comments.length} comments, ${first.name}, request ${at}, applied ${applied}, then ${next.name}`;
              const expected = comments.map(({ body }) => body);
              if (committed.includes('POST /issues/7/comments')) expected.push(first === succeed ? recovery : expiry);
              if (open && next === expire && expected.at(-1) !== expiry) expected.push(expiry);
              if (open && next === succeed && ![recovered.body, recovery].includes(expected.at(-1))) expected.push(recovery);
              expect(gh.comments.map(({ body }) => body), where).to.deep.equal(expected);
              expect(gh.state[7] ?? 'open', where).to.equal(open && next === expire ? 'open' : 'closed');
              if (!open && next === expire) expect(gh.created?.body, where).to.include(REASONS.expired);
              else expect(gh.created, where).to.equal(undefined);
            }
          }
        }
      }
    }
  });

  it('leaves an issue closed by a person alone and opens a new one if updates still fail', async () => {
    for (const next of [succeed, fail]) {
      const gh = github([assigned()]);
      gh.before['GET /issues/7'] = () => { gh.state[7] = 'closed'; };
      await next(gh);
      expect(gh.writes).to.deep.equal(next === fail ? ['POST /issues'] : []);
      if (next === fail) {
        expect(gh.created.body).to.include(REASONS.failed);
        await fail(gh);
        expect(gh.writes).to.deep.equal(['POST /issues']);
      }
    }
  });

  it('tells a person about each reason only once', async () => {
    for (const reason of Object.keys(REASONS)) {
      const gh = github([alert({ body: MARKER, assignees: [{ login: 'someone' }] })]);
      for (let run = 0; run < 2; run++) await reportFailure({ api: gh.api, runUrl: RUN, reason, now: NOW });
      expect(gh.writes, reason).to.deep.equal(['POST /issues/7/comments']);
    }
  });

  it('leaves the close of a person who was quicker as it is, and closes the others', async () => {
    const gh = github([assigned(), alert({ number: 9 })]);
    gh.before['POST /issues/9/comments'] = () => { gh.state[9] = 'closed'; };
    expect(await succeed(gh)).to.equal('Closed #7. Left #9 as a person closed it.');
    expect(gh.writes).to.deep.equal([
      'POST /issues/9/comments', 'POST /issues/7/comments', 'PATCH /issues/7',
    ]);
  });

  it('closes the other alerts when one cannot be closed, and names both', async () => {
    const gh = github([assigned(), alert({ number: 9 })]);
    gh.broken = 'GET /issues/9';
    // It must still fail, so that the step shows that something is left.
    const error = await succeed(gh).catch((e) => e);
    expect(formatAlertError('success', error))
      .to.equal('**Alert update incomplete:** Closed #7. Could not finish #9: GitHub answered 502.');
    expect(gh.state[7]).to.equal('closed');
  });

  it('says again that updates work after a person\'s comment on a recovered alert', async () => {
    // Also when the person's comment has the same text as the workflow's.
    for (const body of ['still broken', `Updates work again: ${RUN}`]) {
      const gh = github([assigned()], { comments: [failure, recovered, person(body)] });
      await succeed(gh);
      expect(gh.writes, body).to.deep.equal(['POST /issues/7/comments', 'PATCH /issues/7']);
    }
  });

  it('does not take another comment that only starts or ends the same way for its own', async () => {
    for (const body of [
      'Updates work again: pending verification',
      `Updates work again: ${RUN} pending`,
      `Updates work again: see ${RUN}`,
      'Updates work again: https://github.example/o/r/pull/1',
    ]) {
      const gh = github([assigned()], { comments: [bot(body)] });
      await succeed(gh);
      expect(gh.writes, body).to.deep.equal(['POST /issues/7/comments', 'PATCH /issues/7']);
    }
  });
});

describe('VNS oracle alert workflows', () => {
  const workflow = (name) => fs
    .readFileSync(path.join(__dirname, '../../.github/workflows', name), 'utf8')
    .replace(/\r\n/g, '\n');
  const stepBlocks = (job) => job.split('\n      - name: ');
  const [update, alertJob] = workflow('vns-oracle-update.yml').split('\n  alert:\n');
  const [alertConfig, ...alertSteps] = stepBlocks(alertJob);
  const [watchConfig, ...watchSteps] = stepBlocks(workflow('vns-oracle-watch.yml'));
  const close = alertSteps.find((s) => s.includes('run: node scripts/vns-oracle-alert.js success\n'));
  const priceCheck = (steps) => steps.find((s) => s.includes('run: node scripts/check-vns-oracle.js --watch\n'));
  const failureStep = (steps, condition) => {
    const reports = steps.filter((s) => s.includes('run: node scripts/vns-oracle-alert.js failure\n'));
    expect(reports).to.have.length(1);
    const [step] = reports;
    expect(step).to.include(`\n        if: ${condition}\n`);
    expect(step).to.include('\n          GH_TOKEN: ${{ github.token }}\n');
    expect(step).to.include('\n          VNS_ORACLE_ALERT_ASSIGNEE: ${{ vars.VNS_ORACLE_ALERT_ASSIGNEE }}\n');
    expect(step).to.include('\n        continue-on-error: true\n');
    expect(step).to.include('\n        timeout-minutes: 4\n');
    return step;
  };

  it('reports a success or failure from this attempt only, skipping cancelled runs', () => {
    expect(update).to.include('\n    outputs:\n      attempt: ${{ github.run_attempt }}\n');
    expect(update).not.to.include('issues: write');
    expect(alertConfig).to.include('\n    needs: update\n');
    expect(alertConfig).to.include('\n    permissions:\n      contents: read\n      issues: write\n');
    expect(alertConfig.match(/^    if: >-\n((?:      .+\n)+)/m)[1].trim().replace(/\n +/g, ' ')).to.equal(
      "!cancelled() && (needs.update.result == 'success' || needs.update.result == 'failure') && " +
      "(github.run_attempt == '1' || needs.update.outputs.attempt == github.run_attempt) && " +
      "(github.event_name == 'schedule' || inputs.mode == 'send' || inputs.test_alert == true)",
    );
    failureStep(alertSteps, "needs.update.result == 'failure'");
    expect(alertJob).not.to.include('VNS_ORACLE_PRIVATE_KEY');
  });

  it('passes the watch reason and assignee to the failure script even when the price was unreadable', () => {
    expect(watchConfig).to.include('\n    permissions:\n      contents: read\n      issues: write\n');
    const check = priceCheck(watchSteps);
    expect(check).to.include('\n        id: check\n');
    const report = failureStep(watchSteps, 'failure()');
    expect(watchSteps.indexOf(report)).to.be.greaterThan(watchSteps.indexOf(check));
    expect(report).to.include("\n          VNS_ORACLE_ALERT_REASON: ${{ steps.check.outputs.reason || 'unreadable' }}\n");
  });

  it('disables Git credential persistence at checkout in both alert jobs', () => {
    for (const steps of [alertSteps, watchSteps]) {
      const checkouts = steps.filter((step) => step.includes('uses: actions/checkout@'));
      expect(checkouts).to.have.length(1);
      expect(checkouts[0]).to.equal(steps[0]);
      expect(checkouts[0]).to.include('\n        with:\n          persist-credentials: false\n');
    }
  });

  it('checks the price under the alert lock, independently of the failure path', () => {
    const setup = alertSteps.find((s) => s.includes('uses: actions/setup-node@'));
    const install = alertSteps.find((s) => s.includes('run: npm ci'));
    const check = priceCheck(alertSteps);
    const summary = alertSteps.find((s) => s.includes('$GITHUB_STEP_SUMMARY'));
    expect(setup, 'Node setup').to.be.a('string');
    expect(install, 'dependency installation').to.include("VINU_REGISTRY_SKIP_PREPARE: '1'");
    expect(check, 'price check').to.be.a('string');
    for (const step of [setup, install, check]) {
      expect(step).to.include("\n        if: needs.update.result == 'success'\n");
      expect(step).not.to.include('continue-on-error: true');
    }
    expect(alertSteps.indexOf(setup)).to.be.lessThan(alertSteps.indexOf(install));
    expect(alertSteps.indexOf(install)).to.be.lessThan(alertSteps.indexOf(check));
    expect(alertSteps.indexOf(check)).to.be.lessThan(alertSteps.indexOf(close));
    expect(alertSteps.indexOf(check)).to.be.lessThan(alertSteps.indexOf(summary));
    expect(check).to.include('\n        id: recheck\n');
    const rpc = priceCheck(watchSteps).match(/^          VNS_ORACLE_RPC_URLS: .+$/m)[0];
    expect(check).to.include(`\n${rpc}\n`);
    expect(close).to.include('\n          GH_TOKEN: ${{ github.token }}\n');
    expect(summary).to.include("if: ${{ !cancelled() && needs.update.result == 'success' && steps.recheck.outcome != 'success' }}\n");
    expect(summary).to.include('left open');
  });

  it('keeps the sum of all step timeouts below each job limit', () => {
    const timeout = (block) => {
      const minutes = block.match(/\n +timeout-minutes: (\d+)\n/);
      expect(minutes, `Missing timeout for ${block.trim().split('\n')[0]}`).not.to.equal(null);
      return Number(minutes[1]);
    };
    for (const [config, steps] of [[alertConfig, alertSteps], [watchConfig, watchSteps]]) {
      expect(steps.reduce((total, step) => total + timeout(step), 0)).to.be.lessThan(timeout(config));
    }
  });

  it('leaves a newer watch alert open until a successful update also passes the price check', async () => {
    // An update succeeds while the watch holds the lock. The watch then fails to read
    // the price. Apply the close step's required outcome to each queued recovery.
    const condition = /^        if: needs\.update\.result == 'success' && steps\.recheck\.outcome == '(\w+)'$/m;
    expect(close).to.match(condition);
    const required = condition.exec(close)[1];
    const gh = github([]);
    const unreadable = () => reportFailure({
      api: gh.api, runUrl: RUN, reason: 'unreadable', assignee: 'someone', now: NOW,
    });
    const recovery = (outcome) => outcome === required && succeed(gh);
    await unreadable();
    expect(gh.created.body).to.include(REASONS.unreadable);
    await recovery('failure');
    await unreadable(); // Same outage, so no new comment for the updater to compare dates with.
    await recovery('skipped');
    expect(gh.writes).to.deep.equal(['POST /issues', 'POST /issues/8/assignees']);
    expect(await recovery('success')).to.equal('Closed #8.');
    expect(gh.comments.map(({ body }) => body)).to.deep.equal([message(`Updates work again: ${RUN}`)]);
    expect(gh.state[8]).to.equal('closed');
  });

  it('cannot change the result of the run it reports on', () => {
    expect(alertConfig).to.include('\n    continue-on-error: true\n');
    const steps = alertSteps.filter((step) => step.includes('vns-oracle-alert.js'));
    expect(steps).to.have.length(2);
    steps.forEach((step) => expect(step).to.include('continue-on-error: true'));
  });

  it('never writes to the alert from two runs at once (#202)', () => {
    const group = (indent) => new RegExp(`\n${indent}concurrency:\n${indent}  group: vns-oracle-alert\n(${indent}  #.*\n)*${indent}  queue: max\n`);
    expect(update).to.include('\nconcurrency:\n  group: vns-oracle-update\n  cancel-in-progress: false\n\njobs:\n');
    expect(alertConfig).to.match(group('    '));
    expect(watchConfig).to.match(group(''));
    // No alert step is left outside those two.
    expect(update).to.not.include('vns-oracle-alert.js');
  });
});
