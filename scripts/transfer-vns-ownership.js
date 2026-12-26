#!/usr/bin/env node
/**
 * transfer-vns-ownership.js
 *
 * Moves VNS contracts from EXPECTED_CURRENT_OWNER to NEW_OWNER, with one
 * transferOwnership tx per contract. On testnet the namespace admin and the
 * oracle updater own different contracts (roleOwners in the deployment file).
 *
 * !!! CRITICAL WARNING !!!
 * None of the VNS contracts use OpenZeppelin Ownable2Step. transferOwnership
 * is ONE-STEP and irreversible. A typo in NEW_OWNER permanently bricks the
 * contract. The script forces an interactive "I UNDERSTAND ONE-STEP TRANSFER"
 * confirmation before broadcasting.
 *
 * Defaults to dry-run. Pass `--send` to broadcast. A contract with another owner
 * is skipped with a warning.
 *
 * Required:
 *   NEW_OWNER (or --new-owner=0x...) - destination EOA (20-byte hex, non-zero)
 *   EXPECTED_CURRENT_OWNER           - only contracts this address owns are moved
 * With --send:
 *   VNS_ORACLE_PRIVATE_KEY           - key of EXPECTED_CURRENT_OWNER
 *   TRANSFER_CONFIRM                 - "I UNDERSTAND ONE-STEP TRANSFER", unless typed at the prompt
 * Optional:
 *   TARGETS (or --targets=A,B)       - only these contracts
 *   VNS_ORACLE_RPC_URL               - default: https://testnet-rpc.vinuchain.org
 *   VNS_ORACLE_CHAIN_ID              - default: 206
 *
 * Any other argument is refused.
 *
 * Exit codes: 0 done; 1 refused or crashed; 2 a read, estimate or transfer
 * failed, a contract named in --targets was skipped, or nothing was moved while
 * some contract has another owner. So name the --targets when you repeat a run.
 */

const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline/promises');
const { stdin: input, stdout: output } = require('node:process');
const { Contract, JsonRpcProvider, isAddress, ZeroAddress } = require('ethers');
const { rpcOrigin, hideRpcUrl } = require('./utils/rpc-origin');
const { walletFromKey } = require('./utils/wallet-from-key');
const { exitWhenPrinted } = require('./utils/exit');

const RPC_URL =
  process.env.VNS_ORACLE_RPC_URL ||
  process.env.VINUCHAIN_RPC_URL ||
  'https://testnet-rpc.vinuchain.org';
const EXPECTED_CHAIN_ID = Number(process.env.VNS_ORACLE_CHAIN_ID || 206);
const PRIVATE_KEY = process.env.VNS_ORACLE_PRIVATE_KEY;
const EXPECTED_CURRENT_OWNER = (process.env.EXPECTED_CURRENT_OWNER || '').toLowerCase();
const SHOULD_SEND = process.argv.includes('--send');
const CONFIRM_PHRASE = 'I UNDERSTAND ONE-STEP TRANSFER';

const NEW_OWNER = (() => {
  const flag = process.argv.find((a) => a.startsWith('--new-owner='));
  if (flag) return flag.slice('--new-owner='.length);
  return process.env.NEW_OWNER;
})();

// Optional comma-separated subset of TARGETS to transfer. Operators use
// this when splitting ownership across role-scoped EOAs in multiple runs
// (e.g. `--targets=VinuUsdOracle` for the oracle-updater role, then another
// run for the namespace-admin role, which also keeps
// ExponentialPremiumPriceOracle: its owner can set any rent price).
// When unset the script transfers EVERY contract in TARGETS to NEW_OWNER.
const TARGETS_FILTER = (() => {
  const flag = process.argv.find((a) => a.startsWith('--targets='));
  if (flag) return flag.slice('--targets='.length).split(',').map((s) => s.trim()).filter(Boolean);
  if (process.env.TARGETS) return process.env.TARGETS.split(',').map((s) => s.trim()).filter(Boolean);
  return null;
})();

const DEPLOYMENT_PATH = path.join(
  __dirname,
  '..',
  'contracts',
  'vns',
  `deployment-${EXPECTED_CHAIN_ID === 207 ? 'mainnet' : 'testnet'}.json`,
);

