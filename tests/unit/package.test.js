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
const { AbiCoder, getCreate2Address, keccak256 } = require('ethers');

const { loadRegistry, coingeckoIdFromUrl, ROOT } = require('../../scripts/package/load-registry');
const { bindingProblems, buildPackage, generateSources, lowerCamel } = require('../../scripts/package/build-package');
const pv = require('../../scripts/validators/package-validator');
const pkg = require('../../package.json');

const clone = value => JSON.parse(JSON.stringify(value));

describe('@vinu/registry package', function () {
  // The build tests compile the generated package with tsc, which takes longer than mocha's default.
  this.timeout(120000);

  const model = loadRegistry(ROOT);

  describe('loader', () => {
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
        fs.cpSync(path.join(ROOT, 'registry'), path.join(tmp, 'registry'), { recursive: true });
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
    const metadata = (body) => body + (body.length / 2).toString(16).padStart(4, '0');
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

    it('stops at the Solidity metadata, and only at a map that decodes as solc writes it', () => {
      // stakedToken's PUSH4 inside a real trailer's IPFS hash is not code: `63 cc7a262e` replaces
      // four hash bytes, which keeps the map well formed.
      const hashed = REAL_METADATA.replace('9d4fb54d6e', '63cc7a262e');
      expect(pv.metadataStart(Buffer.from('5f5ffd' + hashed, 'hex'))).to.equal(3);
      expect(pv.selectorCoverage(abi, '0x5f5ffd' + hashed).present).to.deep.equal([]);
      // The same bytes before metadata are found; code with no metadata is scanned to its end.
      expect(pv.selectorCoverage(abi, '0x63cc7a262e50' + REAL_METADATA).present).to.deep.equal(['stakedToken']);
      expect(pv.selectorCoverage(abi, '0x63cc7a262e50').present).to.deep.equal(['stakedToken']);
      // Every form solc writes decodes too (Opus R43-2): {bzzr1, experimental, solc} (solc 0.5.11 to 0.6,
      // experimental features on), {bzzr0} (0.4 and early 0.5), a prerelease solc version as text
      // (`0.8.31-ci.2025`), and one written with a one-byte length (0x78) and a commit; then {solc}
      // (bytecodeHash none), {bzzr0, experimental} (0.4), {bzzr0, solc} (0.5.9 and 0.5.10) and
      // {ipfs, experimental, solc}, and a version built from a changed tree (`.mod`, Opus R45-2).
      const text = (s) => Buffer.from(s).toString('hex');
      for (const map of [
        'a365627a7a72315820' + '11'.repeat(32) + '6c6578706572696d656e74616cf564736f6c6343000511',
        'a165627a7a72305820' + '22'.repeat(32),
        'a164736f6c636e302e382e33312d63692e32303235',
        'a164736f6c637818' + text('0.8.31-nightly.2025.1.1x'),
        'a164736f6c637827' + text('0.8.31-nightly.2025.1.1+commit.abcdef12'),
        'a164736f6c6343000812',
        'a164736f6c63782b' + text('0.8.31-develop.2025.1.1+commit.abcdef12.mod'),
        'a265627a7a72305820' + '22'.repeat(32) + '6c6578706572696d656e74616cf5',
        'a265627a7a72305820' + '22'.repeat(32) + '64736f6c6343000509',
        'a3646970667358221220' + '11'.repeat(32) + '6c6578706572696d656e74616cf5' + '64736f6c6343000812',
      ]) {
        expect(pv.metadataStart(Buffer.from('00' + metadata(map), 'hex')), map).to.equal(1);
      }
      // Last bytes that only look like metadata leave the code whole (Codex WH-AI R43 1, Neon substitute
      // R14 1, Opus R42-2). The reviewers' cases hide a real PUSH4 behind a map head in push data or
      // followed by code.
      // Codex WH-AI R44 1: a map whose solc version is 5 bytes of code as text, and one whose solc
      // version is 6 bytes of code (a release version is 3 bytes), with a JUMP to the JUMPDEST inside it.
      // Opus R44-2: an `ipfs` value that starts with code, not the 0x1220 multihash prefix. Codex WH-AI
      // R45 1: a map count in an extra byte, and an IPFS hash without the prefix, each in a PUSH10.
      for (const code of [
        '0x60a05063cc7a262e50610009',
        '0x600456a05b63cc7a262e50000009',
        '0x60a063cc7a262e500007',
        '0x66a164736f6c636563cc7a262e000c',
        '0x600a56a164736f6c63465b63cc7a262e000d',
        '0x600b56a1646970667358225b63cc7a262e' + '00'.repeat(28) + '002a',
        '0x69b80165627a7a72305820' + '63cc7a262e' + '00'.repeat(27) + '002a',
        '0x69a2646970667358220000' + '63cc7a262e' + '00'.repeat(27) + '64736f6c63430008130033',
      ]) {
        expect(pv.selectorCoverage(abi, code).present, code).to.deep.equal(['stakedToken']);
      }
      // Opus R45-1: {solc, ipfs}, keys out of solc's order, with a PUSH4 that starts in the version
      // bytes and ends in the `ipfs` key, compared and jumped on inside the hash.
      const outOfOrder = '0x60003560e01c601056a264736f6c63435b63cc646970667358221220aabb5014602457005b00000000000000000000000000000000000000000000000033';
      expect([...pv.pushedSelectors(outOfOrder)]).to.include('cc646970');
      // Codex WH-AI R46 2: a version no solc writes hides the constant pushed before it.
      expect([...pv.pushedSelectors('0x6da164736f6c636f302e382e33312b636f6d6d69742e610016')]).to.include('6f6d6d69');
      expect([...pv.pushedSelectors('0x66a164736f6c634363cc7a000a')]).to.include('cc7a000a');
      // And each rule of the decoder, each trailer left whole:
      // - the map: empty, a 0xb8 head with a count past the data, a head that is no map;
      // - keys: one solc never writes, a byte-string key, a key written twice, a key past the end;
      // - values: no string or boolean, `false`, a string past the end, bytes left over;
      // - argument sizes: reserved (0x5c), two bytes (0x59, 0x79: solc never writes one), and a
      //   one-byte argument under 24 for the map, a key, a byte value and a text value (Opus R44-1:
      //   solc writes those inline);
      // - each key's value (Codex WH-AI R44 1, Neon substitute R15 2, Opus R44-2 and R44-3): a release
      //   version of 4 bytes; a text version that is no version, has bytes before it or code after it;
      //   an IPFS hash of 33 bytes or without the 0x1220 multihash prefix; Swarm hashes of 31 bytes;
      //   each hash as a text string; `experimental` as a string or `false`; `true` on solc and on
      //   ipfs; a version with other characters, a suffix without `-` or `+`, or a build part that is no commit;
      // - the keys together (Neon substitute R16 2): `experimental` alone, `ipfs` or `bzzr1` without
      //   `solc`, and two hashes; and out of solc's order (Opus R45-1): `solc` before `ipfs`, before
      //   `bzzr1` or before `experimental`, and `experimental` before `bzzr0`;
      // - a commit of 1 hex digit (solc writes 8) and a release version 204.122.0 (every release is
      //   0.x) (Codex WH-AI R46 2);
      // - a one-byte argument of exactly 23 (Opus R45-4: the boundary of the minimal-length rule);
      // - a two-byte text length that is otherwise valid (Codex WH-AI R45 2);
      // - cut-off heads (Codex WH-AI R44 4): a one-byte argument with no byte after it, for the map
      //   and for a value; and a length of zero or past the start of the code.
      for (const trailer of [
        metadata('a0'),
        metadata('b8' + REAL_METADATA.slice(2, -4)),
        metadata('a1646162636443000812'),
        metadata('a164736f6c6301'),
        metadata('a164736f6c634300081200'),
        metadata('a164736f6c634300'),
        metadata('a164736f6c635c' + '00'.repeat(28)),
        metadata('a164736f6c63590003000812'),
        metadata('a164736f6c6379' + text('0.8.31-nightly.2025.1.1xy')),
        metadata('a144736f6c6343000812'),
        metadata('0164736f6c6343000812'),
        metadata('a164736f6c63f4'),
        metadata('a164736f6c634400081200'),
        metadata('a164736f6c6363' + text('zzz')),
        metadata('a164736f6c6367' + text(' 0.8.18')),
        metadata('a26469706673582112200000' + '00'.repeat(29) + '64736f6c6343000812'),
        metadata('a165627a7a7230581f' + '22'.repeat(31)),
        metadata('a265627a7a7231581f' + '22'.repeat(31) + '64736f6c6343000812'),
        metadata('a26c6578706572696d656e74616c647472756564736f6c6343000812'),
        metadata('a164736f6c63f5'),
        metadata('a26469706673f564736f6c6343000812'),
        metadata('a2646970667358220000' + '00'.repeat(32) + '64736f6c6343000812'),
        metadata('a26469706673782212' + '20'.repeat(33) + '64736f6c6343000812'),
        metadata('a165627a7a72307820' + '22'.repeat(32)),
        metadata('a265627a7a72317820' + '22'.repeat(32) + '64736f6c6343000812'),
        metadata('a164736f6c636b' + text('0.0.0') + '5b63cc7a262e'),
        metadata('b80164736f6c6343000812'),
        metadata('a1780464736f6c6343000812'),
        metadata('a164736f6c635803000812'),
        metadata('a164736f6c637805' + text('0.8.1')),
        metadata('a164736f6c637817' + text('0.8.31-nightly.2025.1.1')),
        metadata('a164736f6c636f' + text('0.8.31+commit.a')),
        metadata('a164736f6c6343cc7a00'),
        metadata('a264736f6c63430008126469706673582212' + '20'.repeat(33)),
        metadata('a26c6578706572696d656e74616cf565627a7a72305820' + '22'.repeat(32)),
        metadata('a264736f6c634300081265627a7a72315820' + '11'.repeat(32)),
        metadata('a264736f6c63430008126c6578706572696d656e74616cf5'),
        metadata('a26c6578706572696d656e74616cf464736f6c6343000812'),
        metadata('a164736f6c63790018' + text('0.8.31-nightly.2025.1.1x')),
        metadata('a164736f6c6367' + text('0.8.18!')),
        metadata('a164736f6c636a' + text('0.8.19oops')),
        metadata('a164736f6c636d' + text('0.8.19+commit')),
        metadata('a16c6578706572696d656e74616cf5'),
        metadata('a1646970667358221220' + '11'.repeat(32)),
        metadata('a165627a7a72315820' + '11'.repeat(32)),
        metadata('a3646970667358221220' + '11'.repeat(32) + '65627a7a72305820' + '22'.repeat(32) + '64736f6c6343000812'),
        metadata('a264736f6c634300081264736f6c6343000812'),
        metadata('b8'),
        metadata('a164736f6c6378'),
        metadata('a164736f6c'),
        '0000',
        'ffff',
      ]) {
        const bytes = Buffer.from('63cc7a262e' + trailer, 'hex');
        expect(pv.metadataStart(bytes), trailer).to.equal(bytes.length);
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

    it('classifies coverage: under half an error, any missing a warning', () => {
      expect(pv.classifyCoverage({ present: ['a'], missing: ['b', 'c'], total: 3 })).to.equal('error');
      expect(pv.classifyCoverage({ present: ['a'], missing: ['b'], total: 2 })).to.equal('warn');
      expect(pv.classifyCoverage({ present: ['a', 'b'], missing: [], total: 2 })).to.equal('ok');
      expect(pv.classifyCoverage({ present: [], missing: [], total: 0 })).to.equal('ok');
    });
  });

  describe('live ABI check against a fake RPC', () => {
    const fn = name => ({ type: 'function', name, inputs: [], outputs: [], stateMutability: 'view' });
    const abi = ['a', 'b', 'c', 'd'].map(fn);
    const codeWith = names => asm(SELECTOR, cases(names), REVERT, BODY);

    function run(contracts, codes, storage = {}, options = {}) {
      const fetchImpl = async (url, init) => {
        const { method, params } = JSON.parse(init.body);
        let result;
        if (method === 'eth_chainId') result = '0xcf';
        else if (method === 'eth_blockNumber') result = '0x1';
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
        .then(errors => ({ errors, warnings }));
    }
    const row = (address, code, extra = {}) => ({
      name: 'X', artifact: 'X', chainId: 207, address, codeHash: keccak256(code), ...extra,
    });

    it('probes every chain\'s RPCs against its own chain ID (Neon substitute R1 2)', async () => {
      // A testnet URL answering mainnet's chain ID is an error; an unreachable testnet URL a warning.
      const answers = { 'https://rpc.vinuchain.org': '0xcf', 'https://main.invalid': '0xcf', 'https://test-points-at-main.invalid': '0xcf', 'https://test.invalid': '0xce' };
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
    });

    it('errors below half, warns at exactly half, passes when complete', async () => {
      const A = '0x1111111111111111111111111111111111111111';
      const B = '0x2222222222222222222222222222222222222222';
      const C = '0x3333333333333333333333333333333333333333';
      const codes = { [A]: codeWith(['a']), [B]: codeWith(['a', 'b']), [C]: codeWith(['a', 'b', 'c', 'd']) };
      const { errors, warnings } = await run([row(A, codes[A]), row(B, codes[B]), row(C, codes[C])], codes);
      expect(errors).to.have.length(1);
      expect(errors[0]).to.include(A).and.include('matches only 1/4');
      expect(warnings).to.have.length(1);
      expect(warnings[0]).to.include(B).and.include('2/4 functions not in the deployed bytecode: c, d');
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
      expect(lib.vinuchain.blockExplorers.default.url).to.equal('https://vinuexplorer.org');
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

    it('keeps superseded deployments out of the current generation', () => {
      // Testnet quota: only PaybackV2 is current; the 2024-04 proxy and implementation are legacy.
      expect(lib.getContracts('vinuchain', { chainId: 206, generation: 'current' }).map(c => c.name)).to.deep.equal([
        'QuotaContractV2',
      ]);
      // VNS: the pause-enabled controller is current; the pre-F3 one is legacy.
      expect(lib.getContract('vns', 'VNSRegistrarController', { chainId: 206 }).address).to.equal(
        '0x67f98dD44B88bE9fAB06e3b94C77EB2444E81695'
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
