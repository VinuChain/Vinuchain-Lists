#!/usr/bin/env node

const fs = require('fs');
const path = require('path');
const readline = require('readline');
const {
  Contract,
  ContractFactory,
  JsonRpcProvider,
  VoidSigner,
  formatEther,
  keccak256,
} = require('ethers');
const {
  KNOWN_VINUCHAIN_CHAIN_IDS,
  assertChain,
  logger,
  resolveVnsOraclePrice,
  toOracleAnswer,
  toOracleSourceTag,
} = require('./update-vns-oracle');
const { hideRpcUrl } = require('./utils/rpc-origin');
const { walletFromKey } = require('./utils/wallet-from-key');
const { exitWhenPrinted } = require('./utils/exit');
const { legacyGeneration } = require('./package/load-registry');

const DEPLOYMENT_PATH = path.join(__dirname, '../contracts/vns/deployment-testnet.json');
const INFO_PATH = path.join(__dirname, '../contracts/vns/info.json');
const EXPECTED_CHAIN_ID = Number(process.env.VNS_ORACLE_CHAIN_ID || 206);
const RPC_URL =
  process.env.VNS_ORACLE_RPC_URL ||
  process.env.VINUCHAIN_RPC_URL ||
  'https://testnet-rpc.vinuchain.org';
const PRIVATE_KEY =
  process.env.VNS_DEPLOYER_PRIVATE_KEY ||
  process.env.VNS_ORACLE_PRIVATE_KEY ||
  process.env.PRIVATE_TEST;
const SHOULD_SEND = process.argv.includes('--send');
const SHOULD_KEEP_OLD_CONTROLLER = process.argv.includes('--keep-old-controller');
const OVERWRITE_FLAG = process.argv.includes('--overwrite');
const NON_INTERACTIVE = process.argv.includes('--yes');

// Parse --confirm-chain-id=<n>. When --send is used the operator MUST pass
// this explicitly and it must match EXPECTED_CHAIN_ID; this is a tripwire
// against a switched-shell mistake (e.g. VNS_ORACLE_CHAIN_ID=207 + RPC pointed
// at mainnet) writing to the wrong network.
function parseConfirmChainId(argv) {
  for (const arg of argv) {
    if (arg === '--confirm-chain-id' || arg === '--confirm-chain-id=') {
      throw new Error('--confirm-chain-id requires a value, e.g. --confirm-chain-id=206');
    }
    if (arg.startsWith('--confirm-chain-id=')) {
      return Number(arg.slice('--confirm-chain-id='.length));
    }
  }
  return null;
}
const CONFIRM_CHAIN_ID = parseConfirmChainId(process.argv);

// Read a single line from stdin. Returns null on non-TTY environments (CI) so
// the caller can refuse to proceed instead of hanging on a closed pipe.
async function promptUser(question) {
  if (NON_INTERACTIVE) return null;
  if (!process.stdin.isTTY) return null;
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
  });
  try {
    return await new Promise((resolve) => rl.question(question, resolve));
  } finally {
    rl.close();
  }
}

function backupDeploymentFile(filePath) {
  if (!fs.existsSync(filePath)) return null;
  const timestamp = new Date()
    .toISOString()
    .replace(/[:.]/g, '-')
    .replace('Z', 'Z');
  const backupPath = `${filePath}.bak.${timestamp}`;
  fs.copyFileSync(filePath, backupPath);
  return backupPath;
}

const ARTIFACTS = {
  VinuUsdOracle:
    'contracts/vns/source/artifacts/contracts/ethregistrar/VinuUsdOracle.sol/VinuUsdOracle.json',
  ExponentialPremiumPriceOracle:
    'contracts/vns/source/artifacts/contracts/ethregistrar/ExponentialPremiumPriceOracle.sol/ExponentialPremiumPriceOracle.json',
  ETHRegistrarController:
    'contracts/vns/source/artifacts/contracts/ethregistrar/ETHRegistrarController.sol/ETHRegistrarController.json',
  StaticBulkRenewal:
    'contracts/vns/source/artifacts/contracts/ethregistrar/StaticBulkRenewal.sol/StaticBulkRenewal.json',
};

const ABIS = {
  Ownable: ['function owner() view returns (address)'],
  BaseRegistrar: [
    'function owner() view returns (address)',
    'function controllers(address controller) view returns (bool)',
    'function addController(address controller) external',
    'function removeController(address controller) external',
  ],
  Controllable: [
    'function owner() view returns (address)',
    'function controllers(address controller) view returns (bool)',
    'function setController(address controller, bool active) external',
  ],
  Controller: [
    'function prices() view returns (address)',
    'function minCommitmentAge() view returns (uint256)',
    'function maxCommitmentAge() view returns (uint256)',
    'function rentPrice(string label, uint256 duration) view returns (tuple(uint256 base, uint256 premium))',
    'function available(string label) view returns (bool)',
  ],
  PriceOracle: [
    'function usdOracle() view returns (address)',
    'function owner() view returns (address)',
    'function price1Letter() view returns (uint256)',
    'function price2Letter() view returns (uint256)',
    'function price3Letter() view returns (uint256)',
    'function price4Letter() view returns (uint256)',
    'function price5Letter() view returns (uint256)',
    'function setRentPrices(uint256[] prices) external',
  ],
  VinuUsdOracle: [
    'function latestAnswer() view returns (int256)',
    'function latestStoredAnswer() view returns (int256)',
    'function maxAge() view returns (uint256)',
    'function maxAnswer() view returns (uint256)',
    'function maxChangeBps() view returns (uint256)',
    'function minAnswer() view returns (uint256)',
    'function owner() view returns (address)',
    'function source() view returns (string)',
    'function updatedAt() view returns (uint256)',
  ],
};

