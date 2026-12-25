/**
 * scripts/capture-codehashes.js: which RPC failures skip a chain instead of failing the run.
 */

const { expect } = require('chai');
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
      return { ok: true, status: 200, text: async () => JSON.stringify({ error: { code: 1, message: `quota for ${to}, /v1/${key}` } }) };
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
