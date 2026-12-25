#!/usr/bin/env node

/**
 * On-chain cross-check validator (addresses AUD-01 technical half).
 *
 * Schema + checksum validation proves an entry is well-formed and that the
 * address is a real, correctly-checksummed address — but NOT that the address
 * actually hosts the contract it claims to. A deliberately-substituted but
 * correctly-checksummed address of an attacker's own contract passes every
 * off-chain check. This module closes that gap by asserting, against the live
 * chain the entry declares:
 *
 *   - the address has code (`eth_getCode !== '0x'`);
 *   - for ERC-20 tokens, `decimals()` matches the JSON decimals (hard);
 *   - for ERC-20 tokens, `symbol()` matches the JSON symbol (hard when the
 *     on-chain symbol decodes cleanly; see below for the fail-closed rule).
 *
 * Bytecode-type pinning with `codeHash`: an entry MAY carry a `codeHash` =
 * keccak256 of the deployed runtime bytecode (eth_getCode result). When
 * present, the validator fetches the live code, hashes it, and HARD-ERRORS on
 * any mismatch — this detects a substituted address whose bytecode differs from
 * the expected contract type.
 *
 * IMPORTANT SCOPE OF `codeHash`: keccak256(runtime bytecode) pins the
 * contract's *type* (i.e. "this is the right bytecode"), not a unique
 * *instance*. Multiple distinct token contracts can share the same runtime
 * bytecode (e.g. BTC@VinuChain, USDT@VinuChain, ETH@VinuChain are all
 * deployed from the same bridged-token factory and share one codeHash).
 * A codeHash match therefore proves "the expected contract bytecode is
 * deployed here" but cannot by itself distinguish which of several
 * identically-bytecoded instances is present.
 *
 * Because of this, ERC-20 tokens ALWAYS require a cleanly-decoded symbol()
 * match (or name() match as fallback) to establish per-instance identity —
 * codeHash alone is not sufficient for tokens. Specifically: if symbol() does
 * not cleanly decode to the expected symbol AND name() does not cleanly decode
 * to the expected name, that is a HARD ERROR even when a codeHash matches.
 * decimals() remains a hard check throughout.
 *
 * For proxies: for every token and contract entry, the validator reads the
 * EIP-1967 implementation slot (0x360894...) via eth_getStorageAt, whether or not
 * the entry carries an `implCodeHash`. A non-zero slot requires the pin, and the
 * implementation address's bytecode keccak256 must match it; a zero slot rejects
 * a pin. This adds per-instance depth for
 * contracts that have no symbol/name but delegate to a unique implementation.
 *
 * It reuses the chain-ID-guard + RPC-health-probe pattern from
 * scripts/update-vns-oracle.js: an endpoint is only trusted after its
 * eth_chainId matches the expected chainId, so a mis-set RPC env var pointing
 * at an unrelated chain fails fast instead of producing bogus "no code" errors.
 *
 * Testnet (206) RPC outages are tolerated: 206 checks are SKIPPED with a loud
 * warning rather than failing the run, because the public testnet RPC reboots.
 * An RPC still rate-limited after the retries (HTTP 429, or a JSON-RPC rate-limit
 * error), or refusing with any other JSON-RPC error, is up, not down, so that fails
 * the run instead of skipping the checks.
 * Mainnet (207) checks are always strict.
 */

const path = require('path');
const { keccak256 } = require('ethers');

const {
  VALID_CHAIN_IDS,
  TESTNET_CHAIN_ID,
  RPC_URLS_BY_CHAIN_ID,
} = require('../utils/constants');
const { rpcOrigin, hideRpcUrl, hideRpcUrlInError } = require('../utils/rpc-origin');

// ERC-20 read selectors (computed once; avoids pulling a full ABI/ethers
// Interface just for the constant 4-byte selectors).
const SELECTOR_DECIMALS = '0x313ce567'; // decimals()
const SELECTOR_SYMBOL = '0x95d89b41';   // symbol()
const SELECTOR_NAME = '0x06fdde03';     // name()

// EIP-1967 transparent/UUPS proxy implementation slot. It is read via
// eth_getStorageAt for every entry: a non-zero slot locates the implementation,
// whose bytecode hash must match the entry's required `implCodeHash`; a zero slot
// means the entry must not carry one.
const EIP1967_IMPL_SLOT =
  '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';