const RENT_PRICES = [
  0n,
  0n,
  20294266869609n,
  5073566717402n,
  158548959919n,
];
const START_PREMIUM = 100000000000000000000000000n;
const PREMIUM_DAYS = 21n;
const MIN_COMMITMENT_AGE = 60n;
const MAX_COMMITMENT_AGE = 86400n;
const ORACLE_MAX_AGE = BigInt(process.env.VNS_ORACLE_MAX_AGE_SECONDS || 12 * 60 * 60);
const MIN_ORACLE_ANSWER = BigInt(process.env.VNS_ORACLE_MIN_ANSWER || 1000);
const MAX_ORACLE_ANSWER = BigInt(process.env.VNS_ORACLE_MAX_ANSWER || 1000000);
const MAX_ORACLE_CHANGE_BPS = BigInt(
  process.env.VNS_ORACLE_MAX_CHANGE_BPS || 2000,
);
const ONE_YEAR = 365n * 24n * 60n * 60n;
const DRY_RUN_ADDRESS = '0x0000000000000000000000000000000000000001';

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function artifact(name) {
  return readJson(path.join(__dirname, '..', ARTIFACTS[name]));
}

function factory(name, signer) {
  const contractArtifact = artifact(name);
  return new ContractFactory(
    contractArtifact.abi,
    contractArtifact.bytecode,
    signer,
  );
}

function contractRecord(address, transactionHash, blockNumber) {
  return { address, transactionHash, blockNumber };
}

function archiveContract(contracts, currentKey, legacyKey) {
  if (contracts[currentKey] && !contracts[legacyKey]) {
    contracts[legacyKey] = contracts[currentKey];
  }
}

function archivePreviousActiveContract(contracts, previousKey, record) {
  if (record) {
    contracts[previousKey] = record;
  }
}

/**
 * A redeploy reuses the Previous* names. The contracts that hold them move on to Retired<name>,
 * or Retired<name>2 and so on when that is taken, in the record and in info.json.
 */
function retirePreviousContracts(contracts, info, chainId) {
  assertChainId(chainId, 'retirePreviousContracts');
  const rows = info.contracts.filter((row) => row.chainId === chainId);
  for (const name of ['VinuUsdOracle', 'ExponentialPremiumPriceOracle', 'VNSRegistrarController', 'VNSBulkRenewal']) {
    const previous = `Previous${name}`;
    let retired = `Retired${name}`;
    for (let n = 2; contracts[retired] || rows.some((row) => row.name === retired); n += 1) retired = `Retired${name}${n}`;
    if (contracts[previous]) {
      contracts[retired] = contracts[previous];
      delete contracts[previous];
    }
    const row = rows.find((candidate) => candidate.name === previous);
    if (row) row.name = retired;
  }
}

// Every name that a run can record a transaction under. A run that finds a permission in place, or
// keeps the old controller, has no entry for it.
const STACK_TRANSACTIONS = [
  'vnsOracleStack.deploy.VinuUsdOracle',
  'vnsOracleStack.deploy.ExponentialPremiumPriceOracle',
  'vnsOracleStack.deploy.ETHRegistrarController',
  'vnsOracleStack.deploy.StaticBulkRenewal',
  'baseRegistrar.addController(newController)',
  'nameWrapper.setController(newController)',
  'reverseRegistrar.setController(newController)',
  'defaultReverseRegistrar.setController(newController)',
  'baseRegistrar.removeController(oldController)',
  'nameWrapper.removeController(oldController)',
  'reverseRegistrar.removeController(oldController)',
  'defaultReverseRegistrar.removeController(oldController)',
];

/**
 * Moves the transactions of the stack that is being replaced to names with its date, or with
 * its date and _2, _3 and so on when an earlier stack of that day has them.
 */
function archiveTransactions(transactions, switchedAt) {
  const date = /^\d{4}-\d{2}-\d{2}/.exec(switchedAt)?.[0].replaceAll('-', '_') ?? 'undated';
  let suffix = date;
  for (let n = 2; STACK_TRANSACTIONS.some((key) => transactions[`${key}_${suffix}`]); n += 1) suffix = `${date}_${n}`;
  for (const key of STACK_TRANSACTIONS) {
    if (transactions[key]) {
      transactions[`${key}_${suffix}`] = transactions[key];
      delete transactions[key];
    }
  }
}

const sameAddress = (a, b) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());

// Fields that describe one deployment (its bytecode and its creation block): they never
// carry over to another address.
const DEPLOYMENT_FACTS = ['codeHash', 'implCodeHash', 'artifact', 'deployBlock'];

/**
 * A row updated by `patch`. Facts about the old contract never survive onto a new
 * one: when the address changes, `codeHash`, `implCodeHash`, `artifact` and `deployBlock`
 * come only from the patch (each is dropped if the patch has none, so validate:onchain
 * reports a missing pin instead of checking a stale one, and a log scan never starts at
 * the old contract's creation block). When the address is unchanged, a
 * curated `artifact` on the row (one that matches what that deployment actually runs)
 * is kept.
 */
function mergeInfoContract(row, patch) {
  const next = { ...row, ...patch };
  if (sameAddress(row.address, patch.address)) {
    if (row.artifact) next.artifact = row.artifact;
  } else {
    for (const key of DEPLOYMENT_FACTS) if (patch[key] === undefined) delete next[key];
  }
  for (const key of Object.keys(next)) if (next[key] === undefined) delete next[key];
  return next;
}

/** Throws unless `chainId` is an integer: the chain id the run verified it is talking to. */
function assertChainId(chainId, name) {
  if (!Number.isInteger(chainId)) throw new Error(`${name}: chainId must be the verified target chain id`);
}

/**
 * Writes row `name` for a contract on `chainId` (the chain the run verified it is
 * talking to). Rows are matched by chain and name, so a same-name row on another chain is
 * never touched (Neon substitute R3 1). A new row gets every field the contract schema requires, chainId
 * included, except a `codeHash` the run could not read (see deployedCodeHash: the row then
 * fails the schema until `npm run capture:codehashes` pins it); an existing row is updated with
 * mergeInfoContract.
 */
