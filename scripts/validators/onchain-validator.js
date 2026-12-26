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
 * match to establish per-instance identity — codeHash alone is not sufficient
 * for tokens. name() must match too (see LABELLED_NAMES for the one exception).
 * A token with a value for only one of them (the other fails on chain, such as a
 * revert, or returns nothing) is accepted on that one, with a warning, and reported
 * as not fully checked. A token with a value for neither is a HARD ERROR even when
 * a codeHash matches.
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
 * A chain's checks stop at its first RPC failure that outlasts the retries, because every
 * later read would wait through the same retries. The entries left unread are named. For
 * testnet (206) an outage, at the start or partway, is a loud warning rather than an error,
 * because the public testnet RPC reboots. An RPC still rate-limited after the retries (HTTP
 * 429, or a JSON-RPC rate-limit error), or refusing with any other JSON-RPC error or an HTTP
 * 4xx, is up, not down, so that fails the run on either chain. So does any mainnet (207)
 * failure. A failed execution, such as a revert, is the contract's answer, not an RPC failure.
 */

const path = require('path');
const { keccak256 } = require('ethers');

const {
  VALID_CHAIN_IDS,
  TESTNET_CHAIN_ID,
  RPC_URLS_BY_CHAIN_ID,
} = require('../utils/constants');
const { rpcOrigin, hideRpcUrl, hideRpcUrlInError } = require('../utils/rpc-origin');
const { rowKey } = require('../utils/registry-rows');

// ERC-20 read selectors (computed once; avoids pulling a full ABI/ethers
// Interface just for the constant 4-byte selectors).
const SELECTOR_DECIMALS = '0x313ce567'; // decimals()
const SELECTOR_SYMBOL = '0x95d89b41';   // symbol()
const SELECTOR_NAME = '0x06fdde03';     // name()

// Names the registry lists with a label, by chain and address. VIN is "VINUHUB" on chain, which the
// duplicate-name check in validate.js would take for VinuHub, another token. A label allowed on every
// token would let a copied name past that check.
const LABELLED_NAMES = new Map([
  ['207 0x6109835364eda2c43caa8981681e75782c13566c', { onChain: 'VINUHUB', listed: 'VINUHUB (Legacy)' }],
]);

// EIP-1967 transparent/UUPS proxy implementation slot. It is read via
// eth_getStorageAt for every entry: a non-zero slot locates the implementation,
// whose bytecode hash must match the entry's required `implCodeHash`; a zero slot
// means the entry must not carry one.
const EIP1967_IMPL_SLOT =
  '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';

// A setting that is not a number would skip every retry, or never stop retrying.
function wholeNumberSetting(name, fallback) {
  const value = (process.env[name] || '').trim();
  if (!value) return fallback;
  if (!/^\d+$/.test(value)) throw new Error(`${name} must be a whole number, got ${JSON.stringify(value)}`);
  return Number(value);
}

const DEFAULT_TIMEOUT_MS = wholeNumberSetting('ONCHAIN_RPC_TIMEOUT_MS', 10_000);
// A rate limit in a JSON-RPC error: EIP-1474's "limit exceeded" code, 429 itself, or, under another
// code, a message that names a rate limit. "Limit exceeded" and "capacity exceeded" count only as
// the whole message ("block gas limit exceeded" is not a rate limit).
const RATE_LIMIT_RPC_CODES = new Set([-32005, 429]);
const RATE_LIMIT_RPC_MESSAGE = /\brate[ _-]?limit|too many requests|^((daily |request )?limit exceeded|capacity exceeded)\.?$/i;
// A failed execution, such as a revert: its message can repeat text the contract chose.
const EXECUTION_FAILED = /revert|invalid opcode|invalid jump|out of gas|stack (underflow|overflow)|stack limit reached|return data out of bounds|gas uint64 overflow/i;
// Invalid request, unknown method and invalid params: asking again cannot help.
const REQUEST_FAULT_CODES = new Set([-32600, -32601, -32602]);
const DEFAULT_MAX_RETRIES = wholeNumberSetting('ONCHAIN_RPC_MAX_RETRIES', 3);
const DEFAULT_RETRY_BASE_MS = wholeNumberSetting('ONCHAIN_RPC_RETRY_BASE_MS', 250);
const MAX_RETRY_DELAY_MS = 5_000;
// A server's Retry-After is followed up to this. Every RPC and explorer URL being rate-limited with
// it at once still ends within the workflows' job time limits.
const MAX_RETRY_AFTER_MS = 30_000;
// Ends a message about entries an RPC failure left unchecked.
const NOT_A_REGISTRY_ERROR = 'This is an RPC failure, not an error in the registry: re-run the check.';

