#!/usr/bin/env node

/**
 * Validates what the @vinu/registry package exports.
 *
 *   node scripts/validate-package.js          off-chain: schemas, checksums, duplicates, ABIs,
 *                                             VinuSwap roles, explorer API bases, native logo, apps,
 *                                             labels, VinuSwap pools (CREATE2), pool init code
 *                                             hashes and tokens on other chains
 *   node scripts/validate-package.js --live   also checks live, read-only: every listed RPC, the
 *                                             mainnet then testnet contract rows, the VinuSwap
 *                                             pools, the explorers and the tokens on other chains.
 *                                             What each check compares, and which failures are
 *                                             warnings, is in validators/package-validator.js.
 *                                             RPC methods: eth_chainId, eth_blockNumber,
 *                                             eth_getCode, eth_getStorageAt, eth_call.
 *
 * ONCHAIN_STRICT_TESTNET=1 makes a testnet outage an error. With REGISTRY_BASE, a folder holding
 * tokens/, contracts/ and registry/ as they were before the change being checked, a row, RPC URL or
 * explorer URL the change adds or edits that an outage leaves unread is an error on every chain.
 *
 * Override the RPCs with VINUCHAIN_MAINNET_RPC_URL and VINUCHAIN_TESTNET_RPC_URL
 * (comma-separated fallbacks), as for validate:onchain. Exit codes: 0 pass, 1 check failed, 2 fatal.
 * Malformed data is a failed check (1) in a row's EIP-1967 proxy check (its slot or its
 * implementation's code), one read of a listed VinuSwap pool, the code of a labelled account or a
 * blacklisted address, and an explorer's answer; a null answer for a row's own code counts as no
 * code, also a failed check. For a token on another chain, an undecodable answer is a failed check
 * (1), and a malformed RPC result hands over to the next RPC. An exception that stops the live run
 * (a failed mainnet read, or malformed data anywhere else, including an undecodable Multicall3
 * answer or completeness getPool answer) is fatal (2), printed after every error found before it. A
 * listed RPC that fails its probe is an error or a warning, not an exception that stops the run.
 */

const { EXIT_CODES } = require('./utils/constants');
const { exitWhenPrinted } = require('./utils/exit');
const { loadRegistry, ROOT } = require('./package/load-registry');
const {
  checkRegistry, checkRegistryLive, checkExplorersLive, checkExternalTokensLive, checkSchemas,
} = require('./validators/package-validator');
const { bindingProblems } = require('./package/build-package');
const { changesSince } = require('./utils/registry-rows');
const { collectUnchecked } = require('./utils/unchecked');
const { NOT_A_REGISTRY_ERROR } = require('./validators/onchain-validator');

async function main() {
  const live = process.argv.includes('--live');
  // Schemas first: the loader assumes schema-valid JSON.
  const schemaErrors = checkSchemas(ROOT);
  const model = schemaErrors.length ? null : loadRegistry(ROOT);
  // Chain keys that would break the generated package fail here too, not only in the build.
  const errors = schemaErrors.length ? schemaErrors : [...checkRegistry(model, ROOT), ...bindingProblems(model)];
  if (errors.length) {
    errors.forEach(e => console.error(`FAIL ${e}`));
    console.error(`\n${errors.length} off-chain package check(s) failed.`);
    return exitWhenPrinted(EXIT_CODES.VALIDATION_ERROR);
  }
  console.log('Off-chain package checks passed (schemas, checksums, duplicates, ABIs, VinuSwap roles, explorer API bases, native logo, apps, labels, VinuSwap pools and init code hashes, tokens on other chains).');

  if (!live) return exitWhenPrinted(EXIT_CODES.SUCCESS);
  console.log('\nLive checks (read-only): every chain\'s RPCs, then VinuChain mainnet (207) and testnet (206):');
  const warn = line => console.warn(`WARN ${line}`);
  const collect = collectUnchecked();
  const report = { log: line => console.log(line), warn, unchecked: line => { warn(line); collect(line); }, isNew: changesSince(process.env.REGISTRY_BASE, ROOT) };
  const liveErrors = await checkRegistryLive(model, report);
  console.log('\nExplorers (read-only): each site, its coinsupply and its REST API stats:');
  liveErrors.push(...await checkExplorersLive(model, report));
  console.log('\nExternal-chain tokens (read-only): code hash, symbol, name, decimals and EIP-1967 slot:');
  try {
    liveErrors.push(...await checkExternalTokensLive(model, report));
  } catch (e) {
    // Keep what the VinuChain checks found (they finished): printed before the failure.
    if (e && typeof e === 'object') {
      e.collectedErrors = [...liveErrors, ...(e.collectedErrors || [])];
      e.checking = e.checking || 'the external-chain tokens';
      e.externalTokens = true;
    }
    throw e;
  }
  if (liveErrors.length) {
    liveErrors.forEach(e => console.error(`FAIL ${e}`));
    console.error(`\n${liveErrors.length} live package check(s) failed.`);
    return exitWhenPrinted(EXIT_CODES.VALIDATION_ERROR);
  }
  console.log('\nLive package checks passed.');
  exitWhenPrinted(EXIT_CODES.SUCCESS);
}

main().catch(e => {
  // Every error found before the failure is printed, then the failure and what was being
  // checked, so a real mismatch is never hidden behind it.
  (e.collectedErrors || []).forEach(line => console.error(`FAIL ${line}`));
  console.error(`FATAL${e.checking ? ` while checking ${e.checking}` : ''}: ${e.message}${e.rpcFailure ? `. ${NOT_A_REGISTRY_ERROR}` : ''}`);
  // Say plainly that the run is incomplete: every check after this one, on either chain, was
  // skipped, and so were the external-chain tokens, which come last.
  if (e.externalTokens) console.error('The external-chain token check did not finish.');
  else if (e.checking) console.error('Every live check after that one did not run, on either chain, and the external-chain tokens were not checked.');
  exitWhenPrinted(EXIT_CODES.FATAL_ERROR);
});
