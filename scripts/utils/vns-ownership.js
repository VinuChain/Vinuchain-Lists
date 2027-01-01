const fs = require('node:fs');
const path = require('node:path');
const { TESTNET_CHAIN_ID, RPC_URLS_BY_CHAIN_ID } = require('./constants');
const { hideRpcUrl } = require('./rpc-origin');

const RPC_URL =
  process.env.VNS_ORACLE_RPC_URL ||
  process.env.VINUCHAIN_RPC_URL ||
  RPC_URLS_BY_CHAIN_ID[TESTNET_CHAIN_ID];
const EXPECTED_CHAIN_ID = Number(process.env.VNS_ORACLE_CHAIN_ID || TESTNET_CHAIN_ID);
const DEPLOYMENT_PATH = path.join(
  __dirname, '..', '..', 'contracts', 'vns',
  `deployment-${EXPECTED_CHAIN_ID === 207 ? 'mainnet' : 'testnet'}.json`,
);

function readDeployment() {
  const deployment = JSON.parse(fs.readFileSync(DEPLOYMENT_PATH, 'utf8'));
  if (deployment.chainId !== EXPECTED_CHAIN_ID) {
    throw new Error(
      `deployment chainId ${deployment.chainId} != expected ${EXPECTED_CHAIN_ID}`,
    );
  }
  return deployment;
}

async function checkRpcChain(provider) {
  const network = await provider.getNetwork();
  if (Number(network.chainId) !== EXPECTED_CHAIN_ID) {
    throw new Error(
      `RPC chainId ${network.chainId} != expected ${EXPECTED_CHAIN_ID}`,
    );
  }
}

// An RPC URL can hold a key, and ethers repeats it in its errors.
function log(level, msg, extra) {
  const payload = { ts: new Date().toISOString(), level, msg, ...(extra || {}) };
  const hide = (key, value) => (typeof value === 'string' ? hideRpcUrl(value, RPC_URL) : value);
  process.stdout.write(JSON.stringify(payload, hide) + '\n');
}

module.exports = { RPC_URL, EXPECTED_CHAIN_ID, DEPLOYMENT_PATH, readDeployment, checkRpcChain, log };