/** The error for rows the change being checked adds or edits that an outage left unread. */
function unreadChange(chain, names) {
  return `${chain}: this change adds or edits ${names.join(', ')}, which could not be read, and nothing else checks such a row on chain: re-run the check`;
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function retryDelayMs(response, attempt, baseMs) {
  const retryAfter = response?.headers && typeof response.headers.get === 'function'
    ? response.headers.get('retry-after')
    : null;
  if (retryAfter !== null) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(seconds * 1000, MAX_RETRY_AFTER_MS);
    }
  }
  return Math.min(baseMs * (2 ** attempt), MAX_RETRY_DELAY_MS);
}

/**
 * What a JSON-RPC reply's `error` says: 'execution' (a failed `eth_call` execution, so about the
 * contract), 'rateLimit', 'refusal' (any other JSON-RPC error: the RPC is up but does not answer
 * the call), or 'outage' for an `error` that is not an object, such as a gateway's plain text.
 */
function classifyRpcError(error, method) {
  const standard = typeof error === 'object' && !Array.isArray(error);
  const { code, message, data } = standard ? error : { message: typeof error === 'string' ? error : JSON.stringify(error) };
  if (method === 'eth_call' && (code === 3 || code === -32015 || EXECUTION_FAILED.test(String(message)) || (typeof data === 'string' && EXECUTION_FAILED.test(data)))) return 'execution';
  if (RATE_LIMIT_RPC_CODES.has(code) || RATE_LIMIT_RPC_MESSAGE.test(String(message).trim())) return 'rateLimit';
  return standard ? 'refusal' : 'outage';
}

/**
 * What one HTTP reply to a JSON-RPC call says, for both RPC clients (this one, and
 * package-validator's for other chains). A usable reply gives only `{ body }`. Any other gives its
 * `kind` (as `classifyRpcError`), the `reason` to log, whether to `retry` it, and the JSON-RPC
 * `error` if it holds one, which is read on any status but 429. Without one, a 5xx or a body that
 * is not JSON is an outage, and any other status that is not a 2xx a refusal.
 */
function classifyReply(status, text, method) {
  if (status === 429) return { kind: 'rateLimit', reason: 'HTTP 429', retry: true };
  let body;
  try { body = JSON.parse(text); } catch { /* not JSON: left undefined */ }
  if (body?.error) {
    const { error } = body;
    const kind = classifyRpcError(error, method);
    const retry = kind === 'rateLimit' || (kind !== 'execution' && !REQUEST_FAULT_CODES.has(error.code));
    return { kind, reason: `JSON-RPC error ${error.code ?? 'unknown'}`, retry, error };
  }
  if (status >= 500) return { kind: 'outage', reason: `HTTP ${status}`, retry: true };
  if (status < 200 || status > 299) return { kind: 'refusal', reason: `HTTP ${status}`, retry: false };
  if (body === undefined) return { kind: 'outage', reason: 'response is not JSON', retry: true };
  return { body };
}

/** Whether an RPC failure is an outage: the RPC did not answer wrongly, rate-limit or refuse. */
function isOutage(error) {
  return !error?.badAnswer && !error?.rateLimited && !error?.refused;
}

