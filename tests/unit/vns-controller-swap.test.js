/**
 * scripts/deploy-vns-controller-with-pause.js (issue #110): the swap calls each surface's
 * own controller API, and the run writes deployment-testnet.json and info.json, checking
 * before any transaction that those writes can land.
 */

const { expect } = require('chai');
const fs = require('fs');
const path = require('path');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const { Interface } = require('ethers');
const {
  ACTIVE_ROW,
  RETIRED_ROW,
  controllerCall,
  swapSurfaces,
  swapTxKey,
  dateKey,
  planRegistryWrites,
  recordControllerSwap,
} = require('../../scripts/deploy-vns-controller-with-pause');

const ROOT = path.join(__dirname, '../..');
const readJson = rel => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));

// The F3 swap of 2026-05-21, as recorded by hand in #116.
const OLD = '0x313b4C7CDe49a74983205c938f904b4a488bDb14';
const OLD_HASH = '0xabbcf8fdcfbd7bd195f909a627c0d6a7b2d98cc0a6b8855b4b9f276bd75e031f';
const NEW = '0x67f98dD44B88bE9fAB06e3b94C77EB2444E81695';
const NEW_HASH = '0xa4f6646b8042ad3009e765efa340211318fab7a52a532de6b28d6c9acd5c74cf';
const NEW_TX = '0x4431bea3ae0d1245f311ec03de32674eb01a9d814277a1bb37515172d8db546e';
const ARCHIVE_KEY = 'PreviousETHRegistrarController_2026_05_18';
const MAY_18 = Date.UTC(2026, 4, 18, 15, 0, 0) / 1000;

/** The registry as it stood before the F3 swap, rebuilt from today's files. */
function preSwapRegistry() {
  const deployment = readJson('contracts/vns/deployment-testnet.json');
  const info = readJson('contracts/vns/info.json');
  const oldRecord = { ...deployment.contracts[ARCHIVE_KEY] };
  delete oldRecord.note;
  delete deployment.contracts[ARCHIVE_KEY];
  deployment.contracts.ETHRegistrarController = { ...oldRecord };
  deployment.contracts[ACTIVE_ROW] = { ...oldRecord };
  const retired = info.contracts.find(r => r.chainId === 206 && r.name === RETIRED_ROW);
  info.contracts = info.contracts.filter(r => r !== retired);
  const active = info.contracts.find(r => r.chainId === 206 && r.name === ACTIVE_ROW);
  Object.assign(active, { address: OLD, codeHash: OLD_HASH, artifact: retired.artifact });
  return { deployment, info, oldRecord };
}

function plan(deployment, info, oldRecord, extra = {}) {
  return planRegistryWrites({
    deployment,
    info,
    chainId: 206,
    oldController: oldRecord,
    oldDeployedAt: MAY_18,
    oldGeneration: 'legacy-2026-05',
    oldCodeHash: OLD_HASH,
    ...extra,
  });
}

const SWAP = {
  swappedAt: '2026-05-21T05:37:14Z',
  deployedBy: '0x9214C638e240eda8D47AAc4A01C57b08C10fcdCd',
  newController: { address: NEW, transactionHash: NEW_TX, blockNumber: 1465346 },
  newCodeHash: NEW_HASH,
  txs: { deployNewController: { hash: NEW_TX, block: 1465346 } },
};