// VNS contracts that expose `owner() / transferOwnership()`, so a failed owner()
// read is always an error. We deliberately skip Legacy*/Previous* / ENSRegistry
// and StaticBulkRenewal (no owner) / *Resolver siblings (singleton/no owner) /
// UniversalResolver / StaticMetadataService.
const TARGETS = [
  'Root',
  'BaseRegistrarImplementation',
  'VNSBaseRegistrar',
  'NameWrapper',
  'OwnedResolver',
  'GatewayProvider',
  'ETHRegistrarController',
  'VNSRegistrarController',
  'ReverseRegistrar',
  'DefaultReverseRegistrar',
  'ExponentialPremiumPriceOracle',
  'VinuUsdOracle',
];

const OWNABLE_ABI = [
  'function owner() view returns (address)',
  'function transferOwnership(address newOwner) external',
];

const ANSI = {
  red: '[31m',
  reset: '[0m',
  bold: '[1m',
};

// An RPC URL can hold a key, and ethers repeats it in its errors.
function log(level, msg, extra) {
  const payload = { ts: new Date().toISOString(), level, msg, ...(extra || {}) };
  const hide = (key, value) => (typeof value === 'string' ? hideRpcUrl(value, RPC_URL) : value);
  process.stdout.write(JSON.stringify(payload, hide) + '\n');
}

function bigBanner() {
  process.stderr.write(
    `\n${ANSI.bold}${ANSI.red}` +
      '!!! ONE-STEP TRANSFER WARNING !!!\n' +
      'None of the VNS contracts use Ownable2Step.\n' +
      'transferOwnership is IRREVERSIBLE. A typo in NEW_OWNER bricks the contract.\n' +
      `${ANSI.reset}\n`,
  );
}

async function confirmInteractive() {
  if (process.env.TRANSFER_CONFIRM === CONFIRM_PHRASE) return true;
  if (!input.isTTY) {
    throw new Error(
      `non-interactive shell: set TRANSFER_CONFIRM="${CONFIRM_PHRASE}" to proceed`,
    );
  }
  const rl = readline.createInterface({ input, output });
  const answer = await rl.question(
    `Type exactly "${CONFIRM_PHRASE}" to proceed: `,
  );
  rl.close();
  return answer.trim() === CONFIRM_PHRASE;
}

