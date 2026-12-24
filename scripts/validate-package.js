#!/usr/bin/env node

/**
 * Validates what the @vinu/registry package exports.
 *
 *   node scripts/validate-package.js          off-chain: schemas, checksums, duplicates, ABIs
 *   node scripts/validate-package.js --live   also checks live, read-only: probes every listed RPC of
 *                                             every chain for that chain's eth_chainId (a mainnet
 *                                             failure or a wrong chain is an error, an unreachable
 *                                             testnet RPC a warning); checks mainnet (207) code,
 *                                             pinned code hashes and EIP-1967 implementations; and
 *                                             compares each mainnet ABI's selectors with the 4-byte
 *                                             constants the deployed code pushes, a linear scan (under
 *                                             half present is an error, any missing a warning).
 *                                             RPC methods: eth_chainId, eth_getCode, eth_getStorageAt,
 *                                             eth_call
 *
 * Override the RPC with VINUCHAIN_MAINNET_RPC_URL (comma-separated fallbacks), as for
 * validate:onchain. Exit codes: 0 pass, 1 check failed, 2 fatal.
 */

const { EXIT_CODES } = require('./utils/constants');
const { loadRegistry, ROOT } = require('./package/load-registry');
const { checkRegistry, checkRegistryLive, checkSchemas } = require('./validators/package-validator');
const { bindingProblems } = require('./package/build-package');

async function main() {
  const live = process.argv.includes('--live');
  // Schemas first: the loader assumes schema-valid JSON.
  const schemaErrors = checkSchemas(ROOT);
  const model = schemaErrors.length ? null : loadRegistry(ROOT);
  // Chain keys that would break the generated package (Neon substitute R9 3) fail here too, not only in the build.
  const errors = schemaErrors.length ? schemaErrors : [...checkRegistry(model, ROOT), ...bindingProblems(model)];
  if (errors.length) {
    errors.forEach(e => console.error(`FAIL ${e}`));
    console.error(`\n${errors.length} off-chain package check(s) failed.`);
    process.exit(EXIT_CODES.VALIDATION_ERROR);
  }
  console.log('Off-chain package checks passed (schemas, checksums, duplicates, ABIs, VinuSwap roles).');

  if (!live) return;
  console.log('\nLive checks (read-only): every chain\'s RPCs, then VinuChain mainnet (207):');
  const liveErrors = await checkRegistryLive(loadRegistry(ROOT), {
    log: line => console.log(line),
    warn: line => console.warn(`WARN ${line}`),
  });
  if (liveErrors.length) {
    liveErrors.forEach(e => console.error(`FAIL ${e}`));
    console.error(`\n${liveErrors.length} live package check(s) failed.`);
    process.exit(EXIT_CODES.VALIDATION_ERROR);
  }
  console.log('\nLive package checks passed.');
}

main().catch(e => {
  console.error(`FATAL: ${e.message}`);
  process.exit(EXIT_CODES.FATAL_ERROR);
});
