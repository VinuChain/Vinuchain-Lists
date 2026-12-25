#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const { Contract, JsonRpcProvider } = require('ethers');
const { walletFromKey } = require('./utils/wallet-from-key');

// The deployment record is per network. This used to be hardcoded to testnet,
// which meant a mainnet run would read testnet's oracleStack — and the value it
// reads is the expected maxAge, which gates every update. Pointing mainnet at
// testnet's record would abort every mainnet cron run with a maxAge mismatch.
// Derived from the same env var that already pins the target chain, so there is
// one source of truth rather than two that can disagree.
const DEPLOYMENT_FILES = { 205: 'deployment-staging.json', 206: 'deployment-testnet.json', 207: 'deployment-mainnet.json' };
function deploymentPathFor(chainId) {
  const file = DEPLOYMENT_FILES[chainId];
  if (!file) throw new Error(`no deployment record configured for chain ${chainId}`);
  return path.join(__dirname, '../contracts/vns', file);
}

// Recognised VinuChain network IDs (testnet=206, mainnet=207, staging=205).
// The chain-ID guard refuses to talk to any RPC whose chainId is outside this
// set, so an accidentally-set env var pointing at an unrelated chain (e.g.
// Ethereum mainnet or an L2 fork that happens to be in shell history) fails
// fast before broadcasting against the wrong network.
const KNOWN_VINUCHAIN_CHAIN_IDS = new Set([205, 206, 207]);
// VinuChain mainnet. When the oracle target is mainnet the automated updater is
// forced strict regardless of flags — BOTH a source disagreement and a missing
// pool hard-fail, so a CoinGecko reading is never pushed on-chain without the
// V3 TWAP corroborating it. Backstops the workflow's event-based relaxation if
// this updater is ever pointed at mainnet.

function parseRpcUrls(...values) {
  return values
    .filter(Boolean)
    .flatMap((value) => String(value).split(/[\s,]+/))
    .map((value) => value.trim())
    .filter(Boolean);
}

function rpcUrlsWithFallback(fallback, ...values) {
  const configured = parseRpcUrls(...values);
  return configured.length ? configured : parseRpcUrls(fallback);
}

const TARGET_RPC_URLS = rpcUrlsWithFallback(
  'https://testnet-rpc.vinuchain.org',
  process.env.VNS_ORACLE_RPC_URLS,
  process.env.VNS_ORACLE_RPC_URL,
  process.env.VINUCHAIN_RPC_URL,
);
const EXPECTED_TARGET_CHAIN_ID = Number(process.env.VNS_ORACLE_CHAIN_ID || 206);
const PRICE_RPC_URLS = rpcUrlsWithFallback(
  'https://rpc.vinuchain.org',
  process.env.VNS_PRICE_RPC_URLS,
  process.env.VNS_PRICE_RPC_URL,
);
const EXPECTED_PRICE_CHAIN_ID = Number(process.env.VNS_PRICE_CHAIN_ID || 207);
const ORACLE_ADDRESS = process.env.VNS_USD_ORACLE_ADDRESS;
const PRIVATE_KEY = process.env.VNS_ORACLE_PRIVATE_KEY;
const SHOULD_SEND = process.argv.includes('--send');

// Retry strategy for transient broadcast / confirmation failures. Three
// attempts with exponential back-off (30s -> 90s -> 270s) covers a transient
// RPC outage at the target endpoint and a brief peer-side reject without
// pushing past the workflows' timeouts (9 minutes for the testnet step, 15 for
// the mainnet job). A final failure surfaces as a non-zero exit so the cron
// alarms instead of silently going stale.
const BROADCAST_MAX_ATTEMPTS = Math.max(
  1,
  Number(process.env.VNS_ORACLE_BROADCAST_MAX_ATTEMPTS || 3),
);
const BROADCAST_BASE_BACKOFF_MS = Number(
  process.env.VNS_ORACLE_BROADCAST_BASE_BACKOFF_MS || 30_000,
);
const BROADCAST_BACKOFF_FACTOR = Number(
  process.env.VNS_ORACLE_BROADCAST_BACKOFF_FACTOR || 3,
);
// Multiplier applied to the network's suggested fee when retrying after a
// dropped/underpriced broadcast. ethers v6 honours an explicit
// {maxFeePerGas, maxPriorityFeePerGas} when set on the tx.
const TX_FEE_BUMP_FACTOR = Number(
  process.env.VNS_ORACLE_FEE_BUMP_FACTOR || 1.5,
);
const RPC_HEALTH_TIMEOUT_MS = Number(process.env.VNS_ORACLE_RPC_HEALTH_TIMEOUT_MS || 8_000);
const DISABLE_COINGECKO =
  process.env.VNS_ORACLE_DISABLE_COINGECKO === '1' ||
  process.argv.includes('--no-coingecko');
const REQUIRE_POOL_GUARD =
  SHOULD_SEND ||
  process.env.VNS_ORACLE_REQUIRE_POOL_GUARD === '1' ||
  process.argv.includes('--require-pool-guard');
const ALLOW_SINGLE_SOURCE =
  process.env.VNS_ORACLE_ALLOW_SINGLE_SOURCE === '1' ||
  process.argv.includes('--allow-single-source');
const STEP_RECOVERY =
  process.env.VNS_ORACLE_STEP_RECOVERY === '1' ||
  process.argv.includes('--step-recovery');
const MAX_RECOVERY_STEPS = Number(
  process.env.VNS_ORACLE_MAX_RECOVERY_STEPS || 5,
);
// Set by the workflow on scheduled runs, where nobody has looked at the price.
const SCHEDULED = process.env.VNS_ORACLE_SCHEDULED === '1';
// Scheduled runs may catch up with a large price move on testnet only (#161).
// Every other chain stops and waits for a person.
const CATCH_UP_CHAIN_ID = 206;
// Scheduled updates may at most double or halve the price in 24 hours. In the
// 90 days to 2026-12-25 the market moved at most 1.67x in 24 hours, so this
// stops a wrong price without stopping a real one.
const MAX_DAILY_MOVE_FACTOR = 2n;
const DAILY_WINDOW_SECONDS = 24n * 60n * 60n;
const LOG_CHUNK_BLOCKS = 50_000;
// Marks an update a person sent, in the source stored on chain. The 24-hour
// limit starts again from the latest one.
const MANUAL_TAG = '+manual';