const DEFAULT_TIMEOUT_MS = Number(process.env.ONCHAIN_RPC_TIMEOUT_MS || 10_000);
const RETRYABLE_HTTP_STATUSES = new Set([429, 502, 503, 504]);
// A rate limit in a JSON-RPC error: EIP-1474's "limit exceeded" code, 429 itself, or, under another
// code, a message that says only that ("block gas limit exceeded" does not count).
const RATE_LIMIT_RPC_CODES = new Set([-32005, 429]);
const RATE_LIMIT_RPC_MESSAGE = /^(429 )?(too many requests|rate[ -]?limit(ed| reached| exceeded)?|(daily |request )?limit exceeded|capacity exceeded)\.?$/i;
// A failed execution, such as a revert: its message can repeat text the contract chose.
const EXECUTION_FAILED = /revert|invalid opcode|invalid jump|out of gas|stack (underflow|overflow)|stack limit reached|return data out of bounds|gas uint64 overflow/i;
const DEFAULT_MAX_RETRIES = Number(process.env.ONCHAIN_RPC_MAX_RETRIES || 3);
const DEFAULT_RETRY_BASE_MS = Number(process.env.ONCHAIN_RPC_RETRY_BASE_MS || 250);
const MAX_RETRY_DELAY_MS = 5_000;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function retryDelayMs(response, attempt, baseMs) {
  const retryAfter = response.headers && typeof response.headers.get === 'function'
    ? response.headers.get('retry-after')
    : null;
  if (retryAfter !== null) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, MAX_RETRY_DELAY_MS);
    }
  }
  return Math.min(baseMs * (2 ** attempt), MAX_RETRY_DELAY_MS);
}

/**
 * What a JSON-RPC reply's `error` says: 'execution' (a failed execution, so about the contract),
 * 'rateLimit', 'refusal' (any other JSON-RPC error: the RPC is up but does not answer the call), or
 * 'other' for an `error` that is not an object, such as a gateway's plain text.
 */
function classifyRpcError(error) {
  const standard = typeof error === 'object' && !Array.isArray(error);
  const { code, message, data } = standard ? error : { message: typeof error === 'string' ? error : JSON.stringify(error) };
  if (code === 3 || code === -32015 || EXECUTION_FAILED.test(String(message)) || (typeof data === 'string' && EXECUTION_FAILED.test(data))) return 'execution';
  if (RATE_LIMIT_RPC_CODES.has(code) || RATE_LIMIT_RPC_MESSAGE.test(String(message).trim())) return 'rateLimit';
  return standard ? 'refusal' : 'other';
}

/** Whether an RPC failure is an outage: the RPC did not answer wrongly, rate-limit or refuse. */
function isOutage(error) {
  return !error?.badAnswer && !error?.rateLimited && !error?.refused;
}

/** Waits before retry number `attempt` + 1 of an RPC call, and logs it to stderr. */
async function waitToRetry(response, attempt, { url, method, reason }) {
  const delay = retryDelayMs(response, attempt, DEFAULT_RETRY_BASE_MS);
  console.warn(`RETRY ${attempt + 1}/${DEFAULT_MAX_RETRIES} ${method} at ${rpcOrigin(url)}: ${reason}, waiting ${delay} ms`);
  await sleep(delay);
}

function rpcUrlsForChain(chainId) {
  const envByChain = {
    207: process.env.VINUCHAIN_MAINNET_RPC_URL,
    206: process.env.VINUCHAIN_TESTNET_RPC_URL,
  };
  const configured = envByChain[chainId];
  if (configured) {
    return String(configured)
      .split(/[\s,]+/)
      .map(s => s.trim())
      .filter(Boolean);
  }
  const fallback = RPC_URLS_BY_CHAIN_ID[chainId];
  return fallback ? [fallback] : [];
}

/**
 * Minimal JSON-RPC POST with an abort timeout and bounded backoff retries on
 * transient HTTP statuses (429/502/503/504) and JSON-RPC rate-limit errors, each
 * retry logged to stderr. Returns the `result` field or throws; an error whose last
 * answer was a rate limit carries `rateLimited`, and one for a refusal `refused`
 * (`classifyRpcError`), so a caller can tell them from an outage. Injectable
 * `fetchImpl` keeps the module unit-testable without a network.
 */