function upsertInfoContract(info, chainId, name, patch) {
  assertChainId(chainId, name);
  const index = info.contracts.findIndex((contract) => contract.chainId === chainId && contract.name === name);
  if (index === -1) {
    info.contracts.push(mergeInfoContract({ name }, { ...patch, chainId }));
  } else {
    info.contracts[index] = mergeInfoContract(info.contracts[index], { ...patch, chainId });
  }
}

/**
 * Artifact for a row that archives the contract at `address`: the artifact of the row that
 * describes that address on `chainId` now (its `artifact`, or its name when it has none), so
 * a curated artifact such as VinuUsdOraclePreCeiling follows the contract into its archived
 * row instead of being replaced by the current source's (Opus review of #131, finding 1).
 * `fallback` only when no row describes the address. Read `info` before any row is rewritten.
 */
function archivedArtifact(info, chainId, address, fallback) {
  assertChainId(chainId, fallback);
  const row = info.contracts.find((contract) => contract.chainId === chainId && sameAddress(contract.address, address));
  return row ? row.artifact || row.name : fallback;
}

/** Renames row `from` to `to` (or writes `to` if `from` is absent); chainId as for upsertInfoContract. */
function renameInfoContract(info, chainId, from, to, patch) {
  assertChainId(chainId, to);
  const index = info.contracts.findIndex((contract) => contract.chainId === chainId && contract.name === from);
  if (index !== -1) {
    info.contracts[index] = mergeInfoContract({ ...info.contracts[index], name: to }, { ...patch, chainId });
  } else {
    upsertInfoContract(info, chainId, to, patch);
  }
}

/** keccak256 of the runtime code at `address`; throws when there is no code. */
async function codeHashAt(provider, address, label) {
  const code = await provider.getCode(address);
  if (!code || code === '0x') throw new Error(`${label}: no contract code at ${address}`);
  return keccak256(code);
}

/**
 * codeHash for a contract this run just deployed. Its transactions are already on
 * chain, so a failed read must not stop the records being written: retry, then
 * return undefined. The row is then written without a pin, which the schema rejects
 * (`codeHash` is required), so `npm run validate` fails until `npm run capture:codehashes`
 * pins it from the live code (Codex WH-AI R34a F2).
 */
async function deployedCodeHash(provider, address, label) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    try {
      return await codeHashAt(provider, address, label);
    } catch (error) {
      if (attempt === 3) {
        console.warn(`${label}: could not read the deployed code hash (${hideRpcUrl(error.message, RPC_URL)}); recording no codeHash; run \`npm run capture:codehashes\` before \`npm run validate\``);
        return undefined;
      }
      await new Promise((resolve) => setTimeout(resolve, 1000 * attempt));
    }
  }
  return undefined;
}

/**
 * Generation for an archived Legacy or Previous row: the month its contract was
 * deployed, from the deployment record's block or transaction. Falls back to the
 * generation the row already has; never guesses, because a wrong or missing tag
 * would export a superseded contract as `current`.
 */
async function archivedGeneration(provider, record, info, rowName, chainId) {
  assertChainId(chainId, rowName);
  let blockNumber = record && record.blockNumber;
  if (blockNumber == null && record && record.transactionHash) {
    const receipt = await provider.getTransactionReceipt(record.transactionHash);
    blockNumber = receipt && receipt.blockNumber;
  }
  if (blockNumber != null) {
    const block = await provider.getBlock(blockNumber);
    if (!block) throw new Error(`${rowName}: block ${blockNumber} not found`);
    return legacyGeneration(block.timestamp);
  }
  // Reuse the row's tag only when the row already describes this very contract, on this chain.
  const row = info.contracts.find((contract) => contract.chainId === chainId && contract.name === rowName);
  const sameContract =
    row && record && row.address && record.address && row.address.toLowerCase() === record.address.toLowerCase();
  if (sameContract && /^legacy-\d{4}-(0[1-9]|1[0-2])$/.test(row.generation || '')) return row.generation;
  throw new Error(
    `${rowName}: cannot date the archived contract ${record && record.address} (no blockNumber or transactionHash in deployment-testnet.json, and info.json has no legacy generation for that address)`,
  );
}

/**
 * Dates and code-hashes every row this run will archive, before any transaction is
 * sent, so an RPC failure stops the run while the chain is still untouched. The
 * hash is read from the archived address itself, never carried over from the row
 * that previously held that name.
 */
async function archivedGenerations(provider, deployment, info, previousActive, isOracleStackRedeploy, chainId) {
  const c = deployment.contracts;
  const records = {
    LegacyDummyOracle: c.LegacyDummyOracle || c.DummyOracle,
    LegacyExponentialPremiumPriceOracle: c.LegacyExponentialPremiumPriceOracle || c.ExponentialPremiumPriceOracle,
    LegacyVNSRegistrarController: c.LegacyVNSRegistrarController || c.VNSRegistrarController,
    LegacyVNSBulkRenewal: c.LegacyVNSBulkRenewal || c.VNSBulkRenewal,
  };
  if (isOracleStackRedeploy) {
    records.PreviousVinuUsdOracle = previousActive.VinuUsdOracle;
    records.PreviousExponentialPremiumPriceOracle = previousActive.ExponentialPremiumPriceOracle;
    records.PreviousVNSRegistrarController = previousActive.VNSRegistrarController;
    records.PreviousVNSBulkRenewal = previousActive.VNSBulkRenewal;
  }
  const archived = {};
  for (const [rowName, record] of Object.entries(records)) {
    archived[rowName] = {
      generation: await archivedGeneration(provider, record, info, rowName, chainId),
      codeHash: await codeHashAt(provider, record.address, rowName),
    };
  }
  return archived;
}

