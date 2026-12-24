#!/usr/bin/env node
/**
 * deploy-vns-controller-with-pause.js
 *
 * F3: deploys the new ETHRegistrarController with on-chain pause()/unpause()
 * methods, then swaps the controller set on BaseRegistrar, NameWrapper,
 * ReverseRegistrar, and DefaultReverseRegistrar (add new, remove old). The new
 * controller is owned by the namespace admin EOA. BaseRegistrar takes
 * addController/removeController; the other three are Controllable and take
 * setController(address, bool).
 *
 * After the swap it writes the registry, as deploy-vns-oracle-stack.js does
 * (issue #110): deployment-testnet.json gets the new controller under
 * ETHRegistrarController and its VNSRegistrarController alias, the old record
 * archived under PreviousETHRegistrarController_<YYYY_MM_DD of its deployment>,
 * and the swap's transactions in controllerSwaps; info.json gets the new
 * VNSRegistrarController row and the old one renamed to
 * RetiredVNSRegistrarController with its generation and code hash. Everything
 * those writes need is read and checked before the first transaction, so a
 * conflict stops the run while the chain is untouched.
 *
 * Mirrors the controller-swap pattern in deploy-vns-oracle-stack.js but
 * limited to the controller surface only. Reads constructor args from
 * deployment-testnet.json.
 *
 * Required env:
 *   VNS_NAMESPACE_ADMIN_KEY  - signer (current owner of all the surfaces)
 *   VNS_ORACLE_RPC_URL       - default https://testnet-rpc.vinuchain.org
 *   VNS_ORACLE_CHAIN_ID      - default 206
 *
 * Defaults to dry-run. Pass --send to broadcast. Pass --confirm-chain-id=206
 * as a tripwire against running against the wrong network.
 */

const fs = require('node:fs');
const path = require('node:path');
const {
  Contract,
  ContractFactory,
  JsonRpcProvider,
  Wallet,
} = require('ethers');
const {
  archivedGeneration,
  codeHashAt,
  deployedCodeHash,
  renameInfoContract,
  upsertInfoContract,
} = require('./deploy-vns-oracle-stack');

const ARTIFACT_PATH = path.join(
  __dirname,
  '..',
  'contracts',
  'vns',
  'source',
  'artifacts',
  'contracts',
  'ethregistrar',
  'ETHRegistrarController.sol',
  'ETHRegistrarController.json',
);
const DEPLOYMENT_PATH = path.join(
  __dirname,
  '..',
  'contracts',
  'vns',
  'deployment-testnet.json',
);
const INFO_PATH = path.join(__dirname, '..', 'contracts', 'vns', 'info.json');

const ACTIVE_ROW = 'VNSRegistrarController';
const RETIRED_ROW = 'RetiredVNSRegistrarController';
const NEW_ARTIFACT = 'ETHRegistrarController';

const OWNABLE_ABI = ['function owner() view returns (address)'];
const ADD_REMOVE_ABI = [
  'function addController(address controller)',
  'function removeController(address controller)',
];
const SET_CONTROLLER_ABI = ['function setController(address controller, bool enabled)'];

/**
 * The calls that add `controller` to, or remove it from, one surface: BaseRegistrar
 * has addController/removeController, the Controllable surfaces setController.
 */
function controllerCall(surface, controller, enable) {
  if (surface.api === 'addRemove') {
    return { abi: ADD_REMOVE_ABI, method: enable ? 'addController' : 'removeController', args: [controller] };
  }
  if (surface.api === 'setController') {
    return { abi: SET_CONTROLLER_ABI, method: 'setController', args: [controller, enable] };
  }
  throw new Error(`${surface.name}: unknown controller API ${surface.api}`);
}

function swapSurfaces(deployment) {
  const c = deployment.contracts;
  return [
    { name: 'BaseRegistrar', address: c.BaseRegistrarImplementation.address, api: 'addRemove' },
    { name: 'NameWrapper', address: c.NameWrapper.address, api: 'setController' },
    { name: 'ReverseRegistrar', address: c.ReverseRegistrar.address, api: 'setController' },
    { name: 'DefaultReverseRegistrar', address: c.DefaultReverseRegistrar.address, api: 'setController' },
  ];
}