async function rawJsonRpc(url, method, params, fetchImpl, timeoutMs) {
  const maxRetries = Math.max(0, DEFAULT_MAX_RETRIES);
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: controller.signal,
      });
      const text = await response.text();
      if (!response.ok) {
        if (RETRYABLE_HTTP_STATUSES.has(response.status) && attempt < maxRetries) {
          clearTimeout(timer);
          await waitToRetry(response, attempt, { url, method, reason: `HTTP ${response.status}` });
          continue;
        }
        const err = new Error(`HTTP ${response.status} ${response.statusText}`.trim());
        if (response.status === 429) err.rateLimited = true;
        throw err;
      }
      let payload;
      try {
        payload = JSON.parse(text);
      } catch (e) {
        throw new Error(`invalid JSON-RPC response for ${method}: ${e.message}`);
      }
      // A body of `null` is valid JSON with no result: a malformed answer, not an outage.
      if (payload?.error) {
        const kind = classifyRpcError(payload.error);
        if (kind === 'rateLimit' && attempt < maxRetries) {
          clearTimeout(timer);
          await waitToRetry(response, attempt, { url, method, reason: `JSON-RPC error ${payload.error.code ?? 'unknown'}` });
          continue;
        }
        const err = new Error(
          `${method} JSON-RPC error ${payload.error.code ?? 'unknown'}: ${payload.error.message ?? (typeof payload.error === 'string' ? payload.error : '')}`.trim()
        );
        if (kind === 'rateLimit') err.rateLimited = true;
        if (kind === 'refusal') err.refused = true;
        throw err;
      }
      return payload?.result;
    } catch (e) {
      // Every failure here is the RPC's, not the registry's: tag it so a caller can tell an
      // outage from a mismatch (Codex review of #131, R2 1 and 3).
      const err = e && e.name === 'AbortError' ? new Error(`${method} timed out after ${timeoutMs}ms`) : e;
      if (err && typeof err === 'object') err.rpcFailure = true;
      hideRpcUrlInError(err, url);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
}

/**
 * Parse a whole 0x-prefixed hex reply (a quantity, or a zero-padded ABI word) into a number.
 * Throws on anything else, "0x" and trailing characters included, and on a value too large to be
 * exact, so it never returns NaN, Infinity or a rounded number.
 */
function parseHexInt(value) {
  const n = typeof value === 'string' && /^0x[0-9a-fA-F]+$/.test(value) ? parseInt(value, 16) : NaN;
  if (!Number.isSafeInteger(n)) {
    throw new Error(`expected hex quantity, got ${JSON.stringify(value)}`);
  }
  return n;
}

/**
 * Decode an ABI-encoded `string` (or bytes32) return value into a JS string.
 * Tolerates non-standard tokens that return a fixed bytes32 symbol.
 */
function decodeAbiString(hex) {
  if (!hex || hex === '0x') return null;
  const data = hex.slice(2);
  // Dynamic string: [offset(32)][length(32)][utf8 bytes...]
  if (data.length >= 128) {
    const len = parseInt(data.slice(64, 128), 16);
    if (Number.isFinite(len) && len > 0 && len <= (data.length - 128) / 2) {
      const strHex = data.slice(128, 128 + len * 2);
      return Buffer.from(strHex, 'hex').toString('utf8');
    }
  }
  // Fallback: treat as bytes32, strip trailing NULs.
  return Buffer.from(data, 'hex').toString('utf8').replace(/\u0000+$/g, '').trim() || null;
}

/**
 * Probe an RPC endpoint: confirm its eth_chainId matches and it answers
 * eth_blockNumber with a block number. An endpoint that answers, but with another chain's ID or a
 * malformed value, is not an outage: its error carries `badAnswer`, so the caller can keep it
 * fatal even for testnet. Returns the verified url on success; throws otherwise.
 */
async function probeEndpoint(url, expectedChainId, fetchImpl, timeoutMs) {
  if (!VALID_CHAIN_IDS.includes(expectedChainId)) {
    throw new Error(
      `expected chainId ${expectedChainId} is not a known VinuChain network ` +
      `(allowed: ${VALID_CHAIN_IDS.join(', ')})`
    );
  }
  const read = async method => {
    const reply = await rawJsonRpc(url, method, [], fetchImpl, timeoutMs);
    try {
      return parseHexInt(reply);
    } catch (e) {
      const err = new Error(`${method}: ${e.message}`);
      err.badAnswer = true;
      throw err;
    }
  };
  const chainId = await read('eth_chainId');
  if (chainId !== expectedChainId) {
    const err = new Error(`RPC ${rpcOrigin(url)} is chain ${chainId}; expected ${expectedChainId}`);
    err.badAnswer = true;
    throw err;
  }
  await read('eth_blockNumber');
  return url;
}

/**
 * Resolve a healthy, chain-ID-verified RPC URL for a chain, walking the
 * configured fallback list. Throws with all failure reasons if none pass, and
 * also when an endpoint tried before the healthy one answered another chain's
 * ID or a malformed value: a misconfigured list must not pass because a later fallback is healthy
 * (Neon substitute review of #131, 4). Fallbacks after the healthy endpoint
 * are not probed.
 */
