/**
 * Tests for the @vinu/registry package: the JSON -> model loader, the off-chain
 * package checks, the generated ESM + declarations, and the type-level contract
 * consumers rely on (const ABIs, literal addresses).
 *
 * The live (--live) check needs network and is exercised by
 * `npm run validate:package:live`, not here.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { pathToFileURL } = require('url');
const { expect } = require('chai');
const { AbiCoder, getCreate2Address, keccak256, getAddress } = require('ethers');

const { loadRegistry, coingeckoIdFromUrl, ROOT } = require('../../scripts/package/load-registry');
const { bindingProblems, buildPackage, generateSources, lowerCamel } = require('../../scripts/package/build-package');
const pv = require('../../scripts/validators/package-validator');
const pkg = require('../../package.json');
const lic = require('../helpers/licences');

const clone = value => JSON.parse(JSON.stringify(value));

describe('@vinu/registry package', function () {
  // The build tests compile the generated package with tsc, which takes longer than mocha's default.
  this.timeout(120000);

  const model = loadRegistry(ROOT);

  describe('loader', () => {
    it('lists the staking, payback and EntryPoint rows (#133)', () => {
      const rows = model.projects.vinuchain.contracts;
      const row = (name, chainId, generation = 'current') =>
        rows.filter(c => c.name === name && c.chainId === chainId && c.generation === generation);
      for (const [chainId, address] of [
        [207, '0xb914a0b16111BaB228ae6214e6E1FD4a5EaE877C'],
        [206, '0x6b39bcd174DddF5A17d065822BDC43353eB6112A'],
      ]) {
        const [info] = row('StakerInfo', chainId);
        expect(info.address).to.equal(address);
        expect(info.codeHash).to.equal('0xf3e1867d3e6e8e16196a59be838a510eabf05d5fe7081733d32fafc20171f9c5');
      }
      // SFC: the same cycle-165 code on both chains.
      expect(row('SFC', 206)[0].codeHash).to.equal(row('SFC', 207)[0].codeHash);
      // Mainnet Quota V1: tagged by deployment month (its creation blocks are in 2024-05).
      const [proxy] = row('OptimizedTransparentUpgradeableProxy', 207, 'legacy-2024-05');
      expect(proxy.address).to.equal('0x1c4269fBBD4a8254F69383eeF6aF720bCD0aCda6');
      const [impl] = row('QuotaContract', 207, 'legacy-2024-05');
      expect(impl.address).to.equal('0x9D6Aa03a8D4AcF7b43c562f349Ee45b3214c3bbF');
      expect(proxy.implCodeHash).to.equal(impl.codeHash);
      // The superseded testnet PaybackV2 has its own artifact and generation.
      const [old] = row('QuotaContractV2', 206, 'legacy-2026-05');
      expect(old.artifact).to.equal('QuotaContractV2Legacy202605');
      expect(model.abis.vinuchain.QuotaContractV2Legacy202605.map(e => e.name)).to.not.include('unstakeFor');
      expect(old.address).to.equal('0xdEA4687FDBA2528d1b30222e199c90b63AF8c850');
      expect(row('EntryPoint', 206).map(c => c.address)).to.deep.equal(['0x0000000071727De22E5E9d8BAf0edAc6f37da032']);
      expect(row('EntryPoint', 207)).to.have.length(0);
    });

    it('carries deployBlock only where it is recorded', () => {
      const withBlock = Object.values(model.projects)
        .flatMap(p => p.contracts)
        .filter(c => c.deployBlock !== undefined)
        .map(c => [c.name, c.chainId, c.deployBlock]);
      expect(withBlock).to.deep.equal([
        ['StakerInfo', 207, 18],
        ['StakerInfo', 206, 14],
        ['OptimizedTransparentUpgradeableProxy', 206, 320230],
        ['QuotaContract', 206, 320229],
        ['OptimizedTransparentUpgradeableProxy', 207, 763003],
        ['QuotaContract', 207, 763001],
        ['QuotaContractV2', 206, 1457620],
        ['QuotaContractV2', 206, 1459977],
        ['QuotaContractV2', 207, 14616227],
      ]);
      const sfc = model.projects.vinuchain.contracts.find(c => c.name === 'SFC');
      expect(sfc).to.not.have.property('deployBlock');
    });

    it('loads one token per tokens/0x* directory, all verified', () => {
      const dirs = fs.readdirSync(path.join(ROOT, 'tokens')).filter(d => d.startsWith('0x'));
      expect(model.tokens).to.have.length(dirs.length);
      for (const t of model.tokens) expect(t.status).to.equal('verified');
    });

    it('derives coingeckoId from the coingecko URL', () => {
      expect(coingeckoIdFromUrl('https://www.coingecko.com/en/coins/vita-inu')).to.equal('vita-inu');
      expect(coingeckoIdFromUrl('https://www.coingecko.com/coins/tether')).to.equal('tether');
      expect(coingeckoIdFromUrl('https://example.com/coins/x')).to.equal(undefined);
      expect(model.tokens.find(t => t.symbol === 'WVC').coingeckoId).to.equal('vinuchain');
    });

    it('ships a logo path for every token', () => {
      for (const t of model.tokens) {
        expect(t.logoPath, t.symbol).to.be.a('string');
        expect(fs.existsSync(path.join(ROOT, t.logoPath)), t.logoPath).to.equal(true);
      }
    });

    it('resolves VinuSwap roles per generation', () => {
      expect(model.vinuswap.deployments.current).to.deep.equal({
        controller: '0x47fF80713b1d66DdA47237AB374F3080E2075528',
        factory: '0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe',
        router: '0x48f450475a8b501A7480C1Fd02935a7327F713Ad',
        positionManager: '0xF699ec0764741f66F81068665eFFAeefA3c6037a',
        positionDescriptor: '0xCA04dFDEE5778f6c23a7BdBa46A8D95F5094e4B5',
        quoter: '0xEed635Fa2343355d9bA726C379F2B5dEa70fE65C',
      });
      expect(Object.keys(model.vinuswap.deployments)).to.deep.equal([
        'current',
        'legacy-2024-09',
        'legacy-2024-06',
      ]);
      expect(model.vinuswap.deployments['legacy-2024-09']).to.not.have.property('controller');
      // legacy-2024-06's Controller ships under its own artifact (older ABI) and is
      // still resolved by name into the controller role.
      expect(model.vinuswap.deployments['legacy-2024-06'].controller).to.equal(
        '0x4bC45A5db58d4535FaF668F392035407d2a14E76'
      );
    });

    it('gives the legacy-2024-06 Controller its own older ABI', () => {
      const { Interface } = require('ethers');
      const row = model.projects.vinuswap.contracts.find(
        c => c.name === 'Controller' && c.generation === 'legacy-2024-06'
      );
      expect(row.artifact).to.equal('ControllerLegacy202406');
      const sigs = abi => {
        const out = {};
        const iface = new Interface(abi);
        iface.forEachFunction(f => (out[f.format('sighash')] = f.selector));
        iface.forEachEvent(e => (out[`event ${e.format('sighash')}`] = e.topicHash));
        return out;
      };
      const legacy = sigs(model.abis.vinuswap.ControllerLegacy202406);
      const current = sigs(model.abis.vinuswap.Controller);
      // createPool and PoolCreated predate sqrtPriceX96: other selector and topic than the current ABI's.
      expect(legacy['createPool(address,address,address,uint24,int24,address)']).to.equal('0xf43fb1f7');
      expect(current['createPool(address,address,address,uint24,int24,address,uint160)']).to.equal('0x8005178b');
      expect(legacy['event PoolCreated(address,address,uint24,address,int24,address,address)']).to.equal(
        '0x9a613383c4c4a43e41e14fdfad10a38714b7895914003dbc6187cf4a549f3842'
      );
      expect(current['event PoolCreated(address,address,uint24,address,int24,address,uint160,address)']).to.equal(
        '0x260d4c889a476955c34389fe9b996709259f7e837c6400da2c093c83e7fa52a9'
      );
      // Every other legacy function and event has the same canonical signature in the current ABI,
      // and the same full one: indexed flags, return types and state mutability included.
      const legacyOnly = Object.keys(legacy).filter(k => !(k in current));
      expect(legacyOnly).to.deep.equal([
        'createPool(address,address,address,uint24,int24,address)',
        'event PoolCreated(address,address,uint24,address,int24,address,address)',
      ]);
      expect(Object.keys(legacy).filter(k => !k.startsWith('event '))).to.have.length(12);
      expect(Object.keys(legacy).filter(k => k.startsWith('event '))).to.have.length(6);
      const full = abi => {
        const out = {};
        const iface = new Interface(abi);
        iface.forEachFunction(f => (out[f.format('sighash')] = f.format('full')));
        iface.forEachEvent(e => (out[`event ${e.format('sighash')}`] = e.format('full')));
        return out;
      };
      const legacyFull = full(model.abis.vinuswap.ControllerLegacy202406);
      const currentFull = full(model.abis.vinuswap.Controller);
      const shared = Object.keys(legacy).filter(k => k in current);
      expect(shared).to.have.length(16);
      for (const k of shared) expect(legacyFull[k], k).to.equal(currentFull[k]);
      // And none of the current Controller's newer functions.
      for (const fn of ['createStandardPool', 'defaultTickSpacing', 'defaultFeeManager', 'setDefaultTickSpacing', 'setDefaultFeeManager', 'transferFactoryOwnership']) {
        expect(Object.keys(legacy).some(k => k.startsWith(`${fn}(`)), fn).to.equal(false);
      }
    });

    it('matches VinuSwap roles by contract name, so one name per generation', () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vinu-roles-'));
      try {
        fs.mkdirSync(path.join(root, 'tokens'));
        fs.cpSync(path.join(ROOT, 'registry'), path.join(root, 'registry'), { recursive: true });
        fs.cpSync(path.join(ROOT, 'contracts', 'vinuswap'), path.join(root, 'contracts', 'vinuswap'), { recursive: true });
        const infoPath = path.join(root, 'contracts', 'vinuswap', 'info.json');
        const info = JSON.parse(fs.readFileSync(infoPath, 'utf8'));
        const legacy = info.contracts.find(c => c.name === 'Controller' && c.generation === 'legacy-2024-06');
        info.contracts.push({ ...legacy, artifact: 'Controller', address: '0x0000000000000000000000000000000000000001' });
        fs.writeFileSync(infoPath, JSON.stringify(info));
        expect(() => loadRegistry(root)).to.throw('vinuswap legacy-2024-06: more than one Controller on chain 207');
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it('keeps legacy VinuSwap rows ahead of current ones in info.json', () => {
      // VinuSwap-Frontend's registry:sync resolves info.json rows by name with a
      // last-wins Map and no generation filter. Legacy rows must come first so
      // that reader still gets the current addresses until it migrates.
      const info = JSON.parse(fs.readFileSync(path.join(ROOT, 'contracts', 'vinuswap', 'info.json'), 'utf8'));
      const byName = new Map(info.contracts.filter(c => c.chainId === 207).map(c => [c.name, c.address]));
      for (const [role, name] of Object.entries(model.vinuswap.contractRoles)) {
        expect(byName.get(name), name).to.equal(model.vinuswap.deployments.current[role]);
      }
    });
  });

  describe('off-chain checks', () => {
    it('pass on the committed registry', () => {
      expect(pv.checkRegistry(model, ROOT)).to.deep.equal([]);
    });

    it('reject an address that is not EIP-55 checksummed', () => {
      const m = clone(model);
      m.tokens[0].address = m.tokens[0].address.toLowerCase();
      expect(pv.checkChecksums(m).join('\n')).to.match(/not EIP-55 checksummed/);
    });

    it('reject a duplicate symbol on the same chain', () => {
      const m = clone(model);
      m.tokens[1].symbol = m.tokens[0].symbol;
      expect(pv.checkDuplicates(m).join('\n')).to.match(/token symbol .* duplicates/);
    });

    it('reject a duplicate chain id', () => {
      const m = clone(model);
      m.chains.push({ ...m.chains[0], key: 'other' });
      expect(pv.checkDuplicates(m).join('\n')).to.match(/chain other id 207 duplicates/);
    });

    it('reject a duplicate token address', () => {
      const m = clone(model);
      m.tokens.push({ ...m.tokens[0], symbol: 'COPY' });
      expect(pv.checkDuplicates(m).join('\n')).to.match(/duplicates token/);
    });

    it('reject a blacklisted token that is also verified, naming the address and both files', () => {
      const m = clone(model);
      const t = m.tokens[0];
      // Compared case-insensitively: the blacklist row spells the address in lowercase.
      m.blacklistedTokens.push({ ...t, address: t.address.toLowerCase(), status: 'blacklisted', reason: 'other' });
      const errors = pv.checkDuplicates(m).filter(e => /is also a verified token/.test(e));
      expect(errors).to.have.length(1);
      expect(errors[0]).to.include(t.address.toLowerCase()).and.include('registry/token-blacklist.json')
        .and.include(`tokens/${t.address}/${t.address}.json`);
    });

    it('allow the same address verified on one chain and blacklisted on another', () => {
      const m = clone(model);
      const t = m.tokens.find(v => v.chainId === 207);
      m.blacklistedTokens.push({ ...t, chainId: 206, status: 'blacklisted', reason: 'other' });
      expect(pv.checkDuplicates(m).filter(e => /is also a verified token/.test(e))).to.deep.equal([]);
    });

    it('reports a token in both lists as blacklisted: the blacklist wins (fails safe)', async () => {
      const ts = require('typescript');
      const m = clone(model);
      const t = m.tokens.find(v => v.chainId === 207);
      m.blacklistedTokens.push({ ...t, status: 'blacklisted', reason: 'other' });
      const js = ts.transpileModule(generateSources(m)['tokens.mts'], { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vinu-status-'));
      try {
        const file = path.join(dir, 'tokens.mjs');
        fs.writeFileSync(file, js);
        const tokens = await import(pathToFileURL(file).href);
        expect(tokens.getTokenStatus(207, t.address)).to.equal('blacklisted');
        expect(tokens.isBlacklistedToken(207, t.address.toLowerCase())).to.equal(true);
        expect(tokens.getToken(207, t.address).address).to.equal(t.address);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('reject a counterfeit that impersonates a non-registry token', () => {
      const m = clone(model);
      m.blacklistedTokens.find(t => t.impersonates).impersonates = '0x000000000000000000000000000000000000dEaD';
      expect(pv.checkDuplicates(m).join('\n')).to.match(/not a verified token/);
    });

    it('reject an ABI that does not parse', () => {
      const m = clone(model);
      m.abis.vinuswap.VinuSwapFactory = [{ type: 'function', name: 'f', inputs: [{ type: 'uint7' }] }];
      expect(pv.checkAbis(m).join('\n')).to.match(/VinuSwapFactory_abi\.json: does not parse/);
    });

    it('reject a current VinuSwap deployment missing a role', () => {
      const m = clone(model);
      delete m.vinuswap.deployments.current.quoter;
      expect(pv.checkVinuswap(m).join('\n')).to.match(/no quoter/);
    });

    it('reject a fee tier that does not record the current generation', () => {
      const m = clone(model);
      delete m.vinuswap.feeTiers[1].tickSpacing.current;
      expect(pv.checkVinuswap(m).join('\n')).to.match(/fee tier 2500: tickSpacing has no current entry/);
    });

    it('reject a fee tier for a generation with no contracts', () => {
      const m = clone(model);
      m.vinuswap.feeTiers[0].tickSpacing['legacy-1999-01'] = 1;
      expect(pv.checkVinuswap(m).join('\n')).to.match(/legacy-1999-01 has no contracts/);
    });

    it('reject registry JSON that breaks its schema', () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vinu-registry-'));
      try {
        fs.cpSync(path.join(ROOT, 'schemas'), path.join(tmp, 'schemas'), { recursive: true });
        // Every source in SOURCES must exist, so copy each folder they live in.
        for (const dir of new Set(pv.SOURCES.map(([source]) => source.split('/')[0]))) {
          fs.cpSync(path.join(ROOT, dir), path.join(tmp, dir), { recursive: true });
        }
        const file = path.join(tmp, 'registry', 'vinuswap.json');
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        data.feeTiers[0].tickSpacing = { current: -1 };
        fs.writeFileSync(file, JSON.stringify(data));
        expect(pv.checkSchemas(tmp).join('\n')).to.match(/registry\/vinuswap\.json\/feeTiers\/0\/tickSpacing/);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('poolInitCodeHash reproduces a current-factory pool address (CREATE2)', () => {
      // 0x2a37...bc6F is a current-factory 0.05% pool: VIR look-alike / WVC.
      const [token0, token1] = [
        '0x6BC30Ebb0A095A590D6d351C4065A922e0214d00',
        '0xEd8c5530a0A086a12f57275728128a60DFf04230',
      ];
      const salt = keccak256(AbiCoder.defaultAbiCoder().encode(['address', 'address', 'uint24'], [token0, token1, 500]));
      const pool = getCreate2Address(model.vinuswap.deployments.current.factory, salt, model.vinuswap.poolInitCodeHash);
      expect(pool).to.equal('0x2a37AD012f5B6638f58445CA596d778cE4d1bc6F');
    });

    describe('VinuSwap pools (#114)', () => {
      const VINU = '0x00c1E515EA9579856304198EFb15f525A0bb50f6';
      const WVC = '0xEd8c5530a0A086a12f57275728128a60DFf04230';
      const USDT = '0xC0264277fcCa5FCfabd41a8bC01c1FcAF8383E41';
      const ETH = '0xDd4b9b3Ce03faAbA4a3839c8B5023b7792be6e2C';
      const create2 = (factory, t0, t1, fee, hash) =>
        getCreate2Address(factory, keccak256(AbiCoder.defaultAbiCoder().encode(['address', 'address', 'uint24'], [t0, t1, fee])), hash);
      // Every pool the two legacy factories created (their PoolCreated events), all pairing
      // registry tokens.
      const LEGACY = [
        ['legacy-2024-06', '0xd50ee26F62B1825d14e22e23747939D96746434c', VINU, WVC, 2500],
        ['legacy-2024-06', '0x8d713bC2d35327B536A8B2CCec9392e57C0D04B4', ETH, WVC, 2500],
        ['legacy-2024-06', '0xfD763943f628e125CEE3D8d85DC0fc7098355d16', VINU, ETH, 2500],
        ['legacy-2024-06', '0xa97FA6E9A764306107F2103a2024Cfe660c5dA33', USDT, WVC, 2500],
        ['legacy-2024-06', '0x3AefC7Ff49ad0CB62A71BFF3DA8444BA1eA7b9EA', VINU, USDT, 2500],
        ['legacy-2024-09', '0x3424b0dd7715C8db92414DB0c5A9E5FA0D51cCb5', VINU, USDT, 2500],
      ];

      it('derives each legacy pool from its own factory and init code hash (CREATE2 fixtures)', () => {
        const v = model.vinuswap;
        expect(v.poolInitCodeHashes.current).to.equal(v.poolInitCodeHash);
        for (const [generation, address, a, b, fee] of LEGACY) {
          const [t0, t1] = a.toLowerCase() < b.toLowerCase() ? [a, b] : [b, a];
          expect(create2(v.deployments[generation].factory, t0, t1, fee, v.poolInitCodeHashes[generation]), address).to.equal(address);
          // The current factory's hash derives none of them.
          expect(create2(v.deployments[generation].factory, t0, t1, fee, v.poolInitCodeHash)).to.not.equal(address);
        }
        expect(v.deployments['legacy-2024-06'].factory).to.equal('0x822F75e07E54C7168C7b962fC5155c77A91b5939');
        expect(v.deployments['legacy-2024-09'].factory).to.equal('0x9070A6cf592C2602A5d1DA35fc656577f42454C5');
      });

      it('lists all six legacy pools and 37 current ones, each pairing two registry tokens', () => {
        const pools = model.vinuswap.pools;
        expect(pools).to.have.length(43);
        expect(pools.filter(p => p.generation === 'current')).to.have.length(37);
        expect(pools.filter(p => p.generation !== 'current').map(p => [p.generation, p.address]))
          .to.have.deep.members(LEGACY.map(([g, a]) => [g, a]));
        const registry = new Set(model.tokens.map(t => t.address.toLowerCase()));
        for (const p of pools) {
          expect(registry.has(p.token0.toLowerCase()) && registry.has(p.token1.toLowerCase()), p.address).to.equal(true);
          expect(p.token0.toLowerCase() < p.token1.toLowerCase(), p.address).to.equal(true);
        }
      });

      it('leaves out the pools that pair a blacklisted or unlisted token', () => {
        const listed = new Set(model.vinuswap.pools.map(p => p.address.toLowerCase()));
        for (const address of [
          '0x8CaDD87154b69DE759D9Ac8C5294206a82E4E393', // TEST (blacklisted test token) / WVC
          '0xe4311250c2f8d334D32cd091B6e83AbEa11816c4', // TT (blacklisted test token) / WVC
          '0x2a37AD012f5B6638f58445CA596d778cE4d1bc6F', // counterfeit VIR / WVC, also a blacklisted pool
          '0x37505732b9d5Caf6462f2Dd514d69d89E505297D', // counterfeit WVC 0xb764…767b / USDT
          '0x6F69De499d58b283598761c522E9a6Ab372B5B7a', // counterfeit WVC / USDT
          '0x41435d7218B8e0eDF86571aEf4502B043e6aF581', // counterfeit WVC / USDT
          '0x5b557400486209765ef1Ac09e85e05149CB341B2', // VINU / counterfeit WVC
          '0xa4C37205203e77744D206D0950895e56A1C72901', // VINU / counterfeit WVC
          '0xb7Fe447b8e6a27F1CE529D62E071B72caB7155be', // VINU / counterfeit WVC
          '0x46178e48752c5498dF3B3491085e22012cabB82F', // VINU / ORE (not a registry token)
        ]) {
          expect(listed.has(address.toLowerCase()), address).to.equal(false);
        }
      });

      it('rejects a pool row its factory would not create, or one with an unlisted token', () => {
        const withPool = patch => {
          const m = loadRegistry(ROOT);
          m.vinuswap.pools = [{ ...m.vinuswap.pools[0], ...patch }];
          return pv.checkVinuswap(m).join('\n');
        };
        expect(withPool({})).to.equal('');
        const otherFee = model.vinuswap.pools[0].fee === 500 ? 3000 : 500;
        expect(withPool({ fee: otherFee })).to.match(/derives 0x[0-9a-fA-F]{40} .* not 0x/);
        expect(withPool({ generation: 'legacy-2024-06' })).to.match(/legacy-2024-06 factory .* derives/);
        expect(withPool({ token0: '0x6BC30Ebb0A095A590D6d351C4065A922e0214d00' })).to.match(/token0 0x6BC30Ebb.* is not a registry token/);
        const first = model.vinuswap.pools[0];
        expect(withPool({ token0: first.token1, token1: first.token0 })).to.match(/token0 must be the lower address/);
        expect(withPool({ fee: 123 })).to.match(/fee 123 is not a recorded fee tier/);
        const m = loadRegistry(ROOT);
        m.vinuswap.poolInitCodeHashes = { ...m.vinuswap.poolInitCodeHashes, current: '0x' + '00'.repeat(32) };
        expect(pv.checkVinuswap(m).join('\n')).to.match(/poolInitCodeHashes.current .* differs from poolInitCodeHash/);
      });

      it('rejects a hash without a factory, a factory without a hash, and pools it cannot derive', () => {
        const fresh = () => loadRegistry(ROOT);
        const first = model.vinuswap.pools[0];
        // A hash for a generation with no factory.
        let m = fresh();
        m.vinuswap.poolInitCodeHashes = { ...m.vinuswap.poolInitCodeHashes, 'legacy-1999-01': '0x' + '11'.repeat(32) };
        expect(pv.checkVinuswap(m)).to.include('vinuswap poolInitCodeHashes.legacy-1999-01: generation legacy-1999-01 has no factory');
        // A factory with no hash (here the legacy-2024-09 pool is removed too, so only the hash is
        // missing).
        m = fresh();
        delete m.vinuswap.poolInitCodeHashes['legacy-2024-09'];
        m.vinuswap.pools = m.vinuswap.pools.filter(p => p.generation !== 'legacy-2024-09');
        expect(pv.checkVinuswap(m)).to.deep.equal(['vinuswap generation legacy-2024-09 has a factory but no poolInitCodeHashes entry']);
        // A pool on another chain.
        m = fresh();
        m.vinuswap.pools = [{ ...first, chainId: 206 }];
        expect(pv.checkVinuswap(m).join('\n')).to.include(`vinuswap pool ${first.address} (${first.generation}): chain 206, but VinuSwap is on 207`);
        // A pool whose generation has no hash, or no factory.
        m = fresh();
        delete m.vinuswap.poolInitCodeHashes['legacy-2024-09'];
        const legacy = m.vinuswap.pools.find(p => p.generation === 'legacy-2024-09');
        m.vinuswap.pools = [legacy];
        expect(pv.checkVinuswap(m)).to.include(`vinuswap pool ${legacy.address} (legacy-2024-09): generation legacy-2024-09 has no pool init code hash`);
        m = fresh();
        m.vinuswap.pools = [{ ...first, generation: 'legacy-1999-01' }];
        expect(pv.checkVinuswap(m)).to.include(`vinuswap pool ${first.address} (legacy-1999-01): generation legacy-1999-01 has no factory`);
        // A row whose address cannot be derived (a malformed hash) is an error, not a crash.
        m = fresh();
        m.vinuswap.poolInitCodeHashes = { ...m.vinuswap.poolInitCodeHashes, 'legacy-2024-09': '0x1234' };
        m.vinuswap.pools = [legacy];
        expect(pv.checkVinuswap(m).join('\n')).to.match(new RegExp(`vinuswap pool ${legacy.address} \\(legacy-2024-09\\): cannot derive its address: `));
      });

      it('VinuswapGeneration lists only the generations with a factory', () => {
        const m = loadRegistry(ROOT);
        expect(generateSources(m)['types.mts']).to.include("export type VinuswapGeneration = 'current' | 'legacy-2024-09' | 'legacy-2024-06';");
        delete m.vinuswap.deployments['legacy-2024-09'].factory;
        expect(generateSources(m)['types.mts']).to.include("export type VinuswapGeneration = 'current' | 'legacy-2024-06';");
      });

      it('schema: rejects a bad pool row and a missing or partial poolInitCodeHashes', () => {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vinu-pools-'));
        try {
          for (const dir of new Set(['schemas', ...pv.SOURCES.map(([source]) => source.split('/')[0])])) {
            fs.cpSync(path.join(ROOT, dir), path.join(tmp, dir), { recursive: true });
          }
          const errorsWith = (name, change) => {
            const file = path.join(tmp, 'registry', name);
            const text = fs.readFileSync(file, 'utf8');
            const data = JSON.parse(text);
            change(data);
            fs.writeFileSync(file, JSON.stringify(data));
            const errors = pv.checkSchemas(tmp, { sourcesOnly: true }).join('\n');
            fs.writeFileSync(file, text);
            return errors;
          };
          const pool = change => errorsWith('vinuswap-pools.json', d => change(d.pools[0]));
          const at = 'registry/vinuswap-pools.json/pools/0';
          expect(pool(() => {})).to.equal('');
          expect(pool(p => { p.tickSpacing = -7; })).to.equal(`${at}/tickSpacing: must be >= 1`);
          expect(pool(p => { p.fee = 0; })).to.equal(`${at}/fee: must be >= 1`);
          expect(pool(p => { p.generation = 'old'; })).to.match(new RegExp(`^${at}/generation: must match pattern`));
          expect(pool(p => { p.token0 = '0x1234'; })).to.match(new RegExp(`^${at}/token0: must match pattern`));
          expect(pool(p => { delete p.token1; })).to.equal(`${at}: must have required property 'token1'`);
          expect(pool(p => { p.liquidity = 1; })).to.equal(`${at}: must NOT have additional properties`);
          const facts = change => errorsWith('vinuswap.json', change);
          expect(facts(d => { delete d.poolInitCodeHashes; })).to.equal("registry/vinuswap.json: must have required property 'poolInitCodeHashes'");
          expect(facts(d => { delete d.poolInitCodeHashes.current; })).to.equal("registry/vinuswap.json/poolInitCodeHashes: must have required property 'current'");
        } finally {
          fs.rmSync(tmp, { recursive: true, force: true });
        }
      });

      it('rejects a pool address, token0 or token1 that is not checksummed', () => {
        const first = model.vinuswap.pools[0];
        for (const [field, label] of [
          ['address', `vinuswap pool ${first.address.toLowerCase()} (${first.generation})`],
          ['token0', `vinuswap pool ${first.address} token0`],
          ['token1', `vinuswap pool ${first.address} token1`],
        ]) {
          const m = loadRegistry(ROOT);
          m.vinuswap.pools = [{ ...first, [field]: first[field].toLowerCase() }];
          expect(pv.checkChecksums(m), field).to.deep.equal([`${label}: ${first[field].toLowerCase()} is not EIP-55 checksummed (expected ${first[field]})`]);
        }
      });

      it('rejects a listed pool that is also a contract row', () => {
        const m = loadRegistry(ROOT);
        const row = m.projects.vinuswap.contracts.find(c => c.chainId === 207);
        m.vinuswap.pools = [{ ...m.vinuswap.pools[0], address: row.address }];
        expect(pv.checkDuplicates(m).join('\n')).to.include(`vinuswap pool ${row.address} is a registry contract`);
      });

      it('rejects a listed pool that is blacklisted or repeated', () => {
        const m = loadRegistry(ROOT);
        m.vinuswap.pools = [...m.vinuswap.pools, m.vinuswap.pools[0]];
        expect(pv.checkDuplicates(m).join('\n')).to.match(/vinuswap pool 0x[0-9a-fA-F]{40} duplicates/);
        const b = loadRegistry(ROOT);
        b.vinuswap.poolBlacklist = [...b.vinuswap.poolBlacklist, { chainId: 207, address: b.vinuswap.pools[0].address, reason: 'other' }];
        expect(pv.checkDuplicates(b).join('\n')).to.match(/is blacklisted/);
      });
    });
  });

  // A tiny assembler for bytecode fixtures: parts are hex strings, { label } marks a
  // JUMPDEST, and { to } is a PUSH2 of that label's offset.
  function asm(...parts) {
    const flat = parts.flat(Infinity);
    const offsets = {};
    let size = 0;
    for (const p of flat) {
      if (typeof p === 'string') size += p.length / 2;
      else if (p.label) { offsets[p.label] = size; size += 1; }
      else size += 3;
    }
    return '0x' + flat.map(p => (typeof p === 'string' ? p : p.label ? '5b' : '61' + offsets[p.to].toString(16).padStart(4, '0'))).join('');
  }
  const sel = name => keccak256(Buffer.from(`${name}()`)).slice(2, 10);
  // solc's dispatcher guard, PUSH1 4 CALLDATASIZE LT PUSH1 0 JUMPI: short calldata jumps away.
  const GUARD = '6004' + '36' + '10' + '6000' + '57';
  // The guard, then PUSH1 0 CALLDATALOAD PUSH1 0xe0 SHR: the calldata selector on top of the stack.
  const SELECTOR = GUARD + '6000' + '35' + '60e0' + '1c';
  const REVERT = '6000' + '80' + 'fd';
  // DUP1 PUSH4 sel EQ PUSH2 dest JUMPI (legacy codegen's case)
  const cases = (names, to = 'body') => names.map(n => ['80', '63' + (n.length === 8 ? n : sel(n)), '14', { to }, '57']);
  const BODY = [{ label: 'body' }, '00'];

  describe('ABI selector coverage', () => {
    const abi = [
      { type: 'function', name: 'stakedToken', inputs: [], outputs: [{ type: 'address' }], stateMutability: 'view' },
      { type: 'function', name: 'rewardToken', inputs: [], outputs: [{ type: 'address' }], stateMutability: 'view' },
      // selector 0x00115269: solc pushes it with PUSH3, so the leading zero byte is absent
      { type: 'function', name: 'forceTokenSnapshotCheck', inputs: [{ type: 'address' }], outputs: [], stateMutability: 'nonpayable' },
      { type: 'event', name: 'Deposit', inputs: [{ type: 'address', indexed: true }], anonymous: false },
    ];
    // Solidity metadata: a CBOR map and its length in the last two bytes. REAL_METADATA is VitaInu's
    // (solc 0.8.18): {ipfs: <34 bytes>, solc: 0x000812}.
    const REAL_METADATA = 'a26469706673582212209d4fb54d6e64e32b2c832f7839e3f18a5e67b4affea29555725815fd3f22200b64736f6c63430008120033';

    it('finds PUSH4 and zero-led PUSH3 selectors and ignores events', () => {
      // cc7a262e = stakedToken(), 0x115269 = forceTokenSnapshotCheck(address) via PUSH3
      const code = asm(SELECTOR, cases(['cc7a262e']), '80', '62115269', '14', { to: 'body' }, '57', REVERT, BODY);
      expect(pv.selectorCoverage(abi, code)).to.deep.equal({
        present: ['stakedToken', 'forceTokenSnapshotCheck'],
        missing: ['rewardToken'],
        total: 3,
      });
    });

    it('reports every function missing for empty code', () => {
      expect(pv.selectorCoverage(abi, '0x')).to.deep.equal({ present: [], missing: ['stakedToken', 'rewardToken', 'forceTokenSnapshotCheck'], total: 3 });
    });

    it('reads push data as data, never as instructions', () => {
      // PUSH5 0xacc7a262ef: stakedToken's bytes inside a wider push are no 4-byte constant.
      expect(pv.selectorCoverage(abi, asm(SELECTOR, '64acc7a262ef', REVERT)).present).to.deep.equal([]);
      expect([...pv.pushedSelectors('0x64acc7a262ef')]).to.deep.equal([]); // PUSH5 is no selector-width constant
      // The bytes `63 cc7a262e` (PUSH4 stakedToken) as the data of a PUSH32 are skipped whole.
      expect(pv.selectorCoverage(abi, asm(SELECTOR, '7f' + '63cc7a262e'.padEnd(64, '0'), REVERT)).present).to.deep.equal([]);
      // A push cut off by the end of the code is no constant: padded, `63 115269` would read as
      // forceTokenSnapshotCheck (Opus R42-2, Codex WH-AI R43 4).
      expect([...pv.pushedSelectors('0x63115269')]).to.deep.equal([]);
      expect(pv.selectorCoverage(abi, '0x63115269').present).to.deep.equal([]);
      // PUSH4 0xff115269 is not forceTokenSnapshotCheck (0x00115269): the value must agree in all four bytes.
      expect(pv.selectorCoverage(abi, asm(SELECTOR, '63ff115269', REVERT)).present).to.deep.equal([]);
    });

    it('pads shorter pushes to four bytes, so selectors with leading zero bytes are found', () => {
      expect([...pv.pushedSelectors('0x6211526961abcd60015f')]).to.deep.equal(['00115269', '0000abcd', '00000001', '00000000']);
    });

    it('scans the metadata too, so a selector in code that looks like metadata is found', () => {
      // A real trailer after the code leaves the code's selectors as they are.
      expect(pv.selectorCoverage(abi, '0x63cc7a262e50' + REAL_METADATA).present).to.deep.equal(['stakedToken']);
      // The trailer itself is scanned: `63 cc7a262e` in place of five bytes of a real IPFS hash reads
      // as stakedToken (the documented limit). The removed decoder skipped it (Codex WH-AI R47 1).
      const hashed = REAL_METADATA.replace('9d4fb54d6e', '63cc7a262e');
      expect(pv.selectorCoverage(abi, '0x5f5ffd' + hashed).present).to.deep.equal(['stakedToken']);
      // Rounds 43 to 46: code shaped like a solc metadata trailer hid a real PUSH4 from the metadata
      // decoder this scan used to have (Codex WH-AI R43 1, R44 1, R45 1, R46 2; Neon substitute R14 1;
      // Opus R42-2, R44-2, R45-1, R45-3). With the whole code scanned, each one is found.
      for (const [code, selector] of [
        ['0x60a05063cc7a262e50610009', 'cc7a262e'],
        ['0x600456a05b63cc7a262e50000009', 'cc7a262e'],
        ['0x60a063cc7a262e500007', 'cc7a262e'],
        ['0x66a164736f6c636563cc7a262e000c', 'cc7a262e'],
        ['0x600a56a164736f6c63465b63cc7a262e000d', 'cc7a262e'],
        ['0x600b56a1646970667358225b63cc7a262e' + '00'.repeat(28) + '002a', 'cc7a262e'],
        ['0x69b80165627a7a72305820' + '63cc7a262e' + '00'.repeat(27) + '002a', 'cc7a262e'],
        ['0x69a2646970667358220000' + '63cc7a262e' + '00'.repeat(27) + '64736f6c63430008130033', 'cc7a262e'],
        ['0x60003560e01c601056a264736f6c63435b63cc646970667358221220aabb5014602457005b' + '00'.repeat(23) + '0033', 'cc646970'],
        ['0x6da164736f6c636f302e382e33312b636f6d6d69742e610016', '6f6d6d69'],
        ['0x66a164736f6c634363cc7a000a', 'cc7a000a'],
      ]) {
        expect([...pv.pushedSelectors(code)], code).to.include(selector);
      }
    });

    it('counts a selector found in any of several codes (a proxy shell and its implementation)', () => {
      const shell = asm(SELECTOR, cases(['cc7a262e']), REVERT, BODY);
      const impl = asm(SELECTOR, cases([sel('rewardToken')]), REVERT, BODY);
      expect(pv.selectorCoverage(abi, [shell, impl])).to.deep.equal({
        present: ['stakedToken', 'rewardToken'],
        missing: ['forceTokenSnapshotCheck'],
        total: 3,
      });
    });

    it('classifies coverage: under half wrong, any missing incomplete', () => {
      expect(pv.classifyCoverage({ present: ['a'], missing: ['b', 'c'], total: 3 })).to.equal('wrong');
      expect(pv.classifyCoverage({ present: ['a'], missing: ['b'], total: 2 })).to.equal('incomplete');
      expect(pv.classifyCoverage({ present: ['a', 'b', 'c'], missing: ['d'], total: 4 })).to.equal('incomplete');
      expect(pv.classifyCoverage({ present: ['a', 'b'], missing: [], total: 2 })).to.equal('ok');
      expect(pv.classifyCoverage({ present: [], missing: [], total: 0 })).to.equal('ok');
    });
  });

  describe('live ABI check against a fake RPC', () => {
    // These fakes tell chains apart by URL, so RPC overrides and a strict-testnet setting from the
    // environment must not apply to any test here (Codex review of #131, 8 and R2 2).
    const ENV = ['VINUCHAIN_MAINNET_RPC_URL', 'VINUCHAIN_TESTNET_RPC_URL', 'ONCHAIN_STRICT_TESTNET'];
    let savedEnv;
    beforeEach(() => {
      savedEnv = Object.fromEntries(ENV.map(k => [k, process.env[k]]));
      ENV.forEach(k => delete process.env[k]);
    });
    afterEach(() => {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    });
    const fn = name => ({ type: 'function', name, inputs: [], outputs: [], stateMutability: 'view' });
    const abi = ['a', 'b', 'c', 'd'].map(fn);
    const codeWith = names => asm(SELECTOR, cases(names), REVERT, BODY);

    // `blockNumber` answers the nth eth_blockNumber call (from 1).
    function run(contracts, codes, storage = {}, { blockNumber = () => '0x1', ...options } = {}) {
      let blockNumberCalls = 0;
      const fetchImpl = async (url, init) => {
        const { method, params } = JSON.parse(init.body);
        let result;
        if (method === 'eth_chainId') result = '0xcf';
        else if (method === 'eth_blockNumber') result = blockNumber(++blockNumberCalls);
        else if (method === 'eth_getCode') result = codes[params[0].toLowerCase()] || '0x';
        else if (method === 'eth_getStorageAt') result = storage[params[0].toLowerCase()] || '0x' + '0'.repeat(64);
        else throw new Error(`unexpected ${method}`);
        return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result }) };
      };
      const model = {
        chains: [{ id: 207, rpcUrls: ['https://fake.invalid'], contracts: {} }],
        projects: { t: { contracts } },
        abis: { t: { X: abi } },
        blacklistedTokens: [],
        vinuswap: { chainId: 0, poolBlacklist: [] },
      };
      const warnings = [];
      return pv
        .checkRegistryLive(model, { fetchImpl, paceMs: 0, warn: w => warnings.push(w), ...options })
        .then(errors => ({ errors, warnings, blockNumberCalls }));
    }
    const row = (address, code, extra = {}) => ({
      name: 'X', artifact: 'X', chainId: 207, address, codeHash: keccak256(code), ...extra,
    });

    it('rejects a deployBlock after the chain head, and reads the head only when a row has one', async () => {
      // The fake chain's head is block 1.
      const code = codeWith(['a', 'b', 'c', 'd']);
      const A = '0x' + '0a'.repeat(20);
      const B = '0x' + '0b'.repeat(20);
      // Without a deployBlock, the head is read only by the RPC probes; with any number of them,
      // once more for the chain, not once per row.
      const none = await run([row(A, code), row(B, code)], { [A]: code, [B]: code });
      expect(none.errors).to.deep.equal([]);
      const ok = await run([row(A, code, { deployBlock: 1 }), row(B, code, { deployBlock: 1 })], { [A]: code, [B]: code });
      expect(ok.errors).to.deep.equal([]);
      expect(ok.blockNumberCalls).to.equal(none.blockNumberCalls + 1);
      const one = await run([row(A, code, { deployBlock: 1 }), row(B, code)], { [A]: code, [B]: code });
      expect(one.errors).to.deep.equal([]);
      expect(one.blockNumberCalls).to.equal(none.blockNumberCalls + 1);
      const late = await run([row(A, code, { deployBlock: 2 })], { [A]: code });
      expect(late.errors).to.deep.equal([`t/X ${A} (chain 207): deployBlock 2 is after the chain head 1`]);
    });

    it('does not log a row with a bad deployBlock as ok, and still checks its code and ABI', async () => {
      const code = codeWith(['a', 'b', 'c', 'd']);
      const A = '0x' + '0a'.repeat(20);
      const B = '0x' + '0b'.repeat(20);
      const lines = [];
      await run([row(A, code, { deployBlock: 2 }), row(B, code, { deployBlock: 1 })], { [A]: code, [B]: code }, {}, { log: l => lines.push(l) });
      expect(lines).to.not.include(`ok   t/X ${A} (chain 207)`);
      expect(lines).to.include(`ok   t/X ${B} (chain 207)`);
      expect(lines.filter(l => l === 'ok   t/X ABI 4/4 selectors (chain 207)')).to.have.length(2);
      const both = await run([row(A, code, { deployBlock: 2, codeHash: '0x' + '00'.repeat(32) })], { [A]: code });
      expect(both.errors).to.have.length(2);
    });

    it('stops on a malformed chain head rather than comparing deployBlock with NaN', async () => {
      const code = codeWith(['a', 'b', 'c', 'd']);
      const A = '0x' + '0a'.repeat(20);
      const probes = (await run([row(A, code)], { [A]: code })).blockNumberCalls;
      const failure = blockNumber => run([row(A, code, { deployBlock: 1 })], { [A]: code }, {}, { blockNumber }).then(() => null, e => e);
      // Good for the probes, malformed when the head is read.
      const late = await failure(n => (n > probes ? '0x' : '0x1'));
      expect(late.message).to.equal('expected hex quantity, got "0x"');
      expect(late.checking).to.equal('the chain 207 head block');
      // Malformed from the start: the endpoint fails its health check.
      const early = await failure(() => '0x');
      expect(early.message).to.match(/failed health checks: .*expected hex quantity, got "0x"/);
    });

    // A fake mainnet RPC for the pool checks. Multicall3 aggregate3 calls are unpacked: a
    // getPool(a, b, fee) is answered from `pools` (zero when absent); any other inner call from
    // `answers`, keyed `${to}:${selector}`, where a missing key answers nothing (no code) and null
    // fails the call (with return data that would decode, so a check that ignores success would
    // read it). A getPool set to null in `pools` fails the same way. Every inner call is recorded
    // in `calls` as { to, selector, key, allowFailure }, and each aggregate3 call's size in
    // `batches`.
    const poolRpc = ({ MC, answers = {}, pools = {}, calls = [], batches = [] }) => {
      const { id: sigId } = require('ethers');
      const coder = AbiCoder.defaultAbiCoder();
      const sel = sig => sigId(sig).slice(0, 10);
      const getPoolSel = sel('getPool(address,address,uint24)');
      return async (url, init) => {
        const { method, params } = JSON.parse(init.body);
        let result;
        if (method === 'eth_chainId') result = '0xcf';
        else if (method === 'eth_blockNumber') result = '0x1';
        else if (method === 'eth_getCode') result = '0x6000';
        else if (method === 'eth_getStorageAt') result = '0x' + '0'.repeat(64); // not a proxy
        else if (method === 'eth_call' && params[0].to.toLowerCase() === MC.toLowerCase()) {
          expect(params[0].data.slice(0, 10)).to.equal(sel('aggregate3((address,bool,bytes)[])'));
          const [inner] = coder.decode(['(address,bool,bytes)[]'], '0x' + params[0].data.slice(10));
          batches.push(inner.length);
          result = coder.encode(['(bool,bytes)[]'], [inner.map(([to, allowFailure, data]) => {
            const selector = data.slice(0, 10);
            let key = `${to.toLowerCase()}:${selector}`;
            let answer;
            if (selector === getPoolSel) {
              const [a, b, fee] = coder.decode(['address', 'address', 'uint24'], '0x' + data.slice(10));
              key = `${to.toLowerCase()}:${a.toLowerCase()}:${b.toLowerCase()}:${fee}`;
              answer = pools[key] === null ? null : coder.encode(['address'], [pools[key] || '0x' + '0'.repeat(40)]);
            } else answer = answers[key];
            calls.push({ to: to.toLowerCase(), selector, key, allowFailure });
            if (answer === null) return [false, '0x' + '0'.repeat(62) + '2a'];
            return [true, answer === undefined ? '0x' : answer];
          })]);
        }
        if (result === undefined) throw new Error(`unexpected ${method} ${JSON.stringify(params)}`);
        return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result }) };
      };
    };

    it('reads each listed pool on chain through Multicall3: factory, tokens, fee, tick spacing and getPool (#114)', async () => {
      const { id: sigId } = require('ethers');
      const coder = AbiCoder.defaultAbiCoder();
      const MC = '0x' + 'cc'.repeat(20);
      const F = '0x' + 'f1'.repeat(20);
      const P = '0x' + 'a1'.repeat(20);
      const T0 = '0x' + '01'.repeat(20);
      const T1 = '0x' + '02'.repeat(20);
      const sel = sig => sigId(sig).slice(0, 10);
      const pool = { chainId: 207, address: P, generation: 'current', token0: T0, token1: T1, fee: 500, tickSpacing: 10 };
      const check = async (live, extra = {}) => {
        const enc = (type, v) => (v === undefined || v === null ? v : coder.encode([type], [v]));
        const answers = {
          [`${P}:${sel('factory()')}`]: enc('address', live.factory),
          [`${P}:${sel('token0()')}`]: enc('address', live.token0),
          [`${P}:${sel('token1()')}`]: enc('address', live.token1),
          [`${P}:${sel('fee()')}`]: enc('uint24', live.fee),
          [`${P}:${sel('tickSpacing()')}`]: enc('int24', live.tickSpacing),
          ...(extra.raw || {}),
        };
        const calls = [];
        const batches = [];
        const logs = [];
        const errors = await pv.checkRegistryLive({
          chains: [{ id: 207, rpcUrls: ['https://fake.invalid'], contracts: { multicall3: { address: MC, codeHash: keccak256('0x6000') } } }],
          projects: {}, abis: {}, blacklistedTokens: [],
          vinuswap: { chainId: 0, poolBlacklist: [], pools: extra.only || [pool, ...(extra.pools || [])], deployments: { current: { factory: F } } },
        }, { fetchImpl: poolRpc({ MC, answers, pools: { [`${F}:${T0}:${T1}:500`]: live.getPool }, calls, batches }), paceMs: 0, warn() {}, log: l => logs.push(l) });
        return { errors, calls, batches, logs };
      };
      const good = { factory: F, token0: T0, token1: T1, fee: 500, tickSpacing: 10, getPool: P };
      const ok = await check(good);
      expect(ok.errors).to.deep.equal([]);
      expect(ok.logs).to.include(`ok   vinuswap pool ${P} (current)`);
      // Six reads per pool, all in one aggregate3 call, each allowed to fail.
      expect(ok.calls.map(c => [c.to, c.selector, c.allowFailure])).to.deep.equal([
        [P, sel('factory()'), true], [P, sel('token0()'), true], [P, sel('token1()'), true],
        [P, sel('fee()'), true], [P, sel('tickSpacing()'), true], [F, sel('getPool(address,address,uint24)'), true],
      ]);
      const label = `vinuswap pool ${P} (current)`;
      const wrongFactory = await check({ ...good, factory: T0 });
      expect(wrongFactory.errors).to.deep.equal([`${label}: factory() is ${getAddress(T0)}, not the current factory ${F}`]);
      // A pool with an error gets no ok line.
      expect(wrongFactory.logs.filter(l => l.includes(P))).to.deep.equal([]);
      expect((await check({ ...good, token0: T1 })).errors).to.deep.equal([`${label}: token0() is ${getAddress(T1)}, registry says ${T0}`]);
      expect((await check({ ...good, token1: T0 })).errors).to.deep.equal([`${label}: token1() is ${getAddress(T0)}, registry says ${T1}`]);
      expect((await check({ ...good, fee: 3000 })).errors).to.deep.equal([`${label}: fee() is 3000, registry says 500`]);
      expect((await check({ ...good, tickSpacing: 60 })).errors).to.deep.equal([`${label}: tickSpacing() is 60, registry says 10`]);
      expect((await check({ ...good, getPool: T1 })).errors).to.deep.equal([`${label}: the factory's getPool returns ${getAddress(T1)}`]);
      expect((await check({ ...good, getPool: undefined })).errors).to.deep.equal([`${label}: the factory's getPool returns 0x0000000000000000000000000000000000000000`]);
      // A read that reverts is an error on that pool, and the run goes on. The failed call's data
      // would decode as 42, so this also shows success is checked.
      expect((await check({ ...good, fee: null })).errors).to.deep.equal([`${label}: fee() reverted or returned no valid data`]);
      expect((await check({ ...good, getPool: null })).errors).to.deep.equal([`${label}: the current factory's getPool reverted or returned no valid data`]);
      // A read that succeeds with data that does not decode is an error on that pool too, not a
      // crash: the next pool is still checked.
      const Q2 = '0x' + 'a3'.repeat(20);
      const undecodable = await check(good, { pools: [{ ...pool, address: Q2 }], raw: { [`${P}:${sel('fee()')}`]: '0x1234' } });
      expect(undecodable.errors).to.include(`${label}: fee() reverted or returned no valid data`);
      expect(undecodable.errors).to.include(`vinuswap pool ${Q2} (current): no pool at this address on chain 207`);
      // 50 pools per aggregate3 call: 51 pools take two calls (300 and 6 reads).
      const many = Array.from({ length: 51 }, (_, n) => ({ ...pool, address: '0x' + (n + 1).toString(16).padStart(40, '0') }));
      const big = await check(good, { only: many });
      expect(big.batches).to.deep.equal([300, 6]);
      expect(big.errors).to.have.length(51);
      // An address with no code answers nothing to every read: one error, and the run goes on to
      // the next pool.
      const Q = '0x' + 'a2'.repeat(20);
      const gone = await check({}, { pools: [{ ...pool, address: Q, fee: 3000 }] });
      expect(gone.errors).to.deep.equal([
        `${label}: no pool at this address on chain 207`,
        `vinuswap pool ${Q} (current): no pool at this address on chain 207`,
      ]);
    });

    it('warns about a pool between two listed tokens that is neither listed nor blacklisted (#114)', async () => {
      const MC = '0x' + 'cc'.repeat(20);
      const F = '0x' + 'f1'.repeat(20);
      const G = '0x' + 'f2'.repeat(20);
      const [A, B, C] = ['0x' + '01'.repeat(20), '0x' + '02'.repeat(20), '0x' + '03'.repeat(20)];
      const BLACK = '0x' + 'b1'.repeat(20);
      const NEW = '0x' + 'c1'.repeat(20);
      const model = (multicall3 = { address: MC, codeHash: keccak256('0x6000') }) => ({
        chains: [{ id: 207, rpcUrls: ['https://fake.invalid'], contracts: multicall3 ? { multicall3 } : {} }],
        projects: {}, abis: {}, blacklistedTokens: [],
        // C is a chain 206 token, so it is not paired; generation "none" has no factory.
        tokens: [{ chainId: 207, address: B }, { chainId: 206, address: C }, { chainId: 207, address: A }],
        vinuswap: {
          chainId: 0,
          pools: [],
          poolBlacklist: [{ chainId: 207, address: BLACK }],
          feeTiers: [{ fee: 500 }, { fee: 3000 }],
          deployments: { current: { factory: F }, 'legacy-2024-06': { factory: G }, none: {} },
        },
      });
      const run = async (pools) => {
        const calls = [];
        const warnings = [];
        const logs = [];
        const errors = await pv.checkRegistryLive(model(), {
          fetchImpl: poolRpc({ MC, pools, calls }), paceMs: 0, warn: w => warnings.push(w), log: l => logs.push(l),
        });
        return { errors, warnings, calls, summary: logs.filter(l => /pools of two listed tokens/.test(l)) };
      };
      const k = (f, fee) => `${f}:${A}:${B}:${fee}`;
      // Nothing on chain: one read per factory and fee tier, tokens in address order, no warning.
      // These calls must not fail, so allowFailure is false.
      const none = await run({});
      expect(none.errors).to.deep.equal([]);
      expect(none.warnings).to.deep.equal([]);
      expect(none.calls.map(c => [c.key, c.allowFailure])).to.deep.equal([[k(F, 500), false], [k(F, 3000), false], [k(G, 500), false], [k(G, 3000), false]]);
      expect(none.summary).to.deep.equal(['ok   vinuswap pools of two listed tokens: 4 getPool reads, 0 not listed']);
      // A blacklisted pool is known; an unknown one is a warning, not an error.
      const found = await run({ [k(F, 500)]: BLACK, [k(G, 3000)]: NEW });
      expect(found.errors).to.deep.equal([]);
      expect(found.warnings).to.deep.equal([
        `vinuswap pool ${getAddress(NEW)} (legacy-2024-06 ${A}/${B} fee 3000) is not in registry/vinuswap-pools.json: add it, or add it to poolBlacklist`,
      ]);
      expect(found.summary).to.deep.equal(['WARN vinuswap pools of two listed tokens: 4 getPool reads, 1 not listed']);
      // Without a multicall3 the run fails rather than skipping the check.
      let thrown;
      try {
        await pv.checkRegistryLive(model(null), { fetchImpl: poolRpc({ MC }), paceMs: 0, warn() {} });
      } catch (e) {
        thrown = e;
      }
      expect(thrown && thrown.message).to.equal('chain 207 has no multicall3, so the VinuSwap pools cannot be checked');
      expect(thrown.checking).to.equal('the VinuSwap pools');
      // A Multicall3 answer with the wrong number of results ends the run.
      const short = async (url, init) => {
        const { method, params } = JSON.parse(init.body);
        if (method === 'eth_call' && params[0].to.toLowerCase() === MC.toLowerCase()) {
          const result = AbiCoder.defaultAbiCoder().encode(['(bool,bytes)[]'], [[[true, '0x' + '0'.repeat(64)]]]);
          return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result }) };
        }
        return poolRpc({ MC })(url, init);
      };
      thrown = undefined;
      try {
        await pv.checkRegistryLive(model(), { fetchImpl: short, paceMs: 0, warn() {} });
      } catch (e) {
        thrown = e;
      }
      expect(thrown && thrown.message).to.equal('Multicall3 returned 1 results for 2 calls');
    });

    it('a listed pool is not reported as unlisted (#114)', async () => {
      const { id: sigId } = require('ethers');
      const coder = AbiCoder.defaultAbiCoder();
      const MC = '0x' + 'cc'.repeat(20);
      const F = '0x' + 'f1'.repeat(20);
      const P = '0x' + 'a1'.repeat(20);
      const [A, B] = ['0x' + '01'.repeat(20), '0x' + '02'.repeat(20)];
      const sel = sig => sigId(sig).slice(0, 10);
      const answers = {
        [`${P}:${sel('factory()')}`]: coder.encode(['address'], [F]),
        [`${P}:${sel('token0()')}`]: coder.encode(['address'], [A]),
        [`${P}:${sel('token1()')}`]: coder.encode(['address'], [B]),
        [`${P}:${sel('fee()')}`]: coder.encode(['uint24'], [500]),
        [`${P}:${sel('tickSpacing()')}`]: coder.encode(['int24'], [10]),
      };
      const pools = { [`${F}:${A}:${B}:500`]: P };
      const warnings = [];
      const errors = await pv.checkRegistryLive({
        chains: [{ id: 207, rpcUrls: ['https://fake.invalid'], contracts: { multicall3: { address: MC, codeHash: keccak256('0x6000') } } }],
        projects: {}, abis: {}, blacklistedTokens: [],
        tokens: [{ chainId: 207, address: A }, { chainId: 207, address: B }],
        vinuswap: {
          chainId: 0, poolBlacklist: [], feeTiers: [{ fee: 500 }], deployments: { current: { factory: F } },
          pools: [{ chainId: 207, address: P, generation: 'current', token0: A, token1: B, fee: 500, tickSpacing: 10 }],
        },
      }, { fetchImpl: poolRpc({ MC, answers, pools }), paceMs: 0, warn: w => warnings.push(w) });
      expect(errors).to.deep.equal([]);
      expect(warnings).to.deep.equal([]);
    });

    it('probes every chain\'s RPCs against its own chain ID (Neon substitute R1 2)', async () => {
      // A testnet URL answering mainnet's chain ID is an error; an unreachable testnet URL a warning.
      const answers = { 'https://rpc.vinuchain.org': '0xcf', 'https://testnet-rpc.vinuchain.org': '0xce', 'https://main.invalid': '0xcf', 'https://test-points-at-main.invalid': '0xcf', 'https://test.invalid': '0xce' };
      const fetchImpl = async (url, init) => {
        const { method } = JSON.parse(init.body);
        if (url === 'https://test-down.invalid') throw new Error('ECONNREFUSED');
        const result = method === 'eth_chainId' ? answers[url] : '0x1';
        return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result }) };
      };
      const model = {
        chains: [
          { id: 207, rpcUrls: ['https://main.invalid'], contracts: {} },
          { id: 206, rpcUrls: ['https://test.invalid', 'https://test-points-at-main.invalid', 'https://test-down.invalid'], contracts: {} },
        ],
        projects: {}, abis: {}, blacklistedTokens: [], vinuswap: { chainId: 0, poolBlacklist: [] },
      };
      const warnings = [];
      const errors = await pv.checkRegistryLive(model, { fetchImpl, paceMs: 0, warn: (w) => warnings.push(w) });
      expect(errors).to.have.length(1);
      expect(errors[0]).to.match(/chain 206 rpcUrl https:\/\/test-points-at-main\.invalid: .*is chain 207; expected 206/);
      expect(warnings.filter((w) => /rpcUrl/.test(w))).to.have.length(1);
      expect(warnings.find((w) => /rpcUrl/.test(w))).to.match(/chain 206 rpcUrl https:\/\/test-down\.invalid unreachable/);
      expect(warnings).to.have.length(1);
    });

    it('errors when any selector is missing, naming the wrong-ABI case apart, and passes when complete', async () => {
      const A = '0x1111111111111111111111111111111111111111';
      const B = '0x2222222222222222222222222222222222222222';
      const C = '0x3333333333333333333333333333333333333333';
      const codes = { [A]: codeWith(['a']), [B]: codeWith(['a', 'b']), [C]: codeWith(['a', 'b', 'c', 'd']) };
      const { errors, warnings } = await run([row(A, codes[A]), row(B, codes[B]), row(C, codes[C])], codes);
      expect(errors).to.have.length(2);
      expect(errors[0]).to.include(A).and.include('matches only 1/4');
      expect(errors[1]).to.include(B).and.include('2/4 functions not in the deployed bytecode: c, d');
      expect(warnings).to.deep.equal([]);
    });

    it('checks a proxy against its EIP-1967 implementation code', async () => {
      const P = '0x4444444444444444444444444444444444444444';
      const I = '0x5555555555555555555555555555555555555555';
      const codes = { [P]: '0x6000', [I]: codeWith(['a', 'b', 'c', 'd']) };
      const storage = { [P]: '0x' + I.slice(2).padStart(64, '0') };
      const { errors, warnings } = await run([row(P, codes[P], { implCodeHash: keccak256(codes[I]) })], codes, storage);
      expect(errors).to.deep.equal([]);
      expect(warnings).to.deep.equal([]);
    });

    it('analyses the bytes whose hashes it checked, read once (Neon substitute R4 1)', async () => {
      // An implementation upgraded between two reads: a second read would analyse code the hash never covered.
      const P = '0x4444444444444444444444444444444444444444';
      const I = '0x5555555555555555555555555555555555555555';
      const pinned = codeWith(['a', 'b', 'c', 'd']);
      const reads = {};
      const fetchImpl = async (url, init) => {
        const { method, params } = JSON.parse(init.body);
        let result;
        if (method === 'eth_chainId') result = '0xcf';
        else if (method === 'eth_blockNumber') result = '0x1';
        else if (method === 'eth_getStorageAt') result = '0x' + I.slice(2).padStart(64, '0');
        else if (method === 'eth_getCode') {
          const address = params[0].toLowerCase();
          reads[address] = (reads[address] || 0) + 1;
          result = address === P ? '0x6000' : reads[address] === 1 ? pinned : codeWith(['a']);
        } else throw new Error(`unexpected ${method}`);
        return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result }) };
      };
      const model = {
        chains: [{ id: 207, rpcUrls: ['https://fake.invalid'], contracts: {} }],
        projects: { t: { contracts: [row(P, '0x6000', { implCodeHash: keccak256(pinned) })] } },
        abis: { t: { X: abi } },
        blacklistedTokens: [],
        vinuswap: { chainId: 0, poolBlacklist: [] },
      };
      const warnings = [];
      const errors = await pv.checkRegistryLive(model, { fetchImpl, paceMs: 0, warn: w => warnings.push(w) });
      expect(errors).to.deep.equal([]);
      expect(warnings).to.deep.equal([]);
      expect(reads).to.deep.equal({ [P]: 1, [I]: 1 });
    });

    describe('failures that end the run (one error-reporting mechanism, #131 review)', () => {
      const A = '0x1111111111111111111111111111111111111111';
      const P = '0x4444444444444444444444444444444444444444';
      const I = '0x5555555555555555555555555555555555555555';
      const implCode = codeWith(['a', 'b', 'c', 'd']);
      // Row A's pinned codeHash is wrong, so once the row checks begin the first error is A's.
      // Row P is a proxy (shell 0x6000) whose EIP-1967 slot points at implementation I. A test may
      // inject one RPC failure with failMethod and failAt ('*' matches any target). With badImpl,
      // I's code is malformed; with slot, P's slot answer is that value. Either adds row B (wrong
      // codeHash), checked after P.
      const B = '0x6666666666666666666666666666666666666666';
      // Row A2 also has a wrong codeHash and is checked after A, so a run that keeps only the first
      // error fails these tests (Neon substitute R7 1).
      const A2 = '0x2222222222222222222222222222222222222222';
      const expectEarlier = list => {
        expect(list).to.have.length(2);
        expect(list[0]).to.include(A).and.include('pinned codeHash');
        expect(list[1]).to.include(A2).and.include('pinned codeHash');
      };
      const TOKEN = '0x8888888888888888888888888888888888888888';
      const CONTROLLER = '0x9999999999999999999999999999999999999999';
      function runFailing({ failMethod = 'none', failAt = P, badAbi = false, extras = false, badImpl = false, slot, tokenCode = '0x6000' } = {}) {
        const codes = { [A]: codeWith(['a', 'b', 'c', 'd']), [A2]: codeWith(['a', 'b', 'c', 'd']), [P]: '0x6000', [I]: badImpl ? '0x0' : implCode, [TOKEN]: tokenCode, [B]: codeWith(['a', 'b', 'c', 'd']) };
        const fetchImpl = async (url, init) => {
          const { method, params } = JSON.parse(init.body);
          const target = method === 'eth_call' ? params[0].to : params[0];
          if (tokenCode !== '0x6000' && target === CONTROLLER) return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x' + 'a'.padStart(64, '0') }) };
          if (method === failMethod && (failAt === '*' || String(target).toLowerCase() === failAt)) throw new Error('ECONNRESET');
          let result;
          if (method === 'eth_chainId') result = '0xcf';
          else if (method === 'eth_blockNumber') result = '0x1';
          else if (method === 'eth_getCode') result = params[0].toLowerCase() in codes ? codes[params[0].toLowerCase()] : '0x';
          else if (method === 'eth_getStorageAt') result = params[0].toLowerCase() === P ? (slot ?? '0x' + I.slice(2).padStart(64, '0')) : '0x' + '0'.repeat(64);
          else throw new Error(`unexpected ${method}`);
          return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result }) };
        };
        const bad = [{ type: 'function', name: 'x', inputs: [{ name: 'y', type: 'notatype' }], outputs: [], stateMutability: 'view' }];
        const model = {
          chains: [{ id: 207, rpcUrls: [], contracts: {} }],
          projects: { t: { contracts: [
            row(A, codeWith(['a'])),
            row(A2, codeWith(['a'])),
            { ...row(P, '0x6000', { implCodeHash: keccak256(implCode) }), artifact: badAbi ? 'Bad' : 'X' },
            ...(badImpl || slot !== undefined ? [row(B, codeWith(['a']))] : []),
          ] } },
          abis: { t: { X: abi, Bad: bad } },
          blacklistedTokens: extras ? [{ symbol: 'FAKE', address: TOKEN, chainId: 207 }] : [],
          vinuswap: extras
            ? { chainId: 207, poolBlacklist: [], deployments: { current: { controller: CONTROLLER, factory: A } }, feeTiers: [{ fee: 500, tickSpacing: { current: 10 } }] }
            : { chainId: 0, poolBlacklist: [] },
        };
        const warnings = [];
        return pv.checkRegistryLive(model, { fetchImpl, paceMs: 0, warn: w => warnings.push(w) }).then(errors => ({ errors, warnings }));
      }
      const thrownBy = async opts => {
        try {
          await runFailing(opts);
        } catch (e) {
          return e;
        }
        throw new Error('expected a throw');
      };

      // One test per kind of failure. Each run has already found row A's wrong codeHash; the failure
      // must not hide it, and must say what was being checked.
      for (const [kind, failMethod, failAt, checking] of [
        ['a contract row', 'eth_getCode', P, `t/X ${P}`],
        ["a proxy's EIP-1967 slot", 'eth_getStorageAt', P, `t/X ${P}`],
        ["a proxy's implementation", 'eth_getCode', I, `t/X ${P}`],
        ['a blacklisted token', 'eth_getCode', TOKEN, `blacklisted token FAKE ${TOKEN}`],
        ['a fee tier', 'eth_call', CONTROLLER, 'vinuswap fee 500 tick spacing'],
      ]) {
        it(`reports the errors found so far and what it was checking when reading ${kind} fails`, async () => {
          const thrown = await thrownBy({ failMethod, failAt, extras: true });
          expect(thrown.message).to.include('ECONNRESET');
          expectEarlier(thrown.collectedErrors);
          expect(thrown.checking).to.equal(checking);
        });
      }

      it('says it was checking the mainnet RPC when no mainnet RPC answers (Opus R5 2)', async () => {
        const thrown = await thrownBy({ failMethod: 'eth_chainId', failAt: '*' });
        expect(thrown.checking).to.equal('the RPC for chain 207');
        expect(thrown.collectedErrors).to.deep.equal([]);
      });

      it('does the same for an exception that is not the RPC\'s (Codex R4 2)', async () => {
        const thrown = await thrownBy({ badAbi: true });
        expect(thrown.rpcFailure).to.not.equal(true);
        expect(thrown.checking).to.equal(`t/X ${P}`);
        expectEarlier(thrown.collectedErrors);
      });

      it('passes a blacklisted address only on real code, and goes on after a missing or malformed answer', async () => {
        for (const [tokenCode, problem] of [
          ['0x', 'no code on chain 207'],
          [null, 'unexpected eth_getCode answer on chain 207: null'],
          ['0xzz', 'unexpected eth_getCode answer on chain 207: "0xzz"'],
          ['0x600', 'unexpected eth_getCode answer on chain 207: "0x600"'],
          [{}, 'unexpected eth_getCode answer on chain 207: {}'],
          ['0x6001', undefined],
        ]) {
          const { errors } = await runFailing({ extras: true, tokenCode });
          expectEarlier(errors.slice(0, 2));
          expect(errors.slice(2), JSON.stringify(tokenCode)).to.deep.equal(problem ? [`blacklisted token FAKE ${TOKEN}: ${problem}`] : []);
        }
      });

      // Malformed data inside a row's EIP-1967 proxy check is not a failure to read: it is an error
      // on that row, the later rows are still checked, and the run returns its errors (exit 1).
      it('records malformed implementation code as an error on the proxy row and checks the later rows', async () => {
        const { errors } = await runFailing({ badImpl: true });
        expect(errors).to.have.length(4);
        expectEarlier(errors.slice(0, 2));
        expect(errors[2]).to.include(`t/X (${P})`).and.include('EIP-1967 proxy slot check failed').and.include('invalid BytesLike');
        expect(errors[3]).to.include(B).and.include('pinned codeHash');
      });

      // A malformed slot answer is the same kind of failure (Neon substitute R6): only an all-zero
      // slot means "not a proxy", and the address is read only from a well-formed 32-byte value.
      for (const [kind, slot] of [
        ['non-hex high bytes', '0x' + 'zz' + '0'.repeat(22) + I.slice(2)],
        ['non-zero high bytes', '0x' + '1'.padStart(24, '0') + I.slice(2)],
        ['a short value', '0x' + I.slice(2)],
        ['the value 0x0', '0x0'],
      ]) {
        it(`records a slot answer with ${kind} as an error on the proxy row and checks the later rows`, async () => {
          const { errors } = await runFailing({ slot });
          expect(errors).to.have.length(4);
          expectEarlier(errors.slice(0, 2));
          expect(errors[2]).to.include(`t/X (${P})`).and.include('malformed EIP-1967 implementation slot value');
          expect(errors[3]).to.include(B).and.include('pinned codeHash');
        });
      }

      // The CLI half (Opus R5 1): the real registry against a fake RPC that answers every read
      // with code no row pins, so every mainnet row fails, then fails the first fee-tier read.
      it('validate-package --live prints the errors found, then the failure and its label, and exits 2', async function () {
        this.timeout(60_000);
        const os = require('os');
        const { spawnSync } = require('child_process');
        const preload = path.join(os.tmpdir(), `vinu-fake-rpc-${process.pid}.js`);
        fs.writeFileSync(preload, `const fakeFetch = async (url, init) => {
  const { method } = JSON.parse(init.body);
  if (method === 'eth_call') throw new Error('ECONNRESET');
  const result = method === 'eth_chainId' ? (String(url).includes('testnet') ? '0xce' : '0xcf')
    : method === 'eth_getCode' ? '0x6000' : method === 'eth_getStorageAt' ? '0x' + '0'.repeat(64) : '0x1';
  return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result }) };
};
if (process.env.VINU_FAKE_RPC_INSTALL === '1') globalThis.fetch = fakeFetch;
module.exports = fakeFetch;
`);
        try {
          // The expected lines come from a run that does not fail, not from collectedErrors (Neon
          // substitute R7 1): the same fake RPC, except that every fee-tier read answers 0, so the run
          // returns all its errors. Those found before the first fee-tier error are the ones the CLI
          // must print, in order, before the failure.
          const fakeFetch = require(preload);
          // A Multicall3 aggregate3 call (the pool-list completeness check) gets one empty getPool
          // answer per inner call; every other call answers 0.
          const coder = AbiCoder.defaultAbiCoder();
          const aggregate3 = require('ethers').id('aggregate3((address,bool,bytes)[])').slice(0, 10);
          const zeroWord = '0x' + '0'.repeat(64);
          const answersZero = async (url, init) => {
            const { method, params } = JSON.parse(init.body);
            if (method !== 'eth_call') return fakeFetch(url, init);
            let result = zeroWord;
            if (params[0].data.startsWith(aggregate3)) {
              const [inner] = coder.decode(['(address,bool,bytes)[]'], '0x' + params[0].data.slice(10));
              result = coder.encode(['(bool,bytes)[]'], [inner.map(() => [true, zeroWord])]);
            }
            return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result }) };
          };
          const all = await pv.checkRegistryLive(loadRegistry(ROOT), { fetchImpl: answersZero, paceMs: 0, warn() {} });
          const firstFee = all.findIndex(e => e.startsWith('vinuswap fee '));
          expect(firstFee, 'the fee-tier check must run after other errors').to.be.greaterThan(1);
          const expected = all.slice(0, firstFee);
          const env = { ...process.env, VINU_FAKE_RPC_INSTALL: '1', PACKAGE_LIVE_PACE_MS: '0', ONCHAIN_RPC_MAX_RETRIES: '0', ONCHAIN_RPC_RETRY_BASE_MS: '1' };
          delete env.VINUCHAIN_MAINNET_RPC_URL;
          delete env.VINUCHAIN_TESTNET_RPC_URL;
          delete env.ONCHAIN_STRICT_TESTNET;
          const run = spawnSync(process.execPath, ['-r', preload, path.join(ROOT, 'scripts', 'validate-package.js'), '--live'], { cwd: ROOT, encoding: 'utf8', env });
          const lines = run.stderr.split(/\r?\n/);
          const fatal = lines.findIndex(l => l.startsWith('FATAL'));
          expect(run.status, run.stderr).to.equal(2);
          expect(fatal).to.be.greaterThan(0);
          expect(lines.slice(0, fatal).filter(l => l.startsWith('FAIL '))).to.deep.equal(expected.map(e => `FAIL ${e}`));
          expect(lines[fatal]).to.match(/^FATAL while checking vinuswap fee \d+ tick spacing: .*ECONNRESET.*not an error in the registry: re-run the check/);
          // The mainnet probe failing says so too (review finding O).
          fs.appendFileSync(preload, "\nif (process.env.VINU_FAKE_RPC_INSTALL === '1') globalThis.fetch = async () => { throw new Error('ECONNREFUSED'); };\n");
          const down = spawnSync(process.execPath, ['-r', preload, path.join(ROOT, 'scripts', 'validate-package.js'), '--live'], { cwd: ROOT, encoding: 'utf8', env });
          expect(down.status, down.stderr).to.equal(2);
          expect(down.stderr).to.match(/^FATAL while checking the RPC for chain 207: .*ECONNREFUSED.*not an error in the registry: re-run the check/m);
          expect(lines[fatal + 1]).to.equal('Every live check after that one did not run, on either chain, and the external-chain tokens were not checked.');
        } finally {
          delete require.cache[require.resolve(preload)];
          fs.rmSync(preload, { force: true });
        }
      });
    });

    describe('testnet rows (issue #110)', () => {
      const T = '0x8888888888888888888888888888888888888888';
      const U = '0x9999999999999999999999999999999999999999';
      // Answers by URL: the testnet fallback is testnet-rpc.vinuchain.org; any other URL is mainnet.
      function runBoth(rows, codes, { testnetChainId = '0xce', testnetBlock = () => '0x1', testnetRpcUrls = [], testnetDown = false, testnetFailAt, failMethod = 'eth_getCode', testnetReply = () => undefined, testStorage = {}, extra = {} } = {}) {
        let testnetBlockCalls = 0;
        const fetchImpl = async (url, init) => {
          const testnet = /testnet/.test(url);
          if (testnet && testnetDown) throw new Error('ECONNREFUSED');
          const { method, params } = JSON.parse(init.body);
          // A testnet answer other than a 200, or undefined for the usual one.
          const special = testnet ? testnetReply(method, params, init) : undefined;
          if (special) return special;
          // The testnet RPC drops partway: it answers until asked for this address's code.
          if (testnet && method === failMethod && params[0].toLowerCase() === testnetFailAt) throw new Error('ECONNRESET');
          let result;
          if (method === 'eth_chainId') result = testnet ? testnetChainId : '0xcf';
          else if (method === 'eth_blockNumber') result = testnet ? testnetBlock(++testnetBlockCalls) : '0x1';
          else if (method === 'eth_getCode') result = (testnet ? codes.test : codes.main)[params[0].toLowerCase()] || '0x';
          else if (method === 'eth_getStorageAt') result = (testnet && testStorage[params[0].toLowerCase()]) || '0x' + '0'.repeat(64);
          else throw new Error(`unexpected ${method}`);
          return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result }) };
        };
        const model = {
          chains: [{ id: 207, rpcUrls: [], contracts: {} }, { id: 206, rpcUrls: testnetRpcUrls, contracts: {} }],
          projects: { t: { contracts: rows } },
          abis: { t: { X: abi } },
          blacklistedTokens: [],
          vinuswap: { chainId: 0, poolBlacklist: [] },
        };
        const warnings = [];
        return pv
          .checkRegistryLive(model, { fetchImpl, paceMs: 0, warn: w => warnings.push(w), ...extra })
          .then(errors => ({ errors, warnings }));
      }
      const testRow = (address, code, extra = {}) => row(address, code, { chainId: 206, ...extra });

      // A malformed slot answer from a healthy testnet RPC is bad data, not an outage (Codex review
      // of record, R6): an error on that row, no outage warning, and the next row still checked.
      for (const [kind, slot] of [
        ['the value 0x0', '0x0'],
        ['non-hex high bytes', '0x' + 'zz' + '0'.repeat(22) + U.slice(2)],
        ['non-zero high bytes', '0x' + '1'.padStart(24, '0') + U.slice(2)],
      ]) {
        it(`records a testnet slot answer with ${kind} as a row error, not an outage, and checks the next row`, async () => {
          const full = codeWith(['a', 'b', 'c', 'd']);
          const { errors, warnings } = await runBoth(
            [testRow(T, full), testRow(U, codeWith(['a']))],
            { main: {}, test: { [T]: full, [U]: full } },
            { testStorage: { [T]: slot } },
          );
          expect(errors).to.have.length(2);
          expect(errors[0]).to.include(T).and.include('malformed EIP-1967 implementation slot value');
          expect(errors[1]).to.include(U).and.include('pinned codeHash');
          expect(warnings.filter(w => /chain 206/.test(w))).to.deep.equal([]);
        });
      }

      it('checks testnet rows against the testnet RPC, with the same verdicts as mainnet', async () => {
        // The same address holds different code on each chain: only testnet code may be read for a 206 row.
        const test = { [T]: codeWith(['a']), [U]: codeWith(['a', 'b', 'c']) };
        const main = { [T]: codeWith(['a', 'b', 'c', 'd']), [U]: codeWith(['a', 'b', 'c', 'd']) };
        const { errors, warnings } = await runBoth([testRow(T, test[T]), testRow(U, test[U])], { test, main });
        expect(errors).to.deep.equal([
          `t/X ${T} (chain 206): X_abi.json matches only 1/4 function selectors in the deployed bytecode (wrong ABI or wrong address)`,
          `t/X ${U} (chain 206): X_abi.json has 1/4 functions not in the deployed bytecode: d`,
        ]);
        expect(warnings).to.deep.equal([]);
      });

      it('pins testnet codeHashes too', async () => {
        const test = { [T]: codeWith(['a', 'b', 'c', 'd']) };
        const { errors } = await runBoth([testRow(T, codeWith(['a']))], { test, main: {} });
        expect(errors).to.have.length(1);
        expect(errors[0]).to.include(T).and.include('pinned codeHash');
      });

      it('skips testnet rows with a warning when no testnet RPC answers', async () => {
        const { errors, warnings } = await runBoth([testRow(T, codeWith(['a']))], { test: {}, main: {} }, { testnetDown: true });
        expect(errors).to.deep.equal([]);
        expect(warnings).to.have.length(1);
        expect(warnings[0]).to.match(/^chain 206 contract rows not checked: all RPC endpoints for chain 206 failed/);
      });

      it('stops at a mid-run testnet outage with a warning naming the row, keeping errors already found (Opus review of #131, finding 3)', async () => {
        const M = '0x1111111111111111111111111111111111111111';
        const V = '0x7777777777777777777777777777777777777777';
        const main = { [M]: codeWith(['a']) };
        // V would be an error if it were read: the stop must leave it unchecked.
        const test = { [T]: codeWith(['a']), [U]: codeWith(['a', 'b', 'c', 'd']), [V]: codeWith(['a']) };
        const rows = [row(M, main[M]), testRow(T, test[T]), testRow(U, test[U]), testRow(V, test[V])];
        const { errors, warnings } = await runBoth(rows, { test, main }, { testnetFailAt: U });
        // The mainnet error and the testnet error found before the outage both stand.
        expect(errors).to.have.length(2);
        expect(errors[0]).to.include(`${M} (chain 207)`).and.include('matches only 1/4');
        expect(errors[1]).to.include(`${T} (chain 206)`).and.include('matches only 1/4');
        expect(warnings).to.have.length(1);
        expect(warnings[0]).to.match(new RegExp(`^chain 206 check stopped at t/X ${U}; it and the rows after it were not checked \\(2 of 3\\): `));
      });

      // Issue #167: an RPC that still answers HTTP 429 after the retries is up, so its rows must not
      // be skipped with only a warning. Retry-After 0 keeps the retries instant.
      const refuse = (status, statusText) => ({
        ok: false, status, statusText, text: async () => '',
        headers: { get: k => (k.toLowerCase() === 'retry-after' ? '0' : null) },
      });
      // runBoth with console.warn (stderr) captured; `retries` is its RETRY lines.
      const runQuiet = async (...args) => {
        const lines = [];
        const saved = console.warn;
        console.warn = line => lines.push(String(line));
        try {
          return { ...await runBoth(...args), retries: lines.filter(l => l.startsWith('RETRY ')) };
        } finally {
          console.warn = saved;
        }
      };

      it('fails when the testnet probe still gets HTTP 429 after the retries (issue #167)', async () => {
        const test = { [T]: codeWith(['a', 'b', 'c', 'd']) };
        const limited = failing => method => (method === failing ? refuse(429, 'Too Many Requests') : undefined);
        for (const method of ['eth_chainId', 'eth_blockNumber']) {
          const { errors, warnings } = await runQuiet([testRow(T, test[T])], { test, main: {} }, {
            testnetReply: limited(method), testnetRpcUrls: ['https://testnet-rpc.vinuchain.org'],
          });
          expect(warnings, method).to.deep.equal([]);
          expect(errors, method).to.have.length(2);
          expect(errors[0], method).to.equal('chain 206 rpcUrl https://testnet-rpc.vinuchain.org: HTTP 429 Too Many Requests. If the URL is right, this is not an error in the registry: re-run the check.');
          expect(errors[1], method).to.match(/^chain 206 contract rows not checked: .*HTTP 429 Too Many Requests/);
        }
      });

      it('fails when testnet is rate-limited partway, naming the row and keeping errors already found (issue #167)', async () => {
        const test = { [T]: codeWith(['a']), [U]: codeWith(['a', 'b', 'c', 'd']) };
        for (const failing of ['eth_getCode', 'eth_getStorageAt']) {
          const { errors, warnings } = await runQuiet([testRow(T, test[T]), testRow(U, test[U])], { test, main: {} }, {
            testnetReply: (method, params) => (method === failing && params[0].toLowerCase() === U ? refuse(429, 'Too Many Requests') : undefined),
          });
          expect(warnings, failing).to.deep.equal([]);
          expect(errors, failing).to.have.length(2);
          expect(errors[0], failing).to.include(`${T} (chain 206)`).and.include('matches only 1/4');
          expect(errors[1], failing).to.match(new RegExp(`^chain 206 check stopped at t/X ${U}; it and the rows after it were not checked \\(1 of 2\\): HTTP 429`));
        }
      });

      it('fails on a testnet JSON-RPC rate limit that outlasts the retries, at the probe or partway', async () => {
        const limit = () => ({
          ...refuse(200, 'OK'), ok: true,
          text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'limit exceeded' } }),
        });
        const test = { [T]: codeWith(['a', 'b', 'c', 'd']), [U]: codeWith(['a', 'b', 'c', 'd']) };
        for (const [failing, stopped] of [
          ['eth_chainId', /^chain 206 contract rows not checked: .*JSON-RPC error -32005/],
          ['eth_getCode', new RegExp(`^chain 206 check stopped at t/X ${U}; .*JSON-RPC error -32005`)],
          ['eth_getStorageAt', new RegExp(`^chain 206 check stopped at t/X ${U}; .*JSON-RPC error -32005`)],
        ]) {
          const { errors, warnings } = await runQuiet([testRow(T, test[T]), testRow(U, test[U])], { test, main: {} }, {
            testnetReply: (method, params) => (method === failing && (!params.length || params[0].toLowerCase() === U) ? limit() : undefined),
          });
          expect(warnings, failing).to.deep.equal([]);
          expect(errors, failing).to.have.length(1);
          expect(errors[0], failing).to.match(stopped);
        }
      });

      it('fails when the testnet RPC refuses with a JSON-RPC error under any code, at the probe or partway', async () => {
        const refusal = () => ({
          ...refuse(200, 'OK'), ok: true,
          text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32029, message: 'access denied' } }),
        });
        const test = { [T]: codeWith(['a', 'b', 'c', 'd']) };
        for (const [failing, expected] of [['eth_chainId', 2], ['eth_getCode', 1], ['eth_getStorageAt', 1]]) {
          const { errors, warnings } = await runQuiet([testRow(T, test[T])], { test, main: {} }, {
            testnetReply: method => (method === failing ? refusal() : undefined),
            testnetRpcUrls: ['https://testnet-rpc.vinuchain.org'],
          });
          expect(warnings, failing).to.deep.equal([]);
          expect(errors, failing).to.have.length(expected);
          for (const line of errors) expect(line, failing).to.include('JSON-RPC error -32029').and.include('not an error in the registry: re-run the check');
        }
      });

      it('fails on a testnet HTTP 403, without a retry, and warns on a lasting 500 or HTML page (review finding B)', async () => {
        const test = { [T]: codeWith(['a', 'b', 'c', 'd']) };
        for (const [reply, failed, retried] of [
          [refuse(403, 'Forbidden'), true, 0],
          [refuse(500, 'Internal Server Error'), false, 3],
          [{ ...refuse(200, 'OK'), ok: true, text: async () => '<html></html>' }, false, 3],
        ]) {
          for (const failing of ['eth_chainId', 'eth_getCode']) {
            const { errors, warnings, retries } = await runQuiet([testRow(T, test[T])], { test, main: {} }, {
              testnetReply: method => (method === failing ? reply : undefined),
            });
            const what = `${reply.status} ${failing}`;
            expect([errors.length, warnings.length], what).to.deep.equal(failed ? [1, 0] : [0, 1]);
            expect([...errors, ...warnings][0], what).to.include('not checked');
            expect(retries, what).to.have.length(retried);
          }
        }
      });

      it('checks every testnet row after one dropped connection (review finding L)', async () => {
        const test = { [T]: codeWith(['a', 'b', 'c', 'd']), [U]: codeWith(['a']) };
        let drops = 0;
        const { errors, warnings, retries } = await runQuiet([testRow(T, test[T]), testRow(U, test[U])], { test, main: {} }, {
          testnetReply: method => { if (method === 'eth_getCode' && drops++ === 0) throw new Error('ECONNRESET'); },
        });
        expect(warnings).to.deep.equal([]);
        expect(errors).to.have.length(1);
        expect(errors[0]).to.include(U).and.include('matches only 1/4');
        expect(retries).to.have.length(1);
      });

      it('fails when an outage leaves unread a testnet row or RPC URL the change being checked adds (review finding N)', async () => {
        const url = 'https://testnet-new.invalid';
        const test = { [T]: codeWith(['a', 'b', 'c', 'd']), [U]: codeWith(['a', 'b', 'c', 'd']) };
        const rows = [testRow(T, test[T]), testRow(U, test[U])];
        const unread = 'chain 206: this change adds or edits t/X, which could not be read, and nothing else checks such a row on chain: re-run the check';
        const run = (isNew, extra) => runBoth(rows, { test, main: {} }, { testnetRpcUrls: [url], extra: { isNew }, ...extra });
        const down = await run(key => key === `206 t/X ${U}`, { testnetDown: true });
        expect(down.errors).to.deep.equal([unread]);
        expect(down.warnings).to.have.length(2);
        const partway = await run(key => key === `206 t/X ${U}`, { testnetFailAt: U });
        expect(partway.errors).to.deep.equal([unread]);
        // T was read before the outage.
        expect((await run(key => key === `206 t/X ${T}`, { testnetFailAt: U })).errors).to.deep.equal([]);
        const newUrl = await run(key => key === `206 ${url} `, { testnetDown: true });
        expect(newUrl.errors).to.have.length(1);
        expect(newUrl.errors[0]).to.include(`chain 206 rpcUrl ${url}: `).and.include('ECONNREFUSED');
      });

      it('still warns on a testnet timeout, and on a 503 that outlasts the retries', async () => {
        const test = { [T]: codeWith(['a', 'b', 'c', 'd']) };
        const timesOut = (method, params, init) => new Promise((resolve, reject) => {
          init.signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
        });
        for (const [what, testnetReply] of [['timeout', timesOut], ['503', () => refuse(503, 'Service Unavailable')]]) {
          const { errors, warnings } = await runQuiet([testRow(T, test[T])], { test, main: {} }, { testnetReply, extra: { timeoutMs: 20 } });
          expect(errors, what).to.deep.equal([]);
          expect(warnings, what).to.have.length(1);
          expect(warnings[0], what).to.match(/^chain 206 contract rows not checked: /);
        }
      });

      it('passes after one testnet HTTP 429, and logs the retry', async () => {
        const test = { [T]: codeWith(['a', 'b', 'c', 'd']) };
        let limited = 0;
        const { errors, warnings, retries } = await runQuiet([testRow(T, test[T])], { test, main: {} }, {
          testnetReply: method => (method === 'eth_getCode' && ++limited === 1 ? refuse(429, 'Too Many Requests') : undefined),
        });
        expect(errors).to.deep.equal([]);
        expect(warnings).to.deep.equal([]);
        expect(retries).to.deep.equal(['RETRY 1/3 eth_getCode at https://testnet-rpc.vinuchain.org: HTTP 429, waiting 0 ms']);
      });

      it('makes a testnet outage an error with strictTestnet or ONCHAIN_STRICT_TESTNET=1 (Opus review of #131, finding 11)', async () => {
        const test = { [T]: codeWith(['a', 'b', 'c', 'd']) };
        const down = await runBoth([testRow(T, test[T])], { test, main: {} }, { testnetDown: true, extra: { strictTestnet: true } });
        expect(down.warnings).to.deep.equal([]);
        expect(down.errors).to.have.length(1);
        expect(down.errors[0]).to.match(/^chain 206 contract rows not checked: all RPC endpoints for chain 206 failed/);
        process.env.ONCHAIN_STRICT_TESTNET = '1'; // restored by afterEach
        const mid = await runBoth([testRow(T, test[T])], { test, main: {} }, { testnetFailAt: T });
        expect(mid.warnings).to.deep.equal([]);
        expect(mid.errors).to.have.length(1);
        expect(mid.errors[0]).to.match(new RegExp(`^chain 206 check stopped at t/X ${T}; `));
        delete process.env.ONCHAIN_STRICT_TESTNET;
        // Without either, the same outage is a warning.
        const lax = await runBoth([testRow(T, test[T])], { test, main: {} }, { testnetFailAt: T, extra: { strictTestnet: false } });
        expect(lax.errors).to.deep.equal([]);
        expect(lax.warnings).to.have.length(1);
      });

      it('treats an RPC failure at any read of a row (code, proxy slot, implementation code) as an outage, in default and strict modes (Codex review of #131, R2 1)', async () => {
        const P = '0x4444444444444444444444444444444444444444';
        const I = '0x5555555555555555555555555555555555555555';
        const V = '0x7777777777777777777777777777777777777777';
        const implCode = codeWith(['a', 'b', 'c', 'd']);
        // T is checked first and is wrong; the proxy P fails at the given read; V would be an error if read.
        const test = { [T]: codeWith(['a']), [P]: '0x6000', [I]: implCode, [V]: codeWith(['a']) };
        const rows = [testRow(T, test[T]), testRow(P, '0x6000', { implCodeHash: keccak256(implCode) }), testRow(V, test[V])];
        const testStorage = { [P.toLowerCase()]: '0x' + I.slice(2).padStart(64, '0') };
        for (const [failMethod, at] of [['eth_getCode', P], ['eth_getStorageAt', P], ['eth_getCode', I]]) {
          for (const strictTestnet of [false, true]) {
            const what = `${failMethod} ${at} strict=${strictTestnet}`;
            const { errors, warnings } = await runBoth(rows, { test, main: {} }, { testnetFailAt: at.toLowerCase(), failMethod, testStorage, extra: { strictTestnet } });
            const stop = new RegExp(`^chain 206 check stopped at t/X ${P}; it and the rows after it were not checked \\(2 of 3\\): `);
            expect(errors[0], what).to.include(`${T} (chain 206)`).and.include('matches only 1/4');
            if (strictTestnet) {
              expect(errors, what).to.have.length(2);
              expect(errors[1], what).to.match(stop);
              expect(warnings, what).to.deep.equal([]);
            } else {
              expect(errors, what).to.have.length(1);
              expect(warnings, what).to.have.length(1);
              expect(warnings[0], what).to.match(stop);
            }
          }
        }
      });

      it('keeps an error the row already proved when a later read of it fails (Codex review of #131, R3 1)', async () => {
        const P = '0x4444444444444444444444444444444444444444';
        const I = '0x5555555555555555555555555555555555555555';
        const implCode = codeWith(['a', 'b', 'c', 'd']);
        const test = { [P]: '0x6000', [I]: implCode };
        // The shell's pinned codeHash is wrong: that is proved before the proxy reads.
        const rows = [testRow(P, '0x6001', { implCodeHash: keccak256(implCode) })];
        const testStorage = { [P.toLowerCase()]: '0x' + I.slice(2).padStart(64, '0') };
        for (const [failMethod, at] of [['eth_getStorageAt', P], ['eth_getCode', I]]) {
          for (const strictTestnet of [false, true]) {
            const what = `${failMethod} ${at} strict=${strictTestnet}`;
            const { errors, warnings } = await runBoth(rows, { test, main: {} }, { testnetFailAt: at.toLowerCase(), failMethod, testStorage, extra: { strictTestnet } });
            expect(errors[0], what).to.include(P).and.include('pinned codeHash');
            const stop = new RegExp(`^chain 206 check stopped at t/X ${P}; `);
            if (strictTestnet) {
              expect(errors, what).to.have.length(2);
              expect(errors[1], what).to.match(stop);
            } else {
              expect(errors, what).to.have.length(1);
              expect(warnings, what).to.have.length(1);
              expect(warnings[0], what).to.match(stop);
            }
          }
        }
      });

      it('lets a failure that is not the RPC\'s surface instead of reporting an outage (Codex review of #131, R2 3)', async () => {
        const bad = [{ type: 'function', name: 'x', inputs: [{ name: 'y', type: 'notatype' }], outputs: [], stateMutability: 'view' }];
        const fetchImpl = async (url, init) => {
          const { method, params } = JSON.parse(init.body);
          const result = method === 'eth_chainId' ? (/testnet/.test(url) ? '0xce' : '0xcf')
            : method === 'eth_blockNumber' ? '0x1'
            : method === 'eth_getCode' && params[0].toLowerCase() === T ? codeWith(['a']) : '0x' + '0'.repeat(64);
          return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result }) };
        };
        const model = {
          chains: [{ id: 207, rpcUrls: [], contracts: {} }, { id: 206, rpcUrls: [], contracts: {} }],
          projects: { t: { contracts: [testRow(T, codeWith(['a']))] } },
          abis: { t: { X: bad } },
          blacklistedTokens: [],
          vinuswap: { chainId: 0, poolBlacklist: [] },
        };
        const warnings = [];
        let thrown;
        try {
          await pv.checkRegistryLive(model, { fetchImpl, paceMs: 0, warn: w => warnings.push(w) });
        } catch (e) {
          thrown = e;
        }
        expect(thrown, 'expected a throw').to.be.instanceOf(Error);
        expect(thrown.rpcFailure).to.not.equal(true);
        expect(warnings).to.deep.equal([]);
      });

      it('fails the run, not with an outage warning, when a healthy testnet RPC returns malformed code (Neon substitute R2 2)', async () => {
        const V = '0x7777777777777777777777777777777777777777';
        // '0x0' is not bytecode: keccak256 rejects it. That is bad data from a reachable endpoint, not an outage.
        const test = { [T]: '0x0', [V]: codeWith(['a']) };
        let thrown;
        const warnings = [];
        try {
          await runBoth([testRow(T, codeWith(['a'])), testRow(V, test[V])], { test, main: {} }, { extra: { warn: w => warnings.push(w) } });
        } catch (e) {
          thrown = e;
        }
        expect(thrown, 'expected the run to fail').to.be.instanceOf(Error);
        expect(thrown.rpcFailure).to.not.equal(true);
        expect(warnings).to.deep.equal([]);
      });

      it('errors when contract rows are on chain 206 but the registry has no chain 206 (Codex review of #131, 6)', async () => {
        const fetchImpl = async (url, init) => {
          const { method } = JSON.parse(init.body);
          const result = method === 'eth_chainId' ? '0xcf' : method === 'eth_blockNumber' ? '0x1' : '0x';
          return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result }) };
        };
        const model = {
          chains: [{ id: 207, rpcUrls: [], contracts: {} }],
          projects: { t: { contracts: [testRow(T, codeWith(['a']))] } },
          abis: { t: { X: abi } },
          blacklistedTokens: [],
          vinuswap: { chainId: 0, poolBlacklist: [] },
        };
        const errors = await pv.checkRegistryLive(model, { fetchImpl, paceMs: 0, warn: () => {} });
        expect(errors).to.deep.equal(['registry/chains.json has no chain 206, but contract rows are on it']);
      });

      it('errors when an override endpoint answers another chain, even with a healthy fallback after it (Neon substitute review of #131, 4)', async () => {
        // runBoth answers chain 207 for any URL without "testnet" in it.
        process.env.VINUCHAIN_TESTNET_RPC_URL = 'https://points-at-main.invalid,https://testnet-ok.invalid'; // restored by afterEach
        const test = { [T]: codeWith(['a', 'b', 'c', 'd']) };
        const { errors, warnings } = await runBoth([testRow(T, test[T])], { test, main: {} });
        expect(warnings).to.deep.equal([]);
        expect(errors).to.have.length(1);
        expect(errors[0]).to.match(/^chain 206: RPC list for chain 206 is misconfigured: https:\/\/points-at-main\.invalid: .*is chain 207; expected 206/);
        // A healthy endpoint first still wins, as before.
        process.env.VINUCHAIN_TESTNET_RPC_URL = 'https://testnet-ok.invalid,https://points-at-main.invalid';
        const ok = await runBoth([testRow(T, test[T])], { test, main: {} });
        expect(ok.errors).to.deep.equal([]);
      });

      it('errors, not an outage warning, when a testnet probe answer is malformed or oversized', async () => {
        for (const [opts, message] of [
          [{ testnetChainId: '0x' }, 'eth_chainId: expected hex quantity, got "0x"'],
          [{ testnetChainId: '0x20000000000000' }, 'eth_chainId: expected hex quantity, got "0x20000000000000"'],
          [{ testnetBlock: () => '0x' }, 'eth_blockNumber: expected hex quantity, got "0x"'],
        ]) {
          const { errors, warnings } = await runBoth([testRow(T, codeWith(['a']))], { test: {}, main: {} }, { ...opts, testnetRpcUrls: ['https://testnet.invalid'] });
          // One for the RPC the registry lists, one for the rows that could not be checked.
          expect(errors, message).to.have.length(2);
          expect(errors[0]).to.equal(`chain 206 rpcUrl https://testnet.invalid: ${message}`);
          expect(errors[1]).to.match(/^chain 206: all RPC endpoints for chain 206 failed/).and.include(message);
          expect(warnings, message).to.deep.equal([]);
        }
      });

      it('stops the run when only the testnet head read is malformed', async () => {
        const thrown = await runBoth([testRow(T, codeWith(['a']), { deployBlock: 1 })], { test: {}, main: {} }, { testnetBlock: n => (n > 1 ? '0x' : '0x1') }).then(() => null, e => e);
        expect(thrown.message).to.equal('expected hex quantity, got "0x"');
        expect(thrown.checking).to.equal('the chain 206 head block');
      });

      it('treats a refused testnet head read as an outage: a warning, or an error in strict mode', async () => {
        // The probe's block read answers; the head read after it is refused.
        const testnetBlock = n => { if (n > 1) throw new Error('ECONNREFUSED'); return '0x1'; };
        const rows = [testRow(T, codeWith(['a']), { deployBlock: 1 })];
        const loose = await runBoth(rows, { test: {}, main: {} }, { testnetBlock });
        expect(loose.errors).to.deep.equal([]);
        expect(loose.warnings).to.have.length(1);
        expect(loose.warnings[0]).to.include('chain 206').and.include('ECONNREFUSED');
        const strict = await runBoth(rows, { test: {}, main: {} }, { testnetBlock, extra: { strictTestnet: true } });
        expect(strict.errors).to.have.length(1);
        expect(strict.errors[0]).to.include('chain 206').and.include('ECONNREFUSED');
        expect(strict.warnings).to.deep.equal([]);
      });

      it('errors when the testnet RPC answers another chain', async () => {
        const { errors, warnings } = await runBoth([testRow(T, codeWith(['a']))], { test: {}, main: {} }, { testnetChainId: '0xcf' });
        expect(warnings).to.deep.equal([]);
        expect(errors).to.have.length(1);
        expect(errors[0]).to.match(/^chain 206: all RPC endpoints for chain 206 failed/);
      });
    });

    it("counts a proxy shell's own functions together with the implementation's", async () => {
      // Shell dispatches a and b itself (admin functions); implementation dispatches c and d.
      const P = '0x6666666666666666666666666666666666666666';
      const I = '0x7777777777777777777777777777777777777777';
      const codes = { [P]: codeWith(['a', 'b']), [I]: codeWith(['c', 'd']) };
      const storage = { [P]: '0x' + I.slice(2).padStart(64, '0') };
      const { errors, warnings } = await run([row(P, codes[P], { implCodeHash: keccak256(codes[I]) })], codes, storage);
      expect(errors).to.deep.equal([]);
      expect(warnings).to.deep.equal([]);
    });
  });

  describe('legacyGeneration', () => {
    it('tags by the UTC deployment month', () => {
      const { legacyGeneration } = require('../../scripts/package/load-registry');
      expect(legacyGeneration(1779036566)).to.equal('legacy-2026-05'); // VNS block 1461402
      expect(legacyGeneration(Date.UTC(2024, 8, 30, 23, 59, 59) / 1000)).to.equal('legacy-2024-09');
      expect(() => legacyGeneration(0)).to.throw('invalid block timestamp');
    });
  });

  describe('lowerCamel export names', () => {
    it('handles leading acronyms', () => {
      expect(lowerCamel('VinuSwapFactory')).to.equal('vinuSwapFactory');
      expect(lowerCamel('WETH9')).to.equal('weth9');
      expect(lowerCamel('ENSRegistry')).to.equal('ensRegistry');
      expect(lowerCamel('SFC')).to.equal('sfc');
    });
  });

  describe('generated bindings', () => {
    it('rejects a schema-valid chain key that is a reserved word or collides with another root export (Neon substitute R9 3)', () => {
      const model = loadRegistry(ROOT);
      expect(bindingProblems(model)).to.deep.equal([]);
      for (const [key, pattern] of [['class', /reserved word/], ['getChain', /collides.*chains\.mts, chains\.mts/], ['tokens', /collides.*chains\.mts, tokens\.mts/]]) {
        const bad = JSON.parse(JSON.stringify(model));
        bad.chains[0].key = key;
        const problems = bindingProblems(bad);
        expect(problems, key).to.have.length(1);
        expect(problems[0], key).to.match(pattern);
      }
    });

    it('rejects a project slug that gives an invalid, shared or colliding export name (Neon substitute R11 1)', () => {
      const model = loadRegistry(ROOT);
      const slug = Object.keys(model.projects).find((s) => model.abis[s]);
      const renamed = (to) => {
        const bad = JSON.parse(JSON.stringify(model));
        bad.projects[to] = bad.projects[slug];
        delete bad.projects[slug];
        bad.abis[to] = bad.abis[slug];
        delete bad.abis[slug];
        return bad;
      };
      expect(bindingProblems(renamed('3d-nft')).join('\n')).to.match(/project 3d-nft: its export name "3dNft" is not a valid identifier/);
      expect(bindingProblems(renamed('get')).join('\n')).to.match(/export "getContracts" is declared more than once/);
      const twins = renamed('a-1');
      twins.projects.a1 = twins.projects['a-1'];
      expect(bindingProblems(twins).join('\n')).to.match(/projects a-1, a1: all export as "a1"/);
      // `index` would overwrite the shared `abis` namespace, so `abis.vinuswap` would vanish (Neon substitute R12 1); so
      // would `Index` on a case-insensitive file system, and two slugs that differ only in case collide there.
      for (const to of ['index', 'Index']) {
        expect(bindingProblems(renamed(to))).to.deep.equal([`project ${to}: its ABI module abis/${to}.mjs would replace the shared abis/index.mjs`]);
        expect(() => generateSources(renamed(to))).to.throw(/would replace another generated module/);
      }
      const cased = renamed('Foo');
      cased.abis.foo = cased.abis.Foo;
      expect(bindingProblems(cased)).to.deep.equal(['projects Foo, foo: all write abis/foo.mjs on a case-insensitive file system']);
    });

    it('counts only real declarations, not text in a generated comment (Neon substitute R10 2)', () => {
      const model = JSON.parse(JSON.stringify(loadRegistry(ROOT)));
      model.chains[0].name = 'VinuChain Mainnet\nexport const vinuchain';
      expect(bindingProblems(model)).to.deep.equal([]);
    });
  });

  describe('generated comments', () => {
    it('escapes a schema-valid `*/` in a chain or project name, so the generated modules still compile (Neon substitute R8 3)', () => {
      const ts = require('typescript');
      const model = JSON.parse(JSON.stringify(loadRegistry(ROOT)));
      model.chains[0].name = 'Vinu */ Chain';
      const slug = Object.keys(model.projects)[0];
      model.projects[slug].name = 'Project */ x';
      model.projects[slug].website = 'https://example.org/*/';
      const files = generateSources(model);
      const diagnostics = (source) => ts.transpileModule(source, { reportDiagnostics: true, compilerOptions: { module: ts.ModuleKind.ESNext } }).diagnostics.length;
      for (const name of ['chains.mts', 'contracts.mts']) expect(diagnostics(files[name]), name).to.equal(0);
      // Unescaped, the same name ends the comment early.
      expect(diagnostics(files['chains.mts'].replace('Vinu *\\/ Chain', 'Vinu */ Chain'))).to.be.above(0);
    });
  });

  describe('built package', () => {
    let lib;
    let abis;

    before(async () => {
      buildPackage();
      lib = await import(pathToFileURL(path.join(ROOT, 'lib', 'index.mjs')).href);
      abis = await import(pathToFileURL(path.join(ROOT, 'lib', 'abis', 'vinuswap.mjs')).href);
    });

    it('resolves every exports target', () => {
      const targets = [];
      const walk = v => (typeof v === 'string' ? targets.push(v) : Object.values(v).forEach(walk));
      walk(pkg.exports);
      // Each wildcard target with a real file in place of `*` (council R1 Opus S14: not just the directory).
      const fill = {
        abis: 'vinuswap',
        registry: 'token-blacklist.json',
        tokens: '0x71B4E99547Ad8b307C1313284b4bAc64988C53BB/0x71B4E99547Ad8b307C1313284b4bAc64988C53BB.json',
        contracts: 'vinuswap/info.json',
        schemas: 'token-blacklist.schema.json',
      };
      const fillFor = subpath => fill[Object.keys(fill).find(k => subpath.includes(`/${k}/`))];
      for (const t of targets) {
        const concrete = t.includes('*') ? t.replace('*', fillFor(t)) : t;
        expect(fs.statSync(path.join(ROOT, concrete)).isFile(), t).to.equal(true);
      }
      // And through the package name, as a consumer imports it: every subpath, a wildcard one with a
      // real file, resolves to an existing file.
      for (const subpath of Object.keys(pkg.exports)) {
        const name = pkg.name + subpath.slice(1).replace('*', fillFor(subpath) || '');
        const resolved = require.resolve(name, { paths: [ROOT] });
        expect(fs.statSync(resolved).isFile(), name).to.equal(true);
      }
      expect(pkg.files).to.include.members(['lib', 'registry']);
      expect(pkg.sideEffects).to.equal(false);
    });

    it('exports exactly the JSON data', () => {
      expect(lib.tokens).to.deep.equal(model.tokens);
      expect(lib.blacklistedTokens).to.deep.equal(model.blacklistedTokens);
      expect(lib.vinuswapDeployments).to.deep.equal(model.vinuswap.deployments);
      expect(lib.feeTiers).to.deep.equal(model.vinuswap.feeTiers);
      expect(lib.poolBlacklist).to.deep.equal(model.vinuswap.poolBlacklist);
      expect(lib.vinuswapContracts).to.deep.equal(model.projects.vinuswap.contracts);
      expect(abis.vinuSwapFactoryAbi).to.deep.equal(model.abis.vinuswap.VinuSwapFactory);
      expect(lib.abis.vinufinance.basePoolAbi).to.deep.equal(model.abis.vinufinance.BasePool);
    });

    it('emits viem-shaped chains', () => {
      expect(lib.vinuchain).to.deep.include({ id: 207, name: 'VinuChain', testnet: false });
      expect(lib.vinuchain.rpcUrls.default.http).to.deep.equal(['https://rpc.vinuchain.org']);
      expect(lib.vinuchain.blockExplorers.default).to.deep.equal({
        name: 'VinuExplorer',
        url: 'https://mainnet.vinuexplorer.org',
        apiUrl: 'https://mainnet.vinuexplorer.org/api',
        restApiUrl: 'https://mainnet.vinuexplorer.org/api/v2',
      });
      // viem sends nativeCurrency whole to wallet_addEthereumChain: only the EIP-3085 fields (#134).
      expect(lib.vinuchain.nativeCurrency).to.deep.equal({ name: 'VinuChain', symbol: 'VC', decimals: 18 });
      expect(lib.vinuchainTestnet.nativeCurrency).to.deep.equal({ name: 'VinuChain', symbol: 'VC', decimals: 18 });
      // The logo is a separate export: viem has deprecated a chain's `custom` field.
      const logo = 'https://raw.githubusercontent.com/VinuChain/vinuchain-lists/main/assets/vc.png';
      expect(lib.nativeCurrencyLogos).to.deep.equal({ 206: logo, 207: logo });
      for (const c of lib.chains) expect(c).to.not.have.property('custom');
      expect(lib.vinuchain.contracts.multicall3.address).to.equal('0x63CE2062281fb85fE5BC407799A455C21f35F355');
      expect(lib.vinuchainTestnet).to.deep.include({ id: 206, testnet: true });
      expect(lib.getChain(206)).to.equal(lib.vinuchainTestnet);
    });

    it('answers token status', () => {
      const wvc = '0xEd8c5530a0A086a12f57275728128a60DFf04230';
      expect(lib.getTokenStatus(207, wvc.toLowerCase())).to.equal('verified');
      expect(lib.getTokenStatus(207, '0xb764fa935368e692f3090d0aa289a6ae99d3767b')).to.equal('blacklisted');
      // The VIR look-alike paired in the blacklisted pool is blacklisted itself (council R1 Opus S13).
      expect(lib.getTokenStatus(207, '0x6BC30Ebb0A095A590D6d351C4065A922e0214d00')).to.equal('blacklisted');
      expect(lib.getTokenStatus(206, wvc)).to.equal('unknown');
      expect(lib.tokensBySymbol[207].WVC.address).to.equal(wvc);
    });

    it('answers fee tiers and tick spacing per generation', () => {
      expect(lib.getFeeTiers().map(t => t.fee)).to.deep.equal([500, 3000, 10000]);
      expect(lib.getFeeTiers('legacy-2024-06')).to.deep.equal([]);
      expect(lib.getTickSpacing(3000)).to.equal(60);
      // 0: known, the current Controller has no default for 0.25%. undefined: not recorded.
      expect(lib.getTickSpacing(2500)).to.equal(0);
      expect(lib.getTickSpacing(2500, 'legacy-2024-09')).to.equal(undefined);
      expect(lib.getTickSpacing(123)).to.equal(undefined);
      expect(lib.feeTiers.map(t => t.label)).to.deep.equal(['0.05%', '0.25%', '0.30%', '1.00%']);
    });

    it('answers contract and pool lookups', () => {
      expect(lib.getContract('vinuswap', 'SwapRouter').address).to.equal('0x48f450475a8b501A7480C1Fd02935a7327F713Ad');
      expect(lib.getContract('vinuswap', 'SwapRouter', { generation: 'legacy-2024-06' }).address).to.equal(
        '0xdd9fE9159221f02FE24d0D325D865220714E19f9'
      );
      expect(lib.getContracts('vinufinance', { chainId: 207 }).filter(c => c.name === 'BasePool')).to.have.length(10);
      expect(lib.getContracts('vinuearn', { chainId: 207 }).map(c => c.address)).to.deep.equal([
        '0x00257663EB5ed175603a20694bA6086f01e4D103',
        '0xf4a51C250E49fA480EB9Cf216E8A58d4326e91bc',
        '0x26397f13411555a90c1B7bB9a9DeF814BfE2Ba3B',
        '0xF26c65dC348336c49517C54A16c9d112A4307315'
      ]);
      expect(lib.isBlacklistedPool('0x2a37ad012f5b6638f58445ca596d778ce4d1bc6f')).to.equal(true);
      expect(lib.isBlacklistedPool('0x2a37ad012f5b6638f58445ca596d778ce4d1bc6f', 206)).to.equal(false);
    });

    it('answers VinuSwap pool lookups (#114)', () => {
      const VINU = '0x00c1E515EA9579856304198EFb15f525A0bb50f6';
      const USDT = '0xC0264277fcCa5FCfabd41a8bC01c1FcAF8383E41';
      expect(lib.vinuswapPools).to.have.length(43);
      expect(lib.poolInitCodeHashes.current).to.equal(lib.poolInitCodeHash);
      // Either token order, any case; the generation defaults to current.
      const legacy = lib.getPool(USDT.toLowerCase(), VINU, 2500, 'legacy-2024-09');
      expect(legacy.address).to.equal('0x3424b0dd7715C8db92414DB0c5A9E5FA0D51cCb5');
      expect(lib.getPool(VINU, USDT, 2500, 'legacy-2024-06').address).to.equal('0x3AefC7Ff49ad0CB62A71BFF3DA8444BA1eA7b9EA');
      expect(lib.getPool(VINU, USDT, 2500)).to.equal(undefined);
      const current = lib.getPool(USDT, VINU, 500);
      expect(current.generation).to.equal('current');
      expect(current.address).to.equal('0x4B9570E80cC1b08089D50E4EF946E6fE7c7f070d');
      expect(current).to.include({ fee: 500, tickSpacing: 10, chainId: 207 });
      // A pool pairing a counterfeit token is not listed.
      expect(lib.getPool('0xb764fA935368e692f3090d0aa289A6aE99D3767b', USDT, 500)).to.equal(undefined);
    });

    it('keeps superseded deployments out of the current generation', () => {
      // Testnet: SFC, StakerInfo and EntryPoint are current, and of the quota rows only PaybackV2.
      expect(lib.getContracts('vinuchain', { chainId: 206, generation: 'current' }).map(c => c.name)).to.deep.equal([
        'SFC', 'StakerInfo', 'QuotaContractV2', 'EntryPoint',
      ]);
      // The superseded 2026-05 testnet V2 stays out of the current generation.
      expect(lib.getContracts('vinuchain', { chainId: 206, generation: 'legacy-2026-05' }).map(c => c.name)).to.include(
        'QuotaContractV2'
      );
      // VNS: the pause-enabled controller is current; the pre-F3 one is legacy.
      expect(lib.getContract('vns', 'VNSRegistrarController', { chainId: 206 }).address).to.equal(
        '0x3Ab5bfC6486395Ee144b8014da6590DF5b760aC6'
      );
      expect(lib.getContract('vns', 'RetiredVNSRegistrarController', { chainId: 206 })).to.equal(undefined);
      expect(
        lib.getContract('vns', 'RetiredVNSRegistrarController', { chainId: 206, generation: 'legacy-2026-05' }).address
      ).to.equal('0x313b4C7CDe49a74983205c938f904b4a488bDb14');
    });

    it('keeps stdout clean, so `npm pack --json` prints only its manifest (Neon substitute R1 5)', () => {
      // prepare and prepack run the build inside `npm pack`; its summary goes to stderr.
      const env = { ...process.env };
      delete env.VINU_REGISTRY_SKIP_PREPARE;
      for (const script of ['build-package.js', 'prepare.js']) {
        const out = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'package', script)], { cwd: ROOT, encoding: 'utf8', stdio: 'pipe', env });
        expect(out, script).to.equal('');
      }
      const skipped = execFileSync(process.execPath, [path.join(ROOT, 'scripts', 'package', 'prepare.js')], {
        cwd: ROOT, encoding: 'utf8', stdio: 'pipe', env: { ...env, VINU_REGISTRY_SKIP_PREPARE: '1' },
      });
      expect(skipped).to.equal('');
    });

    it('ships THIRD_PARTY_NOTICES.md and every licence text it links to', function () {
      this.timeout(60000);
      // --ignore-scripts: list what `files` selects without rebuilding lib/.
      const out = execFileSync('npm pack --dry-run --json --ignore-scripts', { cwd: ROOT, encoding: 'utf8', stdio: 'pipe', shell: true });
      const shipped = new Set(JSON.parse(out)[0].files.map(f => f.path.replace(/\\/g, '/')));
      expect(pkg.license).to.equal('SEE LICENSE IN THIRD_PARTY_NOTICES.md');
      expect(shipped.has('THIRD_PARTY_NOTICES.md'), 'THIRD_PARTY_NOTICES.md').to.equal(true);
      const notices = fs.readFileSync(path.join(ROOT, 'THIRD_PARTY_NOTICES.md'), 'utf8');
      const linked = [...new Set(notices.match(/LICENSES\/[A-Za-z0-9.-]+\.txt/g))];
      expect(linked).to.have.length.of.at.least(3);
      for (const file of linked) expect(shipped.has(file), file).to.equal(true);

      // Sources with no licence statement, or UNLICENSED, stay in the repo only; their ABIs ship.
      for (const file of lic.EXCLUDED_SOURCES) {
        expect(shipped.has(file), file).to.equal(false);
        expect(shipped.has(file.replace(/\.sol$/, '_abi.json')), file).to.equal(true);
      }
      // The SFC build input embeds SFC.sol.
      expect([...shipped].filter(f => f.startsWith('contracts/vinuchain/verification/'))).to.deep.equal([]);
      // Nor does any shipped file embed an excluded source.
      for (const file of shipped) {
        const text = fs.readFileSync(path.join(ROOT, file), 'latin1');
        for (const { marker, sources } of lic.CONTENT_MARKERS) {
          expect(text.includes(marker), `${file} contains text of ${sources.join(', ')}`).to.equal(false);
        }
      }

      // Every shipped source is either VinuChain's own (MIT, no row) or has a row in the package
      // section, so a third-party file that nobody listed fails here.
      const { packageRows, repoRows } = lic.noticeRows(ROOT);
      const sources = [...shipped].filter(f => f.endsWith('.sol'));
      for (const file of lic.OWN_SOURCES) expect(sources, `own source ${file}`).to.include(file);
      for (const file of sources) {
        if (lic.OWN_SOURCES.includes(file)) {
          expect(lic.spdxOf(fs.readFileSync(path.join(ROOT, file), 'utf8')), file).to.equal('MIT');
          expect(packageRows.has(file), `${file} is listed as own and has a row`).to.equal(false);
        } else {
          expect(packageRows.has(file), `${file} has no row in THIRD_PARTY_NOTICES.md`).to.equal(true);
        }
      }
      expect(packageRows.has('contracts/vns/vns-port.patch'), 'vns-port.patch').to.equal(true);
      // Package rows name shipped files; rows below the package section name files that exist and do not ship.
      for (const row of packageRows) expect(shipped.has(row), `package row ${row}`).to.equal(true);
      for (const row of repoRows) {
        expect(fs.existsSync(path.join(ROOT, row)), `repository row ${row}`).to.equal(true);
        expect([...shipped].some(f => f === row || f.startsWith(row.endsWith('/') ? row : `${row}/`)), `repository row ${row} ships`).to.equal(false);
      }
    });

    it('type-checks a consumer: const ABIs and literal addresses', () => {
      const tsc = require.resolve('typescript/bin/tsc');
      try {
        execFileSync(process.execPath, [tsc, '-p', path.join(ROOT, 'tests', 'package', 'tsconfig.json')], {
          cwd: ROOT,
          encoding: 'utf8',
          stdio: 'pipe',
        });
      } catch (e) {
        throw new Error(`consumer.ts failed to type-check:\n${e.stdout}${e.stderr}`);
      }
    });
  });
});
