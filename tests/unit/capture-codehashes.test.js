/**
 * scripts/capture-codehashes.js: which RPC failures skip a chain instead of failing the run.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { expect } = require('chai');
const { keccak256 } = require('ethers');
const { readImplAddr, rpcFailureTolerated } = require('../../scripts/capture-codehashes');
const { resolveCheckedRpc, runOnchainChecks } = require('../../scripts/validators/onchain-validator');

describe('capture-codehashes RPC tolerance (Opus review of #131, R2 1)', () => {
  const ENV = 'VINUCHAIN_TESTNET_RPC_URL';
  let saved;
  beforeEach(() => { saved = process.env[ENV]; });
  afterEach(() => {
    if (saved === undefined) delete process.env[ENV];
    else process.env[ENV] = saved;
  });

  // Answers chain 207 for any URL without "ok206" in it, chain 206 otherwise; "down" refuses, and
  // "badid", "bigid" and "badblock" give a malformed or oversized answer.
  const fetchImpl = async (url, init) => {
    if (/down/.test(url)) throw new Error('ECONNREFUSED');
    const { method } = JSON.parse(init.body);
    const id = /badid/.test(url) ? '0x' : /bigid/.test(url) ? '0x20000000000000' : /ok206|badblock/.test(url) ? '0xce' : '0xcf';
    const result = method === 'eth_chainId' ? id : /badblock/.test(url) ? '0x' : '0x1';
    return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result }) };
  };
  const failureFor = async list => {
    process.env[ENV] = list;
    try {
      await resolveCheckedRpc(206, fetchImpl, 1000);
    } catch (e) {
      return e;
    }
    throw new Error(`expected ${list} to fail`);
  };

  it('keeps the RPC URL out of every error, also when the node repeats the request path', async () => {
    const key = 'secret-key-0123456789';
    const url = `https://ok206.invalid/v1/${key}`;
    process.env[ENV] = url;
    // Fails from the given method on: at the health check, or after it.
    const failAt = failing => async (to, init) => {
      if (JSON.parse(init.body).method !== failing) return fetchImpl(to, init);
      return { ok: true, status: 200, headers: { get: () => '0' }, text: async () => JSON.stringify({ error: { code: 1, message: `quota for ${to}, /v1/${key}` } }) };
    };
    const lines = [];
    const write = line => lines.push(String(line));
    const log = { log: write, info: write, warn: write, error: write };
    const token = { chainId: 206, address: `0x${'11'.repeat(20)}`, symbol: 'A', name: 'A', decimals: 18, codeHash: `0x${'22'.repeat(32)}` };
    const outputs = [];
    for (const method of ['eth_chainId', 'eth_getCode']) {
      lines.length = 0;
      await runOnchainChecks({ tokens: [token], fetchImpl: failAt(method), log });
      outputs.push(lines.join('\n'));
    }
    const e = await readImplAddr(url, token.address, failAt('eth_getStorageAt'), 1000).catch(error => error);
    outputs.push(e.message, e.stack);
    for (const output of outputs) {
      expect(output).to.include('quota for https://ok206.invalid, /v1/[hidden]');
      expect(output).to.not.include(key);
    }
  });

  it('fails the run on a misconfigured testnet list, even with a healthy fallback after the wrong-chain endpoint', async () => {
    const e = await failureFor('https://wrong.invalid,https://ok206.invalid');
    expect(e.badAnswer).to.equal(true);
    expect(rpcFailureTolerated(206, e, false)).to.equal(false);
    expect(rpcFailureTolerated(206, await failureFor('https://wrong.invalid'), false)).to.equal(false);
  });

  it('fails the run on a malformed or oversized probe answer, alone or before a healthy fallback', async () => {
    for (const [host, message] of [
      ['badid', 'eth_chainId: expected hex quantity, got "0x"'],
      ['bigid', 'eth_chainId: expected hex quantity, got "0x20000000000000"'],
      ['badblock', 'eth_blockNumber: expected hex quantity, got "0x"'],
    ]) {
      for (const list of [`https://${host}.invalid`, `https://${host}.invalid,https://ok206.invalid`]) {
        const e = await failureFor(list);
        expect(e.message, list).to.include(message);
        expect(e.badAnswer, list).to.equal(true);
        expect(rpcFailureTolerated(206, e, false), list).to.equal(false);
      }
    }
    // A dead endpoint before a healthy one is still only an outage.
    process.env[ENV] = 'https://down.invalid,https://ok206.invalid';
    expect(await resolveCheckedRpc(206, fetchImpl, 1000)).to.equal('https://ok206.invalid');
  });

  it('skips testnet on an outage, unless strict', async () => {
    const e = await failureFor('https://down.invalid');
    expect(e.badAnswer).to.not.equal(true);
    expect(rpcFailureTolerated(206, e, false)).to.equal(true);
    expect(rpcFailureTolerated(206, e, true)).to.equal(false);
  });

  it('never skips mainnet', () => {
    expect(rpcFailureTolerated(207, new Error('ECONNREFUSED'), false)).to.equal(false);
  });
});

// The capture script reads the implementation slot with the live checks' parser (Neon substitute
// review of #131, R6): a malformed answer throws, and main() skips capturing that entry's
// implCodeHash (its codeHash is still captured).
describe('capture-codehashes implementation slot', () => {
  const IMPL = '5555555555555555555555555555555555555555';
  const answering = result => async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result }) });
  const rejection = async promise => {
    try {
      await promise;
    } catch (e) {
      return e;
    }
    throw new Error('expected a rejection');
  };

  it('returns the address for a well-formed slot and null for an all-zero slot', async () => {
    expect(await readImplAddr('http://rpc', '0x' + '4'.repeat(40), answering('0x' + IMPL.padStart(64, '0')), 1000)).to.equal('0x' + IMPL);
    expect(await readImplAddr('http://rpc', '0x' + '4'.repeat(40), answering('0x' + '0'.repeat(64)), 1000)).to.equal(null);
  });

  for (const [kind, slot] of [
    ['non-hex high bytes', '0x' + 'zz' + '0'.repeat(22) + IMPL],
    ['non-zero high bytes', '0x' + '1'.padStart(24, '0') + IMPL],
    ['a short value', '0x' + IMPL],
  ]) {
    it(`rejects a slot answer with ${kind}`, async () => {
      const e = await rejection(readImplAddr('http://rpc', '0x' + '4'.repeat(40), answering(slot), 1000));
      expect(e.message).to.include('malformed EIP-1967 implementation slot value');
    });
  }
});

// Runs the script itself on a throwaway registry, with fetch replaced: a run that leaves an entry's
// pins missing or stale must not exit 0, except for a testnet outage (issue #167).
describe('capture-codehashes exit code', function () {
  this.timeout(60_000);
  const MAIN = `0x${'11'.repeat(20)}`;
  const TEST = `0x${'22'.repeat(20)}`;
  const IMPL = `0x${'33'.repeat(20)}`;
  const STALE = `0x${'ee'.repeat(32)}`;
  const CODE = '0x6001';
  const HASH = keccak256(CODE);
  const repo = path.join(__dirname, '../..');
  let root;

  // Replies by "<chain or address> <method>": a list is used up one reply per call, its last one
  // repeating. "drop" is a refused connection, a number an HTTP status, an object a JSON-RPC body.
  const PRELOAD = `
    const replies = JSON.parse(process.env.FAKE_REPLIES);
    globalThis.fetch = async (url, init) => {
      const { method, params } = JSON.parse(init.body);
      const chain = url.includes('testnet') ? 206 : 207;
      const list = replies[(params[0] || chain) + ' ' + method];
      let reply = list && (list.length > 1 ? list.shift() : list[0]);
      if (reply === 'drop') throw new Error('ECONNREFUSED');
      const status = typeof reply === 'number' ? reply : 200;
      if (reply === undefined || reply === 'ok') {
        reply = { result: { eth_chainId: '0x' + chain.toString(16), eth_blockNumber: '0x1', eth_getCode: '${CODE}', eth_getStorageAt: '0x' + '0'.repeat(64) }[method] };
      }
      return {
        ok: status === 200, status, statusText: '', headers: { get: () => '0' }, text: async () => JSON.stringify(reply),
      };
    };`;

  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'capture-'));
    fs.cpSync(path.join(repo, 'scripts'), path.join(root, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(root, 'preload.js'), PRELOAD);
  });
  after(() => fs.rmSync(root, { recursive: true, force: true }));

  const file = address => path.join(root, 'tokens', address, `${address}.json`);
  // Captures one mainnet and one testnet token; `pins` are the testnet token's own beforehand.
  function capture(replies, { args = [], pins = {}, more = [] } = {}) {
    fs.rmSync(path.join(root, 'tokens'), { recursive: true, force: true });
    for (const [address, chainId, extra] of [[MAIN, 207, {}], [TEST, 206, pins], ...more]) {
      fs.mkdirSync(path.dirname(file(address)), { recursive: true });
      fs.writeFileSync(file(address), JSON.stringify({ symbol: 'T', address, chainId, ...extra }));
    }
    const env = { ...process.env, NODE_PATH: path.join(repo, 'node_modules'), FAKE_REPLIES: JSON.stringify(replies) };
    for (const name of ['VINUCHAIN_MAINNET_RPC_URL', 'VINUCHAIN_TESTNET_RPC_URL', 'ONCHAIN_STRICT_TESTNET', 'ONCHAIN_RPC_MAX_RETRIES', 'NODE_OPTIONS']) delete env[name];
    const run = spawnSync(process.execPath, ['-r', path.join(root, 'preload.js'), path.join(root, 'scripts/capture-codehashes.js'), ...args], { env, encoding: 'utf8' });
    const pinsOf = address => {
      const { codeHash, implCodeHash } = JSON.parse(fs.readFileSync(file(address), 'utf8'));
      return { codeHash, implCodeHash };
    };
    return { status: run.status, output: run.stdout + run.stderr, main: pinsOf(MAIN), test: pinsOf(TEST) };
  }
  const LIMITED = [['HTTP 429', 429], ['JSON-RPC -32005', { error: { code: -32005, message: 'limit exceeded' } }]];
  const none = { codeHash: undefined, implCodeHash: undefined };
  const pinned = { codeHash: HASH, implCodeHash: undefined };

  it('exits 0 when every entry is captured', () => {
    const r = capture({});
    expect(r.status, r.output).to.equal(0);
    expect([r.main, r.test]).to.deep.equal([pinned, pinned]);
  });

  it('exits 1 when the testnet probe is still rate-limited after the retries', () => {
    for (const [what, reply] of LIMITED) {
      const r = capture({ '206 eth_chainId': [reply] }, { args: ['--force'], pins: { codeHash: STALE } });
      expect(r.status, `${what}: ${r.output}`).to.equal(1);
      expect(r.output, what).to.include('Chain 206 RPC still rate-limited after the retries');
      expect(r.test.codeHash, what).to.equal(STALE);
    }
  });

  it("exits 1 when an entry's code read is still rate-limited after the retries, on either chain", () => {
    for (const address of [MAIN, TEST]) {
      for (const [what, reply] of LIMITED) {
        const r = capture({ [`${address} eth_getCode`]: [reply] });
        expect(r.status, `${address} ${what}: ${r.output}`).to.equal(1);
        expect(r.output).to.include('Left UNPINNED').and.include(address);
        expect(address === MAIN ? r.main : r.test).to.deep.equal(none);
        expect(address === MAIN ? r.test : r.main, 'the other entry').to.deep.equal(pinned);
      }
    }
  });

  it('stops a chain at its first lasting RPC failure', () => {
    const LATER = `0x${'44'.repeat(20)}`;
    for (const [reply, status] of [[429, 1], ['drop', 0]]) {
      const r = capture({ [`${TEST} eth_getCode`]: [reply] }, { more: [[LATER, 206, {}]] });
      expect(r.status, r.output).to.equal(status);
      expect(r.output).to.match(new RegExp(`${LATER}.*\\[chain 206 skipped\\]`));
      expect(r.main).to.deep.equal(pinned);
    }
  });

  it('captures after one dropped connection', () => {
    const r = capture({ [`${TEST} eth_getCode`]: ['drop', 'ok'] });
    expect(r.status, r.output).to.equal(0);
    expect(r.test).to.deep.equal(pinned);
  });

  it('exits 1 when the testnet RPC refuses the probe or a code read with a JSON-RPC error', () => {
    const refusal = { error: { code: -32029, message: 'access denied' } };
    for (const key of ['206 eth_chainId', `${TEST} eth_getCode`]) {
      const r = capture({ [key]: [refusal] });
      expect(r.status, `${key}: ${r.output}`).to.equal(1);
      expect(r.output, key).to.include('JSON-RPC error -32029');
      expect(r.test, key).to.deep.equal(none);
    }
  });

  it('captures after one rate limit', () => {
    for (const [what, reply] of LIMITED) {
      const r = capture({ [`${TEST} eth_getCode`]: [reply, 'ok'] });
      expect(r.status, `${what}: ${r.output}`).to.equal(0);
      expect(r.test, what).to.deep.equal(pinned);
    }
  });

  it('exits 1 when a mainnet read fails, or an address has no code', () => {
    for (const reply of ['drop', { result: '0x' }]) {
      const r = capture({ [`${MAIN} eth_getCode`]: [reply] });
      expect(r.status, r.output).to.equal(1);
      expect(r.main).to.deep.equal(none);
    }
  });

  it('exits 1 when only half of an entry was updated, also on a testnet outage', () => {
    const slot = { result: `0x${IMPL.slice(2).padStart(64, '0')}` };
    for (const replies of [
      { [`${TEST} eth_getStorageAt`]: ['drop'] },
      { [`${TEST} eth_getStorageAt`]: [slot], [`${IMPL} eth_getCode`]: ['drop'] },
    ]) {
      const r = capture(replies, { args: ['--force'], pins: { codeHash: STALE, implCodeHash: STALE } });
      expect(r.status, r.output).to.equal(1);
      expect(r.test).to.deep.equal({ codeHash: HASH, implCodeHash: STALE });
    }
  });

  it('still exits 0 on a testnet outage that wrote nothing, and reports the entry; strict fails', () => {
    for (const replies of [{ '206 eth_chainId': ['drop'] }, { [`${TEST} eth_getCode`]: ['drop'] }]) {
      const r = capture(replies);
      expect(r.status, r.output).to.equal(0);
      expect(r.output).to.include('Left UNPINNED').and.include(TEST);
      expect([r.main, r.test]).to.deep.equal([pinned, none]);
      expect(capture(replies, { args: ['--strict-testnet'] }).status).to.equal(1);
    }
  });
});