async function resolveCheckedRpc(chainId, fetchImpl, timeoutMs) {
  const urls = rpcUrlsForChain(chainId);
  if (!urls.length) {
    throw new Error(`no RPC URL configured for chain ${chainId}`);
  }
  const failures = [];
  let sawBadAnswer = false;
  let sawRateLimit = false;
  let sawRefusal = false;
  for (const url of urls) {
    let healthy;
    try {
      healthy = await probeEndpoint(url, chainId, fetchImpl, timeoutMs);
    } catch (e) {
      if (e.badAnswer) sawBadAnswer = true;
      if (e.rateLimited) sawRateLimit = true;
      if (e.refused) sawRefusal = true;
      failures.push(`${rpcOrigin(url)}: ${hideRpcUrl(e.message, url)}`);
      continue;
    }
    if (!sawBadAnswer) return healthy;
    const err = new Error(`RPC list for chain ${chainId} is misconfigured: ${failures.join('; ')}`);
    err.badAnswer = true;
    throw err;
  }
  const err = new Error(`all RPC endpoints for chain ${chainId} failed health checks: ${failures.join('; ')}`);
  // If any endpoint answered wrongly, this is a config or data error,
  // not an outage — propagate the flag so testnet tolerance does not hide it.
  if (sawBadAnswer) err.badAnswer = true;
  // An endpoint that rate-limits or refuses is up, so this is not an outage either.
  if (sawRateLimit) err.rateLimited = true;
  if (sawRefusal) err.refused = true;
  throw err;
}

async function getCode(url, address, fetchImpl, timeoutMs) {
  return rawJsonRpc(url, 'eth_getCode', [address, 'latest'], fetchImpl, timeoutMs);
}

async function blockNumber(url, fetchImpl, timeoutMs) {
  return parseHexInt(await rawJsonRpc(url, 'eth_blockNumber', [], fetchImpl, timeoutMs));
}

async function ethCall(url, to, data, fetchImpl, timeoutMs) {
  return rawJsonRpc(url, 'eth_call', [{ to, data }, 'latest'], fetchImpl, timeoutMs);
}

async function getStorageAt(url, address, slot, fetchImpl, timeoutMs) {
  return rawJsonRpc(url, 'eth_getStorageAt', [address, slot, 'latest'], fetchImpl, timeoutMs);
}

// An EIP-1967 implementation slot holds an address: 32 bytes, the upper 12 zero.
const EIP1967_SLOT_VALUE = /^0x0{24}[0-9a-fA-F]{40}$/;

/**
 * Parse an eth_getStorageAt answer for the EIP-1967 implementation slot. Returns the
 * implementation address (lowercase `0x`-prefixed, 42 chars), or null when the slot is all
 * zero (not a proxy). Anything else that is not exactly 32 bytes with the upper 12 zero (short,
 * non-hex, or dirty high bytes) throws: it is malformed data, not a reason to read only its low
 * 20 bytes (Neon substitute review of #131, R6). The error is not an RPC failure, so the live
 * checks record it as an error on the row.
 */
function parseEip1967Slot(raw) {
  if (raw === '0x' + '0'.repeat(64)) return null;
  if (typeof raw !== 'string' || !EIP1967_SLOT_VALUE.test(raw)) {
    throw new Error(`malformed EIP-1967 implementation slot value ${JSON.stringify(raw)} (expected 32 bytes: 12 zero bytes, then an address)`);
  }
  return '0x' + raw.slice(-40).toLowerCase();
}

/**
 * Given a contract address that may be an EIP-1967 transparent/UUPS proxy,
 * read the implementation slot and return the implementation address (lowercase
 * `0x`-prefixed, 42 chars), or null if the slot is zero. A malformed slot value throws
 * (`parseEip1967Slot`).
 */
async function readEip1967Impl(url, address, fetchImpl, timeoutMs) {
  return parseEip1967Slot(await getStorageAt(url, address, EIP1967_IMPL_SLOT, fetchImpl, timeoutMs));
}

