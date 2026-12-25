/**
 * archivedGeneration / archivedGenerations / mergeInfoContract in
 * scripts/deploy-vns-oracle-stack.js: a superseded VNS contract is tagged by the month
 * it was deployed and pinned to its own code hash, never guessed or inherited.
 * retirePreviousContracts / archiveTransactions: a redeploy drops nothing from the record.
 */

const { expect } = require('chai');
const fs = require('fs');
const path = require('path');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const { keccak256 } = require('ethers');
const {
  applyInfoUpdates,
  archiveTransactions,
  archivedArtifact,
  archivedGeneration,
  archivedGenerations,
  mergeInfoContract,
  upsertInfoContract,
  renameInfoContract,
  retirePreviousContracts,
} = require('../../scripts/deploy-vns-oracle-stack');

// 2026-05-17T16:49:26Z and 2026-08-21T00:00:00Z
const MAY = 1779036566;
const AUG = Date.UTC(2026, 7, 21) / 1000;

function fakeProvider({ blocks = {}, receipts = {}, codes = {} } = {}) {
  return {
    getBlock: async n => (n in blocks ? { timestamp: blocks[n] } : null),
    getTransactionReceipt: async h => receipts[h] || null,
    getCode: async a => codes[a.toLowerCase()] || '0x',
  };
}

const A = '0xa99e68A0E3e78d16252f6C6460b8c8F8D613a0B9';
const B = '0xb666eDA6Fb0180741923Ef2ff8f35AfE5642eB76';

describe('VNS archived generation', () => {
  it('dates a record by its block', async () => {
    const provider = fakeProvider({ blocks: { 100: MAY } });
    expect(await archivedGeneration(provider, { address: A, blockNumber: 100 }, { contracts: [] }, 'LegacyX', 206)).to.equal(
      'legacy-2026-05'
    );
  });

  it('falls back to the transaction receipt when the block is not recorded', async () => {
    const provider = fakeProvider({ blocks: { 200: AUG }, receipts: { '0xabc': { blockNumber: 200 } } });
    expect(
      await archivedGeneration(provider, { address: A, transactionHash: '0xabc' }, { contracts: [] }, 'PreviousX', 206)
    ).to.equal('legacy-2026-08');
  });

  it("reuses the row's tag only when the row is the same contract", async () => {
    const provider = fakeProvider();
    const info = { contracts: [{ name: 'PreviousX', chainId: 206, address: A.toLowerCase(), generation: 'legacy-2026-05' }] };
    expect(await archivedGeneration(provider, { address: A }, info, 'PreviousX', 206)).to.equal('legacy-2026-05');
    // A newer contract archived under the same row name must not inherit the old month.
    let error;
    try {
      await archivedGeneration(provider, { address: B }, info, 'PreviousX', 206);
    } catch (e) {
      error = e;
    }
    expect(error && error.message).to.include('cannot date the archived contract').and.include(B);
  });

  it('refuses a same-address row tagged with an impossible month (Codex WH-AI round-6 F4)', async () => {
    for (const generation of ['legacy-2026-13', 'legacy-2026-00']) {
      const info = { contracts: [{ name: 'PreviousX', chainId: 206, address: A, generation }] };
      let error;
      try {
        await archivedGeneration(fakeProvider(), { address: A }, info, 'PreviousX', 206);
      } catch (e) {
        error = e;
      }
      expect(error && error.message, generation).to.include('cannot date the archived contract');
    }
    const ok = { contracts: [{ name: 'PreviousX', chainId: 206, address: A, generation: 'legacy-2026-12' }] };
    expect(await archivedGeneration(fakeProvider(), { address: A }, ok, 'PreviousX', 206)).to.equal('legacy-2026-12');
  });

  it('refuses a row whose tag is not a legacy generation', async () => {
    const info = { contracts: [{ name: 'PreviousX', chainId: 206, address: A, generation: 'current' }] };
    let error;
    try {
      await archivedGeneration(fakeProvider(), { address: A }, info, 'PreviousX', 206);
    } catch (e) {
      error = e;
    }
    expect(error).to.be.instanceOf(Error);
  });

  it('dates and hashes every archived row up front, previous rows only on a redeploy', async () => {
    const codes = { [A.toLowerCase()]: '0x6001', [B.toLowerCase()]: '0x6002' };
    const provider = fakeProvider({ blocks: { 1: MAY, 2: AUG }, codes });
    const rec = n => ({ address: n === 1 ? A : B, blockNumber: n });
    const deployment = {
      contracts: { DummyOracle: rec(1), ExponentialPremiumPriceOracle: rec(1), VNSRegistrarController: rec(1), VNSBulkRenewal: rec(1) },
    };
    const previousActive = { VinuUsdOracle: rec(2), ExponentialPremiumPriceOracle: rec(2), VNSRegistrarController: rec(2), VNSBulkRenewal: rec(2) };
    const first = await archivedGenerations(provider, deployment, { contracts: [] }, previousActive, false, 206);
    expect(Object.keys(first)).to.have.length(4);
    expect(new Set(Object.values(first).map(r => r.generation))).to.deep.equal(new Set(['legacy-2026-05']));
    expect(first.LegacyVNSRegistrarController.codeHash).to.equal(keccak256('0x6001'));
    const redeploy = await archivedGenerations(provider, deployment, { contracts: [] }, previousActive, true, 206);
    expect(redeploy.PreviousVNSRegistrarController).to.deep.equal({ generation: 'legacy-2026-08', codeHash: keccak256('0x6002') });
    expect(redeploy.LegacyVNSRegistrarController.generation).to.equal('legacy-2026-05');
  });

  it('stops before any transaction when an archived address has no code', async () => {
    const provider = fakeProvider({ blocks: { 1: MAY } });
    const rec = { address: A, blockNumber: 1 };
    const deployment = { contracts: { DummyOracle: rec, ExponentialPremiumPriceOracle: rec, VNSRegistrarController: rec, VNSBulkRenewal: rec } };
    let error;
    try {
      await archivedGenerations(provider, deployment, { contracts: [] }, {}, false, 206);
    } catch (e) {
      error = e;
    }
    expect(error && error.message).to.include('no contract code');
  });
});

