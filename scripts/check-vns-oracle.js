#!/usr/bin/env node

const fs = require('fs');
const { Contract, formatUnits, isCallException } = require('ethers');
const {
  logger,
  readRecordedOracleMaxAgeSeconds,
  resolveCheckedProvider,
  rpcUrlsWithFallback,
  sanitizeRpcError,
  sleep,
  writeRunSummary,
} = require('./update-vns-oracle');
const { rpcOrigin } = require('./utils/rpc-origin');
const { exitWhenPrinted } = require('./utils/exit');

// From the deployment record, so that a redeploy moves the check (and the watch)
// to the new oracle.
const DEFAULT_TESTNET_ORACLE =
  require('../contracts/vns/deployment-testnet.json').oracleStack.newUsdOracle;
const TESTNET_CHAIN_ID = 206;

// Used by vns-oracle-watch.yml: also fail once half of the price's lifetime has
// passed without an update, while there is time left to act.
const WATCH = process.argv.includes('--watch');

// Public RPC used when no VNS_ORACLE_RPC_URL(S) / VINUCHAIN_RPC_URL is set, so
// VNS_ORACLE_CHAIN_ID=207 alone reaches mainnet instead of failing the
// chain-ID guard against the testnet endpoint.
const DEFAULT_RPC_BY_CHAIN = Object.freeze({
  206: 'https://testnet-rpc.vinuchain.org',
  207: 'https://rpc.vinuchain.org',
});

const ORACLE_HEALTH_ABI = [
  'function latestAnswer() view returns (int256)',
  'function latestStoredAnswer() view returns (int256)',
  'function updatedAt() view returns (uint256)',
  'function maxAge() view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function source() view returns (string)',
  // Declared so ethers decodes latestAnswer()'s stale revert by name.
  'error StaleAnswer(uint256 updatedAt, uint256 maxAge)',
];

// VinuUsdOracle does NOT implement Chainlink AggregatorV3's latestRoundData()
// (0xfeaf968c) or latestTimestamp() (0x8205bf6a). Health checks must query the
// contract's own getters above.

function evaluateOracleHealth({
  answer,
  answerError = null,
  storedAnswer,
  updatedAt,
  maxAge,
  decimals,
  source,
  nowSeconds = Math.floor(Date.now() / 1000),
  recordedMaxAgeSeconds = null,
  watch = false,
}) {
  // latestAnswer() reverts StaleAnswer(updatedAt, maxAge) once stale, so a
  // revert is reported alongside the freshness math rather than aborting it.
  const answerBig = answerError ? null : BigInt(answer);
  const storedBig = BigInt(storedAnswer);
  const updatedAtNum = Number(updatedAt);
  const maxAgeNum = Number(maxAge);
  const decimalsNum = Number(decimals);
  const nowNum = Number(nowSeconds);
  const errors = [];
  const warnings = [];

  if (answerBig === null) {
    errors.push(`latestAnswer() reverted: ${answerError}`);
  } else if (answerBig <= 0n) {
    errors.push(`latestAnswer() must be > 0, got ${answerBig.toString()}`);
  }
  if (answerBig !== null && storedBig !== answerBig) {
    errors.push(
      `latestAnswer() (${answerBig.toString()}) != latestStoredAnswer() (${storedBig.toString()})`,
    );
  }
  if (!Number.isSafeInteger(updatedAtNum) || updatedAtNum <= 0) {
    errors.push(`updatedAt() must be a positive Unix timestamp, got ${updatedAt}`);
  }
  if (!Number.isSafeInteger(maxAgeNum) || maxAgeNum <= 0) {
    errors.push(`maxAge() must be > 0, got ${maxAge}`);
  }

  const ageSeconds = updatedAtNum > 0 ? nowNum - updatedAtNum : null;
  const expiresAt = updatedAtNum > 0 && maxAgeNum > 0 ? updatedAtNum + maxAgeNum : null;
  const remainingSeconds = expiresAt !== null ? expiresAt - nowNum : null;
  const isFresh =
    ageSeconds !== null && maxAgeNum > 0 ? ageSeconds <= maxAgeNum : false;

  if (ageSeconds !== null && ageSeconds < -60) {
    errors.push(`updatedAt() is in the future by ${Math.abs(ageSeconds)}s`);
  }
  if (updatedAtNum > 0 && maxAgeNum > 0 && !isFresh) {
    errors.push(
      `oracle answer is stale: age ${ageSeconds}s > maxAge ${maxAgeNum}s`,
    );
  } else if (watch && ageSeconds * 2 >= maxAgeNum) {
    errors.push(
      `no update for ${(ageSeconds / 3600).toFixed(1)} h: the price expires in ${(remainingSeconds / 3600).toFixed(1)} h`,
    );
  }
  if (
    recordedMaxAgeSeconds !== null &&
    recordedMaxAgeSeconds !== undefined &&
    BigInt(maxAge) !== BigInt(recordedMaxAgeSeconds)
  ) {
    warnings.push(
      `on-chain maxAge (${maxAge}) differs from recorded deployment maxAge (${recordedMaxAgeSeconds})`,
    );
  }

  return {
    ok: errors.length === 0,
    isFresh,
    answer: answerBig === null ? null : answerBig.toString(),
    storedAnswer: storedBig.toString(),
    decimals: decimalsNum,
    formattedUsd: formatUnits(answerBig === null ? storedBig : answerBig, decimalsNum),
    source: String(source),
    updatedAt: updatedAtNum,
    updatedAtIso:
      updatedAtNum > 0 ? new Date(updatedAtNum * 1000).toISOString() : null,
    maxAgeSeconds: maxAgeNum,
    ageSeconds,
    expiresAt,
    expiresAtIso:
      expiresAt !== null ? new Date(expiresAt * 1000).toISOString() : null,
    remainingSeconds,
    errors,
    warnings,
  };
}