/**
 * Check a single token against its chain. Returns { errors: [], warnings: [] }.
 *
 * Per-instance identity rule (fail-closed):
 *   Because multiple token contracts can share the same runtime bytecode (e.g.
 *   bridged tokens deployed from the same factory), codeHash alone cannot
 *   distinguish instances. Per-instance identity for ERC-20 tokens therefore
 *   requires at least one cleanly-decoded matching on-chain string: symbol()
 *   is tried first; if it reverts, name() is tried as a fallback. Both
 *   mismatching is a HARD ERROR. Both reverting is also a HARD ERROR — there
 *   is no instance-level signal and decimals+code alone are forgeable.
 *
 *   codeHash (when present) verifies bytecode type and hard-errors on a type
 *   mismatch, but does NOT count as the per-instance identity signal for tokens.
 */
async function checkToken(url, token, fetchImpl, timeoutMs) {
  const errors = [];
  const warnings = [];
  const label = `${token.symbol} (${token.address})`;

  const code = await getCode(url, token.address, fetchImpl, timeoutMs);
  if (!code || code === '0x') {
    errors.push(`${label}: no contract code at address on chain ${token.chainId}`);
    return { errors, warnings };
  }

  // codeHash bytecode-type pin — verifies that the expected contract bytecode
  // is deployed here (pins type, not instance). A mismatch means the address
  // hosts a different contract type and is always a hard error. A match does
  // NOT by itself prove per-instance identity for tokens — instance identity
  // comes from symbol()/name() below.
  if (token.codeHash) {
    const onChainHash = keccak256(code);
    if (onChainHash.toLowerCase() !== String(token.codeHash).toLowerCase()) {
      errors.push(
        `${label}: on-chain code keccak256 ${onChainHash} != pinned codeHash ${token.codeHash} ` +
        `(wrong contract type or stale pin)`
      );
    }
  } else {
    warnings.push(
      `${label}: no codeHash pin — bytecode type is not pinned. ` +
      `Capture one with \`npm run capture:codehashes\` to detect contract-type substitution.`
    );
  }

  // decimals() — hard check always
  try {
    const decRaw = await ethCall(url, token.address, SELECTOR_DECIMALS, fetchImpl, timeoutMs);
    const onChainDecimals = parseHexInt(decRaw);
    if (onChainDecimals !== token.decimals) {
      errors.push(
        `${label}: on-chain decimals ${onChainDecimals} != declared ${token.decimals}`
      );
    }
  } catch (e) {
    errors.push(`${label}: decimals() call failed: ${e.message}`);
  }

  // Per-instance identity: symbol() then name() as fallback.
  // A cleanly-decoded value that MISMATCHES is always a hard error.
  // If symbol() does not decode cleanly, name() is attempted.
  // If neither decodes cleanly, that is a hard error — codeHash alone cannot
  // distinguish instances of identical-bytecode tokens.
  let instanceVerified = false;

  let symbolDecoded = false;
  try {
    const symRaw = await ethCall(url, token.address, SELECTOR_SYMBOL, fetchImpl, timeoutMs);
    const onChainSymbol = decodeAbiString(symRaw);
    if (onChainSymbol) {
      symbolDecoded = true;
      if (onChainSymbol.toUpperCase() !== token.symbol.toUpperCase()) {
        errors.push(
          `${label}: on-chain symbol "${onChainSymbol}" != declared "${token.symbol}"`
        );
        // Mismatched symbol — don't fall through to name(); the symbol disagrees.
        return { errors, warnings };
      }
      instanceVerified = true;
    }
  } catch (e) {
    // A rate limit or refusal is not a token without symbol(): name() must not turn it into a pass.
    (e.rateLimited || e.refused ? errors : warnings).push(`${label}: symbol() call failed (trying name() fallback): ${e.message}`);
  }

  // nameDecoded: true if name() returned any decodable string (match or not).
  let nameDecoded = false;
  if (!symbolDecoded) {
    // symbol() returned nothing decodable — try name() as a fallback instance signal.
    try {
      const nameRaw = await ethCall(url, token.address, SELECTOR_NAME, fetchImpl, timeoutMs);
      const onChainName = decodeAbiString(nameRaw);
      if (onChainName) {
        nameDecoded = true;
        if (onChainName !== token.name) {
          errors.push(
            `${label}: on-chain name "${onChainName}" != declared "${token.name}" ` +
            `(and symbol() did not decode — no instance identity)`
          );
        } else {
          instanceVerified = true;
        }
      }
    } catch (e) {
      warnings.push(`${label}: name() call also failed: ${e.message}`);
    }
  }

  // Fail-closed only when NEITHER string decoded to anything at all (both
  // reverted or returned empty). A decoded-but-mismatching string already
  // pushed a hard error above; adding a second error here would be redundant.
  if (!instanceVerified && !symbolDecoded && !nameDecoded) {
    errors.push(
      `${label}: no per-instance identity — neither symbol() nor name() decoded to any ` +
      `value. decimals+codeHash alone cannot distinguish instances of ` +
      `identical-bytecode tokens. Fix the registry entry or investigate the address.`
    );
  }

  // EIP-1967 proxy detection for tokens: always probe the implementation slot
  // so the on-chain proxy shape — not the JSON — determines whether implCodeHash
  // is required. This is symmetric with checkContractCode.
  //
  //   - slot nonzero + no implCodeHash → HARD ERROR (proxy impl not pinned)
  //   - slot nonzero + implCodeHash present → verify impl bytecode hash
  //   - slot zero + implCodeHash present → HARD ERROR (stale/inconsistent pin)
  //   - slot zero + no implCodeHash → no check needed
  try {
    const implAddr = await readEip1967Impl(url, token.address, fetchImpl, timeoutMs);
    if (implAddr) {
      // Token IS a proxy on-chain.
      if (!token.implCodeHash) {
        errors.push(
          `${label}: proxy detected on-chain (EIP-1967 implementation slot → ${implAddr}) ` +
          `but implCodeHash is not pinned. The proxy shell codeHash cannot cover the ` +
          `implementation — run \`npm run capture:codehashes\` to pin it.`
        );
      } else {
        // implCodeHash present — verify the implementation.
        const implCode = await getCode(url, implAddr, fetchImpl, timeoutMs);
        if (!implCode || implCode === '0x') {
          errors.push(
            `${label}: implementation at ${implAddr} has no code`
          );
        } else {
          const implHash = keccak256(implCode);
          if (implHash.toLowerCase() !== String(token.implCodeHash).toLowerCase()) {
            errors.push(
              `${label}: implementation ${implAddr} code keccak256 ${implHash} ` +
              `!= pinned implCodeHash ${token.implCodeHash} ` +
              `(implementation was upgraded or replaced)`
            );
          }
        }
      }
    } else {
      // Slot is zero — not a proxy. If the entry declares implCodeHash that is
      // inconsistent: either the implementation was cleared or the address was
      // substituted. Either case is a hard error.
      if (token.implCodeHash) {
        errors.push(
          `${label}: entry declares implCodeHash but on-chain EIP-1967 slot is zero ` +
          `— implementation cleared or address substituted`
        );
      }
    }
  } catch (e) {
    errors.push(`${label}: EIP-1967 proxy slot check failed: ${e.message}`);
  }

  return { errors, warnings };
}