describe('VNS info.json row updates (Codex WH-AI R5-4)', () => {
  const OLD_HASH = '0x' + 'c0'.repeat(32);
  const NEW_HASH = '0x' + '56'.repeat(32);

  it('never carries the old codeHash onto a new address', () => {
    const row = { name: 'PreviousVNSBulkRenewal', address: A, codeHash: OLD_HASH, artifact: 'StaticBulkRenewal' };
    expect(mergeInfoContract(row, { address: B, codeHash: NEW_HASH }).codeHash).to.equal(NEW_HASH);
    // No pin for the new contract: the stale one is dropped, not kept.
    expect(mergeInfoContract(row, { address: B })).to.not.have.property('codeHash');
    expect(mergeInfoContract(row, { address: B, codeHash: undefined })).to.not.have.property('codeHash');
    // Nor the old implementation pin or artifact (Neon substitute R8 7).
    const proxied = { ...row, implCodeHash: OLD_HASH };
    const moved = mergeInfoContract(proxied, { address: B, codeHash: NEW_HASH });
    expect(moved).to.not.have.property('implCodeHash');
    expect(moved).to.not.have.property('artifact');
    expect(mergeInfoContract(proxied, { address: B, codeHash: NEW_HASH, implCodeHash: NEW_HASH, artifact: 'X' })).to.include({ implCodeHash: NEW_HASH, artifact: 'X' });
  });

  it("keeps a curated artifact for the same deployment, and takes the patch's for a new one", () => {
    const info = {
      contracts: [{ name: 'LegacyVNSRegistrarController', chainId: 206, address: A, artifact: 'ETHRegistrarControllerPrePause', codeHash: OLD_HASH }],
    };
    upsertInfoContract(info, 206, 'LegacyVNSRegistrarController', { artifact: 'ETHRegistrarController', address: A, codeHash: OLD_HASH });
    expect(info.contracts[0].artifact).to.equal('ETHRegistrarControllerPrePause');
    upsertInfoContract(info, 206, 'LegacyVNSRegistrarController', { artifact: 'ETHRegistrarController', address: B, codeHash: NEW_HASH });
    expect(info.contracts[0]).to.include({ artifact: 'ETHRegistrarController', address: B, codeHash: NEW_HASH });
  });

  it('drops a deployBlock that belongs to the old address, and keeps it for the same one', () => {
    const info = { contracts: [{ name: 'VinuUsdOracle', chainId: 206, address: A, codeHash: OLD_HASH, deployBlock: 5 }] };
    upsertInfoContract(info, 206, 'VinuUsdOracle', { address: A, codeHash: OLD_HASH });
    expect(info.contracts[0].deployBlock).to.equal(5);
    upsertInfoContract(info, 206, 'VinuUsdOracle', { address: B, codeHash: NEW_HASH });
    expect(info.contracts[0]).to.not.have.property('deployBlock');
    upsertInfoContract(info, 206, 'VinuUsdOracle', { address: A, codeHash: OLD_HASH, deployBlock: 9 });
    expect(info.contracts[0].deployBlock).to.equal(9);
  });
});