async function deploy(name, args, signer) {
  const deployFactory = factory(name, signer);
  if (!SHOULD_SEND) {
    const tx = await deployFactory.getDeployTransaction(...args);
    return {
      name,
      args: args.map((arg) => (Array.isArray(arg) ? arg.map(String) : String(arg))),
      bytecodeBytes: Math.floor((tx.data.length - 2) / 2),
    };
  }

  const contract = await deployFactory.deploy(...args);
  const deploymentTransaction = contract.deploymentTransaction();
  console.log(`${name}: submitted ${deploymentTransaction.hash}`);
  await contract.waitForDeployment();
  const receipt = await deploymentTransaction.wait();
  const address = await contract.getAddress();
  console.log(`${name}: deployed ${address}`);
  return {
    address,
    transactionHash: deploymentTransaction.hash,
    blockNumber: receipt.blockNumber,
  };
}

async function send(label, txPromise) {
  const tx = await txPromise;
  console.log(`${label}: submitted ${tx.hash}`);
  const receipt = await tx.wait();
  console.log(`${label}: confirmed in block ${receipt.blockNumber}`);
  return { hash: tx.hash, blockNumber: receipt.blockNumber };
}

async function assertOwned(contract, expectedOwner, label) {
  const owner = await contract.owner();
  if (owner.toLowerCase() !== expectedOwner.toLowerCase()) {
    throw new Error(`${label} owner is ${owner}; expected ${expectedOwner}`);
  }
}

/**
 * The info.json rows a run writes, with no I/O; it updates `info` in place and returns it.
 * Archived rows keep the artifact of the row that described their address before the run (Opus
 * review of #131, R1 1), and new rows get the deployed addresses and code hashes. `deployed`
 * maps VinuUsdOracle, ExponentialPremiumPriceOracle, VNSRegistrarController and VNSBulkRenewal
 * to { address, codeHash }.
 */
function applyInfoUpdates(info, { chainId, contracts, previousActive, archived, isOracleStackRedeploy, deployed }) {
  // Archived rows keep the artifact their contract runs, read before any row changes.
  const infoBefore = JSON.parse(JSON.stringify(info));
  const artifactOf = (address, fallback) => archivedArtifact(infoBefore, chainId, address, fallback);
  renameInfoContract(info, chainId, 'DummyOracle', 'LegacyDummyOracle', {
    artifact: artifactOf(contracts.LegacyDummyOracle.address, 'DummyOracle'),
    generation: archived.LegacyDummyOracle.generation,
    codeHash: archived.LegacyDummyOracle.codeHash,
    address: contracts.LegacyDummyOracle.address,
    type: 'oracle',
    description:
      'Legacy static USD price oracle retained for provenance; no longer used by the active VNS registrar controller.',
  });
  if (isOracleStackRedeploy) {
    upsertInfoContract(info, chainId, 'PreviousVinuUsdOracle', {
      artifact: artifactOf(previousActive.VinuUsdOracle.address, 'VinuUsdOracle'),
      generation: archived.PreviousVinuUsdOracle.generation,
      codeHash: archived.PreviousVinuUsdOracle.codeHash,
      address: previousActive.VinuUsdOracle.address,
      type: 'oracle',
      description:
        'Previous VC/USD conversion oracle, kept after a later redeploy of the oracle stack.',
    });
    upsertInfoContract(info, chainId, 'PreviousExponentialPremiumPriceOracle', {
      artifact: artifactOf(previousActive.ExponentialPremiumPriceOracle.address, 'ExponentialPremiumPriceOracle'),
      generation: archived.PreviousExponentialPremiumPriceOracle.generation,
      codeHash: archived.PreviousExponentialPremiumPriceOracle.codeHash,
      address: previousActive.ExponentialPremiumPriceOracle.address,
      type: 'oracle',
      description:
        'Previous VNS price oracle, kept after a later redeploy of the oracle stack.',
    });
    upsertInfoContract(info, chainId, 'PreviousVNSRegistrarController', {
      artifact: artifactOf(previousActive.VNSRegistrarController.address, 'ETHRegistrarController'),
      generation: archived.PreviousVNSRegistrarController.generation,
      codeHash: archived.PreviousVNSRegistrarController.codeHash,
      address: previousActive.VNSRegistrarController.address,
      type: 'controller',
      description:
        'Previous VNS registrar controller, kept after a later redeploy of the oracle stack.',
    });
    upsertInfoContract(info, chainId, 'PreviousVNSBulkRenewal', {
      artifact: artifactOf(previousActive.VNSBulkRenewal.address, 'StaticBulkRenewal'),
      generation: archived.PreviousVNSBulkRenewal.generation,
      codeHash: archived.PreviousVNSBulkRenewal.codeHash,
      address: previousActive.VNSBulkRenewal.address,
      type: 'helper',
      description:
        'Previous VNS bulk renewal helper, kept after a later redeploy of the oracle stack.',
    });
  }
  upsertInfoContract(info, chainId, 'VinuUsdOracle', {
    address: deployed.VinuUsdOracle.address,
    codeHash: deployed.VinuUsdOracle.codeHash,
    type: 'oracle',
    description:
      'Automated VC/USD conversion oracle used by the active VNS price oracle to enforce current VC name costs. Updates use the CoinGecko price, or the price in the VinuSwap V3 pools if CoinGecko gives none.',
  });
  upsertInfoContract(info, chainId, 'LegacyExponentialPremiumPriceOracle', {
    artifact: artifactOf(contracts.LegacyExponentialPremiumPriceOracle.address, 'ExponentialPremiumPriceOracle'),
    generation: archived.LegacyExponentialPremiumPriceOracle.generation,
    codeHash: archived.LegacyExponentialPremiumPriceOracle.codeHash,
    address: contracts.LegacyExponentialPremiumPriceOracle.address,
    type: 'oracle',
    description:
      'Legacy VNS premium price oracle that read the static DummyOracle before the real oracle-stack switch.',
  });
  upsertInfoContract(info, chainId, 'ExponentialPremiumPriceOracle', {
    address: deployed.ExponentialPremiumPriceOracle.address,
    codeHash: deployed.ExponentialPremiumPriceOracle.codeHash,
    type: 'oracle',
    description:
      'Active ENS exponential premium price oracle for VNS testnet registrations. It converts the owner-governed USD rent curve into the enforced VC payment amount using VinuUsdOracle at quote time.',
  });
  upsertInfoContract(info, chainId, 'LegacyVNSRegistrarController', {
    artifact: artifactOf(contracts.LegacyVNSRegistrarController.address, 'ETHRegistrarController'),
    generation: archived.LegacyVNSRegistrarController.generation,
    codeHash: archived.LegacyVNSRegistrarController.codeHash,
    address: contracts.LegacyVNSRegistrarController.address,
    type: 'controller',
    description:
      'Legacy VNS registrar controller retained for provenance after controller permissions were moved to the real oracle stack.',
  });
  upsertInfoContract(info, chainId, 'VNSRegistrarController', {
    artifact: 'ETHRegistrarController',
    address: deployed.VNSRegistrarController.address,
    codeHash: deployed.VNSRegistrarController.codeHash,
    type: 'controller',
    description:
      'Active pause-enabled ENS registrar controller that registers .vinu names, reads the VinuUsdOracle-backed price oracle, and writes VNS reverse records.',
  });
  upsertInfoContract(info, chainId, 'LegacyVNSBulkRenewal', {
    artifact: artifactOf(contracts.LegacyVNSBulkRenewal.address, 'StaticBulkRenewal'),
    generation: archived.LegacyVNSBulkRenewal.generation,
    codeHash: archived.LegacyVNSBulkRenewal.codeHash,
    address: contracts.LegacyVNSBulkRenewal.address,
    type: 'helper',
    description:
      'Legacy bulk renewal helper that targets the pre-switch VNS registrar controller.',
  });
  upsertInfoContract(info, chainId, 'VNSBulkRenewal', {
    artifact: 'StaticBulkRenewal',
    address: deployed.VNSBulkRenewal.address,
    codeHash: deployed.VNSBulkRenewal.codeHash,
    type: 'helper',
    description:
      'Bulk renewal helper for .vinu names, bound to the active VNS registrar controller.',
  });

  return info;
}