/**
 * Check a single contract entry: code must exist on its declared chain.
 *
 * codeHash (when present): verifies bytecode type — keccak256(runtime bytecode)
 * pins "the expected contract type is deployed here." A mismatch is a hard
 * error; absent → warning that bytecode type is not pinned. Note: for
 * non-token contracts there is no symbol/name cross-check, so codeHash is the
 * primary type check, but it pins type, not a unique instance.
 *
 * EIP-1967 proxy detection (always): the implementation slot (0x360894...) is
 * probed unconditionally via eth_getStorageAt. If it is nonzero the address IS
 * a proxy on-chain:
 *   - implCodeHash present → fetch impl code, keccak256 it, hard-error on
 *     mismatch (implementation was upgraded or replaced).
 *   - implCodeHash absent  → HARD ERROR: proxy detected but implementation not
 *     pinned. A proxy's codeHash only covers the shell; an unverified
 *     implementation can be swapped without touching the shell hash. This cannot
 *     be bypassed by omitting implCodeHash from the JSON — the chain itself
 *     reports the non-zero slot.
 * If the slot is zero (not a proxy) → implCodeHash must be absent; a declared
 * implCodeHash is a HARD ERROR (implementation cleared or address substituted).
 *
 * Returns { errors: string[], warnings: string[] }.
 *
 * With `rethrowRpcFailures`, an RPC failure while reading the EIP-1967 slot or the
 * implementation's code is thrown (tagged `rpcFailure`), as one reading the contract's own code
 * already is, instead of being reported as a registry error. Any other exception in the proxy
 * check, such as malformed implementation code, is still an error on this row
 * ("EIP-1967 proxy slot check failed"), and the function returns normally. Malformed code at the
 * contract's own address is not caught here: keccak256 throws to the caller. With `errors`, errors are pushed
 * into that list as they are found (and it is the returned `errors`), so a caller keeps them
 * even when a later read throws.
 */
