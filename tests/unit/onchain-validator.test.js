/**
 * Unit tests for the on-chain cross-check validator (addresses AUD-01).
 * Uses a mocked fetch so no network is required.
 */

const { expect } = require('chai');
const { keccak256 } = require('ethers');
const {
  runOnchainChecks,
  decodeAbiString,
  parseHexInt,
  SELECTOR_DECIMALS,
  SELECTOR_SYMBOL,
  SELECTOR_NAME,
  EIP1967_IMPL_SLOT,
  parseEip1967Slot,
} = require('../../scripts/validators/onchain-validator');
const { RPC_URLS_BY_CHAIN_ID } = require('../../scripts/utils/constants');

// keccak256 of a piece of deployed bytecode — the value a real codeHash pin holds.
function hashOf(code) {
  return keccak256(code);
}

// Encode a JS string as an ABI-encoded dynamic `string` return value.
function encodeAbiString(str) {
  const bytes = Buffer.from(str, 'utf8');
  const lenHex = bytes.length.toString(16).padStart(64, '0');
  const offset = '0'.repeat(62) + '20';
  let dataHex = bytes.toString('hex');
  while (dataHex.length % 64 !== 0) dataHex += '0';
  return '0x' + offset + lenHex + dataHex;
}

function uintHex(n) {
  return '0x' + n.toString(16).padStart(64, '0');
}

// Encode an address as a 32-byte storage slot value (low 20 bytes = address).
function encodeAddr(addr) {
  const hex = addr.startsWith('0x') ? addr.slice(2) : addr;
  return '0x' + hex.toLowerCase().padStart(64, '0');
}

/**
 * Build a fake fetch over a routing table.
 *
 * accounts: { [address]: { code, decimals?, symbol?, name?, implSlot? } }
 *   - code: hex bytecode returned by eth_getCode
 *   - decimals: integer returned by decimals()
 *   - symbol: string returned by symbol()
 *   - name: string returned by name()
 *   - implSlot: address string — value returned by eth_getStorageAt(EIP1967_IMPL_SLOT)
 *
 * failChainId: if true, throw ECONNREFUSED on every call.
 */
function makeFetch({ chainId = 207, accounts = {}, failChainId = false } = {}) {
  return async function fakeFetch(_url, init) {
    const req = JSON.parse(init.body);
    const ok = (result) => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result }),
    });
    if (failChainId) throw new Error('ECONNREFUSED');

    switch (req.method) {
      case 'eth_chainId':
        return ok(uintHex(chainId).replace(/^0x0+/, '0x'));
      case 'eth_blockNumber':
        return ok('0x100');

      case 'eth_getCode': {
        const addr = req.params[0].toLowerCase();
        // Look up case-insensitively
        const acct = Object.entries(accounts).find(([k]) => k.toLowerCase() === addr)?.[1];
        return ok(acct && acct.code ? acct.code : '0x');
      }

      case 'eth_getStorageAt': {
        const addr = req.params[0].toLowerCase();
        const slot = req.params[1];
        const acct = Object.entries(accounts).find(([k]) => k.toLowerCase() === addr)?.[1];
        // Only handle the EIP-1967 impl slot
        if (slot === EIP1967_IMPL_SLOT && acct && acct.implSlot) {
          return ok(encodeAddr(acct.implSlot));
        }
        // Slot not set — return zero
        return ok('0x' + '0'.repeat(64));
      }

      case 'eth_call': {
        const to = req.params[0].to.toLowerCase();
        const data = req.params[0].data;
        const acct = Object.entries(accounts).find(([k]) => k.toLowerCase() === to)?.[1] || {};
        if (data === SELECTOR_DECIMALS) {
          if (acct.decimals === undefined) throw new Error('execution reverted');
          return ok(uintHex(acct.decimals));
        }
        if (data === SELECTOR_SYMBOL) {
          if (acct.symbol === undefined) throw new Error('execution reverted');
          return ok(encodeAbiString(acct.symbol));
        }
        if (data === SELECTOR_NAME) {
          if (acct.name === undefined) throw new Error('execution reverted');
          return ok(encodeAbiString(acct.name));
        }
        throw new Error('unexpected call');
      }

      default:
        throw new Error(`unexpected method ${req.method}`);
    }
  };
}

const silentLog = { error() {}, warn() {}, info() {}, success() {}, log() {} };