async function main() {
  const seen = new Set();
  for (const a of process.argv.slice(2)) {
    const flag = a === '--send' ? a : a.match(/^(--new-owner|--targets)=/)?.[1];
    if (!flag) throw new Error(`unknown argument ${a}: use --send, --new-owner=0x... and --targets=A,B`);
    if (seen.has(flag)) throw new Error(`${flag} is given more than once`);
    seen.add(flag);
  }
  if (!NEW_OWNER || !isAddress(NEW_OWNER) || NEW_OWNER === ZeroAddress) {
    throw new Error(
      'NEW_OWNER must be a valid non-zero 20-byte address (--new-owner=0x... or NEW_OWNER env)',
    );
  }
  const unknown = (TARGETS_FILTER || []).filter((t) => !TARGETS.includes(t));
  if (unknown.length > 0) throw new Error(`unknown --targets: ${unknown.join(', ')}`);
  const effectiveTargets = TARGETS_FILTER || TARGETS;
  if (effectiveTargets.length === 0) throw new Error('--targets names no contract');

  const deployment = JSON.parse(fs.readFileSync(DEPLOYMENT_PATH, 'utf8'));
  if (deployment.chainId !== EXPECTED_CHAIN_ID) {
    throw new Error(
      `deployment chainId ${deployment.chainId} != expected ${EXPECTED_CHAIN_ID}`,
    );
  }

  // No cache: ethers would repeat an owner() answer or a nonce for 250 ms.
  const provider = new JsonRpcProvider(RPC_URL, undefined, { cacheTimeout: -1 });
  // Before the first RPC call, so that a missing or malformed key stops the run at once.
  if (SHOULD_SEND && !PRIVATE_KEY) throw new Error('--send needs VNS_ORACLE_PRIVATE_KEY');
  const signer = SHOULD_SEND ? walletFromKey('VNS_ORACLE_PRIVATE_KEY', PRIVATE_KEY, provider) : null;
  if (!isAddress(EXPECTED_CURRENT_OWNER)) {
    throw new Error('EXPECTED_CURRENT_OWNER must be the address that owns the contracts now');
  }
  const network = await provider.getNetwork();
  if (Number(network.chainId) !== EXPECTED_CHAIN_ID) {
    throw new Error(
      `RPC chainId ${network.chainId} != expected ${EXPECTED_CHAIN_ID}`,
    );
  }

  log('info', 'context', {
    chainId: EXPECTED_CHAIN_ID,
    rpc: rpcOrigin(RPC_URL),
    expectedCurrentOwner: EXPECTED_CURRENT_OWNER,
    newOwner: NEW_OWNER,
    mode: SHOULD_SEND ? 'broadcast' : 'dry-run',
    signer: signer?.address,
  });

  log('info', 'effective targets', { count: effectiveTargets.length, names: effectiveTargets });

  if (SHOULD_SEND) {
    bigBanner();
    const ok = await confirmInteractive();
    if (!ok) throw new Error('confirmation phrase mismatch — aborting');
  }

  const results = [];
  for (const name of effectiveTargets) {
    const entry = deployment.contracts?.[name];
    if (!entry?.address) {
      results.push({ name, status: 'skip:not-deployed' });
      continue;
    }
    const address = entry.address;
    const readOnly = new Contract(address, OWNABLE_ABI, provider);
    let currentOwner;
    try {
      currentOwner = (await readOnly.owner()).toLowerCase();
    } catch (err) {
      results.push({ name, address, status: 'fail:owner-read', err: err.message });
      continue;
    }
    if (currentOwner === NEW_OWNER.toLowerCase()) {
      results.push({ name, address, status: 'skip:already-owned' });
      continue;
    }
    if (currentOwner !== EXPECTED_CURRENT_OWNER) {
      log('warn', `skipping ${name}: it has another owner`, { currentOwner, expected: EXPECTED_CURRENT_OWNER });
      results.push({
        name,
        address,
        status: 'skip:owner-mismatch',
        currentOwner,
        expected: EXPECTED_CURRENT_OWNER,
      });
      continue;
    }

    if (!SHOULD_SEND) {
      try {
        const gas = await readOnly.transferOwnership.estimateGas(NEW_OWNER, { from: currentOwner });
        results.push({
          name,
          address,
          status: 'dry-run:ok',
          gas: gas.toString(),
        });
      } catch (err) {
        results.push({ name, address, status: 'fail:dry-run-estimate', err: err.message });
      }
      continue;
    }

    let tx;
    try {
      const writable = new Contract(address, OWNABLE_ABI, signer);
      tx = await writable.transferOwnership(NEW_OWNER);
      log('info', `submitted ${name}`, { address, hash: tx.hash });
      const rcpt = await tx.wait();
      const postOwner = (await readOnly.owner()).toLowerCase();
      if (postOwner !== NEW_OWNER.toLowerCase()) {
        results.push({
          name,
          address,
          status: 'fail:post-owner-mismatch',
          postOwner,
        });
        continue;
      }
      results.push({
        name,
        address,
        status: 'ok',
        hash: tx.hash,
        block: rcpt.blockNumber,
      });
    } catch (err) {
      results.push({
        name,
        address,
        status: 'fail:tx',
        hash: tx?.hash,
        err: err.message,
        note: 'the transfer may have happened: check owner() before running again',
      });
    }
  }

  log('info', 'results', { results });
  const failed = results.filter((r) => r.status.startsWith('fail:')
    || (TARGETS_FILTER && ['skip:not-deployed', 'skip:owner-mismatch'].includes(r.status)));
  if (failed.length > 0) {
    process.stderr.write(
      `${ANSI.red}${failed.length} contract(s) failed or were skipped — review JSON output${ANSI.reset}\n`,
    );
    return exitWhenPrinted(2);
  }
  const has = (...statuses) => results.some((r) => statuses.includes(r.status));
  if (!has('ok', 'dry-run:ok') && (has('skip:owner-mismatch') || !has('skip:already-owned'))) {
    process.stderr.write(`${ANSI.red}no contract belongs to ${EXPECTED_CURRENT_OWNER}, so nothing was moved${ANSI.reset}\n`);
    exitWhenPrinted(2);
  }
}

main().catch((err) => {
  log('error', err.message, { stack: err.stack });
  exitWhenPrinted(1);
});