async function checkContractCode(url, contract, projectSlug, fetchImpl, timeoutMs, { rethrowRpcFailures = false, errors: sink } = {}) {
  const errors = sink || [];
  const warnings = [];
  const label = `${projectSlug}/${contract.name} (${contract.address})`;
  const code = await getCode(url, contract.address, fetchImpl, timeoutMs);
  if (!code || code === '0x') {
    errors.push(`${label}: no contract code at address on chain ${contract.chainId}`);
    return { errors, warnings };
  }

  // The bytes checked here are returned, so a caller analyses the same code (Neon substitute R4 1).
  let implCode;

  // Bytecode-type pin (proxy shell or non-proxy contract).
  if (contract.codeHash) {
    const onChainHash = keccak256(code);
    if (onChainHash.toLowerCase() !== String(contract.codeHash).toLowerCase()) {
      errors.push(
        `${label}: on-chain code keccak256 ${onChainHash} != pinned codeHash ${contract.codeHash} ` +
        `(wrong contract type or stale pin)`
      );
    }
  } else {
    warnings.push(
      `${label}: no codeHash pin — bytecode type is not pinned. ` +
      `Capture one with \`npm run capture:codehashes\` to detect contract-type substitution.`
    );
  }

  // EIP-1967 proxy detection: always probe the implementation slot so the
  // on-chain proxy shape — not the JSON — determines whether implCodeHash is
  // required. An entry without implCodeHash cannot bypass this by simply
  // omitting the field; the slot value comes from the chain itself.
  try {
    const implAddr = await readEip1967Impl(url, contract.address, fetchImpl, timeoutMs);
    if (implAddr) {
      // Address IS a proxy on-chain.
      if (!contract.implCodeHash) {
        errors.push(
          `${label}: proxy detected on-chain (EIP-1967 implementation slot → ${implAddr}) ` +
          `but implCodeHash is not pinned. The proxy shell codeHash cannot cover the ` +
          `implementation — run \`npm run capture:codehashes\` to pin it.`
        );
      } else {
        // implCodeHash present — verify the implementation.
        implCode = await getCode(url, implAddr, fetchImpl, timeoutMs);
        if (!implCode || implCode === '0x') {
          errors.push(
            `${label}: implementation at ${implAddr} has no code`
          );
        } else {
          const implHash = keccak256(implCode);
          if (implHash.toLowerCase() !== String(contract.implCodeHash).toLowerCase()) {
            errors.push(
              `${label}: implementation ${implAddr} code keccak256 ${implHash} ` +
              `!= pinned implCodeHash ${contract.implCodeHash} ` +
              `(implementation was upgraded or replaced)`
            );
          }
        }
      }
    } else {
      // Slot is zero — not a proxy. If the entry declares implCodeHash that is
      // inconsistent: either the implementation was cleared or the address was
      // substituted. Either case is a hard error.
      if (contract.implCodeHash) {
        errors.push(
          `${label}: entry declares implCodeHash but on-chain EIP-1967 slot is zero ` +
          `— implementation cleared or address substituted`
        );
      }
    }
  } catch (e) {
    if (rethrowRpcFailures && e.rpcFailure) throw e;
    errors.push(`${label}: EIP-1967 proxy slot check failed: ${e.message}`);
  }

  return { errors, warnings, code, implCode };
}

/**
 * Run on-chain cross-checks over the provided tokens and contract entries.
 *
 * @param {Object} options
 * @param {Array} options.tokens - token JSON objects (must carry chainId)
 * @param {Array} options.contracts - { projectSlug, contract } pairs
 * @param {Function} [options.fetchImpl] - injectable fetch (defaults to global)
 * @param {number} [options.timeoutMs]
 * @param {boolean} [options.strictTestnet] - if true, 206 RPC outage is fatal
 * @param {Function} [options.log] - logger-like { error, warn, info, success }
 * @returns {{ errors: number, warnings: number, skippedChains: number[] }}
 */