// ---------------------------------------------------------------------------
describe('on-chain validator', () => {
  it('uses the supported mainnet RPC endpoint by default', () => {
    expect(RPC_URLS_BY_CHAIN_ID[207]).to.equal('https://rpc.vinuchain.org');
  });

  describe('decodeAbiString', () => {
    it('decodes a dynamic string', () => {
      expect(decodeAbiString(encodeAbiString('USDT'))).to.equal('USDT');
    });
    it('returns null for empty', () => {
      expect(decodeAbiString('0x')).to.equal(null);
    });
  });

  describe('parseHexInt', () => {
    it('parses hex quantities', () => {
      expect(parseHexInt('0x12')).to.equal(18);
    });
    it('throws on non-hex', () => {
      expect(() => parseHexInt('18')).to.throw();
    });
    it('parses a zero-padded ABI word and the largest exact number', () => {
      expect(parseHexInt('0x' + '12'.padStart(64, '0'))).to.equal(18);
      expect(parseHexInt('0x1fffffffffffff')).to.equal(Number.MAX_SAFE_INTEGER);
    });
    it('throws on an empty, malformed or inexact reply instead of returning NaN or part of it', () => {
      for (const bad of ['0x', '0xzz', '0x1z', '0x1\n', ' 0x1', '0x20000000000000', '0x' + 'f'.repeat(64), '0x' + 'f'.repeat(300), 1, null, undefined]) {
        expect(() => parseHexInt(bad), String(bad)).to.throw('expected hex quantity');
      }
    });
  });

  // -------------------------------------------------------------------------
  describe('token checks', () => {
    const token = {
      symbol: 'USDT',
      name: 'USDT@VinuChain',
      address: '0xC0264277fcCa5FCfabd41a8bC01c1FcAF8383E41',
      decimals: 6,
      chainId: 207,
    };

    // Pinned token: codeHash = keccak256('0x6080')
    const pinnedToken = { ...token, codeHash: hashOf('0x6080') };

    it('passes (with not-pinned warning) when code, decimals, and symbol all match', async () => {
      const fetchImpl = makeFetch({
        chainId: 207,
        accounts: { [token.address]: { code: '0x6080', decimals: 6, symbol: 'USDT' } },
      });
      const r = await runOnchainChecks({ tokens: [token], fetchImpl, log: silentLog });
      expect(r.errors).to.equal(0);
      // One warning: "no codeHash pin"
      expect(r.warnings).to.equal(1);
    });

    it('passes with ZERO warnings when codeHash matches and symbol matches', async () => {
      const fetchImpl = makeFetch({
        chainId: 207,
        accounts: { [pinnedToken.address]: { code: '0x6080', decimals: 6, symbol: 'USDT' } },
      });
      const r = await runOnchainChecks({ tokens: [pinnedToken], fetchImpl, log: silentLog });
      expect(r.errors).to.equal(0);
      expect(r.warnings).to.equal(0);
    });

    it('errors when address has no code (EOA / wrong address)', async () => {
      const fetchImpl = makeFetch({ chainId: 207, accounts: {} });
      const r = await runOnchainChecks({ tokens: [token], fetchImpl, log: silentLog });
      expect(r.errors).to.equal(1);
    });

    it('errors when on-chain decimals mismatch declared', async () => {
      const fetchImpl = makeFetch({
        chainId: 207,
        accounts: { [token.address]: { code: '0x6080', decimals: 18, symbol: 'USDT' } },
      });
      const r = await runOnchainChecks({ tokens: [token], fetchImpl, log: silentLog });
      expect(r.errors).to.equal(1);
    });

    it('hard-errors when a cleanly-decoded on-chain symbol differs (phishing substitution)', async () => {
      const fetchImpl = makeFetch({
        chainId: 207,
        accounts: { [token.address]: { code: '0x6080', decimals: 6, symbol: 'USDC' } },
      });
      const r = await runOnchainChecks({ tokens: [token], fetchImpl, log: silentLog });
      expect(r.errors).to.equal(1);
    });

    it('HARD-ERRORS when on-chain codeHash mismatches the pin (wrong contract type)', async () => {
      const fetchImpl = makeFetch({
        chainId: 207,
        accounts: { [pinnedToken.address]: { code: '0xdeadbeef', decimals: 6, symbol: 'USDT' } },
      });
      const r = await runOnchainChecks({ tokens: [pinnedToken], fetchImpl, log: silentLog });
      expect(r.errors).to.be.greaterThan(0);
    });

    it('HARD-ERRORS when symbol() reverts AND no name() — no per-instance identity', async () => {
      // Neither symbol nor name available — cannot distinguish instances
      const fetchImpl = makeFetch({
        chainId: 207,
        accounts: { [token.address]: { code: '0x6080', decimals: 6 } }, // no symbol, no name
      });
      const r = await runOnchainChecks({ tokens: [token], fetchImpl, log: silentLog });
      expect(r.errors).to.equal(1);
    });

    it('HARD-ERRORS when symbol() reverts AND no name() EVEN WITH a matching codeHash', async () => {
      // codeHash pins type, not instance — identical-bytecode tokens exist in the registry
      // (BTC/USDT/ETH share one codeHash). So codeHash alone is not sufficient.
      const fetchImpl = makeFetch({
        chainId: 207,
        accounts: { [pinnedToken.address]: { code: '0x6080', decimals: 6 } }, // no symbol, no name
      });
      const r = await runOnchainChecks({ tokens: [pinnedToken], fetchImpl, log: silentLog });
      expect(r.errors).to.equal(1); // fail-closed: codeHash alone cannot distinguish instances
    });

    it('PASSES when symbol() reverts but name() matches (fallback instance signal)', async () => {
      const fetchImpl = makeFetch({
        chainId: 207,
        accounts: {
          [token.address]: { code: '0x6080', decimals: 6, name: 'USDT@VinuChain' }, // no symbol
        },
      });
      const r = await runOnchainChecks({ tokens: [token], fetchImpl, log: silentLog });
      expect(r.errors).to.equal(0);
    });

    it('PASSES with codeHash + matching name() when symbol() reverts', async () => {
      const fetchImpl = makeFetch({
        chainId: 207,
        accounts: {
          [pinnedToken.address]: { code: '0x6080', decimals: 6, name: 'USDT@VinuChain' },
        },
      });
      const r = await runOnchainChecks({ tokens: [pinnedToken], fetchImpl, log: silentLog });
      expect(r.errors).to.equal(0);
    });

    it('hard-errors when name() mismatches and symbol() reverted', async () => {
      const fetchImpl = makeFetch({
        chainId: 207,
        accounts: {
          [token.address]: { code: '0x6080', decimals: 6, name: 'Wrong@VinuChain' },
        },
      });
      const r = await runOnchainChecks({ tokens: [token], fetchImpl, log: silentLog });
      expect(r.errors).to.equal(1);
    });

    it('demonstrates two tokens with SAME codeHash are distinguished by symbol()', async () => {
      // BTC and USDT share identical bytecode in the real registry — they must
      // be distinguished by symbol(), not by codeHash. This test simulates that.
      const sharedCode = '0x6080';
      const sharedHash = hashOf(sharedCode);
      const btc = {
        symbol: 'BTC', name: 'BTC@VinuChain',
        address: '0x1111111111111111111111111111111111111111',
        decimals: 8, chainId: 207, codeHash: sharedHash,
      };
      const usdt = {
        symbol: 'USDT', name: 'USDT@VinuChain',
        address: '0x2222222222222222222222222222222222222222',
        decimals: 6, chainId: 207, codeHash: sharedHash,
      };
      const fetchImpl = makeFetch({
        chainId: 207,
        accounts: {
          [btc.address]:  { code: sharedCode, decimals: 8, symbol: 'BTC' },
          [usdt.address]: { code: sharedCode, decimals: 6, symbol: 'USDT' },
        },
      });
      const r = await runOnchainChecks({ tokens: [btc, usdt], fetchImpl, log: silentLog });
      expect(r.errors).to.equal(0);
    });

    it('catches substituted token: same codeHash but wrong symbol reveals the swap', async () => {
      const sharedCode = '0x6080';
      const sharedHash = hashOf(sharedCode);
      const btc = {
        symbol: 'BTC', name: 'BTC@VinuChain',
        address: '0x1111111111111111111111111111111111111111',
        decimals: 8, chainId: 207, codeHash: sharedHash,
      };
      // Attacker swapped BTC address with another factory token — same bytecode, wrong symbol
      const fetchImpl = makeFetch({
        chainId: 207,
        accounts: {
          [btc.address]: { code: sharedCode, decimals: 6, symbol: 'USDT' }, // wrong!
        },
      });
      const r = await runOnchainChecks({ tokens: [btc], fetchImpl, log: silentLog });
      expect(r.errors).to.be.greaterThan(0);
    });

    describe('EIP-1967 proxy implCodeHash checks for tokens', () => {
      const TOKEN_ADDR = '0xC0264277fcCa5FCfabd41a8bC01c1FcAF8383E41';
      const IMPL_ADDR  = '0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

      const baseToken = {
        symbol: 'USDT', name: 'USDT@VinuChain',
        address: TOKEN_ADDR, decimals: 6, chainId: 207,
        codeHash: hashOf('0x6001'),
        implCodeHash: hashOf('0x6002'),
      };

      it('PASSES when proxy token codeHash and implCodeHash both match', async () => {
        const fetchImpl = makeFetch({
          chainId: 207,
          accounts: {
            [TOKEN_ADDR]: { code: '0x6001', decimals: 6, symbol: 'USDT', implSlot: IMPL_ADDR },
            [IMPL_ADDR]:  { code: '0x6002' },
          },
        });
        const r = await runOnchainChecks({ tokens: [baseToken], fetchImpl, log: silentLog });
        expect(r.errors).to.equal(0);
        expect(r.warnings).to.equal(0);
      });

      it('HARD-ERRORS when proxy token detected on-chain but implCodeHash is NOT in JSON', async () => {
        // Deleting implCodeHash from a token JSON cannot bypass the check —
        // the chain itself reports a nonzero impl slot.
        const unpinned = { ...baseToken, implCodeHash: undefined };
        const fetchImpl = makeFetch({
          chainId: 207,
          accounts: {
            [TOKEN_ADDR]: { code: '0x6001', decimals: 6, symbol: 'USDT', implSlot: IMPL_ADDR },
            [IMPL_ADDR]:  { code: '0x6002' },
          },
        });
        const r = await runOnchainChecks({ tokens: [unpinned], fetchImpl, log: silentLog });
        expect(r.errors).to.equal(1);
      });

      it('PASSES when non-proxy token has slot zero and no implCodeHash', async () => {
        // Standard ERC-20 (no proxy): slot is zero, no implCodeHash required.
        const plain = { ...baseToken, implCodeHash: undefined };
        const fetchImpl = makeFetch({
          chainId: 207,
          accounts: {
            [TOKEN_ADDR]: { code: '0x6001', decimals: 6, symbol: 'USDT' }, // no implSlot
          },
        });
        const r = await runOnchainChecks({ tokens: [plain], fetchImpl, log: silentLog });
        expect(r.errors).to.equal(0);
        expect(r.warnings).to.equal(0);
      });

      it('HARD-ERRORS when token declares implCodeHash but EIP-1967 slot is zero (stale/substituted)', async () => {
        // Token JSON has implCodeHash but the chain reports slot=0 — either the
        // implementation was cleared or the address was substituted.
        const fetchImpl = makeFetch({
          chainId: 207,
          accounts: {
            [TOKEN_ADDR]: { code: '0x6001', decimals: 6, symbol: 'USDT' }, // no implSlot
          },
        });
        const r = await runOnchainChecks({ tokens: [baseToken], fetchImpl, log: silentLog });
        expect(r.errors).to.equal(1);
      });
    });
  });

  // -------------------------------------------------------------------------
  describe('contract checks', () => {
    const entry = {
      projectSlug: 'vinuswap',
      contract: {
        name: 'SwapRouter',
        address: '0x48f450475a8b501A7480C1Fd02935a7327F713Ad',
        type: 'periphery',
        chainId: 207,
      },
    };

    it('passes when contract code exists, but WARNS it is not pinned', async () => {
      const fetchImpl = makeFetch({
        chainId: 207,
        accounts: { [entry.contract.address]: { code: '0x6080' } },
      });
      const r = await runOnchainChecks({ contracts: [entry], fetchImpl, log: silentLog });
      expect(r.errors).to.equal(0);
      expect(r.warnings).to.equal(1);
    });

    it('passes with ZERO warnings when a matching codeHash pins the contract', async () => {
      const pinned = { ...entry, contract: { ...entry.contract, codeHash: hashOf('0x6080') } };
      const fetchImpl = makeFetch({
        chainId: 207,
        accounts: { [pinned.contract.address]: { code: '0x6080' } },
      });
      const r = await runOnchainChecks({ contracts: [pinned], fetchImpl, log: silentLog });
      expect(r.errors).to.equal(0);
      expect(r.warnings).to.equal(0);
    });

    it('HARD-ERRORS when a pinned contract serves different bytecode (wrong type)', async () => {
      const pinned = { ...entry, contract: { ...entry.contract, codeHash: hashOf('0x6080') } };
      const fetchImpl = makeFetch({
        chainId: 207,
        accounts: { [pinned.contract.address]: { code: '0xdeadbeef' } },
      });
      const r = await runOnchainChecks({ contracts: [pinned], fetchImpl, log: silentLog });
      expect(r.errors).to.equal(1);
    });

    it('errors when contract has no code', async () => {
      const fetchImpl = makeFetch({ chainId: 207, accounts: {} });
      const r = await runOnchainChecks({ contracts: [entry], fetchImpl, log: silentLog });
      expect(r.errors).to.equal(1);
    });

    describe('EIP-1967 proxy implCodeHash checks', () => {
      const IMPL_ADDR = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
      const PROXY_ADDR = '0x48f450475a8b501A7480C1Fd02935a7327F713Ad';

      // Fully-pinned proxy entry (codeHash + implCodeHash both set).
      const proxyEntry = {
        projectSlug: 'vinuchain',
        contract: {
          name: 'OptimizedTransparentUpgradeableProxy',
          address: PROXY_ADDR,
          type: 'staking',
          chainId: 207,
          codeHash: hashOf('0x6001'),
          implCodeHash: hashOf('0x6002'),
        },
      };

      it('PASSES when proxy codeHash and implCodeHash both match', async () => {
        const fetchImpl = makeFetch({
          chainId: 207,
          accounts: {
            [PROXY_ADDR]: { code: '0x6001', implSlot: IMPL_ADDR },
            [IMPL_ADDR]:  { code: '0x6002' },
          },
        });
        const r = await runOnchainChecks({ contracts: [proxyEntry], fetchImpl, log: silentLog });
        expect(r.errors).to.equal(0);
        expect(r.warnings).to.equal(0);
      });

      it('HARD-ERRORS when impl bytecode mismatches the pin (implementation replaced)', async () => {
        const fetchImpl = makeFetch({
          chainId: 207,
          accounts: {
            [PROXY_ADDR]: { code: '0x6001', implSlot: IMPL_ADDR },
            [IMPL_ADDR]:  { code: '0xdeadbeef' }, // valid hex, different bytecode → real keccak mismatch
          },
        });
        const r = await runOnchainChecks({ contracts: [proxyEntry], fetchImpl, log: silentLog });
        expect(r.errors).to.equal(1);
      });

      it('HARD-ERRORS when proxy detected on-chain but implCodeHash is NOT in the JSON', async () => {
        // Deleting implCodeHash from the JSON cannot bypass the check — the chain
        // itself reports a nonzero impl slot, so the validator hard-errors regardless.
        const unpinned = {
          ...proxyEntry,
          contract: { ...proxyEntry.contract, implCodeHash: undefined },
        };
        const fetchImpl = makeFetch({
          chainId: 207,
          accounts: {
            [PROXY_ADDR]: { code: '0x6001', implSlot: IMPL_ADDR },
            [IMPL_ADDR]:  { code: '0x6002' },
          },
        });
        const r = await runOnchainChecks({ contracts: [unpinned], fetchImpl, log: silentLog });
        expect(r.errors).to.equal(1);
      });

      it('HARD-ERRORS when impl slot is nonzero but implCodeHash absent (no codeHash either)', async () => {
        // Same bypass-attempt with no codeHash either — still a hard error.
        const bare = {
          projectSlug: 'test',
          contract: { name: 'BareProxy', address: PROXY_ADDR, type: 'other', chainId: 207 },
        };
        const fetchImpl = makeFetch({
          chainId: 207,
          accounts: {
            [PROXY_ADDR]: { code: '0x6001', implSlot: IMPL_ADDR },
            [IMPL_ADDR]:  { code: '0x6002' },
          },
        });
        const r = await runOnchainChecks({ contracts: [bare], fetchImpl, log: silentLog });
        expect(r.errors).to.equal(1);
      });

      it('HARD-ERRORS when EIP-1967 slot is zero but entry declares implCodeHash (stale/substituted)', async () => {
        // The entry pins an implCodeHash but the chain reports slot=0 — either the
        // implementation was cleared (deactivated proxy) or the address was substituted
        // with a non-proxy contract. Both are hard errors.
        const fetchImpl = makeFetch({
          chainId: 207,
          accounts: {
            [PROXY_ADDR]: { code: '0x6001' }, // no implSlot → slot returns zero
          },
        });
        const r = await runOnchainChecks({ contracts: [proxyEntry], fetchImpl, log: silentLog });
        expect(r.errors).to.equal(1);
      });

      it('HARD-ERRORS when impl address has no code', async () => {
        const fetchImpl = makeFetch({
          chainId: 207,
          accounts: {
            [PROXY_ADDR]: { code: '0x6001', implSlot: IMPL_ADDR },
            // IMPL_ADDR absent → eth_getCode returns '0x'
          },
        });
        const r = await runOnchainChecks({ contracts: [proxyEntry], fetchImpl, log: silentLog });
        expect(r.errors).to.equal(1);
      });

      it('non-proxy contract (impl slot zero) passes without implCodeHash', async () => {
        // A plain non-proxy entry with codeHash but no implCodeHash. The impl
        // slot is zero → no proxy requirement → no error or warning from impl.
        const plain = {
          ...proxyEntry,
          contract: {
            ...proxyEntry.contract,
            implCodeHash: undefined,
            // implSlot NOT set in accounts → slot returns zero
          },
        };
        const fetchImpl = makeFetch({
          chainId: 207,
          accounts: {
            [PROXY_ADDR]: { code: '0x6001' }, // no implSlot → not a proxy
          },
        });
        const r = await runOnchainChecks({ contracts: [plain], fetchImpl, log: silentLog });
        expect(r.errors).to.equal(0);
        expect(r.warnings).to.equal(0);
      });
    });
  });

  // -------------------------------------------------------------------------
  describe('chain-ID guard', () => {
    it('errors on mainnet (207) when the RPC reports the wrong chain', async () => {
      const token = {
        symbol: 'X', name: 'X', address: '0x1111111111111111111111111111111111111111',
        decimals: 18, chainId: 207,
      };
      const fetchImpl = makeFetch({ chainId: 1 });
      const r = await runOnchainChecks({ tokens: [token], fetchImpl, log: silentLog });
      expect(r.errors).to.be.greaterThan(0);
    });
  });

  // -------------------------------------------------------------------------
  describe('testnet outage tolerance', () => {
    // These tests set strictness themselves; a shell's ONCHAIN_STRICT_TESTNET or RPC overrides
    // must not change them (Opus review of #131, R3 3).
    const ENV = ['VINUCHAIN_MAINNET_RPC_URL', 'VINUCHAIN_TESTNET_RPC_URL', 'ONCHAIN_STRICT_TESTNET'];
    let savedEnv;
    beforeEach(() => {
      savedEnv = Object.fromEntries(ENV.map(k => [k, process.env[k]]));
      ENV.forEach(k => delete process.env[k]);
    });
    afterEach(() => {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
    const testnetToken = {
      symbol: 'T', name: 'T', address: '0x2222222222222222222222222222222222222222',
      decimals: 18, chainId: 206,
    };

    it('skips testnet (206) with a warning when the RPC is down', async () => {
      const fetchImpl = makeFetch({ failChainId: true });
      const r = await runOnchainChecks({ tokens: [testnetToken], fetchImpl, log: silentLog });
      expect(r.errors).to.equal(0);
      expect(r.warnings).to.equal(1);
      expect(r.skippedChains).to.deep.equal([206]);
    });

    it('HARD-ERRORS (not skip) when the testnet RPC answers for the WRONG chain', async () => {
      // A reachable TESTNET_RPC_URL that returns chainId 207 for a 206 entry is
      // a misconfiguration, not an outage — it must fail, not be tolerated,
      // otherwise every 206 check is silently skipped and CI passes.
      const fetchImpl = makeFetch({ chainId: 207 }); // reachable, but wrong chain
      const r = await runOnchainChecks({ tokens: [testnetToken], fetchImpl, log: silentLog });
      expect(r.errors).to.equal(1);
      expect(r.skippedChains).to.deep.equal([]);
    });

    it('HARD-ERRORS (not skip) when the testnet RPC answers with a malformed or oversized value', async () => {
      const healthy = makeFetch({ chainId: 206 });
      for (const [method, reply] of [['eth_chainId', '0x'], ['eth_chainId', '0x20000000000000'], ['eth_chainId', null], ['eth_blockNumber', '0x']]) {
        const fetchImpl = async (url, init) => (JSON.parse(init.body).method === method
          ? { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result: reply }) }
          : healthy(url, init));
        const r = await runOnchainChecks({ tokens: [testnetToken], fetchImpl, log: silentLog });
        expect(r.errors, `${method} ${reply}`).to.equal(1);
        expect(r.skippedChains, `${method} ${reply}`).to.deep.equal([]);
      }
      // The whole body is `null`: valid JSON with no result.
      const r = await runOnchainChecks({ tokens: [testnetToken], fetchImpl: async () => ({ ok: true, status: 200, text: async () => 'null' }), log: silentLog });
      expect(r.errors, 'null body').to.equal(1);
      expect(r.skippedChains, 'null body').to.deep.equal([]);
    });

    it('fails testnet outage when ONCHAIN_STRICT_TESTNET is forced', async () => {
      const fetchImpl = makeFetch({ failChainId: true });
      const r = await runOnchainChecks({
        tokens: [testnetToken], fetchImpl, log: silentLog, strictTestnet: true,
      });
      expect(r.errors).to.equal(1);
      expect(r.skippedChains).to.deep.equal([]);
    });

    // A reply that is not a 200. Retry-After 0 keeps the retries instant.
    const refuse = (status, statusText) => ({
      ok: false, status, statusText, text: async () => '',
      headers: { get: k => (k.toLowerCase() === 'retry-after' ? '0' : null) },
    });
    const capture = () => {
      const lines = [];
      const write = line => lines.push(String(line));
      return { lines, log: { error: write, warn: write, info: write, success: write, log: write } };
    };
    // Runs `body` with console.warn (stderr) captured, and returns its RETRY lines.
    const retryLines = async (body) => {
      const lines = [];
      const saved = console.warn;
      console.warn = line => lines.push(String(line));
      try { await body(); } finally { console.warn = saved; }
      return lines.filter(l => l.startsWith('RETRY '));
    };

    it('fails (does not skip) testnet when the probe still gets HTTP 429 after the retries (issue #167)', async () => {
      const healthy = makeFetch({ chainId: 206 });
      for (const method of ['eth_chainId', 'eth_blockNumber']) {
        let calls = 0;
        const fetchImpl = async (url, init) => {
          if (JSON.parse(init.body).method !== method) return healthy(url, init);
          calls++;
          return refuse(429, 'Too Many Requests');
        };
        const { lines, log } = capture();
        let r;
        const retries = await retryLines(async () => { r = await runOnchainChecks({ tokens: [testnetToken], fetchImpl, log }); });
        expect(r, method).to.deep.equal({ errors: 1, warnings: 0, skippedChains: [] });
        expect(calls, method).to.equal(4);
        expect(retries, method).to.have.length(3);
        expect(lines.join('\n'), method).to.include('Chain 206 RPC still rate-limited after the retries');
      }
    });

    it('still skips testnet with a warning on a timeout, and on a 503 that outlasts the retries', async () => {
      const timesOut = (url, init) => new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      });
      for (const [what, fetchImpl] of [['timeout', timesOut], ['503', async () => refuse(503, 'Service Unavailable')]]) {
        let r;
        await retryLines(async () => { r = await runOnchainChecks({ tokens: [testnetToken], fetchImpl, log: silentLog, timeoutMs: 20 }); });
        expect(r, what).to.deep.equal({ errors: 0, warnings: 1, skippedChains: [206] });
      }
    });

    it('passes after one HTTP 429, and logs the retry without the RPC URL path', async () => {
      const key = 'k'.repeat(20);
      process.env.VINUCHAIN_TESTNET_RPC_URL = `https://rpc.invalid/v1/${key}`; // restored by afterEach
      const token = { ...testnetToken, codeHash: hashOf('0x6001') };
      const healthy = makeFetch({ chainId: 206, accounts: { [token.address]: { code: '0x6001', decimals: 18, symbol: 'T' } } });
      let calls = 0;
      const fetchImpl = async (url, init) => (++calls === 1 ? refuse(429, 'Too Many Requests') : healthy(url, init));
      let r;
      const retries = await retryLines(async () => { r = await runOnchainChecks({ tokens: [token], fetchImpl, log: silentLog }); });
      expect(r).to.deep.equal({ errors: 0, warnings: 0, skippedChains: [] });
      expect(retries).to.deep.equal(['RETRY 1/3 eth_chainId at https://rpc.invalid: HTTP 429, waiting 0 ms']);
    });

    it('fails when symbol() is still rate-limited after the retries, even if name() answers', async () => {
      const token = { ...testnetToken, codeHash: hashOf('0x6001') };
      const healthy = makeFetch({ chainId: 206, accounts: { [token.address]: { code: '0x6001', decimals: 18, symbol: 'T', name: 'T' } } });
      const fetchImpl = async (url, init) => {
        const { method, params } = JSON.parse(init.body);
        if (method === 'eth_call' && params[0].data === SELECTOR_SYMBOL) return refuse(429, 'Too Many Requests');
        return healthy(url, init);
      };
      let r;
      await retryLines(async () => { r = await runOnchainChecks({ tokens: [token], fetchImpl, log: silentLog }); });
      expect(r).to.deep.equal({ errors: 1, warnings: 0, skippedChains: [] });
    });

    // A node can also report its rate limit in a JSON-RPC error, on an HTTP 200.
    const rpcError = (code, message) => ({
      ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code, message } }),
      headers: { get: k => (k.toLowerCase() === 'retry-after' ? '0' : null) },
    });

    it('fails (does not skip) testnet when the probe still gets a JSON-RPC rate limit after the retries', async () => {
      const healthy = makeFetch({ chainId: 206 });
      for (const code of [-32005, 429]) {
        for (const method of ['eth_chainId', 'eth_blockNumber']) {
          const fetchImpl = async (url, init) => (JSON.parse(init.body).method === method ? rpcError(code, 'limit exceeded') : healthy(url, init));
          const { lines, log } = capture();
          let r;
          const retries = await retryLines(async () => { r = await runOnchainChecks({ tokens: [testnetToken], fetchImpl, log }); });
          const what = `${method} ${code}`;
          expect(r, what).to.deep.equal({ errors: 1, warnings: 0, skippedChains: [] });
          expect(retries, what).to.have.length(3);
          expect(retries[0], what).to.equal(`RETRY 1/3 ${method} at https://testnet-rpc.vinuchain.org: JSON-RPC error ${code}, waiting 0 ms`);
          expect(lines.join('\n'), what).to.include('Chain 206 RPC still rate-limited after the retries');
        }
      }
    });

    it('fails on either chain when any read of a token still gets a JSON-RPC rate limit after the retries', async () => {
      for (const chainId of [206, 207]) {
        const token = { ...testnetToken, chainId, codeHash: hashOf('0x6001') };
        const healthy = makeFetch({ chainId, accounts: { [token.address]: { code: '0x6001', decimals: 18, symbol: 'T', name: 'T' } } });
        // name() is only read when symbol() gives nothing, so there symbol() reverts.
        for (const [what, isLimited, symbolReverts] of [
          ['code', method => method === 'eth_getCode'],
          ['symbol()', (method, params) => method === 'eth_call' && params[0].data === SELECTOR_SYMBOL],
          ['name()', (method, params) => method === 'eth_call' && params[0].data === SELECTOR_NAME, true],
        ]) {
          const fetchImpl = async (url, init) => {
            const { method, params } = JSON.parse(init.body);
            if (isLimited(method, params)) return rpcError(-32005, 'limit exceeded');
            if (symbolReverts && method === 'eth_call' && params[0].data === SELECTOR_SYMBOL) return rpcError(3, 'execution reverted');
            return healthy(url, init);
          };
          let r;
          await retryLines(async () => { r = await runOnchainChecks({ tokens: [token], fetchImpl, log: silentLog }); });
          expect(r.errors, `chain ${chainId} ${what}`).to.equal(1);
        }
      }
    });

    it('retries a rate limit under another JSON-RPC code when the whole message says so, then fails', async () => {
      const healthy = makeFetch({ chainId: 206 });
      const fetchImpl = async (url, init) => (JSON.parse(init.body).method === 'eth_chainId' ? rpcError(-32000, 'Too Many Requests') : healthy(url, init));
      let r;
      const retries = await retryLines(async () => { r = await runOnchainChecks({ tokens: [testnetToken], fetchImpl, log: silentLog }); });
      expect(r).to.deep.equal({ errors: 1, warnings: 0, skippedChains: [] });
      expect(retries).to.have.length(3);
    });

    it('fails when an RPC answers the probe, or symbol() on either chain, with any JSON-RPC error that is not a failed execution', async () => {
      for (const [code, message] of [[-32029, 'rate limit exceeded: 100 requests per second, slow down'], [-32603, 'Internal error']]) {
        for (const chainId of [206, 207]) {
          const token = { ...testnetToken, chainId, codeHash: hashOf('0x6001') };
          const healthy = makeFetch({ chainId, accounts: { [token.address]: { code: '0x6001', decimals: 18, symbol: 'T', name: 'T' } } });
          for (const [what, isRefused] of [
            ['probe', method => method === 'eth_chainId'],
            ['symbol()', (method, params) => method === 'eth_call' && params[0].data === SELECTOR_SYMBOL],
          ]) {
            const fetchImpl = async (url, init) => {
              const { method, params } = JSON.parse(init.body);
              return isRefused(method, params) ? rpcError(code, message) : healthy(url, init);
            };
            let r;
            const retries = await retryLines(async () => { r = await runOnchainChecks({ tokens: [token], fetchImpl, log: silentLog }); });
            expect(r, `chain ${chainId} ${what} ${code}`).to.deep.equal({ errors: 1, warnings: 0, skippedChains: [] });
            expect(retries, `chain ${chainId} ${what} ${code}`).to.deep.equal([]);
          }
        }
      }
    });

    it('does not take a revert for a rate limit, whatever its reason says', async () => {
      const token = { ...testnetToken, codeHash: hashOf('0x6001') };
      const healthy = makeFetch({ chainId: 206, accounts: { [token.address]: { code: '0x6001', decimals: 18, symbol: 'T', name: 'T' } } });
      for (const code of [3, -32000, -32015]) {
        const fetchImpl = async (url, init) => {
          const { method, params } = JSON.parse(init.body);
          if (method === 'eth_call' && params[0].data === SELECTOR_SYMBOL) return rpcError(code, 'execution reverted: rate limit exceeded, too many requests (429)');
          return healthy(url, init);
        };
        let r;
        const retries = await retryLines(async () => { r = await runOnchainChecks({ tokens: [token], fetchImpl, log: silentLog }); });
        // name() identifies the token, so the symbol() revert is only a warning.
        expect(r, `code ${code}`).to.deep.equal({ errors: 0, warnings: 1, skippedChains: [] });
        expect(retries, `code ${code}`).to.deep.equal([]);
      }
    });

    it('passes after one JSON-RPC rate limit', async () => {
      const token = { ...testnetToken, codeHash: hashOf('0x6001') };
      const healthy = makeFetch({ chainId: 206, accounts: { [token.address]: { code: '0x6001', decimals: 18, symbol: 'T' } } });
      let calls = 0;
      const fetchImpl = async (url, init) => (++calls === 1 ? rpcError(-32005, 'limit exceeded') : healthy(url, init));
      let r;
      const retries = await retryLines(async () => { r = await runOnchainChecks({ tokens: [token], fetchImpl, log: silentLog }); });
      expect(r).to.deep.equal({ errors: 0, warnings: 0, skippedChains: [] });
      expect(retries).to.have.length(1);
    });

    it('uses a healthy fallback after a rate-limited endpoint, and fails when the other endpoints are down', async () => {
      const healthy = makeFetch({ chainId: 206, accounts: { [testnetToken.address]: { code: '0x6001', decimals: 18, symbol: 'T' } } });
      const fetchImpl = async (url, init) => {
        if (url.includes('limited')) return refuse(429, 'Too Many Requests');
        if (url.includes('down')) throw new Error('ECONNREFUSED');
        return healthy(url, init);
      };
      const token = { ...testnetToken, codeHash: hashOf('0x6001') };
      for (const [list, expected] of [
        ['https://limited.invalid,https://ok.invalid', { errors: 0, warnings: 0, skippedChains: [] }],
        ['https://limited.invalid,https://down.invalid', { errors: 1, warnings: 0, skippedChains: [] }],
        ['https://down.invalid,https://limited.invalid', { errors: 1, warnings: 0, skippedChains: [] }],
      ]) {
        process.env.VINUCHAIN_TESTNET_RPC_URL = list; // restored by afterEach
        let r;
        await retryLines(async () => { r = await runOnchainChecks({ tokens: [token], fetchImpl, log: silentLog }); });
        expect(r, list).to.deep.equal(expected);
      }
    });

    it('does NOT tolerate a mainnet (207) outage', async () => {
      const mainnetToken = { ...testnetToken, chainId: 207 };
      const fetchImpl = makeFetch({ failChainId: true });
      const r = await runOnchainChecks({ tokens: [mainnetToken], fetchImpl, log: silentLog });
      expect(r.errors).to.equal(1);
    });
  });

  // -------------------------------------------------------------------------
  describe('transient HTTP retry/backoff', () => {
    const addr = '0x3333333333333333333333333333333333333333';
    const contract = { name: 'Proxy', address: addr, chainId: 207, codeHash: hashOf('0x6001') };

    it('retries HTTP 429 on eth_getStorageAt and succeeds', async () => {
      const base = makeFetch({ chainId: 207, accounts: { [addr]: { code: '0x6001' } } });
      let storageCalls = 0;
      const fetchImpl = async (url, init) => {
        const req = JSON.parse(init.body);
        if (req.method === 'eth_getStorageAt' && ++storageCalls <= 2) {
          return {
            ok: false,
            status: 429,
            statusText: 'Too Many Requests',
            headers: { get: (k) => (k.toLowerCase() === 'retry-after' ? '0' : null) },
            text: async () => 'rate limited',
          };
        }
        return base(url, init);
      };
      const r = await runOnchainChecks({
        contracts: [{ projectSlug: 'demo', contract }],
        fetchImpl,
        log: silentLog,
      });
      expect(r.errors).to.equal(0);
      expect(storageCalls).to.equal(3);
    });

    it('fails cleanly after exhausting retries on persistent HTTP 429', async () => {
      const base = makeFetch({ chainId: 207, accounts: { [addr]: { code: '0x6001' } } });
      let storageCalls = 0;
      const fetchImpl = async (url, init) => {
        const req = JSON.parse(init.body);
        if (req.method === 'eth_getStorageAt') {
          storageCalls++;
          return {
            ok: false,
            status: 429,
            statusText: 'Too Many Requests',
            headers: { get: (k) => (k.toLowerCase() === 'retry-after' ? '0' : null) },
            text: async () => 'rate limited',
          };
        }
        return base(url, init);
      };
      const r = await runOnchainChecks({
        contracts: [{ projectSlug: 'demo', contract }],
        fetchImpl,
        log: silentLog,
      });
      expect(r.errors).to.equal(1);
      expect(storageCalls).to.equal(4);
    });
  });
});

