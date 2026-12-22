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
const { buildPackage, lowerCamel } = require('../../scripts/package/build-package');
const pv = require('../../scripts/validators/package-validator');
const pkg = require('../../package.json');

const clone = value => JSON.parse(JSON.stringify(value));

describe('@vinu/registry package', function () {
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

    it('reject a blacklisted token that is also verified', () => {
      const m = clone(model);
      m.blacklistedTokens.push({ ...m.tokens[0], status: 'blacklisted', reason: 'other' });
      expect(pv.checkDuplicates(m).join('\n')).to.match(/is also a verified token/);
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

  // A tiny assembler for dispatcher fixtures: parts are hex strings, { label } marks a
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
  // solc's dispatcher guard, PUSH1 4 CALLDATASIZE LT PUSH1 0 JUMPI: short calldata jumps away
  // (to offset 0, not a JUMPDEST, so that side ends); cases count only after it.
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
      expect(pv.selectorCoverage(abi, '0x').present).to.deep.equal([]);
    });

    it('reads push data as data, and requires a selector-width constant', () => {
      // PUSH5 0xacc7a262ef: stakedToken's bytes inside a wider push are not a selector.
      expect(pv.selectorCoverage(abi, asm(SELECTOR, '80', '64acc7a262ef', '14', { to: 'body' }, '57', REVERT, BODY)).present).to.deep.equal([]);
      // PUSH4 0xff115269 is not forceTokenSnapshotCheck (0x00115269): widths must agree.
      expect(pv.selectorCoverage(abi, asm(SELECTOR, cases(['ff115269']), REVERT, BODY)).present).to.deep.equal([]);
      // stakedToken's bytes as the data of a PUSH32 are never decoded as instructions.
      const hidden = '7f' + ('8063cc7a262e14' + '610000' + '57').padEnd(64, '0');
      expect(pv.selectorCoverage(abi, asm(SELECTOR, hidden, REVERT)).present).to.deep.equal([]);
    });

    it('counts only comparisons of the calldata selector', () => {
      // The legacy case shape with no selector extraction before it: not a dispatcher.
      expect(pv.selectorCoverage(abi, asm(cases(['cc7a262e']), REVERT, BODY)).present).to.deep.equal([]);
      // The selector pushed to build calldata for another contract (PUSH4 sel PUSH1 0xe0 SHL).
      expect(pv.selectorCoverage(abi, asm(SELECTOR, '63cc7a262e60e01b', REVERT)).present).to.deep.equal([]);
    });

    it('does not count a comparison in a function body (Codex WH-AI R5-1, round-6 F1)', () => {
      // same() dispatches to a body that does `if (x == 0xcc7a262e)` with the exact old
      // dispatcher shapes: DUP1 PUSH4 c EQ PUSH2 JUMPI, then PUSH4 c DUP2 SUB PUSH2 JUMPI
      // (the form Codex compiled). x (PUSH1 1 here) is not the calldata selector, so
      // stakedToken() is not dispatched, although the selector is still on the stack below.
      const code = asm(
        SELECTOR, cases(['same'], 'same'), REVERT,
        { label: 'same' }, '6001', '80', '63cc7a262e', '14', { to: 'ret' }, '57',
        '63cc7a262e', '81', '03', { to: 'ret' }, '57', '00',
        { label: 'ret' }, '00'
      );
      expect([...pv.dispatchedSelectors(code)]).to.deep.equal([sel('same')]);
      expect(pv.selectorCoverage(abi, code).present).to.deep.equal([]);
    });

    it('follows via-IR dispatchers: SUB cases, an extraction helper, and binary splits', () => {
      // PUSH4 sel SUB PUSH2 fallback JUMPI: jumps away when the selector differs.
      expect([...pv.dispatchedSelectors(asm(SELECTOR, '63cc7a262e', '03', { to: 'body' }, '57', '00', BODY))]).to.deep.equal(['cc7a262e']);
      // Unoptimized via-IR: PUSH2 ret PUSH0 CALLDATALOAD PUSH2 helper JUMP; helper: SHR SWAP1 JUMP.
      const helper = asm(
        GUARD, { to: 'ret' }, '5f', '35', { to: 'helper' }, '56',
        { label: 'helper' }, '60e0', '1c', '90', '56',
        { label: 'ret' }, '63cc7a262e', '03', { to: 'body' }, '57', '00', BODY
      );
      expect([...pv.dispatchedSelectors(helper)]).to.deep.equal(['cc7a262e']);
      // Large legacy dispatchers split on a pivot (DUP1 PUSH4 pivot GT PUSH2 low JUMPI: GT(pivot,
      // sel), so selectors below the pivot jump). a() = 0x0dbe671f is below 0x30000000 and
      // b() = 0x4df7e3d0 above it, so each sits on its own side.
      const split = asm(
        SELECTOR, '80', '6330000000', '11', { to: 'low' }, '57', cases(['b']), REVERT,
        { label: 'low' }, cases(['a']), REVERT, BODY
      );
      expect([...pv.dispatchedSelectors(split)].sort()).to.deep.equal([sel('a'), sel('b')].sort());
      // A case on the side of a split its selector cannot reach does not count (Codex WH-AI R11 F2).
      const wrongSide = asm(
        SELECTOR, '80', '6330000000', '11', { to: 'low' }, '57', cases(['a']), REVERT,
        { label: 'low' }, cases(['b']), REVERT, BODY
      );
      expect([...pv.dispatchedSelectors(wrongSide)]).to.deep.equal([]);
    });

    it('reads the pre-0.5 selector extraction (DIV by 2**224, AND 0xffffffff)', () => {
      const old = GUARD + '6000' + '35' + '7c' + '01' + '00'.repeat(28) + '90' + '04' + '63ffffffff' + '16';
      expect([...pv.dispatchedSelectors(asm(old, cases(['cc7a262e']), REVERT, BODY))]).to.deep.equal(['cc7a262e']);
    });

    it('reads an unmasked DIV and a 2 ** 0xe0 divisor built with EXP (Codex WH-AI R7-2, Opus R7-1)', () => {
      // byzantium-era: PUSH1 0 CALLDATALOAD PUSH29 0x01<28 zero bytes> SWAP1 DIV, no AND mask.
      const div = GUARD + '6000' + '35' + '7c' + '01' + '00'.repeat(28) + '90' + '04';
      expect([...pv.dispatchedSelectors(asm(div, cases(['cc7a262e']), REVERT, BODY))]).to.deep.equal(['cc7a262e']);
      // Low optimizer runs: PUSH1 0xe0 PUSH1 2 EXP PUSH1 0 CALLDATALOAD DIV.
      const exp = GUARD + '60e0' + '6002' + '0a' + '6000' + '35' + '04';
      expect([...pv.dispatchedSelectors(asm(exp, cases(['cc7a262e']), REVERT, BODY))]).to.deep.equal(['cc7a262e']);
      // EXP of anything else is not the divisor.
      const exp3 = GUARD + '60e0' + '6003' + '0a' + '6000' + '35' + '04';
      expect([...pv.dispatchedSelectors(asm(exp3, cases(['cc7a262e']), REVERT, BODY))]).to.deep.equal([]);
    });

    it('reads the zero selector tested with ISZERO, or used directly as the jump condition (Codex WH-AI R7-3, R10 F2, Opus R7-4)', () => {
      // solc 0.8.24 via-IR, optimizer 200: function blockHashAddendsInexpansible(uint256) (selector
      // 0x00000000) beside a payable fallback. The selector itself decides the JUMPI: non-zero
      // jumps to the fallback, zero falls through to the function.
      const viaIrZero = '0x60808060405260043610156014575b60095f55005b5f3560e01c600e573460355760203660031901126035576020906004358152f35b5f80fd';
      expect([...pv.dispatchedSelectors(viaIrZero)]).to.deep.equal(['00000000']);
      // DUP1 ISZERO PUSH2 body JUMPI: the optimizer's case for selector 0x00000000.
      const code = asm(SELECTOR, '80', '15', { to: 'body' }, '57', cases(['cc7a262e']), REVERT, BODY);
      expect([...pv.dispatchedSelectors(code)].sort()).to.deep.equal(['00000000', 'cc7a262e']);
      // ISZERO(EQ ...) flips the case: the jump is the no-match side.
      const flipped = asm(SELECTOR, '80', '63cc7a262e', '14', '15', { to: 'next' }, '57', '00', { label: 'next' }, cases(['a']), REVERT, BODY);
      expect([...pv.dispatchedSelectors(flipped)].sort()).to.deep.equal(['cc7a262e', sel('a')].sort());
    });

    it('counts a case only when its jump lands on a JUMPDEST (Codex WH-AI R7-5)', () => {
      // A destination that is not a JUMPDEST: offset 1 is the immediate byte of the guard's PUSH1 4.
      expect([...pv.dispatchedSelectors(asm(SELECTOR, '80', '63cc7a262e', '14', '610001', '57', REVERT))]).to.deep.equal([]);
      // A 0x5b byte inside push data (PUSH1 0x5b right after SELECTOR; its data byte) is not a JUMPDEST.
      const dataByte = (SELECTOR.length / 2 + 1).toString(16).padStart(4, '0');
      expect([...pv.dispatchedSelectors(asm(SELECTOR, '605b', '50', '80', '63cc7a262e', '14', '61' + dataByte, '57', REVERT))]).to.deep.equal([]);
      // The same case with a real JUMPDEST counts.
      expect([...pv.dispatchedSelectors(asm(SELECTOR, cases(['cc7a262e']), REVERT, BODY))]).to.deep.equal(['cc7a262e']);
    });

    it('counts a function whose body only reverts, and not a rejecting fallback beside real functions or behind a callvalue branch (Opus R9-3, Codex WH-AI R8 F1)', () => {
      // solc 0.8.24 via-IR, optimizer 200: fallback() { require(uint32(msg.sig) != 0); } with no
      // functions. The selector is read after the callvalue branch, with no guard: fallback code.
      expect([...pv.dispatchedSelectors('0x34600e575f3560e01c15600e57005b5f80fd')]).to.deep.equal([]);
      // require(uint32(msg.sig) != 0xcc7a262e) in a fallback reached on short calldata,
      // next to a real dispatcher: only the real function counts.
      const reject = asm(
        // The dispatcher's leftover selector is popped before the label, so the short side
        // reaches the fallback's comparison with a valid stack (Codex WH-AI R10 F3).
        '6004', '36', '10', { to: 'fallback' }, '57', '6000', '35', '60e0', '1c', cases(['f']), '50', { label: 'fallback' },
        '6000', '35', '60e0', '1c', '63cc7a262e', '14', { to: 'revert' }, '57', '00', { label: 'revert' }, '6000', '80', 'fd', BODY
      );
      expect([...pv.dispatchedSelectors(reject)]).to.deep.equal([sel('f')]);
      // Behind the guard, a case whose body only reverts is a real function
      // (renounceOwnership() { revert(); }): plain, with error data, or in the SUB form.
      expect([...pv.dispatchedSelectors(asm(SELECTOR, '63cc7a262e', '14', { to: 'r' }, '57', '00', { label: 'r' }, REVERT))]).to.deep.equal(['cc7a262e']);
      const withData = asm(SELECTOR, '63cc7a262e', '14', { to: 'r' }, '57', '00', { label: 'r' }, '6001', '6000', '52', { to: 'r2' }, '56', { label: 'r2' }, '6020', '6000', 'fd');
      expect([...pv.dispatchedSelectors(withData)]).to.deep.equal(['cc7a262e']);
      const subRevert = asm(SELECTOR, '63cc7a262e', '03', { to: 'ok' }, '57', '6000', '80', 'fd', { label: 'ok' }, '00');
      expect([...pv.dispatchedSelectors(subRevert)]).to.deep.equal(['cc7a262e']);
      // Opus R9-3's hand-written pair: a bare revert and a computed one are treated alike.
      expect([...pv.dispatchedSelectors('0x6004361060005760003560e01c63cc7a262e14601757005b600080fd')]).to.deep.equal(['cc7a262e']);
      expect([...pv.dispatchedSelectors('0x6004361060005760003560e01c63cc7a262e14601757005b6001600203600080fd')]).to.deep.equal(['cc7a262e']);
      // Codex R9 F2/F3: what the matched side computes before reverting, and how long it is,
      // no longer changes the result (the revert-only scan and its 256-step limit are gone).
      const ghost = '600436106000575f3560e01c6351dc718903600157';
      expect([...pv.dispatchedSelectors('0x' + ghost + '5f5f03505f80fd')]).to.deep.equal(['51dc7189']);
      expect([...pv.dispatchedSelectors('0x' + ghost + '5f5f01505f80fd')]).to.deep.equal(['51dc7189']);
      expect([...pv.dispatchedSelectors('0x' + ghost + '5b'.repeat(253) + '5f80fd')]).to.deep.equal(['51dc7189']);
      expect([...pv.dispatchedSelectors('0x' + ghost + '5b'.repeat(254) + '5f80fd')]).to.deep.equal(['51dc7189']);
    });

    it('counts cases behind the calldatasize >= 4 guard, or at a pre-0.4.18 unguarded entry, and not in fallback code (Opus R8-1, R9-1, R9-2, Codex R8 F1)', () => {
      const extract = '6000' + '35' + '60e0' + '1c';
      const setOnMatch = ['63cc7a262e', '14', { to: 'set' }, '57', '00', { label: 'set' }, '6009', '6000', '55', '00'];
      // A non-payable fallback() { if (uint32(msg.sig) == 0xcc7a262e) v = 9; } with no functions:
      // CALLVALUE PUSH JUMPI first, then the selector, with no guard: fallback code.
      expect([...pv.dispatchedSelectors(asm('34', { to: 'nv' }, '57', extract, setOnMatch, { label: 'nv' }, REVERT))]).to.deep.equal([]);
      // The documented limit: a payable one reads msg.sig first thing, the shape of the
      // pre-0.4.18 dispatcher, and counts.
      expect([...pv.dispatchedSelectors(asm(extract, setOnMatch))]).to.deep.equal(['cc7a262e']);
      // The other documented limit: with no functions, a fallback that tests the length itself
      // is the first guard on its path, and its comparisons count. solc 0.8.24 via-IR, optimizer
      // 200: fallback() { require(msg.data.length >= 4); if (uint32(msg.sig) == 0xcc7a262e) v = 9; }
      // (Codex WH-AI R9 F1; Terra R9 1 is the `if (msg.data.length < 4) return;` form).
      expect([...pv.dispatchedSelectors('0x346020576004361060205763cc7a262e5f3560e01c14601a57005b60095f55005b5f80fd')]).to.deep.equal(['cc7a262e']);
      // ... and a functionless contract with receive(): solc's own `CALLDATASIZE ISZERO` check for
      // receive() is the first guard, so the fallback's require(uint32(msg.sig) != 0) counts.
      // solc 0.8.24 via-IR, optimizer 200 (Opus R11-3).
      expect([...pv.dispatchedSelectors('0x3615601b57346017575f3560e01c1560175760085f55005b5f80fd5b60075f5500fe')]).to.deep.equal(['00000000']);
      // The same fallback on the short side of the guard (jumped to), next to a real function.
      const legacy = asm('6004', '36', '10', { to: 'fb' }, '57', extract, cases(['f']), REVERT, { label: 'fb' }, extract, setOnMatch, BODY);
      expect([...pv.dispatchedSelectors(legacy)]).to.deep.equal([sel('f')]);
      // ... and when that fallback tests the length again first (require(msg.data.length >= 4)):
      // the first guard decided the path, so it stays short (Opus R9-2).
      const again = asm('6004', '36', '10', { to: 'fb' }, '57', extract, cases(['f']), REVERT, { label: 'fb' }, '6004', '36', '10', { to: 'no' }, '57', extract, setOnMatch, { label: 'no' }, REVERT, BODY);
      expect([...pv.dispatchedSelectors(again)]).to.deep.equal([sel('f')]);
      // via-IR places the fallback first: PUSH1 4 CALLDATASIZE LT ISZERO PUSH dispatcher JUMPI, then the fallback.
      const viaIr = asm('6004', '36', '10', '15', { to: 'disp' }, '57', extract, setOnMatch, { label: 'disp' }, extract, cases(['f']), REVERT, BODY);
      expect([...pv.dispatchedSelectors(viaIr)]).to.deep.equal([sel('f')]);
      // The guard's other forms: GT(4, CALLDATASIZE) for short, GT(CALLDATASIZE, 3) and LT(3, CALLDATASIZE) for long.
      expect([...pv.dispatchedSelectors(asm('36', '6004', '11', '6000', '57', extract, cases(['f']), REVERT, BODY))]).to.deep.equal([sel('f')]);
      expect([...pv.dispatchedSelectors(asm('6003', '36', '11', { to: 'd' }, '57', '00', { label: 'd' }, extract, cases(['f']), REVERT, BODY))]).to.deep.equal([sel('f')]);
      expect([...pv.dispatchedSelectors(asm('36', '6003', '10', { to: 'd' }, '57', '00', { label: 'd' }, extract, cases(['f']), REVERT, BODY))]).to.deep.equal([sel('f')]);
      // A comparison of calldatasize with anything else is not the guard, and the
      // selector read after that branch is not at the entry.
      expect([...pv.dispatchedSelectors(asm('6005', '36', '10', '6000', '57', extract, cases(['f']), REVERT, BODY))]).to.deep.equal([]);
      // The same guard twice: the second one's short side contradicts the first one's long
      // side, so the code behind it cannot run (Codex WH-AI R10 F1).
      expect([...pv.dispatchedSelectors('0x60043610600e57600436106010575b005b5f3560e01c6351dc718914602057005b00')]).to.deep.equal([]);
      // ... while the long side of a repeated guard still reaches the dispatcher.
      expect([...pv.dispatchedSelectors(asm(GUARD, '6004', '36', '10', '6000', '57', extract, cases(['f']), REVERT, BODY))]).to.deep.equal([sel('f')]);
      // On calldata of 1 to 3 bytes CALLDATALOAD pads the missing selector bytes with zeros,
      // so a selector with a non-zero last byte cannot match there; one ending in 00 can
      // (Codex WH-AI R11 F1).
      expect([...pv.dispatchedSelectors('0x3615600c5760043610600e575b005b5f3560e01c63cc7a262e14601e57005b60015f5260205ff3')]).to.deep.equal([]);
      expect([...pv.dispatchedSelectors('0x3615600c5760043610600e575b005b5f3560e01c63cc7a260014601e57005b60015f5260205ff3')]).to.deep.equal(['cc7a2600']);
      // The same padding rule after CALLDATASIZE ISZERO and a later `< 4` test, the path Opus R11-1
      // found: a selector ending in a non-zero byte cannot match on 1 to 3 bytes.
      expect([...pv.dispatchedSelectors('0x3615610022576004361015610022575f3560e01c8063aabbccdd0361002057005b005b00')]).to.deep.equal([]);
      // The first guard decides: solc 0.8.24, optimizer 200, `function f()` beside
      // fallback() { if (msg.data.length != 0) { if (uint32(msg.sig) == 0xcc7a2600) v = 9; } }.
      // The fallback sits on the guard's short side; its own CALLDATASIZE ISZERO test must not
      // make that side long again (Opus R11-2). The constant ends in a zero byte, so the padding
      // rule alone does not reject it and only the first-guard rule does (Codex WH-AI R12 F3).
      expect([...pv.dispatchedSelectors('0x6080604052348015600e575f80fd5b50600436106026575f3560e01c806326121ff0146040575b3615603e575f3560e01c63cc7a260003603e5760095f555b005b603e60015f5556fe')]).to.deep.equal([sel('f')]);
      // A selector test that rules zero out (GT(1, sel) jumping away) leaves no zero selector
      // for a later direct-selector JUMPI; GT(0, sel), which is never true, does not (Codex WH-AI R11 F2).
      expect([...pv.dispatchedSelectors('0x60043610601e575f3560e01c80600111601e57601e5760015f5260205ff35b00')]).to.deep.equal([]);
      expect([...pv.dispatchedSelectors('0x60043610601e575f3560e01c80600011601e57601e5760015f5260205ff35b00')]).to.deep.equal(['00000000']);
      // A range test no selector passes (sel < 0, sel > 0xffffffff) never takes its jump, so a case
      // behind that jump is unreachable; negated with ISZERO it always jumps (Terra R12).
      expect([...pv.dispatchedSelectors('0x5f3560e01c805f9010600d57005b63cc7a262e14601857005b00')]).to.deep.equal([]);
      expect([...pv.dispatchedSelectors('0x5f3560e01c8063ffffffff9011601157005b63cc7a262e14601c57005b00')]).to.deep.equal([]);
      expect([...pv.dispatchedSelectors('0x5f3560e01c805f901015600e57005b63cc7a262e14601957005b00')]).to.deep.equal(['cc7a262e']);
      // A failed case rules its selector out even inside the range: f() jumps to an invalid
      // target, so a second test for f() cannot match, while another selector still can (Codex WH-AI R12 F2).
      expect([...pv.dispatchedSelectors('0x60043610601f575f3560e01c806326121ff01460ff576326121ff014601f575b00')]).to.deep.equal([]);
      expect([...pv.dispatchedSelectors('0x60043610601f575f3560e01c806326121ff01460ff576311223344' + '14601f575b00')]).to.deep.equal(['11223344']);
      expect([...pv.dispatchedSelectors('0x60043610601e575f3560e01c80600011601457005b6326121ff014601e575b00')]).to.deep.equal([]);
      // A constant wider than four bytes is larger than any selector, so a comparison with it is
      // decided: the side it never takes is dropped, in either operand order and through ISZERO
      // (Codex WH-AI R13 F1). The stack holds the wide constant above the selector.
      const wide = (test) => asm(SELECTOR, '80', '640100000000', test, { to: 'next' }, '57', '00', { label: 'next' }, cases(['f']), '00', BODY);
      expect([...pv.dispatchedSelectors(wide('9011'))]).to.deep.equal([]); // sel > wide: never
      expect([...pv.dispatchedSelectors(wide('9010'))]).to.deep.equal([sel('f')]); // sel < wide: always
      expect([...pv.dispatchedSelectors(wide('10'))]).to.deep.equal([]); // wide < sel: never
      expect([...pv.dispatchedSelectors(wide('11'))]).to.deep.equal([sel('f')]); // wide > sel: always
      expect([...pv.dispatchedSelectors(wide('901115'))]).to.deep.equal([sel('f')]); // NOT(sel > wide): always
      expect([...pv.dispatchedSelectors(wide('14'))]).to.deep.equal([]); // EQ: never
      expect([...pv.dispatchedSelectors(wide('1415'))]).to.deep.equal([sel('f')]); // NOT EQ: always
      expect([...pv.dispatchedSelectors(wide('03'))]).to.deep.equal([sel('f')]); // SUB: never zero
      // Paths that rule out different subsets of selectors and then rejoin share one state, so the
      // work grows with the cases, not with the subsets (Codex WH-AI R13 F2). 18 optional bit tests,
      // each before its own case, all reachable: before this fix the analysis exceeded 2,000,000 steps.
      const h4 = (n) => n.toString(16).padStart(4, '0');
      let subsets = '5f358060e01c';
      for (let j = 0; j < 18; j += 1) {
        subsets += '8162' + (2 ** j).toString(16).padStart(6, '0') + '1661' + h4(subsets.length / 2 + 19)
          + '578061' + h4(j + 1) + '1461' + h4(7 + 18 * 20) + '575b';
      }
      expect([...pv.dispatchedSelectors(subsets + '005b00', 5000)]).to.have.length(18);
      // A shared state is visited again when a later path rules out fewer selectors: here the path
      // that failed f() at an invalid target arrives first, the one that skipped that test second,
      // and f()'s later case still counts.
      const rejoin = asm('5f358060e01c', '81', '62000001', '16', { to: 'join' }, '57', '80', '63' + sel('f'), '14', '6100ff', '57',
        { label: 'join' }, '80', '63' + sel('f'), '14', { to: 'f' }, '57', '00', { label: 'f' }, '00');
      expect([...pv.dispatchedSelectors(rejoin)]).to.deep.equal([sel('f')]);
      // The same with an unknown condition (CALLVALUE) choosing whether f()'s failing test runs
      // (Opus R13-3), and 24 such optional tests inside a 5,000-step budget (Opus R13-2).
      expect([...pv.dispatchedSelectors('0x60043610602657345f3560e01c81601b57806326121ff01460ff575b806326121ff0146026575b00')]).to.deep.equal(['26121ff0']);
      const optional = ['60043610', { to: 'end' }, '57', '34', '5f3560e01c'];
      for (let i = 0; i < 24; i += 1) {
        optional.push('81', { to: `skip${i}` }, '57', '80', '63' + (0x11111111 + i).toString(16), '14', { to: 'end' }, '57', { label: `skip${i}` });
      }
      expect([...pv.dispatchedSelectors(asm(optional, { label: 'end' }, '00'), 5000)]).to.have.length(24);
      // The same with failed values at both ends of the selector range (0, ffffffff, 1, fffffffe, ...):
      // a failed value is remembered, never narrowed off the range, so these rejoin too (Opus R14-1).
      const ends = ['34', '5f3560e01c'];
      for (let i = 0; i < 24; i += 1) {
        const v = i % 2 ? 0xffffffff - (i >> 1) : i >> 1;
        ends.push('81', '15', { to: `e${i}` }, '57', '80', '63' + v.toString(16).padStart(8, '0'), '14', { to: 'end' }, '57', { label: `e${i}` });
      }
      expect([...pv.dispatchedSelectors(asm(ends, '00', { label: 'end' }, '00'), 5000)]).to.have.length(24);
      // Opus R13-1: wide-constant comparisons in other shapes, and a constant jump condition, which
      // is a JUMP when non-zero and no jump when zero.
      expect([...pv.dispatchedSelectors('0x600436106022575f3560e01c6401000000008111601857005b63cc7a262e146022575b00')]).to.deep.equal([]);
      expect([...pv.dispatchedSelectors('0x600436106023575f3560e01c640100000000811015601957005b63cc7a262e146023575b00')]).to.deep.equal([]);
      expect([...pv.dispatchedSelectors('0x600436106022575f3560e01c8064010000000014601857005b63cc7a262e146022575b00')]).to.deep.equal([]);
      expect([...pv.dispatchedSelectors('0x60043610601b575f3560e01c5f601157005b63cc7a262e14601b575b00')]).to.deep.equal([]);
      expect([...pv.dispatchedSelectors('0x60043610601c575f3560e01c6001601257005b63cc7a262e14601c575b00')]).to.deep.equal(['cc7a262e']);
      // With no guard, a jump on a constant before the selector is read is not a conditional jump
      // (zero: no jump; non-zero: a JUMP), so the unguarded entry still counts; a jump on CALLVALUE
      // before it is one, and the entry no longer counts (Terra R14).
      expect([...pv.dispatchedSelectors('0x5f6000575f3560e01c63cc7a262e14601357005b00')]).to.deep.equal(['cc7a262e']);
      expect([...pv.dispatchedSelectors('0x60016005575b5f3560e01c63cc7a262e14601557005b00')]).to.deep.equal(['cc7a262e']);
      expect([...pv.dispatchedSelectors('0x346000575f3560e01c63cc7a262e14601357005b00')]).to.deep.equal([]);
      // A condition computed from constants is folded and decides its JUMPI: PUSH1 1 ISZERO never
      // jumps, PUSH0 ISZERO always does (Codex WH-AI R14 F1).
      expect([...pv.dispatchedSelectors('0x600161000757005b5f3560e01c60011561001557005b806326121ff01461002257005b00')]).to.deep.equal([]);
      expect([...pv.dispatchedSelectors('0x60043610601d575f3560e01c600115601357005b63cc7a262e14601d575b00')]).to.deep.equal([]);
      expect([...pv.dispatchedSelectors('0x60043610601c575f3560e01c5f15601257005b63cc7a262e14601c575b00')]).to.deep.equal(['cc7a262e']);
      // DIV and SHR of constants fold too: a zero condition does not end the unguarded entry, and a
      // zero condition after the guard never jumps (Codex WH-AI R15 F2).
      expect([...pv.dispatchedSelectors('0x600160011c6000575f3560e01c6326121ff01461001857005b00')]).to.deep.equal(['26121ff0']);
      expect([...pv.dispatchedSelectors('0x60015f046000575f3560e01c6326121ff01461001757005b00')]).to.deep.equal(['26121ff0']);
      expect([...pv.dispatchedSelectors('0x600436106000575f3560e01c600160011c61001657005b6326121ff01461002257005b00')]).to.deep.equal([]);
      // Division by zero and a shift of 256 bits or more give 0, as in the EVM; a non-zero result jumps.
      expect([...pv.dispatchedSelectors('0x60006001046000575f3560e01c6326121ff01461001857005b00')]).to.deep.equal(['26121ff0']);
      expect([...pv.dispatchedSelectors('0x60016101001c6000575f3560e01c6326121ff01461001957005b00')]).to.deep.equal(['26121ff0']);
      expect([...pv.dispatchedSelectors('0x600436106000575f3560e01c600160001c61001657005b6326121ff01461002257005b00')]).to.deep.equal(['26121ff0']);
      // A range side whose only values were ruled out cannot run, so the counting loop behind it is
      // not followed, in either order of the tests (Codex WH-AI R15 F1).
      expect([...pv.dispatchedSelectors('0x5f3560e01c80156100135780600111610015575b005b5f5b6001900361001756', 5000)]).to.deep.equal(['00000000']);
      expect([...pv.dispatchedSelectors('0x5f3560e01c8060011161000e57005b801561001f575f5b60019003610016565b00', 5000)]).to.deep.equal(['00000000']);
      // Each folded op gives its EVM result after the dispatcher has the selector: a 0 condition never
      // jumps to f()'s case, a non-zero one does (Opus R15-3). SUB is checked for operand order
      // (3 - 2 == 1) and wrap-around (0 - 1 == 2 ** 256 - 1).
      const folds = (test) => [...pv.dispatchedSelectors(asm(SELECTOR, test, { to: 'next' }, '57', '00', { label: 'next' }, cases(['f']), '00', BODY))];
      for (const [test, jumps] of [
        ['6002600110', true], ['6001600210', false], // LT(a, b): a on top
        ['6001600211', true], ['6002600111', false], // GT
        ['6001600114', true], ['6001600214', false], // EQ
        ['60016002600303' + '14', true], ['6002600203', false], // SUB order, and SUB to 0
        ['7f' + 'ff'.repeat(32) + '60015f03' + '14', true], // SUB wraps
        ['6001600316', true], ['6001600216', false], // AND (not OR)
        ['6002600404', true], ['6004600204', false], // DIV
        ['600260011c', true], ['600160011c', false], // SHR(shift, value)
      ]) expect(folds(test), test).to.deep.equal(jumps ? [sel('f')] : []);
      // A loop counter is widened to unknown at its loop head after a few visits, so a countdown
      // loop converges instead of making each counter value a state (Opus R15-1): a bytecode loop, and
      // solc 0.8.24 via-IR, optimizer off, `f()` beside receive() { for (uint i = 100; i > 0; i--)
      // for (uint j = 100; j > 0; j--) { if (s[i] == j) v += j; } } (with `uint public v`).
      expect([...pv.dispatchedSelectors('0x5f5b6001900334600157505f3560e01c63cc7a262e14601a57005b00', 5000)]).to.deep.equal([]);
      expect([...pv.dispatchedSelectors('0x6080604052600436101561001d575b366101355761001b610299565b005b6100275f35610046565b806326121ff01461004157637c2efcba0361000e57610100565b61006e565b60e01c90565b60405190565b5f80fd5b5f80fd5b5f91031261006457565b610056565b5f0190565b3461009c5761007e36600461005a565b6100866101b5565b61008e61004c565b8061009881610069565b0390f35b610052565b1c90565b90565b6100b89060086100bd93026100a1565b6100a5565b90565b906100cb91546100a8565b90565b6100d85f806100c0565b90565b90565b6100e7906100db565b9052565b91906100fe905f602085019401906100de565b565b346101305761011036600461005a565b61012c61011b6100ce565b61012361004c565b918291826100eb565b0390f35b610052565b5f80fd5b90565b90565b61015361014e61015892610139565b61013c565b6100db565b90565b5f1b90565b9061016c5f199161015b565b9181191691161790565b61018a61018561018f926100db565b61013c565b6100db565b90565b90565b906101aa6101a56101b192610176565b610192565b8254610160565b9055565b6101c86101c2600161013f565b5f610195565b565b90565b6101e16101dc6101e6926101ca565b61013c565b6100db565b90565b634e487b7160e01b5f52601160045260245ffd5b610206906100db565b5f8114610214576001900390565b6101e9565b90565b61023061022b61023592610219565b61013c565b6100db565b90565b9061024290610176565b5f5260205260405f2090565b5f1c90565b61025f6102649161024e565b6100a5565b90565b6102719054610253565b90565b610283610289919392936100db565b926100db565b820180921161029457565b6101e9565b6102a360646101cd565b905b816102b86102b25f61021c565b916100db565b111561034d576102c860646101cd565b5b806102dc6102d65f61021c565b916100db565b111561033c57610317906102fa6102f560018690610238565b610267565b61030c610306836100db565b916100db565b1461031c575b6101fd565b6102c9565b6103376103318261032c5f610267565b610274565b5f610195565b610312565b5090610347906101fd565b906102a5565b905056fe', 20000)].sort()).to.deep.equal([sel('f'), '7c2efcba'].sort());
      // Codex WH-AI R16 F1: solc 0.8.24 legacy, optimizer off, `f()` beside a fallback that rejects
      // selectors below 256 and then loops `for { let i := 31 } iszero(shr(i, x)) { i := sub(i, 1) } {}`.
      expect([...pv.dispatchedSelectors('0x608060405260043610601e575f3560e01c806326121ff014604957601f565b5b5f3560e01c6101008110156031575f80fd5b601f5b81811c6044576001810390506034565b805f55005b604f6051565b005b56fe', 5000)]).to.deep.equal(['26121ff0']);
      // Codex WH-AI R16 F2: unoptimized Yul that computes the shift with SUB before extracting,
      // `shr(sub(256, 32), calldataload(0))`, then `if sub(sel, 0x26121ff0) { revert(0, 0) }`.
      expect([...pv.dispatchedSelectors('0x600436106025576326121ff05f356020610100031c03602157602a5f5260205ff35b5f80fd5b5f80fd')]).to.deep.equal(['26121ff0']);
      // Codex WH-AI R16 N1: zero ruled out, then a length test; and the control where zero stays possible.
      expect([...pv.dispatchedSelectors('0x361561ffff57600436105f3560e01c801561ffff578060ff901161ffff579061002457005b5f5b6001900361002656', 5000)]).to.deep.equal([]);
      expect([...pv.dispatchedSelectors('0x361561ffff57600436105f3560e01c8060ff901161ffff579061001e57005b1561002557005b00')]).to.deep.equal(['00000000']);
      // The guard's short side is not followed: 6,000 instructions behind it fit a 3,000-step budget.
      expect([...pv.dispatchedSelectors(asm('6004', '36', '10', { to: 'short' }, '57', '6000', '35', '60e0', '1c', cases(['f']), '00', BODY, { label: 'short' }, '5b'.repeat(6000), '00'), 3000)]).to.deep.equal([sel('f')]);
      // Legacy codegen enters the fallback with the selector still on the stack: solc 0.8.28 legacy,
      // optimizer off, `f()` beside fallback() { for (uint i = 250; i > 0; i--) for (uint j = 250;
      // j > 0; j--) {} } (with `uint public v`). Widening lets it converge (Opus R16-1).
      expect([...pv.dispatchedSelectors('0x60806040526004361061002c575f3560e01c806326121ff0146100725780637c2efcba146100885761002d565b5b5f60fa90505b5f811115610070575f60fa90505b5f81111561005c578080610054906100f6565b915050610041565b508080610068906100f6565b915050610033565b005b34801561007d575f5ffd5b506100866100b2565b005b348015610093575f5ffd5b5061009c6100bb565b6040516100a9919061012c565b60405180910390f35b60015f81905550565b5f5481565b7f4e487b71000000000000000000000000000000000000000000000000000000005f52601160045260245ffd5b5f819050919050565b5f610100826100ed565b91505f8203610112576101116100c0565b5b600182039050919050565b610126816100ed565b82525050565b5f60208201905061013f5f83018461011d565b9291505056fe', 20000)].sort()).to.deep.equal([sel('f'), '7c2efcba'].sort());
      // On 1 to 3 bytes of calldata only selectors with zero low bytes are possible: with zero ruled
      // out, a `sel < 256` side has none left and is not followed (Opus R16-2).
      const padded = asm('36', '15', { to: 'stop' }, '57', '6004', '36', '10', { to: 'few' }, '57', '00', { label: 'few' }, '5f3560e01c',
        '80', '15', '61ffff', '57', '610100', '81', '10', { to: 'run' }, '57', '00', { label: 'run' }, '5b'.repeat(6000), '00', { label: 'stop' }, '00');
      expect([...pv.dispatchedSelectors(padded, 3000)]).to.deep.equal([]);
      expect([...pv.dispatchedSelectors('0x3615610026576004361015610026575f3560e01c80156100265760ff811161002657610028565b005b5f5b6001900361002a56', 5000)]).to.deep.equal(['00000000']);
      expect([...pv.dispatchedSelectors('0x36155f3560e01c8015610013578161001557005b005b5f5b6001900361001756', 5000)]).to.deep.equal(['00000000']);
      // Widening counts a JUMPDEST's visits per context (the return addresses on the stack), so a
      // shared helper called from 80 sites with 80 selectors is not a loop: unoptimized Yul, solc 0.8.28,
      // `function check(x, y) -> z { z := eq(x, y) }` and `if check(sel, <f0..f79>) { stop() }` (Codex WH-AI R17 F1).
      const f20 = Array.from({ length: 80 }, (_, i) => sel(`f${i}`)).sort();
      expect([...pv.dispatchedSelectors('0x60043610610650575f3560e01c61001a63a585047582610654565b61064e5761002c63c27fc30582610654565b61064c5761003e639942ec6f82610654565b61064a5761005063aaf05f3d82610654565b6106485761006263c3f9020282610654565b61064657610074633c9d377d82610654565b61064457610086637c396b8382610654565b6106425761009863df2025dc82610654565b610640576100aa63c9ff79aa82610654565b61063e576100bc63e702559382610654565b61063c576100ce638dc714ba82610654565b61063a576100e06340bcff2a82610654565b610638576100f2636d4975a282610654565b6106365761010463920f5c7382610654565b61063457610116635fb4359282610654565b610632576101286324a75cfd82610654565b6106305761013a633b88f6c282610654565b61062e5761014c63aa66aa6382610654565b61062c5761015e6398e9a73d82610654565b61062a5761017063ebd25c8f82610654565b6106285761018263e6e0ae3682610654565b61062657610194631eb6457a82610654565b610624576101a663965a68f582610654565b610622576101b863dca2fb5a82610654565b610620576101ca63cbf99d3882610654565b61061e576101dc6367e648b582610654565b61061c576101ee6354eaadab82610654565b61061a57610200637238232f82610654565b61061857610212631f49dbe782610654565b610616576102246387d912cb82610654565b6106145761023663f02a00c982610654565b610612576102486341052a0d82610654565b6106105761025a63d0e6758e82610654565b61060e5761026c6318c404cc82610654565b61060c5761027e635f4b292282610654565b61060a5761029063822fe54c82610654565b610608576102a26316b46ff582610654565b610606576102b4636830f8f182610654565b610604576102c66316f8ce6582610654565b610602576102d863c029020282610654565b610600576102ea63f9772b6582610654565b6105fe576102fc6356c2915a82610654565b6105fc5761030e634108a8fe82610654565b6105fa5761032063da50276682610654565b6105f857610332631107c75382610654565b6105f65761034463d457495182610654565b6105f4576103566343961ce682610654565b6105f25761036863a4fd433182610654565b6105f05761037a634be8ca8682610654565b6105ee5761038c63443499ee82610654565b6105ec5761039e63c666f91782610654565b6105ea576103b063707b340a82610654565b6105e8576103c263fa65eab582610654565b6105e6576103d463eaa5431882610654565b6105e4576103e66378ff53cc82610654565b6105e2576103f863b95ea00c82610654565b6105e05761040a638061196082610654565b6105de5761041c63fd5d15fe82610654565b6105dc5761042e6373e3182a82610654565b6105da5761044063e0f04bf382610654565b6105d85761045263beed6d5e82610654565b6105d65761046463748d0dcc82610654565b6105d457610476633d192f7282610654565b6105d25761048863ab30578a82610654565b6105d05761049a632d5e88d282610654565b6105ce576104ac63ffc78ce482610654565b6105cc576104be63ee85eb1a82610654565b6105ca576104d0635db7ecda82610654565b6105c8576104e2637c71a12982610654565b6105c6576104f46362b3df8b82610654565b6105c45761050663301419a382610654565b6105c257610518637c054e6b82610654565b6105c05761052a63b4da578282610654565b6105be5761053c63aca1bbeb82610654565b6105bc5761054e631ee383dd82610654565b6105ba576105606347aa72f782610654565b6105b85761057263fac8e75c82610654565b6105b65761058463fb829a1882610654565b6105b45761059663efbfe47182610654565b6105b25763452439376105a891610654565b6105b0575f80fd5b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b005b5f80fd5b149056')].sort()).to.deep.equal(f20);
      // A loop of up to 64 iterations keeps its exact exit value (64 changes of its counter at its head): `for {} i { i := sub(i, 1) } {}` from 10,
      // then `if i { if eq(s, 0xdeadbeef) { stop() } }`, and a shift counted down from 234 to 224 (Codex WH-AI R17 F3).
      expect([...pv.dispatchedSelectors('0x60043610603a575f3560e01c600a805b6031576025575b6326121ff0146023575f80fd5b005b63deadbeef8103601657005b6001900380600f565b5f80fd')]).to.deep.equal(['26121ff0']);
      expect([...pv.dispatchedSelectors('0x60043610602c5760ea5b60e081116024576326121ff0905f35901c146022575f80fd5b005b600190036009565b5f80fd')]).to.deep.equal(['26121ff0']);
      // Changes are counted per slot, so an inner loop's head does not widen the outer counter, which
      // changes there once per outer iteration: unoptimized Yul, solc 0.8.28, `for {} gt(i, 224) { i := sub(i, 1) }`
      // from 233 around `for { let j := 9 } j { j := sub(j, 1) } {}`, then `shr(i, calldataload(0))`, and
      // the same nesting from i = 9 followed by `if i { if eq(s, 0xdeadbeef) { stop() } }` (Codex WH-AI R18 F2).
      expect([...pv.dispatchedSelectors('0x60043610603c5760e95b60e081116024576326121ff0905f35901c146022575f80fd5b005b6001906009805b60345750036009565b82900380602b565b5f80fd')]).to.deep.equal(['26121ff0']);
      expect([...pv.dispatchedSelectors('0x60043610604b575f3560e01c6009805b6031576025575b6326121ff0146023575f80fd5b005b63deadbeef8103601657005b6009805b604257506001900380600f565b60019003806035565b5f80fd')]).to.deep.equal(['26121ff0']);
      // The boundary: a loop of 64 iterations (a shift counted down from 288 to 224, 64 changes at its
      // head) stays exact; one of 65 (from 289) widens on its last visit, a documented limit.
      expect([...pv.dispatchedSelectors('0x60043610602d576101205b60e081116025576326121ff0905f35901c146023575f80fd5b005b60019003600a565b5f80fd')]).to.deep.equal(['26121ff0']);
      expect([...pv.dispatchedSelectors('0x60043610602d576101215b60e081116025576326121ff0905f35901c146023575f80fd5b005b60019003600a565b5f80fd')]).to.deep.equal([]);
      // A computed constant is data even when it equals a JUMPDEST offset: five nested loops counting
      // 89, 78, ..., 34 (each a JUMPDEST in this contract) around a 60-iteration loop, in the fallback of
      // `contract C { function f() external payable {} }`, solc 0.8.28 legacy, optimizer off, fit the default
      // budget (Codex WH-AI R18 F1). It takes 124,425 steps; inside 130,000 it also pins that a widened
      // slot stays unknown when a later visit brings a constant again (149,445 steps otherwise).
      expect([...pv.dispatchedSelectors('0x608060405260043610601e575f3560e01c806326121ff01460a157601f565b5b60595b6018811115609f5760595b601881111560945760595b601881111560895760595b6018811115607e5760595b6018811115607357603c5b80156068576001810390506059565b50600b81039050604e565b50600b810390506043565b50600b810390506038565b50600b81039050602d565b50600b810390506022565b005b60a760a9565b005b56fea2646970667358221220cbed0a8ba809804c3a55e4f5c567b401c9ebedd06521faa21cf1a69b847150aa64736f6c634300081c0033', 130000)]).to.deep.equal(['26121ff0']);
      // Documented limits (Opus R18-1): an inner loop of 10 run 10 times changes its counter more than
      // 64 times in all, so after `for { let i := 10 } i { ... } { for { j := 10 } j { j := sub(j, 1) } {} }`
      // the dead `if j { if eq(s, 0xdeadbeef) { stop() } }` counts; and a constant reaching one jump
      // destination by many paths widens too: `t := 100000` less any subset of 1, 2, 4, ... behind
      // `if callvalue()`, then `if lt(t, 10) { if eq(s, 0xdeadbeef) { stop() } }`, is exact over 6 branches
      // (64 paths) and widens over 7. (A selector shift widened this way reads as missing: from 289 above.)
      expect([...pv.dispatchedSelectors('0x600436106051575f3560e01c5f600a805b603357506027575b6326121ff0146025575f80fd5b005b63deadbeef8103601857005b9050600a90815b60465760019003806010565b90600190039081603a565b5f80fd')].sort()).to.deep.equal(['26121ff0', 'deadbeef']);
      expect([...pv.dispatchedSelectors('0x620186a034607c575b346074575b34606c575b346064575b34605c575b346054575b60043610605057600a5f3560e01c91106044575b6326121ff0146042575f80fd5b005b63deadbeef8103603557005b5f80fd5b602090036021565b60109003601c565b600890036017565b600490036012565b60029003600d565b60019003600856')]).to.deep.equal(['26121ff0']);
      expect([...pv.dispatchedSelectors('0x620186a0346089575b346081575b346079575b346071575b346069575b346061575b346059575b60043610605557600a5f3560e01c91106049575b6326121ff0146047575f80fd5b005b63deadbeef8103603a57005b5f80fd5b604090036026565b602090036021565b60109003601c565b600890036017565b600490036012565b60029003600d565b60019003600856')].sort()).to.deep.equal(['26121ff0', 'deadbeef']);
      // The budget bounds memory: a recursive `fib` in `receive()` (solc 0.8.28, optimizer on) grows its
      // stack toward 1024 items, and steps on a deep stack cost more, so 300,000 steps run out in well
      // under a second instead of about 17 s and 1.85 GB (Opus R18-2).
      expect(() => pv.dispatchedSelectors('0x608060405236601557600f346019565b5f819055005b5f5ffd5b5f60028210156026575090565b603560316002846062565b6019565b604060316001856062565b604891906072565b92915050565b634e487b7160e01b5f52601160045260245ffd5b818103818111156048576048604e565b808201808211156048576048604e56fea264697066735822122033d7542d29ce33540c0995b6b896744a301718b2cbea44e924ae9826d4f3934364736f6c634300081c0033', 300000)).to.throw(/incomplete/);
      // The weighting itself: 512 pushed items, then 3,000 instructions, are 3,513 plain steps but over
      // 100,000 weighted ones (33 each on a 512-item stack), so a 10,000-step budget runs out.
      expect(() => pv.dispatchedSelectors('0x' + '6001'.repeat(512) + '5b'.repeat(3000) + '00', 10000)).to.throw(/incomplete/);
      // Documented limit: the same loop from 100 runs past the widening, so its counter reads as unknown
      // and the dead `deadbeef` case counts.
      expect([...pv.dispatchedSelectors('0x60043610603a575f3560e01c6064805b6031576025575b6326121ff0146023575f80fd5b005b63deadbeef8103601657005b6001900380600f565b5f80fd')].sort()).to.deep.equal(['26121ff0', 'deadbeef']);
      // A long path narrowed to 1 to 3 bytes with no zero-padded selector left is not followed:
      // 6,000 instructions behind it fit a 3,000-step budget (Codex WH-AI R17 F2).
      expect([...pv.dispatchedSelectors('0x361561ffff57600436105f3560e01c801561ffff578060ff901161ffff579061002457005b' + '5b'.repeat(6000) + '00', 3000)]).to.deep.equal([]);
      // Widening keeps a helper's constant arguments apart per call site: `id(x)` called with 1 to 200,
      // then `if id(0) { if eq(s, 0xcc7a262e) { stop() } }`, has no reachable case (Opus R17-1).
      const ids = ['6004361061ffff575f3560e01c'];
      for (let i = 1; i <= 200; i += 1) ids.push({ to: `i${i}` }, '60' + i.toString(16).padStart(2, '0'), { to: 'id' }, '56', { label: `i${i}` }, '50');
      expect([...pv.dispatchedSelectors(asm(ids, { to: 'z' }, '5f', { to: 'id' }, '56', { label: 'z' }, { to: 'case' }, '57', '00',
        { label: 'case' }, '63cc7a262e', '14', { to: 'stop' }, '57', '00', { label: 'id' }, '90', '56', { label: 'stop' }, '00'))]).to.deep.equal([]);
      // Widening keeps jump destinations: a subroutine called from 80 sites returns to each, so the
      // dispatcher after the calls is still reached.
      const calls = [];
      for (let i = 0; i < 80; i += 1) calls.push({ to: `r${i}` }, { to: 'sub' }, '56', { label: `r${i}` });
      expect([...pv.dispatchedSelectors(asm(calls, SELECTOR, cases(['f']), '00', BODY, { label: 'sub' }, '56'))]).to.deep.equal([sel('f')]);
      // Documented limit: CALLVALUE tested twice takes either side each time, so f()'s second case,
      // reachable only if the two tests disagree, counts (Codex WH-AI R14 F3).
      expect([...pv.dispatchedSelectors('0x6004361061003057345f3560e01c8161001e57806326121ff01461ffff575b8161003057806326121ff01461003057005b00')]).to.deep.equal(['26121ff0']);
      expect([...pv.dispatchedSelectors('0x600436106024575f3560e01c806401000000009011601957005b6326121ff014602457005b00')]).to.deep.equal([]);
      // solc 0.4.17, optimizer 200: contract C { uint v; function f() public { v = 1; } }. No
      // guard; the selector (DIV by a pushed 2 ** 224, masked) is extracted first thing (Opus R9-1).
      const solc0417 = asm('606060405263ffffffff7c0100000000000000000000000000000000000000000000000000000000600035041663', sel('f'), '81', '14', { to: 'f' }, '57', REVERT, { label: 'f' }, '00');
      expect([...pv.dispatchedSelectors(solc0417)]).to.deep.equal([sel('f')]);
      // solc before 0.4.18 guards with CALLDATASIZE ISZERO when a contract has more than 5 functions
      // or a fallback (ContractCompiler.cpp, `interfaceFunctions.size() > 5 || fallback`), jumping to the fallback
      // on empty calldata; the fallback it jumps to stays short.
      const isZeroGuard = asm('6060604052', '36', '15', { to: 'fb' }, '57', '63ffffffff7c0100000000000000000000000000000000000000000000000000000000600035041663', sel('f'), '81', '14', { to: 'f' }, '57', REVERT, { label: 'fb' }, extract, setOnMatch, { label: 'f' }, '00');
      expect([...pv.dispatchedSelectors(isZeroGuard)]).to.deep.equal([sel('f')]);
    });

    it('ends a path whose selector was popped, keeps a mismatch-jumping case with a bad target, and allows a deep stack (Terra R8)', () => {
      // After the dispatcher's last case, POP drops the selector; the fallback that re-reads
      // msg.sig is not followed.
      expect([...pv.dispatchedSelectors('0x' + GUARD + '60003560e01c8063deadbeef146028575060003560e01c63cafebabe14602857005b00')]).to.deep.equal(['deadbeef']);
      // SUB case jumping on a mismatch to an invalid target: its fall-through still matches.
      expect([...pv.dispatchedSelectors('0x' + GUARD + '60003560e01c8063deadbeef0360015700')]).to.deep.equal(['deadbeef']);
      // 65 and 600 stack items before the dispatcher (the EVM allows 1024).
      for (const n of [65, 600]) {
        const deep = '0x' + '6001'.repeat(n) + GUARD + '60003560e01c8063deadbeef1461' + (n * 2 + 25).toString(16).padStart(4, '0') + '57005b00';
        expect([...pv.dispatchedSelectors(deep)], String(n)).to.deep.equal(['deadbeef']);
      }
      // Codex R8 F2's shape: 65 pushes popped again before the dispatcher.
      const code = n => '0x' + '5f'.repeat(n) + '50'.repeat(n) + GUARD + '60003560e01c8063cc7a262e1460' + (24 + n * 2).toString(16) + '57005b00';
      expect([...pv.dispatchedSelectors(code(64))]).to.deep.equal(['cc7a262e']);
      expect([...pv.dispatchedSelectors(code(65))]).to.deep.equal(['cc7a262e']);
    });

    it('does not count a body that re-reads msg.sig (Codex WH-AI R7-1, Opus R7-3)', () => {
      // via-IR inlines `uint32(msg.sig) == 0xcc7a262e` in same()'s body as a fresh extraction
      // and comparison. The matched side of a dispatcher case is never followed.
      const code = asm(
        SELECTOR, cases(['same'], 'same'), REVERT,
        { label: 'same' }, SELECTOR, '63cc7a262e', '14', { to: 'ret' }, '57', '00',
        { label: 'ret' }, '00'
      );
      expect([...pv.dispatchedSelectors(code)]).to.deep.equal([sel('same')]);
    });

    it('throws instead of returning a partial set when over the step budget (Codex WH-AI R7-6, Opus R7-5)', () => {
      const code = asm(SELECTOR, cases(['a', 'b', 'c']), REVERT, BODY);
      expect(() => pv.dispatchedSelectors(code, 5)).to.throw('exceeded 5 steps');
      expect(() => pv.selectorCoverage([], code, 5)).to.throw('incomplete');
      expect([...pv.dispatchedSelectors(code)]).to.have.length(3);
    });

    it('never reaches code that is not jumped to (a factory child, the metadata)', () => {
      const fn = name => ({ type: 'function', name, inputs: [], outputs: [], stateMutability: 'view' });
      const child = '6080604052' + SELECTOR + cases(['childOnly']).flat().map(p => (typeof p === 'string' ? p : '610000')).join('');
      const code = asm(SELECTOR, cases(['parent']), REVERT, BODY, 'fe', child, 'fe', 'a264');
      const cov = pv.selectorCoverage([fn('parent'), fn('childOnly')], code);
      expect(cov.present).to.deep.equal(['parent']);
      expect(cov.missing).to.deep.equal(['childOnly']);
    });

    it('classifies coverage: under half is an error, exactly half a warning', () => {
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

    it('reports an analysis over its step budget as incomplete, not as missing functions', async () => {
      const A = '0x8888888888888888888888888888888888888888';
      const codes = { [A]: codeWith(['a', 'b', 'c', 'd']) };
      const { errors, warnings } = await run([row(A, codes[A])], codes, {}, { dispatchStepBudget: 3 });
      expect(errors).to.have.length(1);
      expect(errors[0]).to.include(A).and.include('selector check incomplete').and.include('exceeded 3 steps');
      expect(errors[0]).to.not.include('matches only');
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
      for (const t of targets) {
        // './lib/abis/*.mjs' -> a real ABI module; './registry/*' -> the directory.
        const concrete = t.replace('*', t.includes('/abis/') ? 'vinuswap' : '');
        expect(fs.existsSync(path.join(ROOT, concrete)), t).to.equal(true);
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
