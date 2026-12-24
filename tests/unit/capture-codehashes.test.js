/**
 * scripts/capture-codehashes.js: which RPC failures skip a chain instead of failing the run.
 */

const { expect } = require('chai');
const { readImplAddr, rpcFailureTolerated } = require('../../scripts/capture-codehashes');
const { resolveCheckedRpc } = require('../../scripts/validators/onchain-validator');

describe('capture-codehashes RPC tolerance (Opus review of #131, R2 1)', () => {
  const ENV = 'VINUCHAIN_TESTNET_RPC_URL';
  let saved;
  beforeEach(() => { saved = process.env[ENV]; });
  afterEach(() => {
    if (saved === undefined) delete process.env[ENV];
    else process.env[ENV] = saved;
  });

  // Answers chain 207 for any URL without "ok206" in it, chain 206 otherwise; "down" refuses.
  const fetchImpl = async (url, init) => {
    if (/down/.test(url)) throw new Error('ECONNREFUSED');
    const { method } = JSON.parse(init.body);
    const result = method === 'eth_chainId' ? (/ok206/.test(url) ? '0xce' : '0xcf') : '0x1';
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

  it('fails the run on a misconfigured testnet list, even with a healthy fallback after the wrong-chain endpoint', async () => {
    const e = await failureFor('https://wrong.invalid,https://ok206.invalid');
    expect(e.chainMismatch).to.equal(true);
    expect(rpcFailureTolerated(206, e, false)).to.equal(false);
    expect(rpcFailureTolerated(206, await failureFor('https://wrong.invalid'), false)).to.equal(false);
  });

  it('skips testnet on an outage, unless strict', async () => {
    const e = await failureFor('https://down.invalid');
    expect(e.chainMismatch).to.not.equal(true);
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