// The one EIP-1967 slot parser (Neon substitute R6, Opus R7 1 on #131): only an all-zero 32-byte
// slot is "not a proxy"; anything that is not 32 bytes with the upper 12 zero and a hex address
// in the low 20 throws, including an empty or missing answer.
describe('parseEip1967Slot', () => {
  const IMPL = 'aBcDeF0123456789aBcDeF0123456789aBcDeF01';
  it('reads the address from a well-formed slot, lowercased', () => {
    expect(parseEip1967Slot('0x' + IMPL.padStart(64, '0'))).to.equal('0x' + IMPL.toLowerCase());
  });
  it('returns null only for an all-zero slot', () => {
    expect(parseEip1967Slot('0x' + '0'.repeat(64))).to.equal(null);
  });
  for (const [kind, raw] of [
    ['an empty answer (0x)', '0x'],
    ['null', null],
    ['undefined', undefined],
    ['a number', 5],
    ['non-hex low bytes', '0x' + '0'.repeat(24) + 'zz' + IMPL.slice(2)],
    ['non-hex high bytes', '0x' + 'zz' + '0'.repeat(22) + IMPL],
    ['non-zero high bytes', '0x' + '1'.padStart(24, '0') + IMPL],
    ['a short value', '0x' + IMPL],
    ['33 bytes', '0x' + '00' + IMPL.padStart(64, '0')],
    ['no 0x prefix', IMPL.padStart(64, '0')],
    ['characters before 0x', 'zz0x' + IMPL.padStart(64, '0')],
  ]) {
    it(`throws for ${kind}`, () => {
      expect(() => parseEip1967Slot(raw)).to.throw('malformed EIP-1967 implementation slot value');
    });
  }
});
