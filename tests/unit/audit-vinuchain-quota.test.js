/**
 * scripts/audit-vinuchain-quota.js audits the testnet Quota rows. Mainnet rows share their
 * names (the mainnet Quota V1 proxy and implementation), so its lookups must match the chain,
 * whatever order the rows are in.
 */
const path = require('path');
const fs = require('fs');
const { expect } = require('chai');

const { findContract, getContract } = require('../../scripts/audit-vinuchain-quota');

describe('audit-vinuchain-quota row lookup', () => {
  const rows = [
    { name: 'OptimizedTransparentUpgradeableProxy', chainId: 207, address: '0xMAINNET' },
    { name: 'OptimizedTransparentUpgradeableProxy', chainId: 206, address: '0xTESTNET' },
    { name: 'QuotaContract', chainId: 207, address: '0xMAINNET_IMPL' },
  ];

  it('finds the testnet row even when a mainnet row with the same name comes first', () => {
    expect(findContract({ contracts: rows }, 'OptimizedTransparentUpgradeableProxy').address).to.equal('0xTESTNET');
    expect(getContract({ contracts: rows }, 'OptimizedTransparentUpgradeableProxy').address).to.equal('0xTESTNET');
  });

  it('does not fall back to a mainnet row when there is no testnet one', () => {
    expect(findContract({ contracts: rows }, 'QuotaContract')).to.equal(undefined);
    expect(() => getContract({ contracts: rows }, 'QuotaContract')).to.throw('Missing testnet QuotaContract entry');
  });

  it('reads the committed registry: the testnet proxy and implementation', () => {
    const info = JSON.parse(fs.readFileSync(path.join(__dirname, '../../contracts/vinuchain/info.json'), 'utf8'));
    expect(getContract(info, 'OptimizedTransparentUpgradeableProxy').address).to.equal('0x824B93dE7221cf8a35FBd29d5202f6eFa3A29C5D');
    expect(getContract(info, 'QuotaContract').address).to.equal('0x0c8735bD6b3E90eaD4cdAB917474Cc6e8E58ce82');
  });
});