/** Transaction-record key for one call, named as in roleOwners.f3PauseControllerSwap. */
function swapTxKey(surface, enable) {
  if (surface.api === 'addRemove') return `${enable ? 'addController' : 'removeController'}_${surface.name}`;
  return `setController_${surface.name}_${enable ? 'NEW' : 'OLD'}`;
}

const sameAddress = (a, b) => Boolean(a && b && a.toLowerCase() === b.toLowerCase());

/** UTC date of a unix timestamp as YYYY_MM_DD, for the archived deployment key. */
function dateKey(timestamp) {
  return new Date(timestamp * 1000).toISOString().slice(0, 10).replace(/-/g, '_');
}

/**
 * Checks, before anything is sent, that the registry writes after the swap will land:
 * the active row is the controller being retired, and neither archive name holds
 * another contract. Returns the archive key and the old controller's facts.
 */
function planRegistryWrites({ deployment, info, chainId, oldController, oldDeployedAt, oldGeneration, oldCodeHash }) {
  const archiveKey = `PreviousETHRegistrarController_${dateKey(oldDeployedAt)}`;
  const archived = deployment.contracts[archiveKey];
  if (archived && !sameAddress(archived.address, oldController.address)) {
    throw new Error(`deployment-testnet.json already has ${archiveKey} at ${archived.address}; it would be overwritten by ${oldController.address}`);
  }
  const active = info.contracts.find((row) => row.chainId === chainId && row.name === ACTIVE_ROW);
  if (!active || !sameAddress(active.address, oldController.address)) {
    throw new Error(`info.json ${ACTIVE_ROW} on chain ${chainId} is ${active ? active.address : 'missing'}, not the controller being retired (${oldController.address})`);
  }
  const retired = info.contracts.find((row) => row.chainId === chainId && row.name === RETIRED_ROW);
  if (retired) {
    throw new Error(`info.json already has ${RETIRED_ROW} on chain ${chainId} (${retired.address}); rename that row before retiring ${oldController.address}`);
  }
  return { archiveKey, oldController, oldGeneration, oldCodeHash };
}

/**
 * Writes the swap into the two registry files (in memory; the caller saves them).
 * `plan` comes from planRegistryWrites; `swap` holds what the run did on chain.
 */
function recordControllerSwap({ deployment, info, chainId, plan, swap }) {
  const { archiveKey, oldController, oldGeneration, oldCodeHash } = plan;
  const day = swap.swappedAt.slice(0, 10);
  const record = {
    address: swap.newController.address,
    transactionHash: swap.newController.transactionHash,
    blockNumber: swap.newController.blockNumber,
  };
  deployment.contracts[archiveKey] = {
    ...oldController,
    note: `Retired ${day} by deploy-vns-controller-with-pause.js; replaced by ${record.address}.`,
  };
  deployment.contracts.ETHRegistrarController = {
    ...record,
    note: `Pause-enabled controller. Swapped in ${day} by deploy-vns-controller-with-pause.js.`,
  };
  deployment.contracts[ACTIVE_ROW] = {
    ...record,
    note: `Alias of ETHRegistrarController since ${day}. The controller it replaced is ${archiveKey}.`,
  };
  deployment.controllerSwaps = [
    ...(deployment.controllerSwaps || []),
    {
      swappedAt: swap.swappedAt,
      newController: record.address,
      oldController: oldController.address,
      deployedBy: swap.deployedBy,
      txs: swap.txs,
    },
  ];

  // The address keeps the row's curated artifact: without it mergeInfoContract treats the
  // patch as a new contract and drops the facts of the old one.
  renameInfoContract(info, chainId, ACTIVE_ROW, RETIRED_ROW, {
    address: oldController.address,
    generation: oldGeneration,
    codeHash: oldCodeHash,
    description: `VNS registrar controller retired ${day} by the pause-controller swap and removed from the base registrar, name wrapper and reverse registrars; kept for provenance.`,
  });
  upsertInfoContract(info, chainId, ACTIVE_ROW, {
    artifact: NEW_ARTIFACT,
    address: record.address,
    type: 'controller',
    description: `Active pause-enabled ENS registrar controller (swapped in ${day}) that registers .vinu names, reads the VinuUsdOracle-backed price oracle, and writes VNS reverse records.`,
    codeHash: swap.newCodeHash,
  });
}