async function runOnchainChecks(options) {
  const {
    tokens = [],
    contracts = [],
    fetchImpl = globalThis.fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    strictTestnet = process.env.ONCHAIN_STRICT_TESTNET === '1',
    log = console,
  } = options;

  if (typeof fetchImpl !== 'function') {
    throw new Error('global fetch is unavailable; pass options.fetchImpl');
  }

  let errors = 0;
  let warnings = 0;
  const skippedChains = [];

  // Group all entries by chainId so we resolve each RPC once.
  const byChain = new Map();
  for (const t of tokens) {
    if (!byChain.has(t.chainId)) byChain.set(t.chainId, { tokens: [], contracts: [] });
    byChain.get(t.chainId).tokens.push(t);
  }
  for (const c of contracts) {
    const cid = c.contract.chainId;
    if (!byChain.has(cid)) byChain.set(cid, { tokens: [], contracts: [] });
    byChain.get(cid).contracts.push(c);
  }

  for (const chainId of [...byChain.keys()].sort((a, b) => a - b)) {
    const group = byChain.get(chainId);
    const count = group.tokens.length + group.contracts.length;
    (log.info || log.log)(`\nOn-chain checks for chain ${chainId} (${count} entr${count === 1 ? 'y' : 'ies'})`);

    let rpcUrl;
    try {
      rpcUrl = await resolveCheckedRpc(chainId, fetchImpl, timeoutMs);
    } catch (e) {
      // Tolerance is for testnet RPC *unreachability* only. A reachable
      // endpoint answering with the wrong chainId or a malformed value
      // stays fatal even on testnet — otherwise a mis-set TESTNET_RPC_URL
      // pointing at mainnet would silently skip every 206 check and pass.
      // A rate limit that outlasts the retries, or a refusal, stays fatal too: the endpoint is up
      // (issue #167).
      const tolerate = chainId === TESTNET_CHAIN_ID && !strictTestnet && isOutage(e);
      if (tolerate) {
        skippedChains.push(chainId);
        warnings++;
        (log.warn || log.log)(
          `\n⚠️  SKIPPING on-chain checks for testnet chain ${chainId}: RPC unavailable (${e.message}). ` +
          'Testnet RPC outages are tolerated; re-run when the endpoint is back, or set ' +
          'ONCHAIN_STRICT_TESTNET=1 to make this fatal.'
        );
        continue;
      }
      if (e.badAnswer) {
        (log.error || log.log)(`\n❌ Chain ${chainId} RPC is misconfigured (an endpoint answered another chain's ID or a malformed value): ${e.message}`);
      } else if (e.rateLimited) {
        (log.error || log.log)(`\n❌ Chain ${chainId} RPC still rate-limited after the retries; its entries were not checked: ${e.message}`);
      } else if (e.refused) {
        (log.error || log.log)(`\n❌ Chain ${chainId} RPC refused with a JSON-RPC error; its entries were not checked: ${e.message}`);
      } else {
        (log.error || log.log)(`\n❌ Chain ${chainId} RPC unreachable and not tolerated: ${e.message}`);
      }
      errors++;
      continue;
    }

    for (const token of group.tokens) {
      try {
        const result = await checkToken(rpcUrl, token, fetchImpl, timeoutMs);
        result.errors.forEach(msg => { errors++; (log.error || log.log)(`  ❌ ${msg}`); });
        result.warnings.forEach(msg => { warnings++; (log.warn || log.log)(`  ⚠️  ${msg}`); });
        if (!result.errors.length) {
          (log.success || log.info || log.log)(`  ✓ ${token.symbol} (${token.address})`);
        }
      } catch (e) {
        errors++;
        (log.error || log.log)(`  ❌ ${token.symbol} (${token.address}): on-chain check failed: ${e.message}`);
      }
    }

    for (const { projectSlug, contract } of group.contracts) {
      try {
        const result = await checkContractCode(rpcUrl, contract, projectSlug, fetchImpl, timeoutMs);
        result.errors.forEach(msg => { errors++; (log.error || log.log)(`  ❌ ${msg}`); });
        result.warnings.forEach(msg => { warnings++; (log.warn || log.log)(`  ⚠️  ${msg}`); });
        if (!result.errors.length) {
          (log.success || log.info || log.log)(`  ✓ ${projectSlug}/${contract.name} (${contract.address})`);
        }
      } catch (e) {
        errors++;
        (log.error || log.log)(`  ❌ ${projectSlug}/${contract.name} (${contract.address}): on-chain check failed: ${e.message}`);
      }
    }
  }

  return { errors, warnings, skippedChains };
}

module.exports = {
  runOnchainChecks,
  // exported for unit testing
  decodeAbiString,
  parseHexInt,
  probeEndpoint,
  resolveCheckedRpc,
  checkToken,
  checkContractCode,
  getCode,
  blockNumber,
  ethCall,
  rpcUrlsForChain,
  SELECTOR_DECIMALS,
  SELECTOR_SYMBOL,
  SELECTOR_NAME,
  EIP1967_IMPL_SLOT,
  readEip1967Impl,
  parseEip1967Slot,
  DEFAULT_MAX_RETRIES,
  DEFAULT_RETRY_BASE_MS,
  classifyRpcError,
  isOutage,
  retryDelayMs,
  waitToRetry,
  MAX_RETRY_DELAY_MS,
};
