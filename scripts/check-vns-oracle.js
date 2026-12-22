#!/usr/bin/env node

const { Contract, formatUnits } = require('ethers');
const {
  describeRpcUrl,
  logger,
  readRecordedOracleMaxAgeSeconds,
  resolveCheckedProvider,
  rpcUrlsWithFallback,
} = require('./update-vns-oracle');

const DEFAULT_TESTNET_ORACLE = '0xde7931dCA452Be9647e4AF13C92edCFac1f26d52';

const ORACLE_HEALTH_ABI = [
  'function latestAnswer() view returns (int256)',
  'function latestStoredAnswer() view returns (int256)',
  'function updatedAt() view returns (uint256)',
  'function maxAge() view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function source() view returns (string)',
];

// VinuUsdOracle does NOT implement Chainlink AggregatorV3's latestRoundData()
// (0xfeaf968c) or latestTimestamp() (0x8205bf6a). Health checks must query the
// contract's own getters below.
const ORACLE_SELECTORS = Object.freeze({
  latestAnswer: '0x50d25bcd',
  latestStoredAnswer: '0x98920d46',
  updatedAt: '0x7519ab50',
  maxAge: '0x687043c5',
  decimals: '0x313ce567',
  source: '0x67e828bf',
});

function evaluateOracleHealth({
  answer,
  storedAnswer,
  updatedAt,
  maxAge,
  decimals,
  source,
  nowSeconds = Math.floor(Date.now() / 1000),
  recordedMaxAgeSeconds = null,
}) {
  const answerBig = BigInt(answer);
  const storedBig = BigInt(storedAnswer);
  const updatedAtNum = Number(updatedAt);
  const maxAgeNum = Number(maxAge);
  const decimalsNum = Number(decimals);
  const nowNum = Number(nowSeconds);
  const errors = [];
  const warnings = [];

  if (answerBig <= 0n) {
    errors.push(`latestAnswer() must be > 0, got ${answerBig.toString()}`);
  }
  if (storedBig !== answerBig) {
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
    answer: answerBig.toString(),
    storedAnswer: storedBig.toString(),
    decimals: decimalsNum,
    formattedUsd: formatUnits(answerBig, decimalsNum),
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

async function checkOracleHealth() {
  const expectedChainId = Number(process.env.VNS_ORACLE_CHAIN_ID || 206);
  const oracleAddress = process.env.VNS_USD_ORACLE_ADDRESS || DEFAULT_TESTNET_ORACLE;
  const rpcUrls = rpcUrlsWithFallback(
    'https://testnet-rpc.vinuchain.org',
    process.env.VNS_ORACLE_RPC_URLS,
    process.env.VNS_ORACLE_RPC_URL,
    process.env.VINUCHAIN_RPC_URL,
  );

  const { provider, chainId, rpcUrl } = await resolveCheckedProvider(
    rpcUrls,
    expectedChainId,
    'target oracle',
  );
  const oracle = new Contract(oracleAddress, ORACLE_HEALTH_ABI, provider);

  const [answer, storedAnswer, updatedAt, maxAge, decimals, source] =
    await Promise.all([
      oracle.latestAnswer(),
      oracle.latestStoredAnswer(),
      oracle.updatedAt(),
      oracle.maxAge(),
      oracle.decimals(),
      oracle.source(),
    ]);

  const recordedMaxAgeSeconds = readRecordedOracleMaxAgeSeconds();
  const report = evaluateOracleHealth({
    answer,
    storedAnswer,
    updatedAt,
    maxAge,
    decimals,
    source,
    recordedMaxAgeSeconds,
  });

  return {
    oracleAddress,
    chainId,
    rpcEndpoint: describeRpcUrl(rpcUrl),
    ...report,
  };
}

async function main() {
  const report = await checkOracleHealth();
  if (report.ok) {
    logger.info('oracle health check passed', report);
  } else {
    logger.error('oracle health check failed', report);
    process.exitCode = 1;
  }
}

if (require.main === module) {
  main().catch((error) => {
    logger.error('oracle health check errored', {
      error: error instanceof Error ? error.message : String(error),
    });
    process.exitCode = 1;
  });
}

module.exports = {
  ORACLE_HEALTH_ABI,
  ORACLE_SELECTORS,
  checkOracleHealth,
  evaluateOracleHealth,
};