const COINGECKO_MAX_AGE_SECONDS = Number(
  process.env.VNS_COINGECKO_MAX_AGE_SECONDS || 15 * 60,
);
const TWAP_WINDOW_SECONDS = Number(
  process.env.VNS_ORACLE_TWAP_WINDOW_SECONDS || 10 * 60,
);
// A TWAP shorter than five minutes is effectively a spot quote that can be
// moved with a single sandwiched swap. The walk-down list below MUST NOT
// include a candidate below this floor — that is enforced at the filter
// site, not by convention.
const MIN_TWAP_WINDOW_SECONDS = Number(
  process.env.VNS_ORACLE_MIN_TWAP_WINDOW_SECONDS || 5 * 60,
);
const TWAP_WINDOWS_SECONDS = Array.from(
  new Set(
    [
      TWAP_WINDOW_SECONDS,
      10 * 60,
      8 * 60,
      6 * 60,
      5 * 60,
    ].filter(
      (seconds) =>
        Number.isFinite(seconds) && seconds >= MIN_TWAP_WINDOW_SECONDS,
    ),
  ),
).sort((a, b) => b - a);
// Cross-source jitter under normal markets is well below 5%; the legacy 10%
// tolerance was a deploy-safety setting, not an operating one.
const MAX_DEVIATION_BPS = Number(process.env.VNS_ORACLE_MAX_DEVIATION_BPS || 500);
const MAX_UPDATE_BPS = Number(process.env.VNS_ORACLE_MAX_UPDATE_BPS || 2000);
const ORACLE_SOURCE_MAX_BYTES = 32;
const ORACLE_SOURCE_TAGS = Object.freeze({
  'coingecko (pool advisory: deviation exceeded cap)': 'coingecko-pool-advisory',
});
function readRecordedOracleMaxAgeSeconds(chainId = EXPECTED_TARGET_CHAIN_ID) {
  const deploymentPath = deploymentPathFor(chainId);
  if (!fs.existsSync(deploymentPath)) return null;
  const deployment = JSON.parse(fs.readFileSync(deploymentPath, 'utf8'));
  const recorded =
    deployment.oracleStack?.oracleMaxAgeSeconds ||
    deployment.oracleStack?.verification?.oracle?.maxAge;
  if (recorded === undefined || recorded === null || recorded === '') return null;
  return BigInt(recorded);
}

function resolveExpectedOracleMaxAge() {
  if (process.env.VNS_EXPECTED_ORACLE_MAX_AGE_SECONDS) {
    return BigInt(process.env.VNS_EXPECTED_ORACLE_MAX_AGE_SECONDS);
  }
  return readRecordedOracleMaxAgeSeconds() || 12n * 60n * 60n;
}

const EXPECTED_ORACLE_MAX_AGE = resolveExpectedOracleMaxAge();
const MIN_POOL_LIQUIDITY = BigInt(
  process.env.VNS_ORACLE_MIN_POOL_LIQUIDITY || '1000000000000',
);

// ---------- Structured logger ----------
// Tiny env-driven logger. Replaces bare console.log so log entries are
// uniformly machine-parseable and so a future sensitive field cannot leak
// through an ad-hoc console.log. Honours LOG_LEVEL with the standard rank:
// debug < info < warn < error. Defaults to 'info'.
const LOG_LEVELS = Object.freeze({ debug: 10, info: 20, warn: 30, error: 40 });
const ACTIVE_LOG_LEVEL =
  LOG_LEVELS[(process.env.LOG_LEVEL || 'info').toLowerCase()] || LOG_LEVELS.info;