describe('VNS info.json rows the deploy script writes are schema-valid (Codex WH-AI round-6 F2)', () => {
  const ROOT = path.join(__dirname, '../..');
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const validate = ajv.compile(JSON.parse(fs.readFileSync(path.join(ROOT, 'schemas/contract.schema.json'), 'utf8')));
  const realInfo = () => JSON.parse(fs.readFileSync(path.join(ROOT, 'contracts/vns/info.json'), 'utf8'));
  const HASH = '0x' + 'ab'.repeat(32);
  // The patch shapes main() writes (artifact, generation, address, type, description, codeHash).
  const archive = (address, artifact) => ({
    artifact, generation: 'legacy-2026-05', codeHash: HASH, address, type: 'helper', description: 'Archived for provenance.',
  });
  const assertValid = info => {
    const ok = validate(info);
    expect(ok, JSON.stringify(validate.errors)).to.equal(true);
  };

  it('inserts first-deployment rows with chainId and passes the schema', () => {
    const info = realInfo();
    const drop = new Set(['PreviousVNSBulkRenewal', 'LegacyVNSBulkRenewal', 'PreviousVNSRegistrarController']);
    info.contracts = info.contracts.filter(c => !drop.has(c.name));
    upsertInfoContract(info, 206, 'PreviousVNSRegistrarController', archive(A, 'ETHRegistrarController'));
    upsertInfoContract(info, 206, 'PreviousVNSBulkRenewal', archive(B, 'StaticBulkRenewal'));
    renameInfoContract(info, 206, 'NoSuchRow', 'LegacyVNSBulkRenewal', archive(A, 'StaticBulkRenewal'));
    for (const name of drop) expect(info.contracts.find(c => c.name === name)).to.include({ chainId: 206 });
    assertValid(info);
  });

  it('updates existing rows on a redeploy and still passes the schema', () => {
    const info = realInfo();
    upsertInfoContract(info, 206, 'PreviousVNSRegistrarController', archive(B, 'ETHRegistrarController'));
    upsertInfoContract(info, 206, 'VNSBulkRenewal', { artifact: 'StaticBulkRenewal', address: A, codeHash: HASH, type: 'helper', description: 'New.' });
    assertValid(info);
  });

  it('matches rows by chain and name, never touching a same-name row on another chain (Neon substitute R3 1)', () => {
    const OLD_HASH = '0x' + 'c0'.repeat(32);
    const NEW_HASH = '0x' + '56'.repeat(32);
    const info = { contracts: [
      { name: 'VinuUsdOracle', chainId: 207, address: A, codeHash: OLD_HASH },
      { name: 'VinuUsdOracle', chainId: 206, address: A, codeHash: OLD_HASH },
    ] };
    upsertInfoContract(info, 206, 'VinuUsdOracle', { address: B, codeHash: NEW_HASH });
    expect(info.contracts.map(c => [c.chainId, c.address, c.codeHash])).to.deep.equal([[207, A, OLD_HASH], [206, B, NEW_HASH]]);
    renameInfoContract(info, 206, 'VinuUsdOracle', 'PreviousVinuUsdOracle', {});
    expect(info.contracts.map(c => [c.chainId, c.name])).to.deep.equal([[207, 'VinuUsdOracle'], [206, 'PreviousVinuUsdOracle']]);
  });

  it('reads an archived row on its own chain only (Neon substitute R3 1)', async () => {
    const info = { contracts: [{ name: 'PreviousX', chainId: 207, address: A, generation: 'legacy-2026-05' }] };
    let error;
    try {
      await archivedGeneration(fakeProvider(), { address: A }, info, 'PreviousX', 206);
    } catch (e) {
      error = e;
    }
    expect(error && error.message).to.include('cannot date the archived contract');
    expect(await archivedGeneration(fakeProvider(), { address: A }, info, 'PreviousX', 207)).to.equal('legacy-2026-05');
  });

  it('refuses to write a row without the verified chain id', () => {
    expect(() => upsertInfoContract({ contracts: [] }, undefined, 'X', archive(A, 'X'))).to.throw('chainId');
    // Both branches of renameInfoContract (an existing row, and a missing one) need it too,
    // and refuse before changing anything.
    const existing = { contracts: [{ name: 'Old', chainId: 206, address: A }] };
    const before = JSON.stringify(existing);
    expect(() => renameInfoContract(existing, undefined, 'Old', 'New', archive(A, 'New'))).to.throw('chainId');
    expect(() => renameInfoContract(existing, '206', 'Old', 'New', archive(A, 'New'))).to.throw('chainId');
    expect(JSON.stringify(existing)).to.equal(before);
    expect(() => renameInfoContract({ contracts: [] }, undefined, 'Old', 'New', archive(A, 'New'))).to.throw('chainId');
  });

  it('a second redeploy keeps the contracts and transactions that it replaces', () => {
    const info = realInfo();
    const { contracts, transactions } = JSON.parse(fs.readFileSync(path.join(__dirname, '../../contracts/vns/deployment-testnet.json'), 'utf8'));
    const names = ['VinuUsdOracle', 'ExponentialPremiumPriceOracle', 'VNSRegistrarController', 'VNSBulkRenewal'];
    const records = names.map((name) => contracts[`Previous${name}`]);
    const rows = names.map((name) => info.contracts.find((row) => row.chainId === 206 && row.name === `Previous${name}`));
    const [size, facts] = [info.contracts.length, rows.map(({ name, ...row }) => row)];
    const taken = info.contracts.find((row) => row.name === 'RetiredVNSRegistrarController').address;

    retirePreviousContracts(contracts, info, 206);
    const retired = rows.map((row) => row.name);
    for (const [i, name] of names.entries()) {
      expect(retired[i]).to.match(new RegExp(`^Retired${name}\\d?$`));
      expect(contracts[retired[i]]).to.equal(records[i]);
      expect(contracts[`Previous${name}`]).to.equal(undefined);
    }
    expect(retired[2]).to.not.equal('RetiredVNSRegistrarController');
    expect(info.contracts.find((row) => row.name === 'RetiredVNSRegistrarController').address).to.equal(taken);
    expect(rows.map(({ name, ...row }) => row)).to.deep.equal(facts);
    expect(info.contracts.length).to.equal(size);
    assertValid(info);
    expect(() => retirePreviousContracts(contracts, info, undefined)).to.throw('chainId');

    // Every transaction of the current stack moves. Those of the bootstrap and of earlier stacks stay.
    const current = /^vnsOracleStack\.deploy\.[A-Za-z]+$|\((new|old)Controller\)$/;
    const expected = Object.fromEntries(
      Object.entries(transactions).map(([key, value]) => [current.test(key) ? `${key}_2030_01_31` : key, value]),
    );
    expect(Object.keys(expected).filter((key) => key.endsWith('_2030_01_31'))).to.have.length.within(8, 12);
    archiveTransactions(transactions, '2030-01-31T12:00:00Z');
    expect(transactions).to.deep.equal(expected);
  });

  it('keeps the transactions of each redeploy apart, also on the same day or without a date', () => {
    const [deploy, remove] = ['vnsOracleStack.deploy.VinuUsdOracle', 'baseRegistrar.removeController(oldController)'];
    const transactions = {};
    transactions[deploy] = 'run 1'; // this run kept the old controller
    archiveTransactions(transactions, '2026-05-18T14:08:35Z');
    Object.assign(transactions, { [deploy]: 'run 2', [remove]: 'run 2' });
    archiveTransactions(transactions, '2026-05-18T15:58:12Z');
    transactions[deploy] = 'run 3';
    archiveTransactions(transactions, undefined);
    expect(transactions).to.deep.equal({
      [`${deploy}_2026_05_18`]: 'run 1',
      [`${deploy}_2026_05_18_2`]: 'run 2',
      [`${remove}_2026_05_18_2`]: 'run 2',
      [`${deploy}_undated`]: 'run 3',
    });
  });

  describe('archivedArtifact (Opus review of #131, finding 1)', () => {
    const OLD_ORACLE = '0xde7931dCA452Be9647e4AF13C92edCFac1f26d52';
    const NEW_ORACLE = '0x1212121212121212121212121212121212121212';

    it('keeps the artifact of the row that describes the archived address', () => {
      const info = realInfo();
      expect(archivedArtifact(info, 206, OLD_ORACLE, 'VinuUsdOracle')).to.equal('VinuUsdOraclePreCeiling');
      expect(archivedArtifact(info, 206, OLD_ORACLE.toLowerCase(), 'VinuUsdOracle')).to.equal('VinuUsdOraclePreCeiling');
      expect(archivedArtifact(info, 206, '0x8B889e24679BfB83af796dAD6676C85237ca3b31', 'ExponentialPremiumPriceOracle'))
        .to.equal('ExponentialPremiumPriceOraclePreOwnable');
      // A row with no artifact field runs the artifact named after it.
      expect(archivedArtifact(info, 206, '0xf165a2a7858C6E215e56B27a3Bf4565Bcf16e226', 'X')).to.equal('ExponentialPremiumPriceOracle');
    });

    it('falls back only when no row on that chain describes the address', () => {
      const info = { contracts: [{ name: 'Other', artifact: 'OtherArtifact', chainId: 207, address: A }] };
      expect(archivedArtifact(info, 206, A, 'Fallback')).to.equal('Fallback');
      expect(archivedArtifact(info, 207, A, 'Fallback')).to.equal('OtherArtifact');
      expect(() => archivedArtifact(info, undefined, A, 'Fallback')).to.throw('chainId');
    });

    it('a redeploy through applyInfoUpdates, the function main() calls, archives every row with the artifact it runs (Opus R2 2, Neon substitute R2 3)', () => {
      // Today's registry, redeployed as #129 prescribes: every active row is archived as Previous*,
      // the Legacy rows are rewritten in place, and four new contracts become active.
      const info = realInfo();
      const row = name => info.contracts.find(c => c.chainId === 206 && c.name === name);
      const runs = name => row(name).artifact || row(name).name;
      // Start from the oracle with the pre-ceiling artifact, the row this case was written for.
      Object.assign(row('VinuUsdOracle'), { address: OLD_ORACLE, artifact: 'VinuUsdOraclePreCeiling' });
      const before = {};
      for (const name of ['VinuUsdOracle', 'ExponentialPremiumPriceOracle', 'VNSRegistrarController', 'VNSBulkRenewal',
        'LegacyDummyOracle', 'LegacyExponentialPremiumPriceOracle', 'LegacyVNSRegistrarController', 'LegacyVNSBulkRenewal']) {
        before[name] = { address: row(name).address, runs: runs(name) };
      }
      const at = name => ({ address: before[name].address });
      const contracts = {
        LegacyDummyOracle: at('LegacyDummyOracle'),
        LegacyExponentialPremiumPriceOracle: at('LegacyExponentialPremiumPriceOracle'),
        LegacyVNSRegistrarController: at('LegacyVNSRegistrarController'),
        LegacyVNSBulkRenewal: at('LegacyVNSBulkRenewal'),
      };
      const previousActive = {
        VinuUsdOracle: at('VinuUsdOracle'),
        ExponentialPremiumPriceOracle: at('ExponentialPremiumPriceOracle'),
        VNSRegistrarController: at('VNSRegistrarController'),
        VNSBulkRenewal: at('VNSBulkRenewal'),
      };
      const archived = Object.fromEntries([
        'LegacyDummyOracle', 'LegacyExponentialPremiumPriceOracle', 'LegacyVNSRegistrarController', 'LegacyVNSBulkRenewal',
        'PreviousVinuUsdOracle', 'PreviousExponentialPremiumPriceOracle', 'PreviousVNSRegistrarController', 'PreviousVNSBulkRenewal',
      ].map(name => [name, { generation: 'legacy-2026-05', codeHash: HASH }]));
      const fresh = n => '0x' + String(n).repeat(40);
      const deployed = {
        VinuUsdOracle: { address: NEW_ORACLE, codeHash: HASH },
        ExponentialPremiumPriceOracle: { address: fresh(3), codeHash: HASH },
        VNSRegistrarController: { address: fresh(4), codeHash: HASH },
        VNSBulkRenewal: { address: fresh(5), codeHash: HASH },
      };
      applyInfoUpdates(info, { chainId: 206, contracts, previousActive, archived, isOracleStackRedeploy: true, deployed });

      // The case this PR fixed: the retiring oracle keeps the pre-ceiling ABI.
      expect([row('PreviousVinuUsdOracle').address, row('PreviousVinuUsdOracle').artifact]).to.deep.equal([OLD_ORACLE, 'VinuUsdOraclePreCeiling']);
      for (const name of ['VinuUsdOracle', 'ExponentialPremiumPriceOracle', 'VNSRegistrarController', 'VNSBulkRenewal']) {
        expect([row(`Previous${name}`).address, runs(`Previous${name}`)], name).to.deep.equal([before[name].address, before[name].runs]);
      }
      for (const name of ['LegacyDummyOracle', 'LegacyExponentialPremiumPriceOracle', 'LegacyVNSRegistrarController', 'LegacyVNSBulkRenewal']) {
        expect([row(name).address, runs(name)], name).to.deep.equal([before[name].address, before[name].runs]);
      }
      expect(runs('LegacyExponentialPremiumPriceOracle')).to.equal('ExponentialPremiumPriceOraclePreOwnable');
      expect(runs('LegacyVNSRegistrarController')).to.equal('ETHRegistrarControllerPrePause');
      // The new contracts are deployed from today's sources: no curated artifact carries over.
      expect([row('VinuUsdOracle').address, runs('VinuUsdOracle')]).to.deep.equal([NEW_ORACLE, 'VinuUsdOracle']);
      expect(runs('ExponentialPremiumPriceOracle')).to.equal('ExponentialPremiumPriceOracle');
      expect(runs('VNSRegistrarController')).to.equal('ETHRegistrarController');
      expect(runs('VNSBulkRenewal')).to.equal('StaticBulkRenewal');
      assertValid(info);
    });
  });
});
