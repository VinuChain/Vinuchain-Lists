/**
 * Unit tests for the on-chain cross-check validator (addresses AUD-01).
 * Uses a mocked fetch so no network is required.
 */

const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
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
  DEFAULT_RETRY_BASE_MS,
} = require('../../scripts/validators/onchain-validator');
const { recordWaits } = require('../helpers/retries');
const { RPC_URLS_BY_CHAIN_ID } = require('../../scripts/utils/constants');
const { loadTokens, loadContracts } = require('../../scripts/utils/registry-rows');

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
 *     (a getter whose value is not given reverts, as a node reports it: a JSON-RPC error)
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
    const revert = {
      ok: true,
      status: 200,
      statusText: 'OK',
      text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted' } }),
    };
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
          if (acct.decimals === undefined) return revert;
          return ok(uintHex(acct.decimals));
        }
        if (data === SELECTOR_SYMBOL) {
          if (acct.symbol === undefined) return revert;
          return ok(encodeAbiString(acct.symbol));
        }
        if (data === SELECTOR_NAME) {
          if (acct.name === undefined) return revert;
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
  it('keeps every registry row and the same RPC requests when directories are sorted', async () => {
    const root = path.join(__dirname, '../..');
    const tokenDir = path.join(root, 'tokens');
    const projectDir = path.join(root, 'contracts');
    const read = file => JSON.parse(fs.readFileSync(file, 'utf8'));
    // Read the source independently, in the opposite order to the loaders.
    const tokens = fs.readdirSync(tokenDir).filter(d => d.startsWith('0x')).sort().reverse()
      .map(d => read(path.join(tokenDir, d, d + '.json')));
    const contracts = fs.readdirSync(projectDir, { withFileTypes: true }).filter(d => d.isDirectory())
      .map(d => d.name).sort().reverse().flatMap(projectSlug =>
        read(path.join(projectDir, projectSlug, 'info.json')).contracts.map(contract => ({ projectSlug, contract })));
    const loaded = { tokens: loadTokens(tokenDir), contracts: loadContracts(projectDir) };
    expect(loaded.tokens).to.have.length(tokens.length).and.have.deep.members(tokens);
    expect(loaded.contracts).to.have.length(contracts.length).and.have.deep.members(contracts);

    const rows = [...tokens, ...contracts.map(c => c.contract)];
    const chains = new Set(rows.map(r => r.chainId));
    async function trace(input) {
      const requests = [];
      for (const chainId of chains) {
        const batch = structuredClone({
          tokens: input.tokens.filter(t => t.chainId === chainId),
          contracts: input.contracts.filter(c => c.contract.chainId === chainId),
        });
        // Only the simulated chain has these bytecode pins. Keep the real addresses and proxy shapes.
        const code = '0x6000';
        const impl = '0x' + '1'.repeat(40);
        const accounts = { [impl]: { code } };
        for (const row of [...batch.contracts.map(c => c.contract), ...batch.tokens]) {
          row.codeHash = hashOf(code);
          if (row.implCodeHash) row.implCodeHash = hashOf(code);
          accounts[row.address] = { ...row, code, implSlot: row.implCodeHash ? impl : undefined };
        }
        const fake = makeFetch({ chainId, accounts });
        const fetchImpl = (url, init) => {
          const { method, params } = JSON.parse(init.body);
          requests.push(JSON.stringify([chainId, method, params]));
          return fake(url, init);
        };
        const result = await runOnchainChecks({ ...batch, fetchImpl, log: silentLog });
        expect(result.errors).to.equal(0);
        expect(result.skippedChains).to.deep.equal([]);
      }
      return requests.sort();
    }

    const requests = await trace(loaded);
    // Two probes per chain, code and slot per row, three token getters and one read per proxy.
    const expected = chains.size * 2 + rows.length * 2 + tokens.length * 3 + rows.filter(r => r.implCodeHash).length;
    expect(requests).to.have.length(expected);
    expect(requests).to.deep.equal(await trace({ tokens, contracts }));
  });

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
        accounts: { [token.address]: { code: '0x6080', decimals: 6, symbol: 'USDT', name: 'USDT@VinuChain' } },
      });
      const r = await runOnchainChecks({ tokens: [token], fetchImpl, log: silentLog });
      expect(r.errors).to.equal(0);
      // One warning: "no codeHash pin"
      expect(r.warnings).to.equal(1);
    });

    it('passes with ZERO warnings when codeHash matches and symbol matches', async () => {
      const fetchImpl = makeFetch({
        chainId: 207,
        accounts: { [pinnedToken.address]: { code: '0x6080', decimals: 6, symbol: 'USDT', name: 'USDT@VinuChain' } },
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
        accounts: { [pinnedToken.address]: { code: '0xdeadbeef', decimals: 6, symbol: 'USDT', name: 'USDT@VinuChain' } },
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
          [btc.address]:  { code: sharedCode, decimals: 8, symbol: 'BTC', name: 'BTC@VinuChain' },
          [usdt.address]: { code: sharedCode, decimals: 6, symbol: 'USDT', name: 'USDT@VinuChain' },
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
          [btc.address]: { code: sharedCode, decimals: 6, symbol: 'USDT', name: 'USDT@VinuChain' }, // wrong!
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
            [TOKEN_ADDR]: { code: '0x6001', decimals: 6, symbol: 'USDT', name: 'USDT@VinuChain', implSlot: IMPL_ADDR },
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
            [TOKEN_ADDR]: { code: '0x6001', decimals: 6, symbol: 'USDT', name: 'USDT@VinuChain', implSlot: IMPL_ADDR },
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
            [TOKEN_ADDR]: { code: '0x6001', decimals: 6, symbol: 'USDT', name: 'USDT@VinuChain' }, // no implSlot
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
            [TOKEN_ADDR]: { code: '0x6001', decimals: 6, symbol: 'USDT', name: 'USDT@VinuChain' }, // no implSlot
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
    const refuse = (status, statusText, body = '') => ({
      ok: status === 200, status, statusText, text: async () => body,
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
      const healthy = makeFetch({ chainId: 206, accounts: { [token.address]: { code: '0x6001', decimals: 18, symbol: 'T', name: 'T' } } });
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
        for (const [what, isLimited] of [
          ['code', method => method === 'eth_getCode'],
          ['symbol()', (method, params) => method === 'eth_call' && params[0].data === SELECTOR_SYMBOL],
          ['name()', (method, params) => method === 'eth_call' && params[0].data === SELECTOR_NAME],
        ]) {
          const fetchImpl = async (url, init) => {
            const { method, params } = JSON.parse(init.body);
            if (isLimited(method, params)) return rpcError(-32005, 'limit exceeded');
            return healthy(url, init);
          };
          let r;
          await retryLines(async () => { r = await runOnchainChecks({ tokens: [token], fetchImpl, log: silentLog }); });
          expect(r.errors, `chain ${chainId} ${what}`).to.equal(1);
        }
      }
    });

    it('retries a rate limit under another JSON-RPC code when the message says so, then fails', async () => {
      const healthy = makeFetch({ chainId: 206 });
      const fetchImpl = async (url, init) => (JSON.parse(init.body).method === 'eth_chainId' ? rpcError(-32000, 'Too Many Requests') : healthy(url, init));
      let r;
      const retries = await retryLines(async () => { r = await runOnchainChecks({ tokens: [testnetToken], fetchImpl, log: silentLog }); });
      expect(r).to.deep.equal({ errors: 1, warnings: 0, skippedChains: [] });
      expect(retries).to.have.length(3);
    });

    it('fails when an RPC answers the probe, or symbol() on either chain, with any JSON-RPC error that is not a failed execution', async () => {
      for (const [code, message, retried] of [[-32029, 'access denied', 3], [-32603, 'Internal error', 3], [-32601, 'method not found', 0]]) {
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
            expect(retries, `chain ${chainId} ${what} ${code}`).to.have.length(retried);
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
      const healthy = makeFetch({ chainId: 206, accounts: { [token.address]: { code: '0x6001', decimals: 18, symbol: 'T', name: 'T' } } });
      let calls = 0;
      const fetchImpl = async (url, init) => (++calls === 1 ? rpcError(-32005, 'limit exceeded') : healthy(url, init));
      let r;
      const retries = await retryLines(async () => { r = await runOnchainChecks({ tokens: [token], fetchImpl, log: silentLog }); });
      expect(r).to.deep.equal({ errors: 0, warnings: 0, skippedChains: [] });
      expect(retries).to.have.length(1);
    });

    it('uses a healthy fallback after a rate-limited endpoint, and fails when the other endpoints are down', async () => {
      const healthy = makeFetch({ chainId: 206, accounts: { [testnetToken.address]: { code: '0x6001', decimals: 18, symbol: 'T', name: 'T' } } });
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

    // One token, whose reads answer unless `reply(method, params)` gives something else: a reply, or a
    // function that throws. Returns the counts, the log and the number of replies given that way.
    const runWith = async (chainId, reply, { tokens, contracts, extra = {}, account = {} } = {}) => {
      const token = { ...testnetToken, chainId, codeHash: hashOf('0x6001') };
      const list = tokens || [token];
      const accounts = Object.fromEntries([...list, ...(contracts || []).map(c => c.contract)]
        .map(t => [t.address, { code: '0x6001', decimals: 18, symbol: t.symbol, name: t.name, ...account }]));
      const healthy = makeFetch({ chainId, accounts });
      let calls = 0;
      const fetchImpl = async (url, init) => {
        const { method, params } = JSON.parse(init.body);
        const special = reply(method, params);
        if (!special) return healthy(url, init);
        calls++;
        return typeof special === 'function' ? special(init) : special;
      };
      const { lines, log } = capture();
      let r;
      const retries = await retryLines(async () => { r = await runOnchainChecks({ tokens: list, contracts, fetchImpl, log, ...extra }); });
      return { r, output: lines.join('\n'), retries, calls };
    };
    const isSymbol = (method, params) => method === 'eth_call' && params[0].data === SELECTOR_SYMBOL;
    const json = body => refuse(200, 'OK', JSON.stringify({ jsonrpc: '2.0', id: 1, ...body }));
    const hang = init => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    });
    const FAILED = { errors: 1, warnings: 0, skippedChains: [] };
    const SKIPPED = { errors: 0, warnings: 1, skippedChains: [206] };

    // Review finding A: name() answers correctly in all of these, and must not make them a pass.
    for (const [what, reply, testnet] of [
      ['times out', hang, SKIPPED],
      ['gets a lasting 503', refuse(503, 'Service Unavailable'), SKIPPED],
      ['gets an HTML page', refuse(200, 'OK', '<html>busy</html>'), SKIPPED],
      ['gets a 403', refuse(403, 'Forbidden'), FAILED],
      ['gets no result', json({}), FAILED],
      ['gets a null result', json({ result: null }), FAILED],
      ['gets a result that is not hex', json({ result: 'T' }), FAILED],
    ]) {
      it(`does not pass a token on name() when symbol() ${what}`, async () => {
        for (const [chainId, expected] of [[207, FAILED], [206, testnet]]) {
          const { r, output } = await runWith(chainId, (m, p) => isSymbol(m, p) && reply, { extra: { timeoutMs: 50 } });
          expect(r, `chain ${chainId}: ${output}`).to.deep.equal(expected);
          expect(output, `chain ${chainId}`).to.not.include('✓');
        }
      });
    }

    it('falls back to name() with one warning when symbol() reverts or returns nothing', async () => {
      const word = n => n.toString(16).padStart(64, '0');
      for (const [reply, warning] of [
        [rpcError(3, 'execution reverted'), 'symbol() failed on chain'],
        [refuse(500, 'Internal Server Error', JSON.stringify({ error: { code: -32000, message: 'execution reverted' } })), 'symbol() failed on chain'],
        [json({ result: '0x' }), 'symbol() returned nothing (0x)'],
        [json({ result: `0x${word(32)}${word(0)}` }), 'symbol() returned an empty string'],
      ]) {
        for (const chainId of [206, 207]) {
          const { r, output, retries } = await runWith(chainId, (m, p) => isSymbol(m, p) && reply);
          expect(r, output).to.deep.equal({ errors: 0, warnings: 1, skippedChains: [] });
          expect(output).to.include(warning).and.include('✓');
          expect(retries).to.deep.equal([]);
        }
      }
    });

    // Review finding B: what each reply to the probe means, with the number of requests made.
    for (const [what, reply, calls, testnet, says] of [
      ['a 403', refuse(403, 'Forbidden'), 1, FAILED, 'HTTP 403'],
      ['a 404 HTML page', refuse(404, 'Not Found', '<html></html>'), 1, FAILED, 'HTTP 404'],
      ['a 500', refuse(500, 'Internal Server Error'), 4, SKIPPED, 'HTTP 500'],
      ['an HTML page', refuse(200, 'OK', '<html></html>'), 4, SKIPPED, 'response is not JSON'],
      ['an empty body', refuse(200, 'OK'), 4, SKIPPED, 'response is not JSON'],
      ['a refusal in the body of a 503', refuse(503, 'x', JSON.stringify({ error: { code: -32601, message: 'no such method' } })), 1, FAILED, 'JSON-RPC error -32601: no such method'],
      ['a rate limit in the body of a 400', refuse(400, 'x', JSON.stringify({ error: { code: -32005, message: 'limit' } })), 4, FAILED, 'still rate-limited after the retries'],
    ]) {
      it(`reads ${what} the same way on both chains, and tolerates it only as a testnet outage`, async () => {
        for (const [chainId, expected] of [[207, FAILED], [206, testnet]]) {
          const run = await runWith(chainId, method => method === 'eth_chainId' && reply);
          expect(run.r, `chain ${chainId}: ${run.output}`).to.deep.equal(expected);
          expect(run.calls, `chain ${chainId}`).to.equal(calls);
          expect(run.output, `chain ${chainId}`).to.include(says).and.include('1 of 1 entries not checked (T)');
        }
      });
    }

    it('takes "rate limit" and "too many requests" anywhere in a message, but not other limits or numbers (review finding C)', async () => {
      for (const [code, message, limited] of [
        [-32000, 'Rate limit exceeded, please try again later', true],
        [-32029, 'Too many requests, please slow down', true],
        [-32000, 'Limit exceeded', true],
        [-32000, 'capacity exceeded.', true],
        [-32000, 'block gas limit exceeded', false],
        [-32000, 'the corporate limit is 5', false],
        [-32000, 'header 14290 not found', false],
      ]) {
        const { r, output } = await runWith(206, method => method === 'eth_chainId' && rpcError(code, message));
        expect(r, message).to.deep.equal(FAILED);
        expect(output, message).to.include(limited ? 'RPC still rate-limited after the retries' : 'RPC refused the request');
      }
    });

    it('says that an RPC failure is not an error in the registry, and to re-run (review finding D)', async () => {
      for (const reply of [refuse(429, 'Too Many Requests'), rpcError(-32603, 'Internal error'), refuse(503, 'x')]) {
        for (const failing of ['eth_chainId', 'eth_getCode']) {
          const { r, output } = await runWith(207, method => method === failing && reply);
          expect(r).to.deep.equal(FAILED);
          expect(output).to.include('not an error in the registry: re-run the check');
        }
      }
      const wrong = await runWith(207, method => method === 'eth_chainId' && json({ result: '0x1' }));
      expect(wrong.output).to.include('misconfigured').and.not.include('not an error in the registry');
    });

    it('takes only a failed eth_call for a failed execution (review finding F)', async () => {
      for (const failing of ['eth_chainId', 'eth_getCode', 'eth_getStorageAt']) {
        const { r, output } = await runWith(206, method => method === failing && rpcError(3, 'execution reverted'));
        expect(r, failing).to.deep.equal(FAILED);
        expect(output, failing).to.include('RPC refused the request');
      }
    });

    const three = chainId => ({
      tokens: ['T', 'U'].map((symbol, i) => ({ ...testnetToken, chainId, symbol, name: symbol, address: `0x${String(i + 1).repeat(40)}`, codeHash: hashOf('0x6001') })),
      contracts: [{ projectSlug: 'demo', contract: { name: 'C', address: `0x${'3'.repeat(40)}`, chainId, codeHash: hashOf('0x6001') } }],
    });

    it('warns, naming the entries not checked, when testnet stops answering partway (review finding G)', async () => {
      const drop = () => { throw new Error('ECONNRESET'); };
      const failing = (method, params) => method === 'eth_getCode' && params[0] === `0x${'2'.repeat(40)}` && drop;
      const lines = [];
      const { r, output } = await runWith(206, failing, { ...three(206), extra: { unchecked: line => lines.push(line) } });
      expect(r, output).to.deep.equal(SKIPPED);
      expect(output).to.include('✓ T (').and.not.include('✓ U').and.not.include('✓ demo/C');
      expect(lines).to.deep.equal(['Testnet chain 206 RPC unavailable, 2 of 3 entries not checked (U, demo/C): ECONNRESET']);
      expect(output).to.include(lines[0]);
      const strict = await runWith(206, failing, { ...three(206), extra: { strictTestnet: true } });
      expect(strict.r).to.deep.equal(FAILED);
    });

    it('stops a chain at its first lasting rate limit, and says how many entries were not checked (review finding H)', async () => {
      for (const chainId of [206, 207]) {
        const { r, output, calls } = await runWith(chainId, method => method === 'eth_getCode' && refuse(429, 'Too Many Requests'), three(chainId));
        expect(r, output).to.deep.equal(FAILED);
        expect(calls).to.equal(4);
        expect(output).to.include(`Chain ${chainId} RPC still rate-limited after the retries, 3 of 3 entries not checked (T, U, demo/C)`);
      }
    });

    it('retries a dropped connection or a timeout, then checks every entry (review finding L)', async () => {
      const drop = () => { throw new Error('ECONNRESET'); };
      for (const chainId of [206, 207]) {
        for (const [reply, reason] of [[drop, 'ECONNRESET'], [hang, 'eth_getCode timed out after 50ms']]) {
          for (const wrong of [false, true]) {
            const rows = three(chainId);
            // An error after the drop must still be found.
            if (wrong) rows.contracts[0].contract.codeHash = hashOf('0x6002');
            let drops = 0;
            const { r, output, retries } = await runWith(chainId, (method, params) => method === 'eth_getCode' && params[0] === rows.tokens[1].address && drops++ === 0 && reply, { ...rows, extra: { timeoutMs: 50 } });
            expect(r, output).to.deep.equal({ errors: wrong ? 1 : 0, warnings: 0, skippedChains: [] });
            expect(output).to.include('✓ T (').and.include('✓ U (').and.include(wrong ? 'pinned codeHash' : '✓ demo/C');
            expect(retries).to.have.length(1);
            expect(retries[0]).to.match(/^RETRY 1\/3 eth_getCode at /).and.include(`: ${reason}, waiting`);
          }
        }
      }
    });

    it('keeps the RPC URL out of the RETRY line of a dropped connection', async () => {
      const key = 'k'.repeat(20);
      process.env.VINUCHAIN_TESTNET_RPC_URL = `https://rpc.invalid/v1/${key}`; // restored by afterEach
      const { retries } = await runWith(206, () => () => { throw new Error(`connect failed: https://rpc.invalid/v1/${key}`); });
      expect(retries).to.have.length(3);
      for (const line of retries) expect(line).to.include('connect failed').and.not.include(key);
    });

    it('fails when an outage leaves unread a row the change being checked adds or edits (review finding N)', async () => {
      const down = method => method === 'eth_chainId' && (() => { throw new Error('ECONNREFUSED'); });
      const rows = three(206);
      const isNew = key => key === `206 demo/C 0x${'3'.repeat(40)}`;
      const lines = [];
      const { r, output } = await runWith(206, down, { ...rows, extra: { isNew, unchecked: line => lines.push(line) } });
      expect(r).to.deep.equal({ errors: 1, warnings: 1, skippedChains: [206] });
      expect(lines).to.have.length(1);
      expect(output).to.include('Chain 206: this change adds or edits demo/C, which could not be read');
      // The new row was read before the outage: only rows the change does not touch are left.
      const last = (method, params) => method === 'eth_getCode' && params[0] === rows.contracts[0].contract.address && (() => { throw new Error('ECONNRESET'); });
      const read = await runWith(206, last, { ...rows, extra: { isNew: key => key.startsWith('206 U ') } });
      expect(read.r).to.deep.equal(SKIPPED);
    });

    it('follows Retry-After up to 30 seconds, and backs off without it (review findings I and Q)', async () => {
      const base = DEFAULT_RETRY_BASE_MS;
      for (const [retryAfter, expected] of [
        ['12', [12_000, 12_000, 12_000]],
        ['600', [30_000, 30_000, 30_000]],
        [null, [base, 2 * base, 4 * base]],
      ]) {
        const reply = { ...refuse(429, 'Too Many Requests'), headers: { get: () => retryAfter } };
        let r;
        const waits = await recordWaits(async () => { ({ r } = await runWith(207, method => method === 'eth_chainId' && reply)); });
        expect(r).to.deep.equal(FAILED);
        expect(waits, `Retry-After ${retryAfter}`).to.deep.equal(expected);
      }
    });

    it('reports a token accepted on name() alone as not fully checked (review finding R)', async () => {
      const lines = [];
      const { r } = await runWith(207, (m, p) => isSymbol(m, p) && rpcError(3, 'execution reverted'), { extra: { unchecked: l => lines.push(l) } });
      expect(r).to.deep.equal({ errors: 0, warnings: 1, skippedChains: [] });
      expect(lines).to.deep.equal([`T (${testnetToken.address}): accepted on name() alone, because symbol() has no value on chain to compare`]);
    });

    it('fails when name() differs, even if symbol() matches, or could not be read (issue #197)', async () => {
      const wrong = await runWith(207, () => false, { account: { name: 'Other' } });
      expect(wrong.r).to.deep.equal(FAILED);
      expect(wrong.output).to.include('on-chain name "Other" != declared "T"').and.not.include('✓');
      const unread = await runWith(207, (m, p) => m === 'eth_call' && p[0].data === SELECTOR_NAME && refuse(429, 'Too Many Requests'));
      expect(unread.r).to.deep.equal(FAILED);
    });

    it('reports a token whose name() has no value on chain as not fully checked (issue #197)', async () => {
      const lines = [];
      const { r } = await runWith(207, (m, p) => m === 'eth_call' && p[0].data === SELECTOR_NAME && rpcError(3, 'execution reverted'), { extra: { unchecked: l => lines.push(l) } });
      expect(r).to.deep.equal({ errors: 0, warnings: 1, skippedChains: [] });
      expect(lines).to.deep.equal([`T (${testnetToken.address}): accepted on symbol() alone, because name() has no value on chain to compare`]);
    });

    it('accepts the " (Legacy)" label on VIN only, and no other difference in a name (issue #197)', async () => {
      const VIN = '0x6109835364EdA2c43CaA8981681e75782C13566C';
      const check = (listed, onChain, address = VIN, chainId = 207) => runWith(chainId, () => false, {
        tokens: [{ ...testnetToken, chainId, address, codeHash: hashOf('0x6001'), name: listed }],
        account: { name: onChain },
      });
      for (const listed of ['VINUHUB (Legacy)', 'VINUHUB']) {
        expect((await check(listed, 'VINUHUB')).r, listed).to.deep.equal({ errors: 0, warnings: 0, skippedChains: [] });
      }
      for (const [listed, onChain, address, chainId] of [
        ['Wrapped VC (Legacy)', 'Wrapped VC', testnetToken.address],
        ['VINUHUB (Legacy)', 'VINUHUB', testnetToken.address],
        ['VINUHUB (Legacy)', 'VINUHUB', VIN, 206],
        ['VINUHUB (Legacy) (Legacy)', 'VINUHUB'],
        ['VINUHUB (Legacy)', 'Other'],
        ['VINUHUB (Old)', 'VINUHUB'],
        ['VINUHUB (legacy)', 'VINUHUB'],
        ['VINUHUB(Legacy)', 'VINUHUB'],
        ['VINUHUB (Legacy) 2', 'VINUHUB'],
        ['VINUHUB', 'VINUHUB (Legacy)'],
      ]) {
        const { r, output } = await check(listed, onChain, address, chainId);
        expect(r.errors, `${listed} / ${onChain} at ${address} on ${chainId}`).to.equal(1);
        expect(output).to.include(`on-chain name "${onChain}" != declared "${listed}"`);
      }
    });

    it('rejects a retry setting that is not a whole number (review finding H)', () => {
      const load = env => spawnSync(process.execPath, ['-e', `require(${JSON.stringify(path.join(__dirname, '../../scripts/validators/onchain-validator'))})`], { env: { ...process.env, ...env }, encoding: 'utf8' });
      for (const name of ['ONCHAIN_RPC_MAX_RETRIES', 'ONCHAIN_RPC_RETRY_BASE_MS']) {
        for (const value of ['three', '-1', '1.5']) {
          const run = load({ [name]: value });
          expect(run.status, `${name}=${value}`).to.not.equal(0);
          expect(run.stderr).to.include(`${name} must be a whole number, got "${value}"`);
        }
        for (const value of ['', '0', '5']) expect(load({ [name]: value }).status, `${name}=${value}`).to.equal(0);
      }
    }).timeout(60_000);

    it('waits 250 ms before the first retry when no delay is set (review finding V)', () => {
      const env = { ...process.env };
      delete env.ONCHAIN_RPC_RETRY_BASE_MS; // tests/helpers/retries.js sets it
      const run = spawnSync(process.execPath, ['-p', `require(${JSON.stringify(path.join(__dirname, '../../scripts/validators/onchain-validator'))}).DEFAULT_RETRY_BASE_MS`], { env, encoding: 'utf8' });
      expect(run.stdout.trim(), run.stderr).to.equal('250');
    }).timeout(60_000);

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
