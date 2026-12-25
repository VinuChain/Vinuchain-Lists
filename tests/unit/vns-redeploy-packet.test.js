/**
 * scripts/vns-redeploy/packet.js (#129): the unsigned steps the namespace admin signs.
 */
const { expect } = require('chai');
const fs = require('fs');
const path = require('path');
const { Interface } = require('ethers');
const { buildSteps } = require('../../scripts/vns-redeploy/packet');

const deployment = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../../contracts/vns/deployment-testnet.json'), 'utf8'),
);
const admin = deployment.roleOwners.namespaceAdmin.address;
const updater = deployment.roleOwners.oracleUpdater.address;
const OLD = '0x67f98dD44B88bE9fAB06e3b94C77EB2444E81695';
const build = (firstNonce) => buildSteps({ admin, updater, firstNonce, contracts: deployment.contracts, price: { usd: 0.0002, source: 'coingecko' } });

const abi = new Interface([
  'function transferOwnership(address)',
  'function addController(address)',
  'function removeController(address)',
  'function setController(address,bool)',
]);
const decode = ({ to, data }) => {
  const tx = abi.parseTransaction({ data });
  return [to, tx.name, ...tx.args];
};

describe('VNS oracle redeploy packet (#129)', () => {
  const at = (name) => deployment.contracts[name].address;
  const registrars = [at('VNSBaseRegistrar'), at('NameWrapper'), at('ReverseRegistrar'), at('DefaultReverseRegistrar')];

  it('allows the new controller, and revokes the old one only after the gate', () => {
    const { steps, addresses, rollback } = build(45);
    const { oracle, controller } = addresses;
    const allow = (who) => registrars.map((to, i) => (i ? [to, 'setController', who, true] : [to, 'addController', who]));
    const revoke = (who) => registrars.map((to, i) => (i ? [to, 'setController', who, false] : [to, 'removeController', who]));

    expect(steps.map((s) => s.nonce)).to.deep.equal([...Array(13).keys()].map((i) => 45 + i));
    expect(steps.slice(4).map(decode)).to.deep.equal([
      [oracle, 'transferOwnership', updater], ...allow(controller), ...revoke(OLD),
    ]);
    expect(steps.filter((s) => s.gate).map((s) => s.step)).to.deep.equal([10]);
    expect(rollback.revokeNewController.map(decode)).to.deep.equal(revoke(controller));
    expect(rollback.restoreOldController.map(decode)).to.deep.equal(allow(OLD));
  });

  it('deploys at the addresses the registry record and the updater workflow name', () => {
    const { addresses, steps } = build(45);
    expect(steps.slice(0, 4).map((s) => s.creates)).to.deep.equal([
      at('VinuUsdOracle'), at('ExponentialPremiumPriceOracle'), at('VNSRegistrarController'), at('VNSBulkRenewal'),
    ]);
    const workflow = fs.readFileSync(path.join(__dirname, '../../.github/workflows/vns-oracle-update.yml'), 'utf8');
    expect(workflow).to.include(`VNS_USD_ORACLE_ADDRESS: '${addresses.oracle}'`);
  });
});