/** Waits before retry number `attempt` + 1 of a request, and logs it to stderr. */
async function waitToRetry(response, attempt, { url, method, reason, maxRetries = DEFAULT_MAX_RETRIES, baseMs = DEFAULT_RETRY_BASE_MS, wait = sleep }) {
  const delay = retryDelayMs(response, attempt, baseMs);
  console.warn(`RETRY ${attempt + 1}/${maxRetries} ${method} at ${rpcOrigin(url)}: ${hideRpcUrl(reason, url)}, waiting ${delay} ms`);
  await wait(delay);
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
 * Minimal JSON-RPC POST with an abort timeout and bounded backoff retries on a timeout, a dropped
 * connection and the replies `classifyReply` says to retry, each retry logged to stderr. Returns
 * the `result` field or throws. The error is tagged `rpcFailure`, plus `rateLimited` or `refused`
 * when that is what the last answer was, so a caller can tell them from an outage. A failed
 * execution is the contract's answer, so its error has none of these tags. Injectable `fetchImpl`
 * keeps the module unit-testable without a network.
 */
async function rawJsonRpc(url, method, params, fetchImpl, timeoutMs) {
  for (let attempt = 0; ; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let response;
    let text;
    let failure;
    try {
      response = await fetchImpl(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
        signal: controller.signal,
      });
      text = await response.text();
    } catch (e) {
      failure = e?.name === 'AbortError' ? new Error(`${method} timed out after ${timeoutMs}ms`)
        : e instanceof Error ? e : new Error(String(e));
    } finally {
      clearTimeout(timer);
    }
    const { kind, reason, retry, error, body } = failure
      ? { kind: 'outage', reason: failure.message, retry: true }
      : classifyReply(response.status, text, method);
    // A body of `null` is valid JSON with no result: a malformed answer, not an outage.
    if (!kind) return body?.result;
    if (retry && attempt < DEFAULT_MAX_RETRIES) {
      await waitToRetry(response, attempt, { url, method, reason });
      continue;
    }
    const message = error ? `${method} ${reason}: ${error.message ?? (typeof error === 'string' ? error : '')}`
      : reason.startsWith('HTTP') ? `${reason} ${response.statusText ?? ''}` : `${method}: ${reason}`;
    // Every failure here but a failed execution is the RPC's, not the registry's: tag it so a
    // caller can tell an outage from a mismatch (Codex review of #131, R2 1 and 3).
    const err = Object.assign(failure || new Error(message.trim()), {
      rpcFailure: kind !== 'execution', rateLimited: kind === 'rateLimit', refused: kind === 'refusal',
    });
    hideRpcUrlInError(err, url);
    throw err;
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
    if (len === 0) return null;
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
  err.rpcFailure = !sawBadAnswer;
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
 * Check a single token against its chain. Returns { errors: [], warnings: [] }, the lists given
 * as the last argument if any, so a caller keeps what was found when an RPC failure is thrown.
 * Its `unchecked` list gets a line for a token accepted on only one of symbol() and name().
 *
 * Per-instance identity rule (fail-closed):
 *   Because multiple token contracts can share the same runtime bytecode (e.g.
 *   bridged tokens deployed from the same factory), codeHash alone cannot
 *   distinguish instances. Per-instance identity for ERC-20 tokens therefore
 *   requires at least one cleanly-decoded matching on-chain string: symbol()
 *   and then name(). A mismatch of either is a HARD ERROR. One that fails on
 *   chain or returns nothing is a warning, and the other must match. Neither
 *   giving a value is also a HARD ERROR — there is no instance-level signal and
 *   decimals+code alone are forgeable. An RPC failure reading either is
 *   thrown: a value that was not read must not become a pass.
 *
 *   codeHash (when present) verifies bytecode type and hard-errors on a type
 *   mismatch, but does NOT count as the per-instance identity signal for tokens.
 */
async function checkToken(url, token, fetchImpl, timeoutMs, { errors = [], warnings = [], unchecked = [] } = {}) {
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
    if (e.rpcFailure) throw e;
    errors.push(`${label}: decimals() call failed: ${e.message}`);
  }

  // A string getter's decoded value, or null, with a warning, when it fails on chain or returns
  // nothing.
  const readString = async (getter, selector) => {
    let raw;
    try {
      raw = await ethCall(url, token.address, selector, fetchImpl, timeoutMs);
    } catch (e) {
      if (e.rpcFailure) throw e;
      warnings.push(`${label}: ${getter} failed on chain: ${e.message}`);
      return null;
    }
    if (typeof raw !== 'string' || !/^0x([0-9a-f]{2})*$/i.test(raw)) {
      throw new Error(`${getter}: malformed answer ${JSON.stringify(raw)}`);
    }
    const value = decodeAbiString(raw);
    if (!value) warnings.push(`${label}: ${getter} returned ${raw === '0x' ? 'nothing (0x)' : 'an empty string'}`);
    return value;
  };

  // Per-instance identity: symbol(), then name().
  // A cleanly-decoded value that MISMATCHES is always a hard error.
  const onChainSymbol = await readString('symbol()', SELECTOR_SYMBOL);
  if (onChainSymbol && onChainSymbol.toUpperCase() !== token.symbol.toUpperCase()) {
    errors.push(
      `${label}: on-chain symbol "${onChainSymbol}" != declared "${token.symbol}"`
    );
    return { errors, warnings };
  }
  const onChainName = await readString('name()', SELECTOR_NAME);
  const exception = LABELLED_NAMES.get(`${token.chainId} ${token.address.toLowerCase()}`);
  const labelled = exception?.onChain === onChainName && exception?.listed === token.name;
  if (onChainName && onChainName !== token.name && !labelled) {
    errors.push(
      `${label}: on-chain name "${onChainName}" != declared "${token.name}"`
    );
  } else if (!onChainSymbol && !onChainName) {
    // Fail closed when NEITHER has a value: codeHash alone cannot distinguish instances of
    // identical-bytecode tokens.
    errors.push(
      `${label}: no per-instance identity — neither symbol() nor name() decoded to any ` +
      `value. decimals+codeHash alone cannot distinguish instances of ` +
      `identical-bytecode tokens. Fix the registry entry or investigate the address.`
    );
  } else if (!onChainSymbol || !onChainName) {
    const [accepted, missing] = onChainSymbol ? ['symbol()', 'name()'] : ['name()', 'symbol()'];
    unchecked.push(`${label}: accepted on ${accepted} alone, because ${missing} has no value on chain to compare`);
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
    if (e.rpcFailure) throw e;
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
 * An RPC failure at any read is thrown (tagged `rpcFailure`), not reported as a registry error.
 * Any other exception in the proxy check, such as malformed implementation code, is an error on
 * this row ("EIP-1967 proxy slot check failed"), and the function returns normally. Malformed code
 * at the contract's own address is not caught here: keccak256 throws to the caller. With `errors`
 * or `warnings`, they are pushed into that list as they are found (and it is the returned one), so
 * a caller keeps them even when a later read throws.
 */
async function checkContractCode(url, contract, projectSlug, fetchImpl, timeoutMs, { errors = [], warnings = [] } = {}) {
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
    if (e.rpcFailure) throw e;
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
 * @param {Function} [options.unchecked] - called with each warning about something left unchecked
 * @param {Function} [options.isNew] - whether the change being checked adds or edits a row, by its
 *   `rowKey` (utils/registry-rows.js): an outage that leaves such a row unread is an error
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
    unchecked = () => {},
    isNew = () => false,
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
    let rpcUrl;
    const entries = [
      ...group.tokens.map(token => ({
        name: token.symbol,
        address: token.address,
        check: found => checkToken(rpcUrl, token, fetchImpl, timeoutMs, found),
      })),
      ...group.contracts.map(({ projectSlug, contract }) => ({
        name: `${projectSlug}/${contract.name}`,
        address: contract.address,
        check: found => checkContractCode(rpcUrl, contract, projectSlug, fetchImpl, timeoutMs, found),
      })),
    ];
    const count = entries.length;
    // An RPC failure at the probe or partway: the entries from number `from` on were not checked.
    // Tolerance is for testnet RPC *unreachability* only. A reachable
    // endpoint answering with the wrong chainId or a malformed value
    // stays fatal even on testnet — otherwise a mis-set TESTNET_RPC_URL
    // pointing at mainnet would silently skip every 206 check and pass.
    // A rate limit that outlasts the retries, or a refusal, stays fatal too: the endpoint is up
    // (issue #167).
    const stop = (e, from) => {
      const left = entries.slice(from).map(entry => entry.name);
      const notChecked = `${left.length} of ${count} entries not checked (${left.join(', ')})`;
      if (chainId === TESTNET_CHAIN_ID && !strictTestnet && isOutage(e)) {
        skippedChains.push(chainId);
        warnings++;
        const line = `Testnet chain ${chainId} RPC unavailable, ${notChecked}: ${e.message}`;
        unchecked(line);
        (log.warn || log.log)(
          `\n⚠️  ${line}. Testnet RPC outages are tolerated; re-run when the endpoint is back, or set ` +
          'ONCHAIN_STRICT_TESTNET=1 to make this fatal.'
        );
        const mine = entries.slice(from).filter(entry => isNew(rowKey(chainId, entry.name, entry.address)));
        if (mine.length) {
          errors++;
          (log.error || log.log)(`\n❌ ${unreadChange(`Chain ${chainId}`, mine.map(entry => entry.name))}`);
        }
        return;
      }
      errors++;
      const why = e.badAnswer ? "is misconfigured (an endpoint answered another chain's ID or a malformed value)"
        : e.rateLimited ? 'still rate-limited after the retries'
        : e.refused ? 'refused the request' : 'unreachable and not tolerated';
      (log.error || log.log)(`\n❌ Chain ${chainId} RPC ${why}, ${notChecked}: ${e.message}${e.badAnswer ? '' : `. ${NOT_A_REGISTRY_ERROR}`}`);
    };
    (log.info || log.log)(`\nOn-chain checks for chain ${chainId} (${count} entr${count === 1 ? 'y' : 'ies'})`);

    try {
      rpcUrl = await resolveCheckedRpc(chainId, fetchImpl, timeoutMs);
    } catch (e) {
      stop(e, 0);
      continue;
    }

    for (const [i, { name, address, check }] of entries.entries()) {
      const found = { errors: [], warnings: [], unchecked: [] };
      let failure;
      try {
        await check(found);
      } catch (e) {
        if (e.rpcFailure) failure = e;
        else found.errors.push(`${name} (${address}): on-chain check failed: ${e.message}`);
      }
      found.errors.forEach(msg => { errors++; (log.error || log.log)(`  ❌ ${msg}`); });
      found.warnings.forEach(msg => { warnings++; (log.warn || log.log)(`  ⚠️  ${msg}`); });
      found.unchecked.forEach(msg => unchecked(msg));
      if (failure) {
        stop(failure, i);
        break;
      }
      if (!found.errors.length) (log.success || log.info || log.log)(`  ✓ ${name} (${address})`);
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
  classifyReply,
  NOT_A_REGISTRY_ERROR,
  unreadChange,
  isOutage,
  retryDelayMs,
  waitToRetry,
};