function resolveCheckConfig(env = process.env) {
  const expectedChainId = Number(env.VNS_ORACLE_CHAIN_ID || TESTNET_CHAIN_ID);
  const defaultRpc = DEFAULT_RPC_BY_CHAIN[expectedChainId];
  if (!defaultRpc) {
    throw new Error(
      `VNS_ORACLE_CHAIN_ID=${expectedChainId} is not a supported oracle network (206 or 207)`,
    );
  }
  // The built-in address is the testnet deployment. Using it on any other
  // chain would probe an unrelated (or empty) account, so other chains must
  // name their oracle explicitly.
  const oracleAddress =
    env.VNS_USD_ORACLE_ADDRESS ||
    (expectedChainId === TESTNET_CHAIN_ID ? DEFAULT_TESTNET_ORACLE : null);
  if (!oracleAddress) {
    throw new Error(
      `VNS_USD_ORACLE_ADDRESS is required for chain ${expectedChainId}; ` +
        `the default oracle address is the chain ${TESTNET_CHAIN_ID} deployment`,
    );
  }
  const rpcUrls = rpcUrlsWithFallback(
    defaultRpc,
    env.VNS_ORACLE_RPC_URLS,
    env.VNS_ORACLE_RPC_URL,
    env.VINUCHAIN_RPC_URL,
  );
  return { expectedChainId, oracleAddress, rpcUrls };
}

// Only a revert that carries data (VinuUsdOracle reverts with custom errors)
// counts as the contract refusing. Anything else, such as a rate limit or a
// dropped connection, is an RPC failure and aborts the check instead of being
// reported as an oracle fault.
function describeConfirmedRevert(error) {
  if (!isCallException(error) || !error.data || error.data === '0x') return null;
  if (error.revert && error.revert.name) {
    return `${error.revert.name}(${(error.revert.args || []).map(String).join(', ')})`;
  }
  return `unrecognised revert data ${error.data}`;
}

// ethers attaches the request and response to its errors: the URL, which can
// carry an RPC API key, and the raw response body, which some gateways echo the
// key back in. Keep only ethers' short message and code, as rawJsonRpc() does
// for the probe; URLs are still redacted by the caller as a second guard.
function safeErrorMessage(error) {
  if (error && typeof error === 'object' && typeof error.shortMessage === 'string') {
    return error.code ? `${error.shortMessage} (${error.code})` : error.shortMessage;
  }
  return error instanceof Error ? error.message : String(error);
}

