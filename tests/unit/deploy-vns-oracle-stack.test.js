const path = require('path');
const { spawnSync } = require('child_process');
const { expect } = require('chai');
const { id, zeroPadValue } = require('ethers');

const ROOT = path.join(__dirname, '../..');
const OWNER = `0x${'11'.repeat(20)}`;
const { contracts } = require('../../contracts/vns/deployment-testnet.json');
// A price from CoinGecko, and a date for the contracts the run would archive.
const PRELOAD = `import { createRequire } from 'node:module';
const { JsonRpcProvider } = createRequire(${JSON.stringify(__filename)})('ethers');
JsonRpcProvider.prototype.getTransactionReceipt = async () => ({ blockNumber: 1 });
JsonRpcProvider.prototype.getBlock = async () => ({ timestamp: 1766707200 });
globalThis.fetch = async () => new Response(JSON.stringify({ vinuchain: { usd: 0.0003, last_updated_at: Math.floor(Date.now() / 1000) } }));`;

function dryRunWithoutKey(env) {
  return spawnSync(process.execPath, [
    '-r', './tests/helpers/no-network.js', '-r', './tests/helpers/stub-chain.js',
    '--import', `data:text/javascript,${encodeURIComponent(PRELOAD)}`,
    'scripts/deploy-vns-oracle-stack.js', '--force',
  ], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
    env: {
      ...process.env,
      VNS_ORACLE_CHAIN_ID: '206',
      VNS_DEPLOYER_PRIVATE_KEY: '',
      VNS_ORACLE_PRIVATE_KEY: '',
      PRIVATE_TEST: '',
      VNS_ORACLE_ALLOW_SINGLE_SOURCE: '1',
      STUB_CALLS: JSON.stringify({ [id('owner()').slice(0, 10)]: zeroPadValue(OWNER, 32) }),
      ...env,
    },
  });
}

describe('deploy-vns-oracle-stack.js, a dry run without a key (#206)', function () {
  this.timeout(120000);

  it('plans the four contracts for the owner on chain', () => {
    const r = dryRunWithoutKey();
    expect(r.status, r.stderr).to.equal(0);
    expect(r.stdout).to.include(`"deployer": "${OWNER}"`).and.include('"mode": "dry-run"');
    for (const name of ['VinuUsdOracle', 'ExponentialPremiumPriceOracle', 'ETHRegistrarController', 'StaticBulkRenewal']) {
      expect(r.stdout).to.include(`"name": "${name}"`);
    }
  });

  it('stops when the contracts have different owners', () => {
    const other = `0x${'22'.repeat(20)}`;
    const r = dryRunWithoutKey({ STUB_CALLS_AT: JSON.stringify({ [contracts.NameWrapper.address]: zeroPadValue(other, 32) }) });
    expect(r.status).to.equal(1);
    expect(r.stderr).to.include(`NameWrapper owner is ${other}; expected ${OWNER}`);
  });
});