describe('deploy-vns-controller-with-pause (issue #110)', () => {
  describe('controller calls', () => {
    const deployment = readJson('contracts/vns/deployment-testnet.json');
    const abiFor = {
      BaseRegistrar: 'BaseRegistrarImplementation',
      NameWrapper: 'NameWrapper',
      ReverseRegistrar: 'ReverseRegistrar',
      DefaultReverseRegistrar: 'DefaultReverseRegistrar',
    };

    it('uses addController/removeController on BaseRegistrar and setController elsewhere', () => {
      const surfaces = swapSurfaces(deployment);
      expect(surfaces.map(s => [s.name, s.api])).to.deep.equal([
        ['BaseRegistrar', 'addRemove'],
        ['NameWrapper', 'setController'],
        ['ReverseRegistrar', 'setController'],
        ['DefaultReverseRegistrar', 'setController'],
      ]);
      const [base, wrapper] = surfaces;
      expect(controllerCall(base, NEW, true)).to.include({ method: 'addController' });
      expect(controllerCall(base, OLD, false)).to.include({ method: 'removeController' });
      expect(controllerCall(wrapper, NEW, true).args).to.deep.equal([NEW, true]);
      expect(controllerCall(wrapper, OLD, false).args).to.deep.equal([OLD, false]);
      expect(() => controllerCall({ name: 'X', api: 'other' }, NEW, true)).to.throw('unknown controller API');
    });

    it("calls only functions the surface's registry ABI has", () => {
      for (const surface of swapSurfaces(deployment)) {
        const deployed = new Interface(readJson(`contracts/vns/${abiFor[surface.name]}_abi.json`));
        for (const enable of [true, false]) {
          const call = controllerCall(surface, NEW, enable);
          const fragment = new Interface(call.abi).getFunction(call.method);
          expect(deployed.getFunction(fragment.selector), `${surface.name}.${call.method}`).to.not.equal(null);
        }
      }
    });

    it('names transaction records as the hand-written F3 record does', () => {
      const [base, wrapper] = swapSurfaces(deployment);
      const recorded = Object.keys(deployment.roleOwners.f3PauseControllerSwap.txs);
      for (const key of [swapTxKey(base, true), swapTxKey(base, false), swapTxKey(wrapper, true), swapTxKey(wrapper, false)]) {
        expect(recorded).to.include(key);
      }
    });
  });

  describe('registry writes', () => {
    const ajv = new Ajv({ allErrors: true, strict: false });
    addFormats(ajv);
    const validate = ajv.compile(readJson('schemas/contract.schema.json'));

    it('dates the archive key by the UTC day of deployment', () => {
      expect(dateKey(MAY_18)).to.equal('2026_05_18');
      expect(dateKey(Date.UTC(2026, 4, 18, 23, 59, 59) / 1000)).to.equal('2026_05_18');
    });

    it('replays the F3 swap into the rows #116 corrected by hand', () => {
      const { deployment, info, oldRecord } = preSwapRegistry();
      recordControllerSwap({ deployment, info, chainId: 206, plan: plan(deployment, info, oldRecord), swap: SWAP });

      const real = readJson('contracts/vns/deployment-testnet.json');
      for (const key of ['ETHRegistrarController', ACTIVE_ROW, ARCHIVE_KEY]) {
        const { note, ...written } = deployment.contracts[key];
        const { note: realNote, ...expected } = real.contracts[key];
        expect(written, key).to.deep.equal(expected);
        expect(note, key).to.be.a('string');
      }
      expect(deployment.controllerSwaps).to.deep.equal([
        { swappedAt: SWAP.swappedAt, newController: NEW, oldController: OLD, deployedBy: SWAP.deployedBy, txs: SWAP.txs },
      ]);

      const realInfo = readJson('contracts/vns/info.json');
      const facts = ['address', 'artifact', 'generation', 'codeHash', 'type', 'chainId'];
      for (const name of [ACTIVE_ROW, RETIRED_ROW]) {
        const pick = row => Object.fromEntries(facts.map(k => [k, row[k]]));
        const written = info.contracts.find(r => r.chainId === 206 && r.name === name);
        const expected = realInfo.contracts.find(r => r.chainId === 206 && r.name === name);
        expect(pick(written), name).to.deep.equal(pick(expected));
      }
      expect(validate(info), JSON.stringify(validate.errors)).to.equal(true);
      // Every other row is untouched.
      const others = rows => rows.filter(r => !(r.chainId === 206 && [ACTIVE_ROW, RETIRED_ROW].includes(r.name)));
      expect(others(info.contracts)).to.deep.equal(others(readJson('contracts/vns/info.json').contracts));
    });

    it('appends to earlier swap records', () => {
      const { deployment, info, oldRecord } = preSwapRegistry();
      deployment.controllerSwaps = [{ swappedAt: 'earlier' }];
      recordControllerSwap({ deployment, info, chainId: 206, plan: plan(deployment, info, oldRecord), swap: SWAP });
      expect(deployment.controllerSwaps.map(s => s.swappedAt)).to.deep.equal(['earlier', SWAP.swappedAt]);
    });

    it('writes the new row without a codeHash when it could not be read, so the schema flags it', () => {
      const { deployment, info, oldRecord } = preSwapRegistry();
      recordControllerSwap({
        deployment, info, chainId: 206, plan: plan(deployment, info, oldRecord), swap: { ...SWAP, newCodeHash: undefined },
      });
      const row = info.contracts.find(r => r.chainId === 206 && r.name === ACTIVE_ROW);
      expect(row).to.not.have.property('codeHash');
      expect(validate(info)).to.equal(false);
    });

    it('refuses before sending when the retired row name is taken (as it is today)', () => {
      const deployment = readJson('contracts/vns/deployment-testnet.json');
      const info = readJson('contracts/vns/info.json');
      const active = deployment.contracts.ETHRegistrarController;
      const may21 = Date.UTC(2026, 4, 21, 5, 0, 0) / 1000;
      expect(() => plan(deployment, info, active, { oldDeployedAt: may21, oldCodeHash: NEW_HASH }))
        .to.throw(`info.json already has ${RETIRED_ROW} on chain 206 (${OLD})`);
    });

    it('refuses before sending when the archive key holds another contract', () => {
      const { deployment, info, oldRecord } = preSwapRegistry();
      deployment.contracts[ARCHIVE_KEY] = { address: NEW };
      expect(() => plan(deployment, info, oldRecord)).to.throw(`already has ${ARCHIVE_KEY} at ${NEW}`);
      deployment.contracts[ARCHIVE_KEY] = { address: OLD.toLowerCase() };
      expect(() => plan(deployment, info, oldRecord)).to.not.throw();
    });

    it('refuses before sending when the active row is not the controller being retired', () => {
      const { deployment, info, oldRecord } = preSwapRegistry();
      info.contracts.find(r => r.chainId === 206 && r.name === ACTIVE_ROW).address = NEW;
      expect(() => plan(deployment, info, oldRecord)).to.throw(`info.json ${ACTIVE_ROW} on chain 206 is ${NEW}, not the controller being retired (${OLD})`);
      info.contracts = info.contracts.filter(r => !(r.chainId === 206 && r.name === ACTIVE_ROW));
      expect(() => plan(deployment, info, oldRecord)).to.throw('is missing');
    });
  });
});