// `attempt` counts from 0. Each one starts with the next RPC, so that a retry
// isn't stuck with an endpoint that passes the probe and then fails the reads.
async function checkOracleHealth(attempt = 0) {
  const config = resolveCheckConfig(process.env);
  const { expectedChainId, oracleAddress } = config;
  const first = attempt % config.rpcUrls.length;
  const rpcUrls = [...config.rpcUrls.slice(first), ...config.rpcUrls.slice(0, first)];

  const { provider, chainId, blockNumber, rpcUrl } = await resolveCheckedProvider(
    rpcUrls,
    expectedChainId,
    'target oracle',
  );

  try {
    // Pin every read to the probed block so an update landing between calls
    // cannot make latestAnswer() and latestStoredAnswer() disagree.
    const overrides = { blockTag: blockNumber };
    const code = await provider.getCode(oracleAddress, blockNumber);
    if (!code || code === '0x') {
      throw new Error(
        `no contract code at ${oracleAddress} on chain ${chainId}; ` +
          'is VinuUsdOracle deployed there and VNS_USD_ORACLE_ADDRESS correct?',
      );
    }

    const oracle = new Contract(oracleAddress, ORACLE_HEALTH_ABI, provider);

    const [answerResult, storedAnswer, updatedAt, maxAge, decimals, source] =
      await Promise.all([
        oracle.latestAnswer(overrides).then(
          (value) => ({ value, error: null }),
          (error) => {
            const revert = describeConfirmedRevert(error);
            if (revert === null) throw error;
            return { value: null, error: revert };
          },
        ),
        oracle.latestStoredAnswer(overrides),
        oracle.updatedAt(overrides),
        oracle.maxAge(overrides),
        oracle.decimals(overrides),
        oracle.source(overrides),
      ]);

    const recordedMaxAgeSeconds = readRecordedOracleMaxAgeSeconds(expectedChainId);
    const report = evaluateOracleHealth({
      answer: answerResult.value,
      answerError: answerResult.error,
      storedAnswer,
      updatedAt,
      maxAge,
      decimals,
      source,
      recordedMaxAgeSeconds,
      watch: WATCH,
    });

    return {
      oracleAddress,
      chainId,
      blockNumber,
      rpcEndpoint: rpcOrigin(rpcUrl),
      ...report,
    };
  } catch (error) {
    throw new Error(sanitizeRpcError(safeErrorMessage(error), rpcUrls));
  } finally {
    // Stops ethers' background network-detection retry loop, which otherwise
    // keeps the process alive after a failed read.
    provider.destroy();
  }
}

// A short RPC failure must not alert anyone, so the watch tries 4 times over 3
// minutes before it says that the oracle can't be read.
async function checkWithRetries({ check = checkOracleHealth, wait = () => sleep(60_000) } = {}) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await check(attempt);
    } catch (error) {
      if (attempt === 3) throw error;
      logger.warn('could not read the oracle, trying again in a minute', { error: error.message });
      await wait();
    }
  }
}

// Which of the alert's reasons (vns-oracle-alert.js) applies to a failed report.
function alertReason({ isFresh, ageSeconds, maxAgeSeconds }) {
  if (!isFresh) return 'expired';
  return ageSeconds * 2 >= maxAgeSeconds ? 'overdue' : 'invalid';
}

async function main() {
  const report = await (WATCH ? checkWithRetries() : checkOracleHealth());
  if (report.ok) {
    logger.info('oracle health check passed', report);
  } else {
    logger.error('oracle health check failed', report);
    writeRunSummary(`### The oracle needs attention\n\n${report.errors.join('\n\n')}`);
    if (WATCH && process.env.GITHUB_OUTPUT) {
      fs.appendFileSync(process.env.GITHUB_OUTPUT, `reason=${alertReason(report)}\n`);
    }
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    logger.error('oracle health check errored', { error: message });
    writeRunSummary(`### The oracle could not be checked\n\n${message}`);
    process.exitCode = 1;
  }).finally(() => {
    // As in update-vns-oracle.js: don't let an RPC that stopped answering keep a
    // finished check alive.
    exitWhenPrinted(process.exitCode);
  });
}

module.exports = {
  DEFAULT_RPC_BY_CHAIN,
  DEFAULT_TESTNET_ORACLE,
  ORACLE_HEALTH_ABI,
  alertReason,
  checkOracleHealth,
  checkWithRetries,
  describeConfirmedRevert,
  evaluateOracleHealth,
  resolveCheckConfig,
  safeErrorMessage,
};
