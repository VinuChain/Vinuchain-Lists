#!/usr/bin/env node
/**
 * lock-vinu-root.js
 *
 * While the `.vinu` label is not locked, any Root controller, including one the
 * Root owner adds with setController, can call setSubnodeOwner on it and
 * silently reassign the entire TLD to an attacker-controlled BaseRegistrar.
 * `Root.lock(labelhashVinu)` is irreversible and removes that capability while
 * keeping the existing registrar/controller wiring intact.
 *
 * A dry run reads Root.owner() and Root.locked(). If the label is still
 * unlocked and the signer owns Root, it also estimates gas.
 *
 * To broadcast, pass --send and set LOCK_VINU_CONFIRM=YES. This script
 * reads the Root owner's key from VNS_ORACLE_PRIVATE_KEY. The testnet record
 * lists the namespace admin as Root owner and a separate oracle updater.
 *
 * Optional settings
 *   VNS_ORACLE_RPC_URL   - falls back to VINUCHAIN_RPC_URL, then https://testnet-rpc.vinuchain.org
 *   VNS_ORACLE_CHAIN_ID  - defaults to 206 (testnet)
 */

const fs = require('node:fs');
const { Contract, JsonRpcProvider } = require('ethers');
const { rpcOrigin } = require('./utils/rpc-origin');
const {
  RPC_URL, EXPECTED_CHAIN_ID, DEPLOYMENT_PATH, readDeployment, checkRpcChain, log,
} = require('./utils/vns-ownership');
const { walletFromKey } = require('./utils/wallet-from-key');
const { exitWhenPrinted } = require('./utils/exit');

const PRIVATE_KEY = process.env.VNS_ORACLE_PRIVATE_KEY;
const SHOULD_SEND = process.argv.includes('--send');
const CONFIRM = process.env.LOCK_VINU_CONFIRM === 'YES';

const ROOT_ABI = [
  'function lock(bytes32 label) external',
  'function locked(bytes32 label) view returns (bool)',
  'function owner() view returns (address)',
];

async function main() {
  if (!fs.existsSync(DEPLOYMENT_PATH)) {
    throw new Error(`deployment file not found: ${DEPLOYMENT_PATH}`);
  }
  const deployment = readDeployment();
  const rootAddress = deployment.contracts?.Root?.address;
  if (!rootAddress) throw new Error('deployment.contracts.Root.address missing');

  const labelhashVinu = deployment.constants?.labelhashVinu;
  if (!labelhashVinu || labelhashVinu.length !== 66) {
    throw new Error('deployment.constants.labelhashVinu missing or malformed');
  }

  const provider = new JsonRpcProvider(RPC_URL);
  // Before the first RPC call, so that a malformed key stops the run at once.
  const signer = PRIVATE_KEY
    ? walletFromKey('VNS_ORACLE_PRIVATE_KEY', PRIVATE_KEY, provider)
    : null;
  await checkRpcChain(provider);

  const readOnly = new Contract(rootAddress, ROOT_ABI, provider);
  const [currentOwner, alreadyLocked] = await Promise.all([
    readOnly.owner(),
    readOnly.locked(labelhashVinu),
  ]);

  log('info', 'context', {
    rootAddress,
    rootOwner: currentOwner,
    labelhashVinu,
    alreadyLocked,
    chainId: EXPECTED_CHAIN_ID,
    rpc: rpcOrigin(RPC_URL),
  });

  if (alreadyLocked) {
    log('info', 'noop: Root.locked(vinu) is already true — nothing to do');
    return;
  }

  if (!SHOULD_SEND) {
    log('info', 'dry-run: would broadcast Root.lock(labelhashVinu)', {
      hint: 'pass --send AND set LOCK_VINU_CONFIRM=YES to broadcast',
    });
    if (!signer) return;
    if (
      signer.address.toLowerCase() !== currentOwner.toLowerCase()
    ) {
      log('warn', 'signer != Root.owner() — broadcast would revert', {
        signer: signer.address,
        owner: currentOwner,
      });
      return;
    }
    const writable = new Contract(rootAddress, ROOT_ABI, signer);
    const gas = await writable.lock.estimateGas(labelhashVinu);
    log('info', 'gas estimate', { gas: gas.toString() });
    return;
  }

  if (!CONFIRM) {
    throw new Error(
      'refusing to broadcast without LOCK_VINU_CONFIRM=YES in env',
    );
  }
  if (!signer) {
    throw new Error('VNS_ORACLE_PRIVATE_KEY required to broadcast');
  }
  if (signer.address.toLowerCase() !== currentOwner.toLowerCase()) {
    throw new Error(
      `signer ${signer.address} != Root.owner() ${currentOwner}`,
    );
  }
  const writable = new Contract(rootAddress, ROOT_ABI, signer);

  log('warn', 'BROADCASTING Root.lock(labelhashVinu) — IRREVERSIBLE');
  const tx = await writable.lock(labelhashVinu);
  log('info', 'broadcast', { hash: tx.hash });
  const receipt = await tx.wait();
  log('info', 'mined', { block: receipt.blockNumber, status: receipt.status });

  const postLocked = await readOnly.locked(labelhashVinu);
  if (!postLocked) throw new Error('post-state: Root.locked(vinu) still false');
  log('info', 'success: Root.locked(vinu) = true');
}

main().catch((err) => {
  log('error', err.message, { stack: err.stack });
  exitWhenPrinted(1);
});