/** VinuUsdOracle's constructor arguments; the contract rejects a source label over 32 bytes. */
function vinuUsdOracleArgs(price) {
  return [
    toOracleAnswer(price.usd),
    toOracleSourceTag(price.source),
    ORACLE_MAX_AGE,
    MIN_ORACLE_ANSWER,
    MAX_ORACLE_ANSWER,
    MAX_ORACLE_CHANGE_BPS,
  ];
}

async function main() {
  // ---------- Pre-flight: chain-ID and confirmation gating ----------
  // We do not write secrets or kick off any provider call until the
  // operator-supplied confirmation matches the env-supplied expectation.
  if (!KNOWN_VINUCHAIN_CHAIN_IDS.has(EXPECTED_CHAIN_ID)) {
    throw new Error(
      `VNS_ORACLE_CHAIN_ID=${EXPECTED_CHAIN_ID} is not a known VinuChain network (allowed: ${[
        ...KNOWN_VINUCHAIN_CHAIN_IDS,
      ].join(', ')})`,
    );
  }
  if (SHOULD_SEND) {
    if (CONFIRM_CHAIN_ID === null) {
      throw new Error(
        `--send requires --confirm-chain-id=<n> to match VNS_ORACLE_CHAIN_ID (${EXPECTED_CHAIN_ID})`,
      );
    }
    if (CONFIRM_CHAIN_ID !== EXPECTED_CHAIN_ID) {
      throw new Error(
        `--confirm-chain-id=${CONFIRM_CHAIN_ID} does not match VNS_ORACLE_CHAIN_ID=${EXPECTED_CHAIN_ID}`,
      );
    }
  }

  const deployment = readJson(DEPLOYMENT_PATH);
  const info = readJson(INFO_PATH);
  const provider = new JsonRpcProvider(RPC_URL);
  // Before the first RPC call, so that a malformed key stops the run at once.
  const wallet = PRIVATE_KEY ? walletFromKey('The deployer key', PRIVATE_KEY, provider) : null;
  const targetChainId = await assertChain(provider, EXPECTED_CHAIN_ID, 'target oracle');
  const price = await resolveVnsOraclePrice();
  const answer = toOracleAnswer(price.usd);
  const mode = SHOULD_SEND ? 'send' : 'dry-run';
  const isOracleStackRedeploy = Boolean(deployment.contracts.VinuUsdOracle);
  const previousActive = {
    VinuUsdOracle: deployment.contracts.VinuUsdOracle,
    ExponentialPremiumPriceOracle: deployment.contracts.ExponentialPremiumPriceOracle,
    VNSRegistrarController: deployment.contracts.VNSRegistrarController,
    VNSBulkRenewal: deployment.contracts.VNSBulkRenewal,
  };
  const archived = await archivedGenerations(
    provider,
    deployment,
    info,
    previousActive,
    isOracleStackRedeploy,
    targetChainId,
  );

  if (
    deployment.contracts.VinuUsdOracle &&
    deployment.contracts.LegacyVNSRegistrarController &&
    !process.argv.includes('--force')
  ) {
    throw new Error(
      'deployment-testnet.json already records a switched VNS oracle stack; pass --force to redeploy',
    );
  }

  // Destructive-write guard: if a prior non-zero deployment is already on
  // disk, refuse to overwrite without --overwrite OR an interactive Y/N. CI
  // (no TTY) MUST pass --overwrite explicitly. The companion backup happens
  // just before writeJson so the prior file is preserved even after a
  // confirmed overwrite.
  if (
    SHOULD_SEND &&
    isOracleStackRedeploy &&
    !OVERWRITE_FLAG &&
    !NON_INTERACTIVE
  ) {
    const prior = previousActive;
    const summary = {
      VinuUsdOracle: prior.VinuUsdOracle?.address || null,
      ExponentialPremiumPriceOracle:
        prior.ExponentialPremiumPriceOracle?.address || null,
      VNSRegistrarController: prior.VNSRegistrarController?.address || null,
      VNSBulkRenewal: prior.VNSBulkRenewal?.address || null,
    };
    logger.warn('about to overwrite deployment-testnet.json', {
      priorAddresses: summary,
      chainId: EXPECTED_CHAIN_ID,
    });
    const answer = await promptUser(
      'Overwrite deployment-testnet.json with new deploy records? Type "yes" to proceed: ',
    );
    if (!answer || answer.trim().toLowerCase() !== 'yes') {
      throw new Error(
        'overwrite not confirmed; pass --overwrite to skip prompt, or run without --send for a dry-run',
      );
    }
  }
  if (SHOULD_SEND && isOracleStackRedeploy && NON_INTERACTIVE && !OVERWRITE_FLAG) {
    throw new Error(
      'non-interactive mode requires --overwrite to overwrite an existing deployment record',
    );
  }

  if (!PRIVATE_KEY && SHOULD_SEND) {
    throw new Error('Set VNS_DEPLOYER_PRIVATE_KEY, VNS_ORACLE_PRIVATE_KEY, or PRIVATE_TEST');
  }

  const baseRegistrar = deployment.contracts.VNSBaseRegistrar.address;
  // A dry run without a key plans for the owner on chain. A VoidSigner can read but not sign.
  const signer = wallet
    || new VoidSigner(await new Contract(baseRegistrar, ABIS.BaseRegistrar, provider).owner(), provider);
  const deployer = await signer.getAddress();
  const balance = PRIVATE_KEY ? await provider.getBalance(deployer) : 0n;

  const oldController = deployment.contracts.VNSRegistrarController.address;
  const nameWrapper = deployment.contracts.NameWrapper.address;
  const reverseRegistrar = deployment.contracts.ReverseRegistrar.address;
  const defaultReverseRegistrar = deployment.contracts.DefaultReverseRegistrar.address;
  const registry = deployment.contracts.VNSRegistry.address;

  const base = new Contract(baseRegistrar, ABIS.BaseRegistrar, signer);
  const wrapper = new Contract(nameWrapper, ABIS.Controllable, signer);
  const reverse = new Contract(reverseRegistrar, ABIS.Controllable, signer);
  const defaultReverse = new Contract(defaultReverseRegistrar, ABIS.Controllable, signer);

  await Promise.all([
    assertOwned(base, deployer, 'VNS base registrar'),
    assertOwned(wrapper, deployer, 'NameWrapper'),
    assertOwned(reverse, deployer, 'ReverseRegistrar'),
    assertOwned(defaultReverse, deployer, 'DefaultReverseRegistrar'),
  ]);

  console.log(
    JSON.stringify(
      {
        mode,
        deployer,
        deployerBalance: PRIVATE_KEY ? `${formatEther(balance)} VC` : null,
        targetChainId,
        vcUsd: price.usd,
        source: price.source,
        oracleAnswer: answer.toString(),
        revokeOldController: !SHOULD_KEEP_OLD_CONTROLLER,
      },
      null,
      2,
    ),
  );

  // PublicResolver takes its trusted registrar controller in the constructor and has no
  // setter. This run deploys a new controller but not a new resolver, so registrations that
  // pass resolver data through the new controller revert in the resolver until one trusting
  // it is deployed (issue #132; the active one trusts only the legacy controller).
  logger.warn('PublicResolver keeps its constructor-bound trusted controller; deploy a resolver that trusts the new controller, or register without resolver data (issue #132)', {
    publicResolver: deployment.contracts.PublicResolver && deployment.contracts.PublicResolver.address,
  });

  const oracleDeployment = await deploy('VinuUsdOracle', vinuUsdOracleArgs(price), signer);
  if (!SHOULD_SEND) {
    const priceOraclePlan = await deploy(
      'ExponentialPremiumPriceOracle',
      [DRY_RUN_ADDRESS, RENT_PRICES, START_PREMIUM, PREMIUM_DAYS],
      signer,
    );
    const controllerPlan = await deploy(
      'ETHRegistrarController',
      [
        baseRegistrar,
        DRY_RUN_ADDRESS,
        MIN_COMMITMENT_AGE,
        MAX_COMMITMENT_AGE,
        reverseRegistrar,
        defaultReverseRegistrar,
        registry,
      ],
      signer,
    );
    const bulkPlan = await deploy(
      'StaticBulkRenewal',
      [DRY_RUN_ADDRESS],
      signer,
    );
    console.log(JSON.stringify({ oracleDeployment, priceOraclePlan, controllerPlan, bulkPlan }, null, 2));
    return;
  }

  const priceOracleDeployment = await deploy(
    'ExponentialPremiumPriceOracle',
    [
      oracleDeployment.address,
      RENT_PRICES,
      START_PREMIUM,
      PREMIUM_DAYS,
    ],
    signer,
  );
  const controllerDeployment = await deploy(
    'ETHRegistrarController',
    [
      baseRegistrar,
      priceOracleDeployment.address,
      MIN_COMMITMENT_AGE,
      MAX_COMMITMENT_AGE,
      reverseRegistrar,
      defaultReverseRegistrar,
      registry,
    ],
    signer,
  );
  const bulkDeployment = await deploy(
    'StaticBulkRenewal',
    [controllerDeployment.address],
    signer,
  );

  const permissionTransactions = {};
  const newController = controllerDeployment.address;

  if (!(await base.controllers(newController))) {
    permissionTransactions['baseRegistrar.addController(newController)'] = await send(
      'baseRegistrar.addController(newController)',
      base.addController(newController),
    );
  }
  if (!(await wrapper.controllers(newController))) {
    permissionTransactions['nameWrapper.setController(newController)'] = await send(
      'nameWrapper.setController(newController)',
      wrapper.setController(newController, true),
    );
  }
  if (!(await reverse.controllers(newController))) {
    permissionTransactions['reverseRegistrar.setController(newController)'] = await send(
      'reverseRegistrar.setController(newController)',
      reverse.setController(newController, true),
    );
  }
  if (!(await defaultReverse.controllers(newController))) {
    permissionTransactions['defaultReverseRegistrar.setController(newController)'] = await send(
      'defaultReverseRegistrar.setController(newController)',
      defaultReverse.setController(newController, true),
    );
  }

  if (!SHOULD_KEEP_OLD_CONTROLLER) {
    if (await base.controllers(oldController)) {
      permissionTransactions['baseRegistrar.removeController(oldController)'] = await send(
        'baseRegistrar.removeController(oldController)',
        base.removeController(oldController),
      );
    }
    if (await wrapper.controllers(oldController)) {
      permissionTransactions['nameWrapper.removeController(oldController)'] = await send(
        'nameWrapper.removeController(oldController)',
        wrapper.setController(oldController, false),
      );
    }
    if (await reverse.controllers(oldController)) {
      permissionTransactions['reverseRegistrar.removeController(oldController)'] = await send(
        'reverseRegistrar.removeController(oldController)',
        reverse.setController(oldController, false),
      );
    }
    if (await defaultReverse.controllers(oldController)) {
      permissionTransactions['defaultReverseRegistrar.removeController(oldController)'] = await send(
        'defaultReverseRegistrar.removeController(oldController)',
        defaultReverse.setController(oldController, false),
      );
    }
  }

  const [oracleRead, priceOracleRead, controllerRead, renewalQuote] = await Promise.all([
    (async () => {
      const oracle = new Contract(oracleDeployment.address, ABIS.VinuUsdOracle, provider);
      return {
        latestAnswer: (await oracle.latestAnswer()).toString(),
        latestStoredAnswer: (await oracle.latestStoredAnswer()).toString(),
        maxAge: (await oracle.maxAge()).toString(),
        minAnswer: (await oracle.minAnswer()).toString(),
        maxAnswer: (await oracle.maxAnswer()).toString(),
        maxChangeBps: (await oracle.maxChangeBps()).toString(),
        owner: await oracle.owner(),
        source: await oracle.source(),
        updatedAt: (await oracle.updatedAt()).toString(),
      };
    })(),
    (async () => {
      const oracle = new Contract(priceOracleDeployment.address, ABIS.PriceOracle, provider);
      return {
        usdOracle: await oracle.usdOracle(),
        owner: await oracle.owner(),
        price1Letter: (await oracle.price1Letter()).toString(),
        price2Letter: (await oracle.price2Letter()).toString(),
        price3Letter: (await oracle.price3Letter()).toString(),
        price4Letter: (await oracle.price4Letter()).toString(),
        price5Letter: (await oracle.price5Letter()).toString(),
      };
    })(),
    (async () => {
      const controller = new Contract(controllerDeployment.address, ABIS.Controller, provider);
      return {
        prices: await controller.prices(),
        minCommitmentAge: (await controller.minCommitmentAge()).toString(),
        maxCommitmentAge: (await controller.maxCommitmentAge()).toString(),
        nameAvailable: await controller.available('name'),
      };
    })(),
    (async () => {
      const controller = new Contract(controllerDeployment.address, ABIS.Controller, provider);
      const priceQuote = await controller.rentPrice('name', ONE_YEAR);
      return {
        label: 'name',
        duration: ONE_YEAR.toString(),
        base: priceQuote.base.toString(),
        premium: priceQuote.premium.toString(),
      };
    })(),
  ]);

  if (oracleRead.latestAnswer !== answer.toString()) {
    throw new Error('VinuUsdOracle answer verification failed');
  }
  if (priceOracleRead.usdOracle.toLowerCase() !== oracleDeployment.address.toLowerCase()) {
    throw new Error('Price oracle is not wired to VinuUsdOracle');
  }
  if (priceOracleRead.owner.toLowerCase() !== deployer.toLowerCase()) {
    throw new Error('Price oracle owner verification failed');
  }
  if (controllerRead.prices.toLowerCase() !== priceOracleDeployment.address.toLowerCase()) {
    throw new Error('Registrar controller is not wired to new price oracle');
  }

  const contracts = deployment.contracts;
  archiveContract(contracts, 'DummyOracle', 'LegacyDummyOracle');
  archiveContract(contracts, 'ExponentialPremiumPriceOracle', 'LegacyExponentialPremiumPriceOracle');
  archiveContract(contracts, 'ETHRegistrarController', 'LegacyETHRegistrarController');
  archiveContract(contracts, 'VNSRegistrarController', 'LegacyVNSRegistrarController');
  archiveContract(contracts, 'StaticBulkRenewal', 'LegacyStaticBulkRenewal');
  archiveContract(contracts, 'VNSBulkRenewal', 'LegacyVNSBulkRenewal');
  if (isOracleStackRedeploy) {
    retirePreviousContracts(contracts, info, targetChainId);
    archivePreviousActiveContract(
      contracts,
      'PreviousVinuUsdOracle',
      previousActive.VinuUsdOracle,
    );
    archivePreviousActiveContract(
      contracts,
      'PreviousExponentialPremiumPriceOracle',
      previousActive.ExponentialPremiumPriceOracle,
    );
    archivePreviousActiveContract(
      contracts,
      'PreviousVNSRegistrarController',
      previousActive.VNSRegistrarController,
    );
    archivePreviousActiveContract(
      contracts,
      'PreviousVNSBulkRenewal',
      previousActive.VNSBulkRenewal,
    );
  }

  contracts.VinuUsdOracle = contractRecord(
    oracleDeployment.address,
    oracleDeployment.transactionHash,
    oracleDeployment.blockNumber,
  );
  contracts.ExponentialPremiumPriceOracle = contractRecord(
    priceOracleDeployment.address,
    priceOracleDeployment.transactionHash,
    priceOracleDeployment.blockNumber,
  );
  contracts.ETHRegistrarController = contractRecord(
    controllerDeployment.address,
    controllerDeployment.transactionHash,
    controllerDeployment.blockNumber,
  );
  contracts.VNSRegistrarController = contractRecord(
    controllerDeployment.address,
    controllerDeployment.transactionHash,
    controllerDeployment.blockNumber,
  );
  contracts.StaticBulkRenewal = contractRecord(
    bulkDeployment.address,
    bulkDeployment.transactionHash,
    bulkDeployment.blockNumber,
  );
  contracts.VNSBulkRenewal = contractRecord(
    bulkDeployment.address,
    bulkDeployment.transactionHash,
    bulkDeployment.blockNumber,
  );

  const transactions = deployment.transactions || {};
  archiveTransactions(transactions, deployment.oracleStack?.switchedAt);
  transactions['vnsOracleStack.deploy.VinuUsdOracle'] = {
    hash: oracleDeployment.transactionHash,
    blockNumber: oracleDeployment.blockNumber,
  };
  transactions['vnsOracleStack.deploy.ExponentialPremiumPriceOracle'] = {
    hash: priceOracleDeployment.transactionHash,
    blockNumber: priceOracleDeployment.blockNumber,
  };
  transactions['vnsOracleStack.deploy.ETHRegistrarController'] = {
    hash: controllerDeployment.transactionHash,
    blockNumber: controllerDeployment.blockNumber,
  };
  transactions['vnsOracleStack.deploy.StaticBulkRenewal'] = {
    hash: bulkDeployment.transactionHash,
    blockNumber: bulkDeployment.blockNumber,
  };
  Object.assign(transactions, permissionTransactions);
  deployment.transactions = transactions;

  deployment.oracleStack = {
    switchedAt: new Date().toISOString(),
    source: price.source,
    vcUsd: price.usd,
    oracleAnswer: answer.toString(),
    oracleDecimals: 8,
    oracleMaxAgeSeconds: ORACLE_MAX_AGE.toString(),
    minOracleAnswer: MIN_ORACLE_ANSWER.toString(),
    maxOracleAnswer: MAX_ORACLE_ANSWER.toString(),
    maxOracleChangeBps: MAX_ORACLE_CHANGE_BPS.toString(),
    rentPrices: RENT_PRICES.map(String),
    startPremium: START_PREMIUM.toString(),
    premiumDays: PREMIUM_DAYS.toString(),
    minCommitmentAge: MIN_COMMITMENT_AGE.toString(),
    maxCommitmentAge: MAX_COMMITMENT_AGE.toString(),
    oldUsdOracle: isOracleStackRedeploy
      ? previousActive.VinuUsdOracle.address
      : contracts.LegacyDummyOracle.address,
    newUsdOracle: oracleDeployment.address,
    oldPriceOracle: isOracleStackRedeploy
      ? previousActive.ExponentialPremiumPriceOracle.address
      : contracts.LegacyExponentialPremiumPriceOracle.address,
    newPriceOracle: priceOracleDeployment.address,
    oldController,
    newController,
    oldControllerRevoked: !SHOULD_KEEP_OLD_CONTROLLER,
    verification: {
      oracle: oracleRead,
      priceOracle: priceOracleRead,
      controller: controllerRead,
      renewalQuote,
    },
  };

  if (deployment.smoke) {
    deployment.smoke.controller = controllerDeployment.address;
    deployment.smoke.priceWei = renewalQuote.base;
  }

  const deployed = {
    VinuUsdOracle: {
      address: oracleDeployment.address,
      codeHash: await deployedCodeHash(provider, oracleDeployment.address, 'VinuUsdOracle'),
    },
    ExponentialPremiumPriceOracle: {
      address: priceOracleDeployment.address,
      codeHash: await deployedCodeHash(provider, priceOracleDeployment.address, 'ExponentialPremiumPriceOracle'),
    },
    VNSRegistrarController: {
      address: controllerDeployment.address,
      codeHash: await deployedCodeHash(provider, controllerDeployment.address, 'VNSRegistrarController'),
    },
    VNSBulkRenewal: {
      address: bulkDeployment.address,
      codeHash: await deployedCodeHash(provider, bulkDeployment.address, 'VNSBulkRenewal'),
    },
  };
  applyInfoUpdates(info, {
    chainId: targetChainId, contracts, previousActive, archived, isOracleStackRedeploy, deployed,
  });

  // Snapshot the prior files to timestamped siblings before overwriting so a
  // misordered redeploy can be reverted from on-disk evidence. Mirrors the
  // ops box's opera binary-swap backup pattern (see CLAUDE.md ops rules).
  const deploymentBackup = backupDeploymentFile(DEPLOYMENT_PATH);
  const infoBackup = backupDeploymentFile(INFO_PATH);
  if (deploymentBackup) {
    logger.info('deployment snapshot saved', { backup: deploymentBackup });
  }
  if (infoBackup) {
    logger.info('info snapshot saved', { backup: infoBackup });
  }

  writeJson(DEPLOYMENT_PATH, deployment);
  writeJson(INFO_PATH, info);

  console.log(
    JSON.stringify(
      {
        deployed: {
          VinuUsdOracle: oracleDeployment.address,
          ExponentialPremiumPriceOracle: priceOracleDeployment.address,
          VNSRegistrarController: controllerDeployment.address,
          VNSBulkRenewal: bulkDeployment.address,
        },
        permissionTransactions,
        verification: deployment.oracleStack.verification,
      },
      null,
      2,
    ),
  );
}

if (require.main === module) {
  main().catch((error) => {
    console.error(error instanceof Error ? hideRpcUrl(error.message, RPC_URL) : error);
    exitWhenPrinted(1);
  });
}

module.exports = {
  applyInfoUpdates,
  archivedArtifact,
  archivedGeneration,
  archivedGenerations,
  mergeInfoContract,
  upsertInfoContract,
  renameInfoContract,
  retirePreviousContracts,
  archiveTransactions,
  vinuUsdOracleArgs,
};