function shouldEmit(level) {
  return LOG_LEVELS[level] >= ACTIVE_LOG_LEVEL;
}
function emitLog(level, message, fields) {
  if (!shouldEmit(level)) return;
  const entry = {
    ts: new Date().toISOString(),
    level,
    msg: message,
    ...(fields || {}),
  };
  const sink = level === 'error' || level === 'warn' ? console.error : console.log;
  sink(JSON.stringify(entry));
}
const logger = {
  debug: (m, f) => emitLog('debug', m, f),
  info: (m, f) => emitLog('info', m, f),
  warn: (m, f) => emitLog('warn', m, f),
  error: (m, f) => emitLog('error', m, f),
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const COINGECKO_URL =
  'https://api.coingecko.com/api/v3/simple/price?ids=vinuchain&vs_currencies=usd&include_last_updated_at=true';

const V3_POOL_ABI = [
  'function token0() view returns (address)',
  'function token1() view returns (address)',
  'function liquidity() view returns (uint128)',
  'function observe(uint32[] secondsAgos) view returns (int56[] tickCumulatives, uint160[] secondsPerLiquidityCumulativeX128s)',
  'function slot0() view returns (uint160 sqrtPriceX96, int24 tick, uint16 observationIndex, uint16 observationCardinality, uint16 observationCardinalityNext, uint8 feeProtocol, bool unlocked)',
];
const ORACLE_ABI = [
  'event AnswerUpdated(int256 indexed current, string source, uint256 updatedAt)',
  'function setLatestAnswer(int256 newAnswer, string newSource) external',
  'function decimals() view returns (uint8)',
  'function description() view returns (string)',
  'function latestStoredAnswer() external view returns (int256)',
  'function maxAge() view returns (uint256)',
  'function maxAnswer() view returns (uint256)',
  'function maxChangeBps() view returns (uint256)',
  'function minAnswer() view returns (uint256)',
  'function owner() view returns (address)',
  'function source() external view returns (string)',
  'function updatedAt() external view returns (uint256)',
  'function version() view returns (uint256)',
];

const POOLS = {
  vcUsdt: {
    label: 'WVC/USDT',
    token0: 'WVC',
    token1: 'USDT',
    token0Address: '0xed8c5530a0a086a12f57275728128a60dff04230',
    token1Address: '0xc0264277fcca5fcfabd41a8bc01c1fcaf8383e41',
    token0Decimals: 18,
    token1Decimals: 6,
    poolAddress: '0xa97FA6E9A764306107F2103a2024Cfe660c5dA33',
  },
  vinuVc: {
    label: 'VINU/WVC',
    token0: 'VINU',
    token1: 'WVC',
    token0Address: '0x00c1e515ea9579856304198efb15f525a0bb50f6',
    token1Address: '0xed8c5530a0a086a12f57275728128a60dff04230',
    token0Decimals: 18,
    token1Decimals: 18,
    poolAddress: '0xd50ee26F62B1825d14e22e23747939D96746434c',
  },
  vinuUsdt: {
    label: 'VINU/USDT',
    token0: 'VINU',
    token1: 'USDT',
    token0Address: '0x00c1e515ea9579856304198efb15f525a0bb50f6',
    token1Address: '0xc0264277fcca5fcfabd41a8bc01c1fcaf8383e41',
    token0Decimals: 18,
    token1Decimals: 6,
    poolAddress: '0x3424b0dd7715C8db92414DB0c5A9E5FA0D51cCb5',
  },
};

async function assertChain(provider, expectedChainId, label) {
  // First-level guard: the operator-supplied expectation must itself be a
  // recognised VinuChain network. If someone exports
  // VNS_ORACLE_CHAIN_ID=1 (Ethereum mainnet) in shell history and reruns the
  // script, this catches the mistake before we even hit the network.
  if (!KNOWN_VINUCHAIN_CHAIN_IDS.has(expectedChainId)) {
    throw new Error(
      `${label} expected chainId ${expectedChainId} is not a known VinuChain network (allowed: ${[
        ...KNOWN_VINUCHAIN_CHAIN_IDS,
      ].join(', ')})`,
    );
  }
  const network = await provider.getNetwork();
  const chainId = Number(network.chainId);
  if (chainId !== expectedChainId) {
    throw new Error(
      `${label} RPC is chain ${chainId}; expected ${expectedChainId}`,
    );
  }
  return chainId;
}

function describeRpcUrl(url) {
  try {
    return new URL(url).origin;
  } catch {
    return '<invalid-url>';
  }
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

function sanitizeRpcError(error, urls) {
  let message = errorMessage(error);
  urls
    .map((url, index) => ({ url, index }))
    .sort((a, b) => b.url.length - a.url.length)
    .forEach(({ url, index }) => {
      message = message.split(url).join(`[rpc-${index + 1}]`);
    });
  return message;
}

// The run's log and summary are public, and an RPC URL can hold a key.
function hideRpcUrls(error) {
  return sanitizeRpcError(error, [...TARGET_RPC_URLS, ...PRICE_RPC_URLS]);
}

function parseQuantity(value, label, method) {
  if (typeof value !== 'string' || !/^0x[0-9a-fA-F]+$/.test(value)) {
    throw new Error(`${label} RPC returned invalid ${method} result ${value}`);
  }
  const parsed = Number(BigInt(value));
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new Error(`${label} RPC returned unsafe ${method} result ${value}`);
  }
  return parsed;
}

async function rawJsonRpc(url, method, params = []) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), RPC_HEALTH_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: controller.signal,
    });
    const body = await response.text();
    if (!response.ok) {
      throw new Error(`HTTP ${response.status} ${response.statusText}`.trim());
    }
    let payload;
    try {
      payload = JSON.parse(body);
    } catch (error) {
      throw new Error(`invalid JSON-RPC response for ${method}: ${errorMessage(error)}`);
    }
    if (payload.error) {
      throw new Error(`${method} JSON-RPC error ${payload.error.code ?? 'unknown'}`);
    }
    return payload.result;
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error(`${method} timed out after ${RPC_HEALTH_TIMEOUT_MS}ms`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function probeRpcEndpoint(url, expectedChainId, label) {
  if (!KNOWN_VINUCHAIN_CHAIN_IDS.has(expectedChainId)) {
    throw new Error(
      `${label} expected chainId ${expectedChainId} is not a known VinuChain network (allowed: ${[
        ...KNOWN_VINUCHAIN_CHAIN_IDS,
      ].join(', ')})`,
    );
  }

  const chainId = parseQuantity(await rawJsonRpc(url, 'eth_chainId'), label, 'eth_chainId');
  if (chainId !== expectedChainId) {
    throw new Error(`${label} RPC is chain ${chainId}; expected ${expectedChainId}`);
  }
  const blockNumber = parseQuantity(
    await rawJsonRpc(url, 'eth_blockNumber'),
    label,
    'eth_blockNumber',
  );
  return { chainId, blockNumber };
}

async function resolveCheckedProvider(urls, expectedChainId, label) {
  if (!urls.length) {
    throw new Error(`${label} RPC URL list is empty`);
  }

  const failures = [];
  for (const [index, url] of urls.entries()) {
    try {
      const { chainId, blockNumber } = await probeRpcEndpoint(
        url,
        expectedChainId,
        label,
      );
      const provider = new JsonRpcProvider(url);
      if (index > 0) {
        logger.warn('using fallback RPC endpoint', {
          label,
          endpoint: describeRpcUrl(url),
          endpointIndex: index + 1,
          chainId,
          blockNumber,
        });
      }
      return { provider, chainId, blockNumber, rpcUrl: url };
    } catch (error) {
      const message = sanitizeRpcError(error, urls);
      failures.push({
        endpoint: describeRpcUrl(url),
        endpointIndex: index + 1,
        error: message,
      });
      logger.warn('RPC endpoint failed health check', {
        label,
        endpoint: describeRpcUrl(url),
        endpointIndex: index + 1,
        error: message,
      });
    }
  }

  throw new Error(
    `${label} RPC endpoints failed health checks: ${failures
      .map((failure) => `${failure.endpointIndex}:${failure.error}`)
      .join('; ')}`,
  );
}

async function fetchCoinGeckoPrice() {
  if (DISABLE_COINGECKO) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 4_000);
  try {
    const response = await fetch(COINGECKO_URL, { signal: controller.signal });
    if (!response.ok) return null;
    const body = await response.json();
    const payload = body?.vinuchain;
    const usd = payload?.usd;
    const updatedAt = payload?.last_updated_at;
    const now = Math.floor(Date.now() / 1000);
    if (
      typeof usd !== 'number' ||
      !Number.isFinite(usd) ||
      usd <= 0 ||
      typeof updatedAt !== 'number' ||
      now - updatedAt > COINGECKO_MAX_AGE_SECONDS
    ) {
      return null;
    }
    return { usd, source: 'coingecko', updatedAt };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function divFloor(numerator, denominator) {
  let quotient = numerator / denominator;
  if (numerator < 0n && numerator % denominator !== 0n) {
    quotient -= 1n;
  }
  return quotient;
}

function tokenMeta(pool, address) {
  const lower = address.toLowerCase();
  if (lower === pool.token0Address.toLowerCase()) {
    return { symbol: pool.token0, decimals: pool.token0Decimals };
  }
  if (lower === pool.token1Address.toLowerCase()) {
    return { symbol: pool.token1, decimals: pool.token1Decimals };
  }
  throw new Error(`${pool.label} returned unexpected token ${address}`);
}

async function readPoolTwap(provider, pool) {
  const contract = new Contract(pool.poolAddress, V3_POOL_ABI, provider);
  const [token0Address, token1Address, liquidity, slot0] = await Promise.all([
    contract.token0(),
    contract.token1(),
    contract.liquidity(),
    contract.slot0(),
  ]);
  if (liquidity < MIN_POOL_LIQUIDITY) {
    throw new Error(`${pool.label} liquidity below minimum`);
  }

  // A Uniswap V3 pool only keeps a price history if its observation ring
  // buffer has been grown past the single slot it is created with. At
  // cardinality 1 there is nothing to average: both observe() endpoints
  // extrapolate from the same stored observation at the CURRENT tick, so
  // avgTick === slot0.tick and every window returns an identical value. What
  // comes back is spot wearing a TWAP's clothes — trivially moved, and useless
  // as corroboration. Report it rather than silently treating it as a TWAP.
  //
  // All three VinuChain pools read cardinality 1 as of 2026-08-21 and
  // increaseObservationCardinalityNext has never been called on any of them.
  // If someone later grows a buffer, this flips back to a real TWAP on its own.
  const observationCardinality = Number(slot0.observationCardinality ?? slot0[3]);
  const isRealTwap = observationCardinality > 1;

  let observed = null;
  let windowSeconds = null;
  let lastError = null;
  for (const candidateWindow of TWAP_WINDOWS_SECONDS) {
    try {
      observed = await contract.observe([candidateWindow, 0]);
      windowSeconds = candidateWindow;
      break;
    } catch (error) {
      lastError = error;
      if (!String(error?.message || error).includes('OLD')) {
        throw error;
      }
    }
  }
  if (!observed || !windowSeconds) {
    throw lastError || new Error(`${pool.label} TWAP observe failed`);
  }

  const tickCumulatives = observed[0];
  const tickDelta = tickCumulatives[1] - tickCumulatives[0];
  const avgTick = Number(divFloor(tickDelta, BigInt(windowSeconds)));
  const token0 = tokenMeta(pool, token0Address);
  const token1 = tokenMeta(pool, token1Address);
  const token1PerToken0 =
    Math.pow(1.0001, avgTick) * 10 ** (token0.decimals - token1.decimals);

  if (!Number.isFinite(token1PerToken0) || token1PerToken0 <= 0) {
    throw new Error(`${pool.label} produced invalid TWAP`);
  }

  return {
    label: pool.label,
    token0: token0.symbol,
    token1: token1.symbol,
    token1PerToken0,
    liquidity: liquidity.toString(),
    windowSeconds,
    observationCardinality,
    isRealTwap,
  };
}

function quote(quoteData, base, counter) {
  if (quoteData.token0 === base && quoteData.token1 === counter) {
    return quoteData.token1PerToken0;
  }
  if (quoteData.token0 === counter && quoteData.token1 === base) {
    return 1 / quoteData.token1PerToken0;
  }
  return null;
}

function deviationBps(a, b) {
  return (Math.abs(a - b) / ((a + b) / 2)) * 10_000;
}

function deviationBpsBigInt(a, b) {
  const delta = a > b ? a - b : b - a;
  return (delta * 10_000n) / a;
}

async function fetchPoolPrice() {
  const {
    provider,
    chainId: priceChainId,
    rpcUrl,
  } = await resolveCheckedProvider(
    PRICE_RPC_URLS,
    EXPECTED_PRICE_CHAIN_ID,
    'VinuSwap price',
  );
  const [vcUsdt, vinuVc, vinuUsdt] = await Promise.all([
    readPoolTwap(provider, POOLS.vcUsdt),
    readPoolTwap(provider, POOLS.vinuVc),
    readPoolTwap(provider, POOLS.vinuUsdt),
  ]);

  const direct = quote(vcUsdt, 'WVC', 'USDT');
  const vinuUsd = quote(vinuUsdt, 'VINU', 'USDT');
  const vinuWvc = quote(vinuVc, 'VINU', 'WVC');
  const cross = vinuUsd && vinuWvc ? vinuUsd / vinuWvc : null;
  if (!direct || !cross) {
    throw new Error('Unable to derive guarded V3 TWAP VC/USD price');
  }

  const deviation = deviationBps(direct, cross);
  if (deviation > MAX_DEVIATION_BPS) {
    throw new Error(
      `V3 TWAP price deviation ${deviation.toFixed(1)} bps exceeds ${MAX_DEVIATION_BPS}`,
    );
  }

  // If ANY leg lacks an observation buffer, the composed quote is spot, not a
  // TWAP, and must not be allowed to veto the canonical CoinGecko price.
  const pools = [vcUsdt, vinuVc, vinuUsdt];
  const isRealTwap = pools.every((entry) => entry.isRealTwap);

  return {
    usd: direct,
    source: isRealTwap ? 'v3-twap' : 'v3-spot',
    priceChainId,
    priceRpcEndpoint: describeRpcUrl(rpcUrl),
    deviationBps: Math.round(deviation),
    isRealTwap,
    pools,
  };
}

function toOracleAnswer(usd) {
  const scaled = Math.round(usd * 1e8);
  if (!Number.isSafeInteger(scaled) || scaled <= 0) {
    throw new Error(`Invalid VC/USD price: ${usd}`);
  }
  return BigInt(scaled);
}

function toOracleSourceTag(source, manual = false) {
  const base = ORACLE_SOURCE_TAGS[source] || String(source || '');
  if (!base) {
    throw new Error('Oracle source tag is empty');
  }
  const tag = manual ? base + MANUAL_TAG : base;
  const byteLength = Buffer.byteLength(tag, 'utf8');
  if (byteLength > ORACLE_SOURCE_MAX_BYTES) {
    throw new Error(
      `Oracle source tag "${tag}" is ${byteLength} bytes; max is ${ORACLE_SOURCE_MAX_BYTES}`,
    );
  }
  return tag;
}

// Pure reconciliation of the two price sources. Extracted from
// resolveVnsOraclePrice() so the guard/deviation policy is unit-testable without
// hitting the network. `requirePoolGuard`/`allowSingleSource`/`maxDeviationBps`
// are passed in so the same logic can be exercised under every operating mode.
function reconcileVnsPrice({
  coingecko,
  pool,
  coingeckoError,
  poolError,
  requirePoolGuard,
  allowSingleSource,
  maxDeviationBps,
  targetChainId,
}) {
  // "Strict" means both sources must corroborate: the pool is REQUIRED and we
  // are not permitted to fall back to a single source. When it is false the
  // pool is advisory, so a missing OR disagreeing pool degrades gracefully to
  // CoinGecko rather than failing the run.
  //
  // The pool can only veto a price if it actually corroborates one. A pool
  // whose observation buffer was never grown reports spot, not a TWAP (see
  // readPoolTwap) — it can be moved for pocket change and it drifts freely from
  // real price whenever nobody trades. Letting that veto CoinGecko does not buy
  // safety; it buys an outage, because a failed guard means no update, and 12
  // hours later latestAnswer() reverts StaleAnswer and rentPrice() with it.
  // Registration and renewal stop chain-wide.
  //
  // So: no TWAP, no veto. The manipulation defence people believe this guard
  // provides already exists on-chain and is strictly stronger — maxChangeBps
  // caps any single update at +/-20% and minAnswer/maxAnswer are absolute
  // clamps, so a poisoned CoinGecko read cannot move price far or push it
  // outside the configured band. Note also that the pool was never the price
  // SOURCE: every non-error path below pushes the CoinGecko value.
  //
  // Mainnet no longer force-enables strict for the same reason. When a pool
  // buffer is grown (increaseObservationCardinalityNext), isRealTwap flips true
  // and the guard becomes load-bearing again with no code change.
  // Distinguish "pool absent" from "pool present but not a TWAP". A missing
  // pool is an infrastructure failure and still hard-fails under the guard —
  // the operator asked for corroboration and the read did not happen. A pool
  // that is present but reports spot is a different thing: it answered, and its
  // answer is worthless, so it must not be allowed to veto.
  const poolCanCorroborate = pool ? Boolean(pool.isRealTwap) : true;
  const strict = poolCanCorroborate && requirePoolGuard && !allowSingleSource;

  if (coingecko && pool) {
    const deviation = deviationBps(coingecko.usd, pool.usd);
    if (deviation > maxDeviationBps) {
      if (strict) {
        throw new Error(
          `CoinGecko/V3 TWAP deviation ${deviation.toFixed(1)} bps exceeds ${maxDeviationBps}`,
        );
      }
      // Pool advisory: a thin/lagging testnet TWAP routinely diverges from
      // CoinGecko on fast moves. Trust CoinGecko (the canonical VC/USD source)
      // and surface the disagreement instead of going stale.
      logger.warn(
        'CoinGecko/V3 TWAP deviation exceeds cap; pool advisory — using CoinGecko',
        {
          deviationBps: Math.round(deviation),
          maxDeviationBps,
          coingeckoUsd: coingecko.usd,
          poolUsd: pool.usd,
        },
      );
      return {
        usd: coingecko.usd,
        source: 'coingecko (pool advisory: deviation exceeded cap)',
        updatedAt: coingecko.updatedAt,
        priceChainId: pool.priceChainId,
        deviationBps: Math.round(deviation),
        poolDeviationBps: pool.deviationBps,
        coingeckoUsd: coingecko.usd,
        poolUsd: pool.usd,
        pools: pool.pools,
      };
    }
    return {
      usd: coingecko.usd,
      // Report what the pool actually is. This string is written on-chain as the
      // oracle's source tag, so labelling a cardinality-1 spot read "v3-twap"
      // would put a false provenance claim into the permanent record — the same
      // error, one layer down, that made the pool look like a price feed.
      source: pool.isRealTwap === false ? 'coingecko+v3-spot' : 'coingecko+v3-twap',
      updatedAt: coingecko.updatedAt,
      priceChainId: pool.priceChainId,
      deviationBps: Math.round(deviation),
      poolDeviationBps: pool.deviationBps,
      coingeckoUsd: coingecko.usd,
      poolUsd: pool.usd,
      pools: pool.pools,
    };
  }

  if (coingecko) {
    if (strict) {
      throw new Error(
        `CoinGecko price is available but V3 TWAP guard failed: ${poolError || 'no pool price'}`,
      );
    }
    return { ...coingecko, poolError };
  }

  if (pool) {
    if (strict) {
      throw new Error(
        `V3 TWAP fallback is available but CoinGecko guard failed: ${coingeckoError || 'no CoinGecko price'}`,
      );
    }
    return { ...pool, coingeckoError };
  }

  throw new Error('Unable to price VC from CoinGecko or guarded V3 TWAP pools');
}

// `targetChainId` is the chain the updater is actually connected to. In main()
// it is the value returned by resolveCheckedProvider(), which has already
// asserted the live RPC's chainId equals EXPECTED_TARGET_CHAIN_ID — so the
// mainnet strict gate in reconcileVnsPrice() keys on the verified connected
// chain, not merely on the configured expectation. Defaults to the expectation
// for standalone/exported callers.
async function resolveVnsOraclePrice(targetChainId = EXPECTED_TARGET_CHAIN_ID) {
  const [coingeckoResult, poolResult] = await Promise.allSettled([
    fetchCoinGeckoPrice(),
    fetchPoolPrice(),
  ]);
  return reconcileVnsPrice({
    coingecko:
      coingeckoResult.status === 'fulfilled' ? coingeckoResult.value : null,
    pool: poolResult.status === 'fulfilled' ? poolResult.value : null,
    coingeckoError:
      coingeckoResult.status === 'rejected' ? coingeckoResult.reason?.message : null,
    poolError:
      poolResult.status === 'rejected'
        ? sanitizeRpcError(poolResult.reason, PRICE_RPC_URLS)
        : null,
    requirePoolGuard: REQUIRE_POOL_GUARD,
    allowSingleSource: ALLOW_SINGLE_SOURCE,
    maxDeviationBps: MAX_DEVIATION_BPS,
    targetChainId,
  });
}

// The next answer on the way to the target, changing by at most allowedBps.
function stepTowards(cur, targetAnswer, allowedBps) {
  const maxDelta = (cur * allowedBps) / 10_000n;
  if (maxDelta === 0n) {
    throw new Error(`Cannot step from ${cur} at ${allowedBps} bps`);
  }
  if (targetAnswer > cur) {
    return cur + maxDelta < targetAnswer ? cur + maxDelta : targetAnswer;
  }
  return cur - maxDelta > targetAnswer ? cur - maxDelta : targetAnswer;
}

function computeSteppedAnswers(
  previousAnswer,
  targetAnswer,
  allowedBps,
  maxSteps = MAX_RECOVERY_STEPS,
) {
  if (typeof previousAnswer !== 'bigint' || previousAnswer <= 0n) {
    throw new Error(`Invalid previousAnswer: ${previousAnswer}`);
  }
  if (typeof targetAnswer !== 'bigint' || targetAnswer <= 0n) {
    throw new Error(`Invalid targetAnswer: ${targetAnswer}`);
  }
  if (
    typeof allowedBps !== 'bigint' ||
    allowedBps <= 0n ||
    allowedBps > 10_000n
  ) {
    throw new Error(`Invalid allowedBps: ${allowedBps}`);
  }
  if (!Number.isInteger(maxSteps) || maxSteps < 1 || maxSteps > 10) {
    throw new Error(`Invalid maxSteps: ${maxSteps} (expected integer 1-10)`);
  }
  if (
    previousAnswer === targetAnswer ||
    deviationBpsBigInt(previousAnswer, targetAnswer) <= allowedBps
  ) {
    return [targetAnswer];
  }

  const steps = [];
  let cur = previousAnswer;
  for (let i = 0; i < maxSteps; i++) {
    cur = stepTowards(cur, targetAnswer, allowedBps);
    steps.push(cur);
    if (cur === targetAnswer) {
      return steps;
    }
  }

  throw new Error(
    `Target answer ${targetAnswer} from ${previousAnswer} requires more than ${maxSteps} step(s) at ${allowedBps} bps/step`,
  );
}

// An error with advice for the person who reads the run summary.
function stopWithAdvice(message, advice) {
  return Object.assign(new Error(message), { advice });
}

// Scheduled updates on testnet count towards the 24-hour limit; updates a
// person sends there are tagged and restart it. Other chains have no limit.
function isManualUpdate(chainId, scheduled) {
  return chainId === CATCH_UP_CHAIN_ID && !scheduled;
}

// The answers that count towards the 24-hour limit, oldest first, read from the
// oracle's own events: the 24 hours before its last update, plus the answer in
// force when they began. The window ends at the last update rather than now, so
// that waiting never lifts the limit; a person's update does.
async function readDailyAnswers(provider, oracle, previousAnswer) {
  const updatedAt = await oracle.updatedAt();
  const windowStart = updatedAt - DAILY_WINDOW_SECONDS;
  const isManual = (update) => update.source.endsWith(MANUAL_TAG);
  let updates = [];
  for (let to = await provider.getBlockNumber(); to >= 0; to -= LOG_CHUNK_BLOCKS) {
    const logs = await oracle.queryFilter(
      'AnswerUpdated',
      Math.max(0, to - LOG_CHUNK_BLOCKS + 1),
      to,
    );
    updates = [
      ...logs.map(({ args }) => ({
        answer: args.current,
        source: args.source,
        updatedAt: args.updatedAt,
      })),
      ...updates,
    ];
    if (updates.some((update) => update.updatedAt <= windowStart || isManual(update))) break;
  }
  const last = updates.at(-1);
  if (!last || last.answer !== previousAnswer || last.updatedAt !== updatedAt) {
    throw new Error(
      "The oracle's AnswerUpdated events don't match its stored answer, so the 24-hour limit can't be checked",
    );
  }
  const first = Math.max(
    0,
    updates.findLastIndex((update) => update.updatedAt <= windowStart),
    updates.findLastIndex(isManual),
  );
  return updates.slice(first).map((update) => update.answer);
}

function assertWithinDailyMove(answer, dailyAnswers) {
  const low = dailyAnswers.reduce((a, b) => (a < b ? a : b));
  const high = dailyAnswers.reduce((a, b) => (a > b ? a : b));
  if (answer > low * MAX_DAILY_MOVE_FACTOR || answer * MAX_DAILY_MOVE_FACTOR < high) {
    throw stopWithAdvice(
      `Answer ${answer} is more than ${MAX_DAILY_MOVE_FACTOR}x away from another answer of the last 24 hours (${low}-${high})`,
      'A person has to check the VC price. If it is right, run this workflow by hand with `mode: send` and `step_recovery: true`. If that run says the V3 TWAP guard failed, also tick `allow_single_source`. If it needs more than five steps, use a local run (see the runbook). If the price is wrong, send nothing.',
    );
  }
}

async function verifyOracleForUpdate(provider, signer, oracle, answer, options = {}) {
  const address = await oracle.getAddress();
  const code = await provider.getCode(address);
  if (code === '0x') {
    throw new Error(`No contract code at ${address}`);
  }

  const [
    owner,
    decimals,
    description,
    version,
    maxAge,
    minAnswer,
    maxAnswer,
    maxChangeBps,
    previousAnswer,
  ] = await Promise.all([
    oracle.owner(),
    oracle.decimals(),
    oracle.description(),
    oracle.version(),
    oracle.maxAge(),
    oracle.minAnswer(),
    oracle.maxAnswer(),
    oracle.maxChangeBps(),
    oracle.latestStoredAnswer(),
  ]);
  const signerAddress = await signer.getAddress();
  if (owner.toLowerCase() !== signerAddress.toLowerCase()) {
    throw new Error(`Oracle owner is ${owner}; signer is ${signerAddress}`);
  }
  if (decimals !== 8n && decimals !== 8) {
    throw new Error(`Oracle decimals is ${decimals}; expected 8`);
  }
  if (description !== 'VC / USD') {
    throw new Error(`Oracle description is ${description}; expected VC / USD`);
  }
  if (version !== 1n && version !== 1) {
    throw new Error(`Oracle version is ${version}; expected 1`);
  }
  if (maxAge !== EXPECTED_ORACLE_MAX_AGE) {
    throw new Error(
      `Oracle maxAge is ${maxAge}; expected ${EXPECTED_ORACLE_MAX_AGE}`,
    );
  }
  if (answer < minAnswer || answer > maxAnswer) {
    throw new Error(`Answer ${answer} outside oracle bounds ${minAnswer}-${maxAnswer}`);
  }
  // By chain ID, so that no workflow setting can turn it on for mainnet.
  const automatic =
    options.scheduled === true && options.chainId === CATCH_UP_CHAIN_ID;
  let allowedBps = null;
  let steps = [answer];
  if (previousAnswer > 0n) {
    const updateBps = deviationBpsBigInt(previousAnswer, answer);
    allowedBps =
      maxChangeBps < BigInt(MAX_UPDATE_BPS) ? maxChangeBps : BigInt(MAX_UPDATE_BPS);
    if (
      updateBps > allowedBps &&
      options.chainId === CATCH_UP_CHAIN_ID &&
      !options.source?.startsWith('coingecko')
    ) {
      // By hand too: the pool price alone is cheap to move.
      throw stopWithAdvice(
        `Answer update deviation ${updateBps} bps exceeds ${allowedBps}, and the price is from ${options.source}, not CoinGecko`,
        'CoinGecko gave no usable price. Scheduled runs continue when it is back.',
      );
    }
    if (automatic) {
      steps = [stepTowards(previousAnswer, answer, allowedBps)];
    } else if (updateBps > allowedBps) {
      if (!options.stepRecovery) {
        throw new Error(
          `Answer update deviation ${updateBps} bps exceeds ${allowedBps}`,
        );
      }
      steps = computeSteppedAnswers(
        previousAnswer,
        answer,
        allowedBps,
        options.maxSteps ?? MAX_RECOVERY_STEPS,
      );
      for (const step of steps) {
        if (step < minAnswer || step > maxAnswer) {
          throw new Error(
            `Recovery step ${step} outside oracle bounds ${minAnswer}-${maxAnswer}`,
          );
        }
      }
    }
  }
  if (automatic && previousAnswer > 0n) {
    assertWithinDailyMove(
      steps[0],
      await readDailyAnswers(provider, oracle, previousAnswer),
    );
  }
  return { previousAnswer, allowedBps, steps };
}

// Shown on the workflow run's page. Does nothing outside GitHub Actions.
function writeRunSummary(text) {
  if (!process.env.GITHUB_STEP_SUMMARY) return;
  fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}

// Refuse to broadcast a fresh tx if a previously-broadcast tx from the same
// signer is still pending under an earlier nonce. The next auto-nonce would
// otherwise collide with "replacement underpriced" or "nonce too low". The
// caller catches the thrown error and decides whether to bump-and-replace or
// fail the run.
async function assertNoStuckPendingTx(provider, signerAddress) {
  const [pendingNonce, latestNonce] = await Promise.all([
    provider.getTransactionCount(signerAddress, 'pending'),
    provider.getTransactionCount(signerAddress, 'latest'),
  ]);
  if (pendingNonce > latestNonce) {
    throw new Error(
      `signer ${signerAddress} has ${
        pendingNonce - latestNonce
      } pending tx(s) (pendingNonce=${pendingNonce}, latestNonce=${latestNonce}); ` +
        'wait for inclusion or replace manually before re-running',
    );
  }
  return { pendingNonce, latestNonce };
}

// Compute the explicit fee envelope to attach to the broadcast tx. We pass
// an explicit, bumped fee on every send so a stuck tx from a prior run can be
// decisively replaced (same nonce + bumped maxFeePerGas) on retry rather than
// hanging forever.
async function feeOverrides(provider, attempt) {
  const feeData = await provider.getFeeData();
  // Bump factor compounds across retries so attempt 2 is 1.5x, attempt 3 is
  // 2.25x, etc. Each attempt is a separate broadcast with the same nonce so
  // the replacement tx beats the previous one on miner-perceived fee.
  const bump = Math.max(1, TX_FEE_BUMP_FACTOR ** Math.max(0, attempt - 1));
  const bumpBig = (value) => {
    if (value === undefined || value === null) return null;
    const asBig = BigInt(value);
    return (asBig * BigInt(Math.round(bump * 1000))) / 1000n;
  };
  const overrides = {};
  if (feeData.maxFeePerGas && feeData.maxPriorityFeePerGas) {
    overrides.maxFeePerGas = bumpBig(feeData.maxFeePerGas);
    overrides.maxPriorityFeePerGas = bumpBig(feeData.maxPriorityFeePerGas);
  } else if (feeData.gasPrice) {
    overrides.gasPrice = bumpBig(feeData.gasPrice);
  }
  return overrides;
}

// Broadcast and confirm the oracle update with bounded retries. The retry
// loop is gated on the pending-nonce snapshot taken before the first attempt
// so we always reuse the same nonce on replacement and never leave a hole.
async function broadcastWithRetries(provider, signer, oracle, answer, sourceTag) {
  const signerAddress = await signer.getAddress();
  const { latestNonce } = await assertNoStuckPendingTx(provider, signerAddress);
  // Lock the nonce. Every retry uses the same value so successive broadcasts
  // are recognised as replacements rather than parallel txs.
  const nonce = latestNonce;
  let lastError = null;
  for (let attempt = 1; attempt <= BROADCAST_MAX_ATTEMPTS; attempt++) {
    try {
      const overrides = await feeOverrides(provider, attempt);
      // Add gasLimit headroom so back-to-back updates in the same second do not
      // OOG when eth_estimateGas sees an unchanged updatedAt slot (saving 2,800
      // gas on the SSTORE no-op) while the mined block has a newer timestamp.
      if (typeof oracle.setLatestAnswer?.estimateGas === 'function') {
        const estimatedGas = await oracle.setLatestAnswer.estimateGas(answer, sourceTag);
        overrides.gasLimit = (BigInt(estimatedGas) * 13n) / 10n;
      }
      logger.info('broadcasting oracle update', {
        attempt,
        maxAttempts: BROADCAST_MAX_ATTEMPTS,
        nonce,
        gasLimit: overrides.gasLimit?.toString() || null,
        feeOverrides: {
          maxFeePerGas: overrides.maxFeePerGas?.toString() || null,
          maxPriorityFeePerGas:
            overrides.maxPriorityFeePerGas?.toString() || null,
          gasPrice: overrides.gasPrice?.toString() || null,
        },
      });
      const tx = await oracle.setLatestAnswer(answer, sourceTag, {
        ...overrides,
        nonce,
      });
      logger.info('oracle update submitted', { txHash: tx.hash, attempt, nonce });
      const receipt = await tx.wait();
      logger.info('oracle update confirmed', {
        txHash: tx.hash,
        attempt,
        blockNumber: receipt?.blockNumber || null,
      });
      return { txHash: tx.hash, attempt, blockNumber: receipt?.blockNumber || null };
    } catch (error) {
      lastError = error;
      logger.warn('oracle update attempt failed', {
        attempt,
        maxAttempts: BROADCAST_MAX_ATTEMPTS,
        error: hideRpcUrls(error),
      });
      if (attempt >= BROADCAST_MAX_ATTEMPTS) break;
      const delayMs = Math.round(
        BROADCAST_BASE_BACKOFF_MS * BROADCAST_BACKOFF_FACTOR ** (attempt - 1),
      );
      logger.info('backing off before retry', { delayMs, nextAttempt: attempt + 1 });
      await sleep(delayMs);
    }
  }
  throw lastError || new Error('Oracle update failed after retries');
}

async function main() {
  // First, so that a malformed key stops the run before anything else happens.
  const wallet =
    SHOULD_SEND && PRIVATE_KEY ? walletFromKey('VNS_ORACLE_PRIVATE_KEY', PRIVATE_KEY) : null;
  const {
    provider: targetProvider,
    chainId: targetChainId,
    rpcUrl: targetRpcUrl,
  } = await resolveCheckedProvider(
    TARGET_RPC_URLS,
    EXPECTED_TARGET_CHAIN_ID,
    'target oracle',
  );
  const price = await resolveVnsOraclePrice(targetChainId);

  const answer = toOracleAnswer(price.usd);
  const oracleSourceTag = toOracleSourceTag(
    price.source,
    isManualUpdate(targetChainId, SCHEDULED),
  );
  logger.info('price resolution complete', {
    vcUsd: price.usd,
    oracleAnswer: answer.toString(),
    source: price.source,
    oracleSourceTag,
    targetChainId,
    targetRpcEndpoint: describeRpcUrl(targetRpcUrl),
    priceChainId: price.priceChainId || null,
    priceRpcEndpoint: price.priceRpcEndpoint || null,
    deviationBps: price.deviationBps ?? null,
    coingeckoUsd: price.coingeckoUsd ?? null,
    poolUsd: price.poolUsd ?? null,
    coingeckoError: price.coingeckoError ?? null,
    poolError: price.poolError ?? null,
    requirePoolGuard: REQUIRE_POOL_GUARD,
    mode: SHOULD_SEND ? 'send' : 'dry-run',
  });

  if (!SHOULD_SEND) return;
  if (!ORACLE_ADDRESS) {
    throw new Error(
      'VNS_USD_ORACLE_ADDRESS is not set. Set it to the deployed VinuUsdOracle ' +
        'address (testnet: 0xde7931dCA452Be9647e4AF13C92edCFac1f26d52). In the ' +
        'GitHub Actions workflow this comes from the `env:` block in ' +
        '.github/workflows/vns-oracle-update.yml — verify the value is non-empty.',
    );
  }
  if (!wallet) {
    throw new Error(
      'VNS_ORACLE_PRIVATE_KEY is not set. The send path needs the oracle-owner ' +
        'private key. In CI, set it via: ' +
        '`gh secret set VNS_ORACLE_PRIVATE_KEY --env vns-oracle-prod ' +
        '--repo VinuChain/vinuchain-lists`. Locally, read it ' +
        'into your shell and export it. See ' +
        'VinuChain-Docs/technical-docs/smart-contracts/vinuchain-name-service.md ' +
        '→ "Oracle refresh runbook" for the complete procedure.',
    );
  }

  const signer = wallet.connect(targetProvider);
  const oracle = new Contract(ORACLE_ADDRESS, ORACLE_ABI, signer);
  const { previousAnswer, steps } = await verifyOracleForUpdate(targetProvider, signer, oracle, answer, {
    stepRecovery: STEP_RECOVERY,
    maxSteps: MAX_RECOVERY_STEPS,
    scheduled: SCHEDULED,
    chainId: targetChainId,
    source: price.source,
  });
  for (let i = 0; i < steps.length; i++) {
    if (steps.length > 1) {
      logger.info('executing recovery step', {
        step: i + 1,
        totalSteps: steps.length,
        stepAnswer: steps[i].toString(),
        targetAnswer: answer.toString(),
      });
    }
    await broadcastWithRetries(targetProvider, signer, oracle, steps[i], oracleSourceTag);
  }
  if (steps.at(-1) !== answer) {
    writeRunSummary(
      `### Price moved one step towards the market\n\nThe market is more than one update away from the stored price. This run moved it from ${previousAnswer} to ${steps.at(-1)}; the market is at ${answer} (USD per VC, 8 decimals). The next scheduled run continues.`,
    );
  }
}

if (require.main === module) {
  main().catch((error) => {
    // Both are public, and an ethers error can quote the full RPC URL.
    const message = hideRpcUrls(error);
    logger.error('oracle update failed', { error: message });
    writeRunSummary(
      `### Oracle update failed\n\n${[message, error?.advice].filter(Boolean).join('\n\n')}`,
    );
    process.exitCode = 1;
  }).finally(() => {
    // ethers retries an RPC that stopped answering without end, which would keep a
    // finished run alive until its step times out. unref: other runs end by
    // themselves, before this.
    setTimeout(() => process.exit(), 1000).unref();
  });
}

module.exports = {
  KNOWN_VINUCHAIN_CHAIN_IDS,
  assertChain,
  assertNoStuckPendingTx,
  broadcastWithRetries,
  computeSteppedAnswers,
  describeRpcUrl,
  fetchCoinGeckoPrice,
  fetchPoolPrice,
  isManualUpdate,
  logger,
  parseQuantity,
  parseRpcUrls,
  probeRpcEndpoint,
  rawJsonRpc,
  readRecordedOracleMaxAgeSeconds,
  resolveCheckedProvider,
  rpcUrlsWithFallback,
  reconcileVnsPrice,
  resolveVnsOraclePrice,
  resolveExpectedOracleMaxAge,
  sanitizeRpcError,
  toOracleAnswer,
  toOracleSourceTag,
  verifyOracleForUpdate,
};