function writeJson(filePath, value) {
  fs.writeFileSync(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

function log(level, msg, extra) {
  process.stdout.write(
    JSON.stringify({
      ts: new Date().toISOString(),
      level,
      msg,
      ...(extra || {}),
    }) + '\n',
  );
}

async function main() {
  const RPC_URL =
    process.env.VNS_ORACLE_RPC_URL ||
    process.env.VINUCHAIN_RPC_URL ||
    'https://testnet-rpc.vinuchain.org';
  const EXPECTED_CHAIN_ID = Number(process.env.VNS_ORACLE_CHAIN_ID || 206);
  const PRIVATE_KEY = process.env.VNS_NAMESPACE_ADMIN_KEY;
  const SHOULD_SEND = process.argv.includes('--send');
  const CONFIRM_CHAIN_ARG = process.argv.find((a) =>
    a.startsWith('--confirm-chain-id='),
  );
  const CONFIRMED_CHAIN_ID = CONFIRM_CHAIN_ARG
    ? Number(CONFIRM_CHAIN_ARG.slice('--confirm-chain-id='.length))
    : null;

  if (!PRIVATE_KEY) {
    throw new Error('Set VNS_NAMESPACE_ADMIN_KEY (namespace admin EOA)');
  }
  if (SHOULD_SEND && CONFIRMED_CHAIN_ID !== EXPECTED_CHAIN_ID) {
    throw new Error(
      `--confirm-chain-id=${EXPECTED_CHAIN_ID} required with --send (got ${CONFIRMED_CHAIN_ID})`,
    );
  }

  const artifact = JSON.parse(fs.readFileSync(ARTIFACT_PATH, 'utf8'));
  const deployment = JSON.parse(fs.readFileSync(DEPLOYMENT_PATH, 'utf8'));
  const info = JSON.parse(fs.readFileSync(INFO_PATH, 'utf8'));
  if (deployment.chainId !== EXPECTED_CHAIN_ID) {
    throw new Error(
      `deployment chainId ${deployment.chainId} != expected ${EXPECTED_CHAIN_ID}`,
    );
  }

  const provider = new JsonRpcProvider(RPC_URL);
  const network = await provider.getNetwork();
  if (Number(network.chainId) !== EXPECTED_CHAIN_ID) {
    throw new Error(
      `RPC chainId ${network.chainId} != expected ${EXPECTED_CHAIN_ID}`,
    );
  }
  const chainId = EXPECTED_CHAIN_ID;

  const signer = new Wallet(PRIVATE_KEY, provider);
  const signerAddress = await signer.getAddress();
  log('info', 'context', {
    signer: signerAddress,
    chainId,
    mode: SHOULD_SEND ? 'broadcast' : 'dry-run',
  });

  const baseRegistrar = deployment.contracts.BaseRegistrarImplementation.address;
  const ens = deployment.contracts.ENSRegistry.address;
  const reverseRegistrar = deployment.contracts.ReverseRegistrar.address;
  const defaultReverseRegistrar =
    deployment.contracts.DefaultReverseRegistrar.address;
  const oldController = deployment.contracts.ETHRegistrarController;
  const priceOracle = deployment.contracts.ExponentialPremiumPriceOracle.address;
  const minCommitmentAge = BigInt(
    deployment.oracleStack.minCommitmentAge || '60',
  );
  const maxCommitmentAge = BigInt(
    deployment.oracleStack.maxCommitmentAge || '86400',
  );

  log('info', 'constructor args', {
    baseRegistrar,
    priceOracle,
    minCommitmentAge: minCommitmentAge.toString(),
    maxCommitmentAge: maxCommitmentAge.toString(),
    reverseRegistrar,
    defaultReverseRegistrar,
    ens,
  });

  const surfaces = swapSurfaces(deployment);

  // Verify admin EOA owns the surfaces we need to mutate.
  for (const surface of surfaces) {
    const owner = await new Contract(surface.address, OWNABLE_ABI, provider).owner();
    if (owner.toLowerCase() !== signerAddress.toLowerCase()) {
      throw new Error(
        `${surface.name} owner ${owner} != signer ${signerAddress}; cannot change its controllers`,
      );
    }
    log('info', `${surface.name} ownership verified`, { owner });
  }

  // Everything the registry writes need, read before any transaction.
  const oldReceipt = oldController.blockNumber == null
    ? await provider.getTransactionReceipt(oldController.transactionHash)
    : null;
  const oldBlock = await provider.getBlock(
    oldController.blockNumber == null ? oldReceipt && oldReceipt.blockNumber : oldController.blockNumber,
  );
  if (!oldBlock) throw new Error(`cannot find the block that deployed ${oldController.address}`);
  const plan = planRegistryWrites({
    deployment,
    info,
    chainId,
    oldController,
    oldDeployedAt: oldBlock.timestamp,
    oldGeneration: await archivedGeneration(provider, oldController, info, ACTIVE_ROW, chainId),
    oldCodeHash: await codeHashAt(provider, oldController.address, ACTIVE_ROW),
  });
  log('info', 'registry writes planned', {
    archiveKey: plan.archiveKey,
    retiredRow: RETIRED_ROW,
    oldGeneration: plan.oldGeneration,
  });
  // StaticBulkRenewal takes its controller in the constructor and has no setter: after
  // the swap, renewAll() on the current one calls a controller that is no longer authorised.
  log('warn', 'VNSBulkRenewal is bound to the old controller; redeploy StaticBulkRenewal against the new one after the swap', {
    bulkRenewal: deployment.contracts.VNSBulkRenewal && deployment.contracts.VNSBulkRenewal.address,
  });

  if (!SHOULD_SEND) {
    log('info', 'dry-run complete; pass --send to broadcast');
    return;
  }

  // Step 1: deploy the new controller.
  const factory = new ContractFactory(artifact.abi, artifact.bytecode, signer);
  const newController = await factory.deploy(
    baseRegistrar,
    priceOracle,
    minCommitmentAge,
    maxCommitmentAge,
    reverseRegistrar,
    defaultReverseRegistrar,
    ens,
  );
  await newController.waitForDeployment();
  const newControllerAddress = await newController.getAddress();
  const deployTx = newController.deploymentTransaction();
  const deployRcpt = await deployTx.wait();
  log('info', 'new controller deployed', {
    address: newControllerAddress,
    txHash: deployTx.hash,
    block: deployRcpt.blockNumber,
  });
  const txs = { deployNewController: { hash: deployTx.hash, block: deployRcpt.blockNumber } };

  // Step 2: add the new controller on each surface, then step 3: remove the old one.
  for (const enable of [true, false]) {
    const controller = enable ? newControllerAddress : oldController.address;
    for (const surface of surfaces) {
      const call = controllerCall(surface, controller, enable);
      const tx = await new Contract(surface.address, call.abi, signer)[call.method](...call.args);
      const rcpt = await tx.wait();
      const key = swapTxKey(surface, enable);
      txs[key] = { hash: tx.hash, block: rcpt.blockNumber };
      log('info', key, txs[key]);
    }
  }

  // Step 4: record the swap in the registry.
  recordControllerSwap({
    deployment,
    info,
    chainId,
    plan,
    swap: {
      swappedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
      deployedBy: signerAddress,
      newController: {
        address: newControllerAddress,
        transactionHash: deployTx.hash,
        blockNumber: deployRcpt.blockNumber,
      },
      newCodeHash: await deployedCodeHash(provider, newControllerAddress, ACTIVE_ROW),
      txs,
    },
  });
  writeJson(DEPLOYMENT_PATH, deployment);
  writeJson(INFO_PATH, info);

  log('info', 'F3 swap complete; deployment-testnet.json and info.json updated', {
    newController: newControllerAddress,
    oldController: oldController.address,
    archiveKey: plan.archiveKey,
    txs,
  });
}

if (require.main === module) {
  main().catch((err) => {
    log('error', err.message, { stack: err.stack });
    process.exit(1);
  });
}

module.exports = {
  ACTIVE_ROW,
  RETIRED_ROW,
  controllerCall,
  swapSurfaces,
  swapTxKey,
  dateKey,
  planRegistryWrites,
  recordControllerSwap,
};
