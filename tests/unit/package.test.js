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
      // A pushed and a computed constant with the same value are one state: 15 flags, each `1` or
      // `sub(2, 1)` behind `if calldataload(...)`, then `if iszero(x) { revert(0, 0) }` for each, in a payable
      // fallback (solc 0.8.28, optimizer off) take 2 ** 15 states otherwise (Codex WH-AI R19 F1).
      expect([...pv.dispatchedSelectors('0x60806040526004361015610011575f5ffd5b60016004351561002357600160020390505b60016024351561003557600160020390505b60016044351561004757600160020390505b60016064351561005957600160020390505b60016084351561006b57600160020390505b600160a4351561007d57600160020390505b600160c4351561008f57600160020390505b600160e435156100a157600160020390505b600161010435156100b457600160020390505b600161012435156100c757600160020390505b600161014435156100da57600160020390505b600161016435156100ed57600160020390505b6001610184351561010057600160020390505b60016101a4351561011357600160020390505b60016101c4351561012657600160020390505b8e61012f575f5ffd5b8d610138575f5ffd5b8c610141575f5ffd5b8b61014a575f5ffd5b8a610153575f5ffd5b8961015c575f5ffd5b88610165575f5ffd5b8761016e575f5ffd5b86610177575f5ffd5b85610180575f5ffd5b84610189575f5ffd5b83610192575f5ffd5b8261019b575f5ffd5b816101a4575f5ffd5b806101ad575f5ffd5b6326121ff05f3560e01c036101be57005b5f5ffdfea2646970667358221220574499cf6d536abd90b6b44d3ad89de48f717a5ed5ca77dd38d2e01ce2ceec8764736f6c634300081c0033')]).to.deep.equal(['26121ff0']);
      // An arrival already covered does not count as a change for widening: a 34-iteration loop whose body
      // is `if callvalue() { mstore(0, 1) }` keeps its exit value, so the dead `if i { ... deadbeef }`
      // does not count (Codex WH-AI R19 F2).
      expect([...pv.dispatchedSelectors('0x600436106047576022805b6032575f3560e01c906026575b6326121ff0146024575f80fd5b005b63deadbeef8103601757005b600190346040575b0380600a565b815f52603a565b5f80fd')]).to.deep.equal(['26121ff0']);
      // A pushed internal-function address masked with `and(p, 0xffffffff)` stays a pushed jump
      // destination: 66 functions chosen by `msg.value` through an if/else chain in a fallback, each
      // dispatching `0x26121ff0 + i` (solc 0.8.28 legacy, optimizer off), are all found (Codex WH-AI R19 F3).
      const masked66 = Array.from({ length: 66 }, (_, i) => (0x26121ff0 + i).toString(16));
      expect([...pv.dispatchedSelectors('0x60806040526110025f34036100215761073e905063ffffffff81169050610730565b6001340361003c57610760905063ffffffff8116905061072f565b6002340361005757610782905063ffffffff8116905061072e565b60033403610072576107a4905063ffffffff8116905061072d565b6004340361008d576107c6905063ffffffff8116905061072c565b600534036100a8576107e8905063ffffffff8116905061072b565b600634036100c35761080a905063ffffffff8116905061072a565b600734036100de5761082c905063ffffffff81169050610729565b600834036100f95761084e905063ffffffff81169050610728565b6009340361011457610870905063ffffffff81169050610727565b600a340361012f57610892905063ffffffff81169050610726565b600b340361014a576108b4905063ffffffff81169050610725565b600c3403610165576108d6905063ffffffff81169050610724565b600d3403610180576108f8905063ffffffff81169050610723565b600e340361019b5761091a905063ffffffff81169050610722565b600f34036101b65761093c905063ffffffff81169050610721565b601034036101d15761095e905063ffffffff81169050610720565b601134036101ec57610980905063ffffffff8116905061071f565b60123403610207576109a2905063ffffffff8116905061071e565b60133403610222576109c4905063ffffffff8116905061071d565b6014340361023d576109e6905063ffffffff8116905061071c565b6015340361025857610a08905063ffffffff8116905061071b565b6016340361027357610a2a905063ffffffff8116905061071a565b6017340361028e57610a4c905063ffffffff81169050610719565b601834036102a957610a6e905063ffffffff81169050610718565b601934036102c457610a90905063ffffffff81169050610717565b601a34036102df57610ab2905063ffffffff81169050610716565b601b34036102fa57610ad4905063ffffffff81169050610715565b601c340361031557610af6905063ffffffff81169050610714565b601d340361033057610b18905063ffffffff81169050610713565b601e340361034b57610b3a905063ffffffff81169050610712565b601f340361036657610b5c905063ffffffff81169050610711565b6020340361038157610b7e905063ffffffff81169050610710565b6021340361039c57610ba0905063ffffffff8116905061070f565b602234036103b757610bc2905063ffffffff8116905061070e565b602334036103d257610be4905063ffffffff8116905061070d565b602434036103ed57610c06905063ffffffff8116905061070c565b6025340361040857610c28905063ffffffff8116905061070b565b6026340361042357610c4a905063ffffffff8116905061070a565b6027340361043e57610c6c905063ffffffff81169050610709565b6028340361045957610c8e905063ffffffff81169050610708565b6029340361047457610cb0905063ffffffff81169050610707565b602a340361048f57610cd2905063ffffffff81169050610706565b602b34036104aa57610cf4905063ffffffff81169050610705565b602c34036104c557610d16905063ffffffff81169050610704565b602d34036104e057610d38905063ffffffff81169050610703565b602e34036104fb57610d5a905063ffffffff81169050610702565b602f340361051657610d7c905063ffffffff81169050610701565b6030340361053157610d9e905063ffffffff81169050610700565b6031340361054c57610dc0905063ffffffff811690506106ff565b6032340361056757610de2905063ffffffff811690506106fe565b6033340361058257610e04905063ffffffff811690506106fd565b6034340361059d57610e26905063ffffffff811690506106fc565b603534036105b857610e48905063ffffffff811690506106fb565b603634036105d357610e6a905063ffffffff811690506106fa565b603734036105ee57610e8c905063ffffffff811690506106f9565b6038340361060957610eae905063ffffffff811690506106f8565b6039340361062457610ed0905063ffffffff811690506106f7565b603a340361063f57610ef2905063ffffffff811690506106f6565b603b340361065a57610f14905063ffffffff811690506106f5565b603c340361067557610f36905063ffffffff811690506106f4565b603d340361069057610f58905063ffffffff811690506106f3565b603e34036106ab57610f7a905063ffffffff811690506106f2565b603f34036106c657610f9c905063ffffffff811690506106f1565b604034036106e157610fbe905063ffffffff811690506106f0565b610fe0905063ffffffff811690505b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b61073c8163ffffffff16565b005b600436101561074b575f5ffd5b6326121ff05f3560e01c0361075c57005b5f5ffd5b600436101561076d575f5ffd5b6326121ff15f3560e01c0361077e57005b5f5ffd5b600436101561078f575f5ffd5b6326121ff25f3560e01c036107a057005b5f5ffd5b60043610156107b1575f5ffd5b6326121ff35f3560e01c036107c257005b5f5ffd5b60043610156107d3575f5ffd5b6326121ff45f3560e01c036107e457005b5f5ffd5b60043610156107f5575f5ffd5b6326121ff55f3560e01c0361080657005b5f5ffd5b6004361015610817575f5ffd5b6326121ff65f3560e01c0361082857005b5f5ffd5b6004361015610839575f5ffd5b6326121ff75f3560e01c0361084a57005b5f5ffd5b600436101561085b575f5ffd5b6326121ff85f3560e01c0361086c57005b5f5ffd5b600436101561087d575f5ffd5b6326121ff95f3560e01c0361088e57005b5f5ffd5b600436101561089f575f5ffd5b6326121ffa5f3560e01c036108b057005b5f5ffd5b60043610156108c1575f5ffd5b6326121ffb5f3560e01c036108d257005b5f5ffd5b60043610156108e3575f5ffd5b6326121ffc5f3560e01c036108f457005b5f5ffd5b6004361015610905575f5ffd5b6326121ffd5f3560e01c0361091657005b5f5ffd5b6004361015610927575f5ffd5b6326121ffe5f3560e01c0361093857005b5f5ffd5b6004361015610949575f5ffd5b6326121fff5f3560e01c0361095a57005b5f5ffd5b600436101561096b575f5ffd5b63261220005f3560e01c0361097c57005b5f5ffd5b600436101561098d575f5ffd5b63261220015f3560e01c0361099e57005b5f5ffd5b60043610156109af575f5ffd5b63261220025f3560e01c036109c057005b5f5ffd5b60043610156109d1575f5ffd5b63261220035f3560e01c036109e257005b5f5ffd5b60043610156109f3575f5ffd5b63261220045f3560e01c03610a0457005b5f5ffd5b6004361015610a15575f5ffd5b63261220055f3560e01c03610a2657005b5f5ffd5b6004361015610a37575f5ffd5b63261220065f3560e01c03610a4857005b5f5ffd5b6004361015610a59575f5ffd5b63261220075f3560e01c03610a6a57005b5f5ffd5b6004361015610a7b575f5ffd5b63261220085f3560e01c03610a8c57005b5f5ffd5b6004361015610a9d575f5ffd5b63261220095f3560e01c03610aae57005b5f5ffd5b6004361015610abf575f5ffd5b632612200a5f3560e01c03610ad057005b5f5ffd5b6004361015610ae1575f5ffd5b632612200b5f3560e01c03610af257005b5f5ffd5b6004361015610b03575f5ffd5b632612200c5f3560e01c03610b1457005b5f5ffd5b6004361015610b25575f5ffd5b632612200d5f3560e01c03610b3657005b5f5ffd5b6004361015610b47575f5ffd5b632612200e5f3560e01c03610b5857005b5f5ffd5b6004361015610b69575f5ffd5b632612200f5f3560e01c03610b7a57005b5f5ffd5b6004361015610b8b575f5ffd5b63261220105f3560e01c03610b9c57005b5f5ffd5b6004361015610bad575f5ffd5b63261220115f3560e01c03610bbe57005b5f5ffd5b6004361015610bcf575f5ffd5b63261220125f3560e01c03610be057005b5f5ffd5b6004361015610bf1575f5ffd5b63261220135f3560e01c03610c0257005b5f5ffd5b6004361015610c13575f5ffd5b63261220145f3560e01c03610c2457005b5f5ffd5b6004361015610c35575f5ffd5b63261220155f3560e01c03610c4657005b5f5ffd5b6004361015610c57575f5ffd5b63261220165f3560e01c03610c6857005b5f5ffd5b6004361015610c79575f5ffd5b63261220175f3560e01c03610c8a57005b5f5ffd5b6004361015610c9b575f5ffd5b63261220185f3560e01c03610cac57005b5f5ffd5b6004361015610cbd575f5ffd5b63261220195f3560e01c03610cce57005b5f5ffd5b6004361015610cdf575f5ffd5b632612201a5f3560e01c03610cf057005b5f5ffd5b6004361015610d01575f5ffd5b632612201b5f3560e01c03610d1257005b5f5ffd5b6004361015610d23575f5ffd5b632612201c5f3560e01c03610d3457005b5f5ffd5b6004361015610d45575f5ffd5b632612201d5f3560e01c03610d5657005b5f5ffd5b6004361015610d67575f5ffd5b632612201e5f3560e01c03610d7857005b5f5ffd5b6004361015610d89575f5ffd5b632612201f5f3560e01c03610d9a57005b5f5ffd5b6004361015610dab575f5ffd5b63261220205f3560e01c03610dbc57005b5f5ffd5b6004361015610dcd575f5ffd5b63261220215f3560e01c03610dde57005b5f5ffd5b6004361015610def575f5ffd5b63261220225f3560e01c03610e0057005b5f5ffd5b6004361015610e11575f5ffd5b63261220235f3560e01c03610e2257005b5f5ffd5b6004361015610e33575f5ffd5b63261220245f3560e01c03610e4457005b5f5ffd5b6004361015610e55575f5ffd5b63261220255f3560e01c03610e6657005b5f5ffd5b6004361015610e77575f5ffd5b63261220265f3560e01c03610e8857005b5f5ffd5b6004361015610e99575f5ffd5b63261220275f3560e01c03610eaa57005b5f5ffd5b6004361015610ebb575f5ffd5b63261220285f3560e01c03610ecc57005b5f5ffd5b6004361015610edd575f5ffd5b63261220295f3560e01c03610eee57005b5f5ffd5b6004361015610eff575f5ffd5b632612202a5f3560e01c03610f1057005b5f5ffd5b6004361015610f21575f5ffd5b632612202b5f3560e01c03610f3257005b5f5ffd5b6004361015610f43575f5ffd5b632612202c5f3560e01c03610f5457005b5f5ffd5b6004361015610f65575f5ffd5b632612202d5f3560e01c03610f7657005b5f5ffd5b6004361015610f87575f5ffd5b632612202e5f3560e01c03610f9857005b5f5ffd5b6004361015610fa9575f5ffd5b632612202f5f3560e01c03610fba57005b5f5ffd5b6004361015610fcb575f5ffd5b63261220305f3560e01c03610fdc57005b5f5ffd5b6004361015610fed575f5ffd5b63261220315f3560e01c03610ffe57005b5f5ffd5b61100a61100c565b565b7f4e487b71000000000000000000000000000000000000000000000000000000005f52605160045260245ffdfea26469706673582212204a7c39c4480fd36d12889be33c94ad0aa639b2b3ecc1ef932014832441b52aee64736f6c634300081c0033')].sort()).to.deep.equal(masked66);
      // A state keeps the provenance its paths brought: at each of 70 call sites, `callvalue` picks a
      // return address either pushed or computed (`ret - 0`, data to widening). The computed one alone
      // would widen after 64 sites and end; the pushed one reruns the state as pushed, and returns.
      const provenance = [];
      for (let i = 0; i < 70; i += 1) {
        provenance.push('34', { to: `c${i}` }, '57', { to: `r${i}` }, '5f', '90', '03', { to: 'helper' }, '56',
          { label: `c${i}` }, { to: `r${i}` }, { to: 'helper' }, '56', { label: `r${i}` });
      }
      expect([...pv.dispatchedSelectors(asm(GUARD, provenance, '6000', '35', '60e0', '1c', cases(['f']), '00', BODY, { label: 'helper' }, '56'))]).to.deep.equal([sel('f')]);
      // Provenance is not part of the state key: 8 values, each `5` or `sub(6, 1)` behind `if callvalue()`,
      // are one state each (Opus R19-1), and so are 13 whose value `7` is a JUMPDEST offset (unoptimized Yul,
      // solc 0.8.28), or 15 flags of `17`, a JUMPDEST, behind `if calldataload(...)` (Codex WH-AI R20 F2).
      expect([...pv.dispatchedSelectors('0x6005806005806005906005926005946005963460c0575b3460b4575b3460a8575b34609c575b346090575b346084575b346078575b34606c575b600436106068576326121ff05f3560e01c146066575f556001556002556003556004556005556006556007555b005b5f80fd5b96506001600603966039565b95506001600603956034565b9450600160060394602f565b9350600160060393602a565b92506001600603926025565b91506001600603916020565b9050600160060390601b565b506001600603601656', 1000)]).to.deep.equal(['26121ff0']);
      expect([...pv.dispatchedSelectors('0x600734610144575b600734610139575b60073461012e575b600734610123575b600734610118575b60073461010d575b600734610102575b600791346100f5575b600793346100e8575b600795346100db575b600797346100ce575b600799346100c1575b60079b346100b4575b600436106100b0576326121ff05f3560e01c14610088575f80fd5b5f55600155600255600355600455600555600655600755600855600955600a55600b55600c55005b5f80fd5b9b5060016008039b61006d565b9950600160080399610064565b975060016008039761005b565b9550600160080395610052565b9350600160080393610049565b9150600160080391610040565b506001600803610037565b50600160080361002f565b506001600803610027565b50600160080361001f565b506001600803610017565b50600160080361000f565b50600160080361000756', 1000)]).to.deep.equal(['26121ff0']);
      expect([...pv.dispatchedSelectors('0x60806040526004361015610011575f5ffd5b60116004351561002357600160120390505b60116024351561003557600160120390505b60116044351561004757600160120390505b60116064351561005957600160120390505b60116084351561006b57600160120390505b601160a4351561007d57600160120390505b601160c4351561008f57600160120390505b601160e435156100a157600160120390505b601161010435156100b457600160120390505b601161012435156100c757600160120390505b601161014435156100da57600160120390505b601161016435156100ed57600160120390505b6011610184351561010057600160120390505b60116101a4351561011357600160120390505b60116101c4351561012657600160120390505b8e61012f575f5ffd5b8d610138575f5ffd5b8c610141575f5ffd5b8b61014a575f5ffd5b8a610153575f5ffd5b8961015c575f5ffd5b88610165575f5ffd5b8761016e575f5ffd5b86610177575f5ffd5b85610180575f5ffd5b84610189575f5ffd5b83610192575f5ffd5b8261019b575f5ffd5b816101a4575f5ffd5b806101ad575f5ffd5b6326121ff05f3560e01c036101be57005b5f5ffdfea26469706673582212200dd88ad0e935e2e2fc0d57364b13037a84d7676cbc01c9d1a8f278b2897add7464736f6c634300081c0033', 20000)]).to.deep.equal(['26121ff0']);
      // A raw arrival that was widened never ran as itself, so it does not cover a later state equal to
      // it: a 132-case `switch calldataload(4)` setting `x` and the shift `b` (case 0: `x = 0`, `b = 224`;
      // then 65 nonzero `x`, then `callvalue()`, then 65 other shifts), then `if iszero(x)` around the
      // case, in a payable fallback (solc 0.8.28 legacy, optimizer off) (Codex WH-AI R20 F1).
      expect([...pv.dispatchedSelectors('0x60806040526004361015610011575f5ffd5b5f5f6004355f8114610439576001811461044557600281146104535760038114610461576004811461046f576005811461047d576006811461048b576007811461049957600881146104a757600981146104b557600a81146104c357600b81146104d157600c81146104df57600d81146104ed57600e81146104fb57600f81146105095760108114610517576011811461052557601281146105335760138114610541576014811461054f576015811461055d576016811461056b57601781146105795760188114610587576019811461059557601a81146105a357601b81146105b157601c81146105bf57601d81146105cd57601e81146105db57601f81146105e957602081146105f7576021811461060557602281146106135760238114610621576024811461062f576025811461063d576026811461064b57602781146106595760288114610667576029811461067557602a811461068357602b811461069157602c811461069f57602d81146106ad57602e81146106bb57602f81146106c957603081146106d757603181146106e557603281146106f35760338114610701576034811461070f576035811461071d576036811461072b57603781146107395760388114610747576039811461075557603a811461076357603b811461077157603c811461077f57603d811461078d57603e811461079b57603f81146107a957604081146107b757604181146107c557604281146107d357604381146107df57604481146107ec57604581146107f9576046811461080657604781146108135760488114610820576049811461082d57604a811461083a57604b811461084757604c811461085457604d811461086157604e811461086e57604f811461087b5760508114610888576051811461089557605281146108a257605381146108af57605481146108bc57605581146108c957605681146108d657605781146108e357605881146108f057605981146108fd57605a811461090a57605b811461091757605c811461092457605d811461093157605e811461093e57605f811461094b576060811461095857606181146109655760628114610972576063811461097f576064811461098c576065811461099957606681146109a657606781146109b357606881146109c057606981146109cd57606a81146109da57606b81146109e757606c81146109f457606d8114610a0157606e8114610a0e57606f8114610a1b5760708114610a285760718114610a355760728114610a425760738114610a4f5760748114610a5c5760758114610a695760768114610a765760778114610a835760788114610a905760798114610a9d57607a8114610aaa57607b8114610ab757607c8114610ac457607d8114610ad157607e8114610ade57607f8114610aeb5760808114610af85760818114610b055760828114610b125760838114610b1f575f5ffd5b5f925060e09150610b28565b614e60925060e09150610b28565b614e5f925060e09150610b28565b614e5e925060e09150610b28565b614e5d925060e09150610b28565b614e5c925060e09150610b28565b614e5b925060e09150610b28565b614e5a925060e09150610b28565b614e59925060e09150610b28565b614e58925060e09150610b28565b614e57925060e09150610b28565b614e56925060e09150610b28565b614e55925060e09150610b28565b614e54925060e09150610b28565b614e53925060e09150610b28565b614e52925060e09150610b28565b614e51925060e09150610b28565b614e50925060e09150610b28565b614e4f925060e09150610b28565b614e4e925060e09150610b28565b614e4d925060e09150610b28565b614e4c925060e09150610b28565b614e4b925060e09150610b28565b614e4a925060e09150610b28565b614e49925060e09150610b28565b614e48925060e09150610b28565b614e47925060e09150610b28565b614e46925060e09150610b28565b614e45925060e09150610b28565b614e44925060e09150610b28565b614e43925060e09150610b28565b614e42925060e09150610b28565b614e41925060e09150610b28565b614e40925060e09150610b28565b614e3f925060e09150610b28565b614e3e925060e09150610b28565b614e3d925060e09150610b28565b614e3c925060e09150610b28565b614e3b925060e09150610b28565b614e3a925060e09150610b28565b614e39925060e09150610b28565b614e38925060e09150610b28565b614e37925060e09150610b28565b614e36925060e09150610b28565b614e35925060e09150610b28565b614e34925060e09150610b28565b614e33925060e09150610b28565b614e32925060e09150610b28565b614e31925060e09150610b28565b614e30925060e09150610b28565b614e2f925060e09150610b28565b614e2e925060e09150610b28565b614e2d925060e09150610b28565b614e2c925060e09150610b28565b614e2b925060e09150610b28565b614e2a925060e09150610b28565b614e29925060e09150610b28565b614e28925060e09150610b28565b614e27925060e09150610b28565b614e26925060e09150610b28565b614e25925060e09150610b28565b614e24925060e09150610b28565b614e23925060e09150610b28565b614e22925060e09150610b28565b614e21925060e09150610b28565b614e20925060e09150610b28565b34925060e09150610b28565b3492506127509150610b28565b34925061274f9150610b28565b34925061274e9150610b28565b34925061274d9150610b28565b34925061274c9150610b28565b34925061274b9150610b28565b34925061274a9150610b28565b3492506127499150610b28565b3492506127489150610b28565b3492506127479150610b28565b3492506127469150610b28565b3492506127459150610b28565b3492506127449150610b28565b3492506127439150610b28565b3492506127429150610b28565b3492506127419150610b28565b3492506127409150610b28565b34925061273f9150610b28565b34925061273e9150610b28565b34925061273d9150610b28565b34925061273c9150610b28565b34925061273b9150610b28565b34925061273a9150610b28565b3492506127399150610b28565b3492506127389150610b28565b3492506127379150610b28565b3492506127369150610b28565b3492506127359150610b28565b3492506127349150610b28565b3492506127339150610b28565b3492506127329150610b28565b3492506127319150610b28565b3492506127309150610b28565b34925061272f9150610b28565b34925061272e9150610b28565b34925061272d9150610b28565b34925061272c9150610b28565b34925061272b9150610b28565b34925061272a9150610b28565b3492506127299150610b28565b3492506127289150610b28565b3492506127279150610b28565b3492506127269150610b28565b3492506127259150610b28565b3492506127249150610b28565b3492506127239150610b28565b3492506127229150610b28565b3492506127219150610b28565b3492506127209150610b28565b34925061271f9150610b28565b34925061271e9150610b28565b34925061271d9150610b28565b34925061271c9150610b28565b34925061271b9150610b28565b34925061271a9150610b28565b3492506127199150610b28565b3492506127189150610b28565b3492506127179150610b28565b3492506127169150610b28565b3492506127159150610b28565b3492506127149150610b28565b3492506127139150610b28565b3492506127129150610b28565b3492506127119150610b28565b34925061271091505b5081610b3f576326121ff05f35821c03610b3e57005b5b5f5ffdfea2646970667358221220eaaded14d0051c24debde30a95806eae660bbf0136c867254e02cfc25bbebcc064736f6c634300081c0033')]).to.deep.equal(['26121ff0']);
      // An AND of two equal values keeps the pushed one: the 66-function chain with `p := and(sub(p, 0), p)`
      // (Codex WH-AI R20 F3).
      expect([...pv.dispatchedSelectors('0x6080604052610f7e5f340361001f576106ba9050805f82031690506106ac565b60013403610038576106dc9050805f82031690506106ab565b60023403610051576106fe9050805f82031690506106aa565b6003340361006a576107209050805f82031690506106a9565b60043403610083576107429050805f82031690506106a8565b6005340361009c576107649050805f82031690506106a7565b600634036100b5576107869050805f82031690506106a6565b600734036100ce576107a89050805f82031690506106a5565b600834036100e7576107ca9050805f82031690506106a4565b60093403610100576107ec9050805f82031690506106a3565b600a34036101195761080e9050805f82031690506106a2565b600b3403610132576108309050805f82031690506106a1565b600c340361014b576108529050805f82031690506106a0565b600d3403610164576108749050805f820316905061069f565b600e340361017d576108969050805f820316905061069e565b600f3403610196576108b89050805f820316905061069d565b601034036101af576108da9050805f820316905061069c565b601134036101c8576108fc9050805f820316905061069b565b601234036101e15761091e9050805f820316905061069a565b601334036101fa576109409050805f8203169050610699565b60143403610213576109629050805f8203169050610698565b6015340361022c576109849050805f8203169050610697565b60163403610245576109a69050805f8203169050610696565b6017340361025e576109c89050805f8203169050610695565b60183403610277576109ea9050805f8203169050610694565b6019340361029057610a0c9050805f8203169050610693565b601a34036102a957610a2e9050805f8203169050610692565b601b34036102c257610a509050805f8203169050610691565b601c34036102db57610a729050805f8203169050610690565b601d34036102f457610a949050805f820316905061068f565b601e340361030d57610ab69050805f820316905061068e565b601f340361032657610ad89050805f820316905061068d565b6020340361033f57610afa9050805f820316905061068c565b6021340361035857610b1c9050805f820316905061068b565b6022340361037157610b3e9050805f820316905061068a565b6023340361038a57610b609050805f8203169050610689565b602434036103a357610b829050805f8203169050610688565b602534036103bc57610ba49050805f8203169050610687565b602634036103d557610bc69050805f8203169050610686565b602734036103ee57610be89050805f8203169050610685565b6028340361040757610c0a9050805f8203169050610684565b6029340361042057610c2c9050805f8203169050610683565b602a340361043957610c4e9050805f8203169050610682565b602b340361045257610c709050805f8203169050610681565b602c340361046b57610c929050805f8203169050610680565b602d340361048457610cb49050805f820316905061067f565b602e340361049d57610cd69050805f820316905061067e565b602f34036104b657610cf89050805f820316905061067d565b603034036104cf57610d1a9050805f820316905061067c565b603134036104e857610d3c9050805f820316905061067b565b6032340361050157610d5e9050805f820316905061067a565b6033340361051a57610d809050805f8203169050610679565b6034340361053357610da29050805f8203169050610678565b6035340361054c57610dc49050805f8203169050610677565b6036340361056557610de69050805f8203169050610676565b6037340361057e57610e089050805f8203169050610675565b6038340361059757610e2a9050805f8203169050610674565b603934036105b057610e4c9050805f8203169050610673565b603a34036105c957610e6e9050805f8203169050610672565b603b34036105e257610e909050805f8203169050610671565b603c34036105fb57610eb29050805f8203169050610670565b603d340361061457610ed49050805f820316905061066f565b603e340361062d57610ef69050805f820316905061066e565b603f340361064657610f189050805f820316905061066d565b6040340361065f57610f3a9050805f820316905061066c565b610f5c9050805f82031690505b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b5b6106b88163ffffffff16565b005b60043610156106c7575f5ffd5b6326121ff05f3560e01c036106d857005b5f5ffd5b60043610156106e9575f5ffd5b6326121ff15f3560e01c036106fa57005b5f5ffd5b600436101561070b575f5ffd5b6326121ff25f3560e01c0361071c57005b5f5ffd5b600436101561072d575f5ffd5b6326121ff35f3560e01c0361073e57005b5f5ffd5b600436101561074f575f5ffd5b6326121ff45f3560e01c0361076057005b5f5ffd5b6004361015610771575f5ffd5b6326121ff55f3560e01c0361078257005b5f5ffd5b6004361015610793575f5ffd5b6326121ff65f3560e01c036107a457005b5f5ffd5b60043610156107b5575f5ffd5b6326121ff75f3560e01c036107c657005b5f5ffd5b60043610156107d7575f5ffd5b6326121ff85f3560e01c036107e857005b5f5ffd5b60043610156107f9575f5ffd5b6326121ff95f3560e01c0361080a57005b5f5ffd5b600436101561081b575f5ffd5b6326121ffa5f3560e01c0361082c57005b5f5ffd5b600436101561083d575f5ffd5b6326121ffb5f3560e01c0361084e57005b5f5ffd5b600436101561085f575f5ffd5b6326121ffc5f3560e01c0361087057005b5f5ffd5b6004361015610881575f5ffd5b6326121ffd5f3560e01c0361089257005b5f5ffd5b60043610156108a3575f5ffd5b6326121ffe5f3560e01c036108b457005b5f5ffd5b60043610156108c5575f5ffd5b6326121fff5f3560e01c036108d657005b5f5ffd5b60043610156108e7575f5ffd5b63261220005f3560e01c036108f857005b5f5ffd5b6004361015610909575f5ffd5b63261220015f3560e01c0361091a57005b5f5ffd5b600436101561092b575f5ffd5b63261220025f3560e01c0361093c57005b5f5ffd5b600436101561094d575f5ffd5b63261220035f3560e01c0361095e57005b5f5ffd5b600436101561096f575f5ffd5b63261220045f3560e01c0361098057005b5f5ffd5b6004361015610991575f5ffd5b63261220055f3560e01c036109a257005b5f5ffd5b60043610156109b3575f5ffd5b63261220065f3560e01c036109c457005b5f5ffd5b60043610156109d5575f5ffd5b63261220075f3560e01c036109e657005b5f5ffd5b60043610156109f7575f5ffd5b63261220085f3560e01c03610a0857005b5f5ffd5b6004361015610a19575f5ffd5b63261220095f3560e01c03610a2a57005b5f5ffd5b6004361015610a3b575f5ffd5b632612200a5f3560e01c03610a4c57005b5f5ffd5b6004361015610a5d575f5ffd5b632612200b5f3560e01c03610a6e57005b5f5ffd5b6004361015610a7f575f5ffd5b632612200c5f3560e01c03610a9057005b5f5ffd5b6004361015610aa1575f5ffd5b632612200d5f3560e01c03610ab257005b5f5ffd5b6004361015610ac3575f5ffd5b632612200e5f3560e01c03610ad457005b5f5ffd5b6004361015610ae5575f5ffd5b632612200f5f3560e01c03610af657005b5f5ffd5b6004361015610b07575f5ffd5b63261220105f3560e01c03610b1857005b5f5ffd5b6004361015610b29575f5ffd5b63261220115f3560e01c03610b3a57005b5f5ffd5b6004361015610b4b575f5ffd5b63261220125f3560e01c03610b5c57005b5f5ffd5b6004361015610b6d575f5ffd5b63261220135f3560e01c03610b7e57005b5f5ffd5b6004361015610b8f575f5ffd5b63261220145f3560e01c03610ba057005b5f5ffd5b6004361015610bb1575f5ffd5b63261220155f3560e01c03610bc257005b5f5ffd5b6004361015610bd3575f5ffd5b63261220165f3560e01c03610be457005b5f5ffd5b6004361015610bf5575f5ffd5b63261220175f3560e01c03610c0657005b5f5ffd5b6004361015610c17575f5ffd5b63261220185f3560e01c03610c2857005b5f5ffd5b6004361015610c39575f5ffd5b63261220195f3560e01c03610c4a57005b5f5ffd5b6004361015610c5b575f5ffd5b632612201a5f3560e01c03610c6c57005b5f5ffd5b6004361015610c7d575f5ffd5b632612201b5f3560e01c03610c8e57005b5f5ffd5b6004361015610c9f575f5ffd5b632612201c5f3560e01c03610cb057005b5f5ffd5b6004361015610cc1575f5ffd5b632612201d5f3560e01c03610cd257005b5f5ffd5b6004361015610ce3575f5ffd5b632612201e5f3560e01c03610cf457005b5f5ffd5b6004361015610d05575f5ffd5b632612201f5f3560e01c03610d1657005b5f5ffd5b6004361015610d27575f5ffd5b63261220205f3560e01c03610d3857005b5f5ffd5b6004361015610d49575f5ffd5b63261220215f3560e01c03610d5a57005b5f5ffd5b6004361015610d6b575f5ffd5b63261220225f3560e01c03610d7c57005b5f5ffd5b6004361015610d8d575f5ffd5b63261220235f3560e01c03610d9e57005b5f5ffd5b6004361015610daf575f5ffd5b63261220245f3560e01c03610dc057005b5f5ffd5b6004361015610dd1575f5ffd5b63261220255f3560e01c03610de257005b5f5ffd5b6004361015610df3575f5ffd5b63261220265f3560e01c03610e0457005b5f5ffd5b6004361015610e15575f5ffd5b63261220275f3560e01c03610e2657005b5f5ffd5b6004361015610e37575f5ffd5b63261220285f3560e01c03610e4857005b5f5ffd5b6004361015610e59575f5ffd5b63261220295f3560e01c03610e6a57005b5f5ffd5b6004361015610e7b575f5ffd5b632612202a5f3560e01c03610e8c57005b5f5ffd5b6004361015610e9d575f5ffd5b632612202b5f3560e01c03610eae57005b5f5ffd5b6004361015610ebf575f5ffd5b632612202c5f3560e01c03610ed057005b5f5ffd5b6004361015610ee1575f5ffd5b632612202d5f3560e01c03610ef257005b5f5ffd5b6004361015610f03575f5ffd5b632612202e5f3560e01c03610f1457005b5f5ffd5b6004361015610f25575f5ffd5b632612202f5f3560e01c03610f3657005b5f5ffd5b6004361015610f47575f5ffd5b63261220305f3560e01c03610f5857005b5f5ffd5b6004361015610f69575f5ffd5b63261220315f3560e01c03610f7a57005b5f5ffd5b610f86610f88565b565b7f4e487b71000000000000000000000000000000000000000000000000000000005f52605160045260245ffdfea2646970667358221220ee429b643a6788c6e0864d015004c7479ec843364015e7204e19d5167108841464736f6c634300081c0033')].sort()).to.deep.equal(masked66);
      // A rerun takes every slot some path brought pushed: two paths each bring one of two JUMPDEST-valued
      // slots pushed and lose the other to widening, and a third that brings both adds no new slot. A
      // 133-case `switch calldataload(4)` setting `x`, `y` (17 or `sub(18, 1)`) and the shift (solc 0.8.28
      // legacy, optimizer off; Codex WH-AI R21 F1), and a 142-case `switch callvalue()` setting `a` and `b`
      // (two JUMPDEST offsets 0xe0 apart, pushed or `sub(x, 0)`) with `shr(sub(a, b), ...)` (solc 0.8.24
      // Yul, unoptimized; Opus R20-1), both keep `26121ff0`.
      expect([...pv.dispatchedSelectors('0x60806040526004361015610011575f5ffd5b5f5f5f6004355f811461044257600181146104535760028114610467576003811461047c576004811461049157600581146104a657600681146104bb57600781146104d057600881146104e557600981146104fa57600a811461050f57600b811461052457600c811461053957600d811461054e57600e811461056357600f8114610578576010811461058d57601181146105a257601281146105b757601381146105cc57601481146105e157601581146105f6576016811461060b57601781146106205760188114610635576019811461064a57601a811461065f57601b811461067457601c811461068957601d811461069e57601e81146106b357601f81146106c857602081146106dd57602181146106f25760228114610707576023811461071c57602481146107315760258114610746576026811461075b57602781146107705760288114610785576029811461079a57602a81146107af57602b81146107c457602c81146107d957602d81146107ee57602e811461080357602f8114610818576030811461082d57603181146108425760328114610857576033811461086c5760348114610881576035811461089657603681146108ab57603781146108c057603881146108d557603981146108ea57603a81146108ff57603b811461091457603c811461092957603d811461093e57603e811461095357603f8114610968576040811461097d576041811461099257604281146109a757604381146109bc57604481146109d057604581146109e557604681146109fa5760478114610a0f5760488114610a245760498114610a3957604a8114610a4e57604b8114610a6357604c8114610a7857604d8114610a8d57604e8114610aa257604f8114610ab75760508114610acc5760518114610ae15760528114610af65760538114610b0b5760548114610b205760558114610b355760568114610b4a5760578114610b5f5760588114610b745760598114610b8957605a8114610b9e57605b8114610bb357605c8114610bc857605d8114610bdd57605e8114610bf257605f8114610c075760608114610c1c5760618114610c315760628114610c465760638114610c5b5760648114610c705760658114610c855760668114610c9a5760678114610caf5760688114610cc45760698114610cd957606a8114610cee57606b8114610d0357606c8114610d1857606d8114610d2d57606e8114610d4257606f8114610d575760708114610d6c5760718114610d815760728114610d965760738114610dab5760748114610dc05760758114610dd55760768114610dea5760778114610dff5760788114610e145760798114610e2957607a8114610e3e57607b8114610e5357607c8114610e6857607d8114610e7d57607e8114610e9257607f8114610ea75760808114610ebc5760818114610ed15760828114610ee65760838114610efb5760848114610f10575f5ffd5b601193506011925060e09150610f21565b601193506001601203925060e09150610f21565b60119350600160120392506127129150610f21565b60119350600160120392506127139150610f21565b60119350600160120392506127149150610f21565b60119350600160120392506127159150610f21565b60119350600160120392506127169150610f21565b60119350600160120392506127179150610f21565b60119350600160120392506127189150610f21565b60119350600160120392506127199150610f21565b601193506001601203925061271a9150610f21565b601193506001601203925061271b9150610f21565b601193506001601203925061271c9150610f21565b601193506001601203925061271d9150610f21565b601193506001601203925061271e9150610f21565b601193506001601203925061271f9150610f21565b60119350600160120392506127209150610f21565b60119350600160120392506127219150610f21565b60119350600160120392506127229150610f21565b60119350600160120392506127239150610f21565b60119350600160120392506127249150610f21565b60119350600160120392506127259150610f21565b60119350600160120392506127269150610f21565b60119350600160120392506127279150610f21565b60119350600160120392506127289150610f21565b60119350600160120392506127299150610f21565b601193506001601203925061272a9150610f21565b601193506001601203925061272b9150610f21565b601193506001601203925061272c9150610f21565b601193506001601203925061272d9150610f21565b601193506001601203925061272e9150610f21565b601193506001601203925061272f9150610f21565b60119350600160120392506127309150610f21565b60119350600160120392506127319150610f21565b60119350600160120392506127329150610f21565b60119350600160120392506127339150610f21565b60119350600160120392506127349150610f21565b60119350600160120392506127359150610f21565b60119350600160120392506127369150610f21565b60119350600160120392506127379150610f21565b60119350600160120392506127389150610f21565b60119350600160120392506127399150610f21565b601193506001601203925061273a9150610f21565b601193506001601203925061273b9150610f21565b601193506001601203925061273c9150610f21565b601193506001601203925061273d9150610f21565b601193506001601203925061273e9150610f21565b601193506001601203925061273f9150610f21565b60119350600160120392506127409150610f21565b60119350600160120392506127419150610f21565b60119350600160120392506127429150610f21565b60119350600160120392506127439150610f21565b60119350600160120392506127449150610f21565b60119350600160120392506127459150610f21565b60119350600160120392506127469150610f21565b60119350600160120392506127479150610f21565b60119350600160120392506127489150610f21565b60119350600160120392506127499150610f21565b601193506001601203925061274a9150610f21565b601193506001601203925061274b9150610f21565b601193506001601203925061274c9150610f21565b601193506001601203925061274d9150610f21565b601193506001601203925061274e9150610f21565b601193506001601203925061274f9150610f21565b60119350600160120392506127509150610f21565b60119350600160120392506127519150610f21565b60119350600160120392506127529150610f21565b600160120393506011925060e09150610f21565b60016012039350601192506127549150610f21565b60016012039350601192506127559150610f21565b60016012039350601192506127569150610f21565b60016012039350601192506127579150610f21565b60016012039350601192506127589150610f21565b60016012039350601192506127599150610f21565b600160120393506011925061275a9150610f21565b600160120393506011925061275b9150610f21565b600160120393506011925061275c9150610f21565b600160120393506011925061275d9150610f21565b600160120393506011925061275e9150610f21565b600160120393506011925061275f9150610f21565b60016012039350601192506127609150610f21565b60016012039350601192506127619150610f21565b60016012039350601192506127629150610f21565b60016012039350601192506127639150610f21565b60016012039350601192506127649150610f21565b60016012039350601192506127659150610f21565b60016012039350601192506127669150610f21565b60016012039350601192506127679150610f21565b60016012039350601192506127689150610f21565b60016012039350601192506127699150610f21565b600160120393506011925061276a9150610f21565b600160120393506011925061276b9150610f21565b600160120393506011925061276c9150610f21565b600160120393506011925061276d9150610f21565b600160120393506011925061276e9150610f21565b600160120393506011925061276f9150610f21565b60016012039350601192506127709150610f21565b60016012039350601192506127719150610f21565b60016012039350601192506127729150610f21565b60016012039350601192506127739150610f21565b60016012039350601192506127749150610f21565b60016012039350601192506127759150610f21565b60016012039350601192506127769150610f21565b60016012039350601192506127779150610f21565b60016012039350601192506127789150610f21565b60016012039350601192506127799150610f21565b600160120393506011925061277a9150610f21565b600160120393506011925061277b9150610f21565b600160120393506011925061277c9150610f21565b600160120393506011925061277d9150610f21565b600160120393506011925061277e9150610f21565b600160120393506011925061277f9150610f21565b60016012039350601192506127809150610f21565b60016012039350601192506127819150610f21565b60016012039350601192506127829150610f21565b60016012039350601192506127839150610f21565b60016012039350601192506127849150610f21565b60016012039350601192506127859150610f21565b60016012039350601192506127869150610f21565b60016012039350601192506127879150610f21565b60016012039350601192506127889150610f21565b60016012039350601192506127899150610f21565b600160120393506011925061278a9150610f21565b600160120393506011925061278b9150610f21565b600160120393506011925061278c9150610f21565b600160120393506011925061278d9150610f21565b600160120393506011925061278e9150610f21565b600160120393506011925061278f9150610f21565b60016012039350601192506127909150610f21565b60016012039350601192506127919150610f21565b60016012039350601192506127929150610f21565b60016012039350601192506127939150610f21565b600160120393506011925061279491505b5060118303610f445760118203610f43576326121ff05f35821c03610f4257005b5b5b5f5ffdfea2646970667358221220f8dfb48985350fca0c6c1ea9969eecc4cef33413aa50f20d92c06a50270d890064736f6c634300081c0033')]).to.deep.equal(['26121ff0']);
      expect([...pv.dispatchedSelectors('0x61300161300290348060011461128a5780600214611271578060031461125857806004146112375780600514611222578060061461121157806007146111fc57806008146111db57806009146111c25780600a146111a95780600b146111885780600c146111735780600d146111625780600e1461114d5780600f1461112c578060101461111357806011146110fa57806012146110d957806013146110c457806014146110b3578060151461109e578060161461107d5780601714611064578060181461104b578060191461102a5780601a146110155780601b146110045780601c14610fef5780601d14610fce5780601e14610fb55780601f14610f9c5780602014610f7b5780602114610f665780602214610f555780602314610f405780602414610f1f5780602514610f065780602614610eed5780602714610ecc5780602814610eb75780602914610ea65780602a14610e915780602b14610e705780602c14610e575780602d14610e3e5780602e14610e1d5780602f14610e085780603014610df75780603114610de25780603214610dc15780603314610da85780603414610d8f5780603514610d6e5780603614610d595780603714610d485780603814610d335780603914610d125780603a14610cf95780603b14610ce05780603c14610cbf5780603d14610caa5780603e14610c995780603f14610c845780604014610c635780604114610c4a5780604214610c315780604314610c105780604414610bfb5780604514610bea5780604614610bd55780604714610bb45780604814610b9b5780604914610b825780604a14610b615780604b14610b4c5780604c14610b3b5780604d14610b265780604e14610b055780604f14610aec5780605014610ad35780605114610ab25780605214610a9d5780605314610a8c5780605414610a775780605514610a565780605614610a3d5780605714610a245780605814610a0357806059146109ee5780605a146109dd5780605b146109c85780605c146109a75780605d1461098e5780605e146109755780605f14610954578060601461093f578060611461092e578060621461091957806063146108f857806064146108df57806065146108c657806066146108a55780606714610890578060681461087f578060691461086a5780606a146108495780606b146108305780606c146108175780606d146107f65780606e146107e15780606f146107d057806070146107bb578060711461079a57806072146107815780607314610768578060741461074757806075146107325780607614610721578060771461070c57806078146106eb57806079146106d25780607a146106b95780607b146106985780607c146106835780607d146106725780607e1461065d5780607f1461063c5780608014610623578060811461060a57806082146105e957806083146105d457806084146105c357806085146105ae578060861461058d5780608714610574578060881461055b578060891461053a5780608a146105255780608b146105145780608c146104ff5780608d146104de5780608e146104c557608f146104ad575b600436101561048d575b5f80fd5b6326121ff0915f3591031c146104a4575f80610489565b60015f5260205ff35b505061058d5f615045039060015f5260015f5261047f565b50505061058d5f615044039060015f5260015f5261047f565b50505061058d5f615043039060015f5260015f5260015f5260015f5261047f565b50505061058d5f615042039060015f5261047f565b50505061058d5f615041039061047f565b50505061058d5f615040039060015f5261047f565b50505061058d5f61503f039060015f5260015f5260015f5260015f5261047f565b50505061058d5f61503e039060015f5260015f5261047f565b50505061058d5f61503d039060015f5260015f5261047f565b50505061058d5f61503c039060015f5260015f5260015f5260015f5261047f565b50505061058d5f61503b039060015f5261047f565b50505061058d5f61503a039061047f565b50505061058d5f615039039060015f5261047f565b50505061058d5f615038039060015f5260015f5260015f5260015f5261047f565b50505061058d5f615037039060015f5260015f5261047f565b50505061058d5f615036039060015f5260015f5261047f565b50505061058d5f615035039060015f5260015f5260015f5260015f5261047f565b50505061058d5f615034039060015f5261047f565b50505061058d5f615033039061047f565b50505061058d5f615032039060015f5261047f565b50505061058d5f615031039060015f5260015f5260015f5260015f5261047f565b50505061058d5f615030039060015f5260015f5261047f565b50505061058d5f61502f039060015f5260015f5261047f565b50505061058d5f61502e039060015f5260015f5260015f5260015f5261047f565b50505061058d5f61502d039060015f5261047f565b50505061058d5f61502c039061047f565b50505061058d5f61502b039060015f5261047f565b50505061058d5f61502a039060015f5260015f5260015f5260015f5261047f565b50505061058d5f615029039060015f5260015f5261047f565b50505061058d5f615028039060015f5260015f5261047f565b50505061058d5f615027039060015f5260015f5260015f5260015f5261047f565b50505061058d5f615026039060015f5261047f565b50505061058d5f615025039061047f565b50505061058d5f615024039060015f5261047f565b50505061058d5f615023039060015f5260015f5260015f5260015f5261047f565b50505061058d5f615022039060015f5260015f5261047f565b50505061058d5f615021039060015f5260015f5261047f565b50505061058d5f615020039060015f5260015f5260015f5260015f5261047f565b50505061058d5f61501f039060015f5261047f565b50505061058d5f61501e039061047f565b50505061058d5f61501d039060015f5261047f565b50505061058d5f61501c039060015f5260015f5260015f5260015f5261047f565b50505061058d5f61501b039060015f5260015f5261047f565b50505061058d5f61501a039060015f5260015f5261047f565b50505061058d5f615019039060015f5260015f5260015f5260015f5261047f565b50505061058d5f615018039060015f5261047f565b50505061058d5f615017039061047f565b50505061058d5f615016039060015f5261047f565b50505061058d5f615015039060015f5260015f5260015f5260015f5261047f565b50505061058d5f615014039060015f5260015f5261047f565b50505061058d5f615013039060015f5260015f5261047f565b50505061058d5f615012039060015f5260015f5260015f5260015f5261047f565b50505061058d5f615011039060015f5261047f565b50505061058d5f615010039061047f565b50505061058d5f61500f039060015f5261047f565b50505061058d5f61500e039060015f5260015f5260015f5260015f5261047f565b50505061058d5f61500d039060015f5260015f5261047f565b50505061058d5f61500c039060015f5260015f5261047f565b50505061058d5f61500b039060015f5260015f5260015f5260015f5261047f565b50505061058d5f61500a039060015f5261047f565b50505061058d5f615009039061047f565b50505061058d5f615008039060015f5261047f565b50505061058d5f615007039060015f5260015f5260015f5260015f5261047f565b50505061058d5f615006039060015f5260015f5261047f565b50505061058d5f615005039060015f5260015f5261047f565b50505061058d5f615004039060015f5260015f5260015f5260015f5261047f565b50505061058d5f615003039060015f5261047f565b50505061058d5f615002039061047f565b50505061058d5f615001039060015f5261047f565b50505061058d5f615000039060015f5260015f5260015f5260015f5261047f565b50505061058d5f6104ad039060015f5260015f5261047f565b5050505f614045036104ad9060015f5260015f5261047f565b5050505f614044036104ad9060015f5260015f5260015f5260015f5261047f565b5050505f614043036104ad9060015f5261047f565b5050505f614042036104ad9061047f565b5050505f614041036104ad9060015f5261047f565b5050505f614040036104ad9060015f5260015f5260015f5260015f5261047f565b5050505f61403f036104ad9060015f5260015f5261047f565b5050505f61403e036104ad9060015f5260015f5261047f565b5050505f61403d036104ad9060015f5260015f5260015f5260015f5261047f565b5050505f61403c036104ad9060015f5261047f565b5050505f61403b036104ad9061047f565b5050505f61403a036104ad9060015f5261047f565b5050505f614039036104ad9060015f5260015f5260015f5260015f5261047f565b5050505f614038036104ad9060015f5260015f5261047f565b5050505f614037036104ad9060015f5260015f5261047f565b5050505f614036036104ad9060015f5260015f5260015f5260015f5261047f565b5050505f614035036104ad9060015f5261047f565b5050505f614034036104ad9061047f565b5050505f614033036104ad9060015f5261047f565b5050505f614032036104ad9060015f5260015f5260015f5260015f5261047f565b5050505f614031036104ad9060015f5260015f5261047f565b5050505f614030036104ad9060015f5260015f5261047f565b5050505f61402f036104ad9060015f5260015f5260015f5260015f5261047f565b5050505f61402e036104ad9060015f5261047f565b5050505f61402d036104ad9061047f565b5050505f61402c036104ad9060015f5261047f565b5050505f61402b036104ad9060015f5260015f5260015f5260015f5261047f565b5050505f61402a036104ad9060015f5260015f5261047f565b5050505f614029036104ad9060015f5260015f5261047f565b5050505f614028036104ad9060015f5260015f5260015f5260015f5261047f565b5050505f614027036104ad9060015f5261047f565b5050505f614026036104ad9061047f565b5050505f614025036104ad9060015f5261047f565b5050505f614024036104ad9060015f5260015f5260015f5260015f5261047f565b5050505f614023036104ad9060015f5260015f5261047f565b5050505f614022036104ad9060015f5260015f5261047f565b5050505f614021036104ad9060015f5260015f5260015f5260015f5261047f565b5050505f614020036104ad9060015f5261047f565b5050505f61401f036104ad9061047f565b5050505f61401e036104ad9060015f5261047f565b5050505f61401d036104ad9060015f5260015f5260015f5260015f5261047f565b5050505f61401c036104ad9060015f5260015f5261047f565b5050505f61401b036104ad9060015f5260015f5261047f565b5050505f61401a036104ad9060015f5260015f5260015f5260015f5261047f565b5050505f614019036104ad9060015f5261047f565b5050505f614018036104ad9061047f565b5050505f614017036104ad9060015f5261047f565b5050505f614016036104ad9060015f5260015f5260015f5260015f5261047f565b5050505f614015036104ad9060015f5260015f5261047f565b5050505f614014036104ad9060015f5260015f5261047f565b5050505f614013036104ad9060015f5260015f5260015f5260015f5261047f565b5050505f614012036104ad9060015f5261047f565b5050505f614011036104ad9061047f565b5050505f614010036104ad9060015f5261047f565b5050505f61400f036104ad9060015f5260015f5260015f5260015f5261047f565b5050505f61400e036104ad9060015f5260015f5261047f565b5050505f61400d036104ad9060015f5260015f5261047f565b5050505f61400c036104ad9060015f5260015f5260015f5260015f5261047f565b5050505f61400b036104ad9060015f5261047f565b5050505f61400a036104ad9061047f565b5050505f614009036104ad9060015f5261047f565b5050505f614008036104ad9060015f5260015f5260015f5260015f5261047f565b5050505f614007036104ad9060015f5260015f5261047f565b5050505f614006036104ad9060015f5260015f5261047f565b5050505f614005036104ad9060015f5260015f5260015f5260015f5261047f565b5050505f614004036104ad9060015f5261047f565b5050505f614003036104ad9061047f565b5050505f614002036104ad9060015f5261047f565b5050505f614001036104ad9060015f5260015f5260015f5260015f5261047f565b5050505f614000036104ad9060015f5260015f5261047f565b5050505f61058d036104ad9060015f5260015f5261047f565b50505061058d6104ad9060015f5260015f5260015f5260015f5261047f56')]).to.deep.equal(['26121ff0']);
      // A JUMPDEST with more than 256 distinct stacks, once a quarter of the budget is used, is crowded: 15
      // independent flags, each `17` (a JUMPDEST) or `18` behind `if calldataload(...)`, then
      // `if iszero(f) { revert(0, 0) }` for each, in a payable fallback (solc 0.8.28 legacy, optimizer off),
      // are 2 ** 15 stacks otherwise; crowded, they fit 100,000 steps (Codex WH-AI R21 F2).
      expect([...pv.dispatchedSelectors('0x60806040526004361015610011575f5ffd5b60116004351561002057601290505b60116024351561002f57601290505b60116044351561003e57601290505b60116064351561004d57601290505b60116084351561005c57601290505b601160a4351561006b57601290505b601160c4351561007a57601290505b601160e4351561008957601290505b6011610104351561009957601290505b601161012435156100a957601290505b601161014435156100b957601290505b601161016435156100c957601290505b601161018435156100d957601290505b60116101a435156100e957601290505b60116101c435156100f957601290505b8e610102575f5ffd5b8d61010b575f5ffd5b8c610114575f5ffd5b8b61011d575f5ffd5b8a610126575f5ffd5b8961012f575f5ffd5b88610138575f5ffd5b87610141575f5ffd5b8661014a575f5ffd5b85610153575f5ffd5b8461015c575f5ffd5b83610165575f5ffd5b8261016e575f5ffd5b81610177575f5ffd5b80610180575f5ffd5b6326121ff05f3560e01c0361019157005b5f5ffdfea26469706673582212204c3cb9f173bbc2487fbe2240f6784d0452061442895fe8aab7fc382c40fc5d0564736f6c634300081c0033', 100000)]).to.deep.equal(['26121ff0']);
      // Crowding waits until a quarter of the budget is used, so cheap analyses stay exact (Opus R21-1, R21-2;
      // unoptimized Yul, solc 0.8.24): a helper with a 10-iteration loop called from 26 sites, a loop-free
      // helper called from 300 sites, the 26-site helper returning its counter (0) before a dead
      // `if r { if eq(s, 0xdeadbeef) { stop() } }`, and 270 cases each followed by `if f { break }` before
      // `if eq(s, x)`, with `x` 0xaaaaaaaa or, behind `callvalue()`, 0xbbbbbbbb (272 selectors).
      expect([...pv.dispatchedSelectors('0x6100085f610140565b6100126040610140565b61001c6080610140565b61002660c0610140565b610031610100610140565b61003c610140610140565b610047610180610140565b6100526101c0610140565b61005d610200610140565b610068610240610140565b610073610280610140565b61007e6102c0610140565b610089610300610140565b610094610340610140565b61009f610380610140565b6100aa6103c0610140565b6100b5610400610140565b6100c0610440610140565b6100cb610480610140565b6100d66104c0610140565b6100e1610500610140565b6100ec610540610140565b6100f7610580610140565b6101026105c0610140565b61010d610600610140565b610118610640610140565b6004361061013c576326121ff05f3560e01c14610133575f80fd5b60015f5260205ff35b5f80fd5b600a805b61014c575050565b8080600192840152038061014456')]).to.deep.equal(['26121ff0']);
      expect([...pv.dispatchedSelectors('0x6100085f610d02565b6100126020610d02565b61001c6040610d02565b6100266060610d02565b6100306080610d02565b61003a60a0610d02565b61004460c0610d02565b61004e60e0610d02565b610059610100610d02565b610064610120610d02565b61006f610140610d02565b61007a610160610d02565b610085610180610d02565b6100906101a0610d02565b61009b6101c0610d02565b6100a66101e0610d02565b6100b1610200610d02565b6100bc610220610d02565b6100c7610240610d02565b6100d2610260610d02565b6100dd610280610d02565b6100e86102a0610d02565b6100f36102c0610d02565b6100fe6102e0610d02565b610109610300610d02565b610114610320610d02565b61011f610340610d02565b61012a610360610d02565b610135610380610d02565b6101406103a0610d02565b61014b6103c0610d02565b6101566103e0610d02565b610161610400610d02565b61016c610420610d02565b610177610440610d02565b610182610460610d02565b61018d610480610d02565b6101986104a0610d02565b6101a36104c0610d02565b6101ae6104e0610d02565b6101b9610500610d02565b6101c4610520610d02565b6101cf610540610d02565b6101da610560610d02565b6101e5610580610d02565b6101f06105a0610d02565b6101fb6105c0610d02565b6102066105e0610d02565b610211610600610d02565b61021c610620610d02565b610227610640610d02565b610232610660610d02565b61023d610680610d02565b6102486106a0610d02565b6102536106c0610d02565b61025e6106e0610d02565b610269610700610d02565b610274610720610d02565b61027f610740610d02565b61028a610760610d02565b610295610780610d02565b6102a06107a0610d02565b6102ab6107c0610d02565b6102b66107e0610d02565b6102c1610800610d02565b6102cc610820610d02565b6102d7610840610d02565b6102e2610860610d02565b6102ed610880610d02565b6102f86108a0610d02565b6103036108c0610d02565b61030e6108e0610d02565b610319610900610d02565b610324610920610d02565b61032f610940610d02565b61033a610960610d02565b610345610980610d02565b6103506109a0610d02565b61035b6109c0610d02565b6103666109e0610d02565b610371610a00610d02565b61037c610a20610d02565b610387610a40610d02565b610392610a60610d02565b61039d610a80610d02565b6103a8610aa0610d02565b6103b3610ac0610d02565b6103be610ae0610d02565b6103c9610b00610d02565b6103d4610b20610d02565b6103df610b40610d02565b6103ea610b60610d02565b6103f5610b80610d02565b610400610ba0610d02565b61040b610bc0610d02565b610416610be0610d02565b610421610c00610d02565b61042c610c20610d02565b610437610c40610d02565b610442610c60610d02565b61044d610c80610d02565b610458610ca0610d02565b610463610cc0610d02565b61046e610ce0610d02565b610479610d00610d02565b610484610d20610d02565b61048f610d40610d02565b61049a610d60610d02565b6104a5610d80610d02565b6104b0610da0610d02565b6104bb610dc0610d02565b6104c6610de0610d02565b6104d1610e00610d02565b6104dc610e20610d02565b6104e7610e40610d02565b6104f2610e60610d02565b6104fd610e80610d02565b610508610ea0610d02565b610513610ec0610d02565b61051e610ee0610d02565b610529610f00610d02565b610534610f20610d02565b61053f610f40610d02565b61054a610f60610d02565b610555610f80610d02565b610560610fa0610d02565b61056b610fc0610d02565b610576610fe0610d02565b610581611000610d02565b61058c611020610d02565b610597611040610d02565b6105a2611060610d02565b6105ad611080610d02565b6105b86110a0610d02565b6105c36110c0610d02565b6105ce6110e0610d02565b6105d9611100610d02565b6105e4611120610d02565b6105ef611140610d02565b6105fa611160610d02565b610605611180610d02565b6106106111a0610d02565b61061b6111c0610d02565b6106266111e0610d02565b610631611200610d02565b61063c611220610d02565b610647611240610d02565b610652611260610d02565b61065d611280610d02565b6106686112a0610d02565b6106736112c0610d02565b61067e6112e0610d02565b610689611300610d02565b610694611320610d02565b61069f611340610d02565b6106aa611360610d02565b6106b5611380610d02565b6106c06113a0610d02565b6106cb6113c0610d02565b6106d66113e0610d02565b6106e1611400610d02565b6106ec611420610d02565b6106f7611440610d02565b610702611460610d02565b61070d611480610d02565b6107186114a0610d02565b6107236114c0610d02565b61072e6114e0610d02565b610739611500610d02565b610744611520610d02565b61074f611540610d02565b61075a611560610d02565b610765611580610d02565b6107706115a0610d02565b61077b6115c0610d02565b6107866115e0610d02565b610791611600610d02565b61079c611620610d02565b6107a7611640610d02565b6107b2611660610d02565b6107bd611680610d02565b6107c86116a0610d02565b6107d36116c0610d02565b6107de6116e0610d02565b6107e9611700610d02565b6107f4611720610d02565b6107ff611740610d02565b61080a611760610d02565b610815611780610d02565b6108206117a0610d02565b61082b6117c0610d02565b6108366117e0610d02565b610841611800610d02565b61084c611820610d02565b610857611840610d02565b610862611860610d02565b61086d611880610d02565b6108786118a0610d02565b6108836118c0610d02565b61088e6118e0610d02565b610899611900610d02565b6108a4611920610d02565b6108af611940610d02565b6108ba611960610d02565b6108c5611980610d02565b6108d06119a0610d02565b6108db6119c0610d02565b6108e66119e0610d02565b6108f1611a00610d02565b6108fc611a20610d02565b610907611a40610d02565b610912611a60610d02565b61091d611a80610d02565b610928611aa0610d02565b610933611ac0610d02565b61093e611ae0610d02565b610949611b00610d02565b610954611b20610d02565b61095f611b40610d02565b61096a611b60610d02565b610975611b80610d02565b610980611ba0610d02565b61098b611bc0610d02565b610996611be0610d02565b6109a1611c00610d02565b6109ac611c20610d02565b6109b7611c40610d02565b6109c2611c60610d02565b6109cd611c80610d02565b6109d8611ca0610d02565b6109e3611cc0610d02565b6109ee611ce0610d02565b6109f9611d00610d02565b610a04611d20610d02565b610a0f611d40610d02565b610a1a611d60610d02565b610a25611d80610d02565b610a30611da0610d02565b610a3b611dc0610d02565b610a46611de0610d02565b610a51611e00610d02565b610a5c611e20610d02565b610a67611e40610d02565b610a72611e60610d02565b610a7d611e80610d02565b610a88611ea0610d02565b610a93611ec0610d02565b610a9e611ee0610d02565b610aa9611f00610d02565b610ab4611f20610d02565b610abf611f40610d02565b610aca611f60610d02565b610ad5611f80610d02565b610ae0611fa0610d02565b610aeb611fc0610d02565b610af6611fe0610d02565b610b01612000610d02565b610b0c612020610d02565b610b17612040610d02565b610b22612060610d02565b610b2d612080610d02565b610b386120a0610d02565b610b436120c0610d02565b610b4e6120e0610d02565b610b59612100610d02565b610b64612120610d02565b610b6f612140610d02565b610b7a612160610d02565b610b85612180610d02565b610b906121a0610d02565b610b9b6121c0610d02565b610ba66121e0610d02565b610bb1612200610d02565b610bbc612220610d02565b610bc7612240610d02565b610bd2612260610d02565b610bdd612280610d02565b610be86122a0610d02565b610bf36122c0610d02565b610bfe6122e0610d02565b610c09612300610d02565b610c14612320610d02565b610c1f612340610d02565b610c2a612360610d02565b610c35612380610d02565b610c406123a0610d02565b610c4b6123c0610d02565b610c566123e0610d02565b610c61612400610d02565b610c6c612420610d02565b610c77612440610d02565b610c82612460610d02565b610c8d612480610d02565b610c986124a0610d02565b610ca36124c0610d02565b610cae6124e0610d02565b610cb9612500610d02565b610cc4612520610d02565b610ccf612540610d02565b610cda612560610d02565b60043610610cfe576326121ff05f3560e01c14610cf5575f80fd5b60015f5260205ff35b5f80fd5b6001905256')]).to.deep.equal(['26121ff0']);
      expect([...pv.dispatchedSelectors('0x6100085f610165565b506100136040610165565b5061001e6080610165565b5061002960c0610165565b50610035610100610165565b50610041610140610165565b5061004d610180610165565b506100596101c0610165565b50610065610200610165565b50610071610240610165565b5061007d610280610165565b506100896102c0610165565b50610095610300610165565b506100a1610340610165565b506100ad610380610165565b506100b96103c0610165565b506100c5610400610165565b506100d1610440610165565b506100dd610480610165565b506100e96104c0610165565b506100f5610500610165565b50610101610540610165565b5061010d610580610165565b506101196105c0610165565b50610125610600610165565b50610131610640610165565b60043610610161575f3560e01c90610154575b6326121ff014610152575f80fd5b005b63deadbeef810361014457005b5f80fd5b90600a91825b6101725750565b91808060019285015203918261016b56')]).to.deep.equal(['26121ff0']);
      expect([...pv.dispatchedSelectors('0x63aaaaaaaa34611980575b6004356004361061197c575f3560e01c906310000000821461197a5780611974576310001eef8214611972578061196c576310003dde821461196a5780611964576310005ccd8214611962578061195c576310007bbc821461195a5780611954576310009aab8214611952578061194c57631000b99a821461194a578061194457631000d8898214611942578061193c57631000f778821461193a57806119345763100116678214611932578061192c576310013556821461192a57806119245763100154458214611922578061191c576310017334821461191a57806119145763100192238214611912578061190c57631001b112821461190a578061190457631001d001821461190257806118fc57631001eef082146118fa57806118f4576310020ddf82146118f257806118ec576310022cce82146118ea57806118e4576310024bbd82146118e257806118dc576310026aac82146118da57806118d457631002899b82146118d257806118cc57631002a88a82146118ca57806118c457631002c77982146118c257806118bc57631002e66882146118ba57806118b457631003055782146118b257806118ac57631003244682146118aa57806118a457631003433582146118a2578061189c576310036224821461189a57806118945763100381138214611892578061188c57631003a002821461188a578061188457631003bef18214611882578061187c57631003dde0821461187a578061187457631003fccf8214611872578061186c576310041bbe821461186a5780611864576310043aad8214611862578061185c57631004599c821461185a578061185457631004788b8214611852578061184c57631004977a821461184a578061184457631004b6698214611842578061183c57631004d558821461183a578061183457631004f4478214611832578061182c576310051336821461182a57806118245763100532258214611822578061181c576310055114821461181a57806118145763100570038214611812578061180c576310058ef2821461180a578061180457631005ade1821461180257806117fc57631005ccd082146117fa57806117f457631005ebbf82146117f257806117ec576310060aae82146117ea57806117e457631006299d82146117e257806117dc57631006488c82146117da57806117d457631006677b82146117d257806117cc57631006866a82146117ca57806117c457631006a55982146117c257806117bc57631006c44882146117ba57806117b457631006e33782146117b257806117ac57631007022682146117aa57806117a457631007211582146117a2578061179c576310074004821461179a5780611794576310075ef38214611792578061178c576310077de2821461178a5780611784576310079cd18214611782578061177c57631007bbc0821461177a578061177457631007daaf8214611772578061176c57631007f99e821461176a578061176457631008188d8214611762578061175c57631008377c821461175a578061175457631008566b8214611752578061174c57631008755a821461174a57806117445763100894498214611742578061173c57631008b338821461173a578061173457631008d2278214611732578061172c57631008f116821461172a57806117245763100910058214611722578061171c576310092ef4821461171a5780611714576310094de38214611712578061170c576310096cd2821461170a5780611704576310098bc1821461170257806116fc57631009aab082146116fa57806116f457631009c99f82146116f257806116ec57631009e88e82146116ea57806116e45763100a077d82146116e257806116dc5763100a266c82146116da57806116d45763100a455b82146116d257806116cc5763100a644a82146116ca57806116c45763100a833982146116c257806116bc5763100aa22882146116ba57806116b45763100ac11782146116b257806116ac5763100ae00682146116aa57806116a45763100afef582146116a2578061169c5763100b1de4821461169a57806116945763100b3cd38214611692578061168c5763100b5bc2821461168a57806116845763100b7ab18214611682578061167c5763100b99a0821461167a57806116745763100bb88f8214611672578061166c5763100bd77e821461166a57806116645763100bf66d8214611662578061165c5763100c155c821461165a57806116545763100c344b8214611652578061164c5763100c533a821461164a57806116445763100c72298214611642578061163c5763100c9118821461163a57806116345763100cb0078214611632578061162c5763100ccef6821461162a57806116245763100cede58214611622578061161c5763100d0cd4821461161a57806116145763100d2bc38214611612578061160c5763100d4ab2821461160a57806116045763100d69a1821461160257806115fc5763100d889082146115fa57806115f45763100da77f82146115f257806115ec5763100dc66e82146115ea57806115e45763100de55d82146115e257806115dc5763100e044c82146115da57806115d45763100e233b82146115d257806115cc5763100e422a82146115ca57806115c45763100e611982146115c257806115bc5763100e800882146115ba57806115b45763100e9ef782146115b257806115ac5763100ebde682146115aa57806115a45763100edcd582146115a2578061159c5763100efbc4821461159a57806115945763100f1ab38214611592578061158c5763100f39a2821461158a57806115845763100f58918214611582578061157c5763100f7780821461157a57806115745763100f966f8214611572578061156c5763100fb55e821461156a57806115645763100fd44d8214611562578061155c5763100ff33c821461155a578061155457631010122b8214611552578061154c57631010311a821461154a57806115445763101050098214611542578061153c576310106ef8821461153a5780611534576310108de78214611532578061152c57631010acd6821461152a578061152457631010cbc58214611522578061151c57631010eab4821461151a57806115145763101109a38214611512578061150c576310112892821461150a5780611504576310114781821461150257806114fc57631011667082146114fa57806114f457631011855f82146114f257806114ec57631011a44e82146114ea57806114e457631011c33d82146114e257806114dc57631011e22c82146114da57806114d457631012011b82146114d257806114cc57631012200a82146114ca57806114c4576310123ef982146114c257806114bc576310125de882146114ba57806114b4576310127cd782146114b257806114ac576310129bc682146114aa57806114a457631012bab582146114a2578061149c57631012d9a4821461149a578061149457631012f8938214611492578061148c576310131782821461148a57806114845763101336718214611482578061147c576310135560821461147a578061147457631013744f8214611472578061146c57631013933e821461146a578061146457631013b22d8214611462578061145c57631013d11c821461145a578061145457631013f00b8214611452578061144c576310140efa821461144a5780611444576310142de98214611442578061143c576310144cd8821461143a5780611434576310146bc78214611432578061142c576310148ab6821461142a578061142457631014a9a58214611422578061141c57631014c894821461141a578061141457631014e7838214611412578061140c576310150672821461140a5780611404576310152561821461140257806113fc57631015445082146113fa57806113f457631015633f82146113f257806113ec57631015822e82146113ea57806113e457631015a11d82146113e257806113dc57631015c00c82146113da57806113d457631015defb82146113d257806113cc57631015fdea82146113ca57806113c4576310161cd982146113c257806113bc576310163bc882146113ba57806113b4576310165ab782146113b257806113ac5763101679a682146113aa57806113a457631016989582146113a2578061139c57631016b784821461139a578061139457631016d6738214611392578061138c57631016f562821461138a57806113845763101714518214611382578061137c576310173340821461137a578061137457631017522f8214611372578061136c57631017711e821461136a578061136457631017900d8214611362578061135c57631017aefc821461135a578061135457631017cdeb8214611352578061134c57631017ecda821461134a5780611344576310180bc98214611342578061133c576310182ab8821461133a57806113345763101849a78214611332578061132c576310186896821461132a57806113245763101887858214611322578061131c57631018a674821461131a578061131457631018c5638214611312578061130c57631018e452821461130a5780611304576310190341821461130257806112fc57631019223082146112fa57806112f457631019411f82146112f257806112ec57631019600e82146112ea57806112e4576310197efd82146112e257806112dc576310199dec82146112da57806112d457631019bcdb82146112d257806112cc57631019dbca82146112ca57806112c457631019fab982146112c257806112bc5763101a19a882146112ba57806112b45763101a389782146112b257806112ac5763101a578682146112aa57806112a45763101a767582146112a2578061129c5763101a9564821461129a57806112945763101ab4538214611292578061128c5763101ad342821461128a57806112845763101af2318214611282578061127c5763101b1120821461127a57806112745763101b300f8214611272578061126c5763101b4efe821461126a57806112645763101b6ded8214611262578061125c5763101b8cdc821461125a57806112545763101babcb8214611252578061124c5763101bcaba821461124a57806112445763101be9a98214611242578061123c5763101c0898821461123a57806112345763101c27878214611232578061122c5763101c4676821461122a57806112245763101c65658214611222578061121c5763101c8454821461121a57806112145763101ca3438214611212578061120c5763101cc232821461120a57806112045763101ce121821461120257806111fc5763101d001082146111fa57806111f45763101d1eff82146111f257806111ec5763101d3dee82146111ea57806111e45763101d5cdd82146111e257806111dc5763101d7bcc82146111da57806111d45763101d9abb82146111d257806111cc5763101db9aa82146111ca57806111c45763101dd89982146111c257806111bc5763101df78882146111ba57806111b45763101e167782146111b257806111ac5763101e356682146111aa57806111a45763101e545582146111a2578061119c5763101e7344821461119a57806111945763101e92338214611192578061118c5763101eb122821461118a57806111845763101ed0118214611182578061117c5763101eef00821461117a57806111745763101f0def8214611172578061116c5763101f2cde821461116a57806111645763101f4bcd8214611162578061115c5763101f6abc821461115a57806111545763101f89ab8214611152578061114c5763101fa89a821461114a57806111445763101fc7898214611142578061113c5763101fe678821461113a57806111345763102005678214611132578061112c576310202456821461112a57806111245763102043458214611122578061111c576310206234821461111a578061111457631020812382146111125761110d575b14611104575f80fd5b60015f5260205ff35b6110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b506110fb565b005b5f80fd5b5063bbbbbbbb61000a56')]).to.have.lengthOf(272).and.include.members(['aaaaaaaa', 'bbbbbbbb']);
      // Crowding also blanks calldata reads and length tests: 16 flags, each `calldatasize()` or `1`, then
      // `if iszero(add(x, 1)) { revert(0, 0) }` for each, fit 200,000 steps (Opus R21-3).
      expect([...pv.dispatchedSelectors('0x36600435610212575b3660243561020a575b36604435610202575b366064356101fa575b366084356101f2575b3660a4356101ea575b3660c4356101e2575b3660e4356101da575b3690610104356101d0575b3692610124356101c6575b3694610144356101bc575b3696610164356101b2575b3698610184356101a8575b369a6101a43561019e575b369c6101c435610194575b369e6101e435610187575b60010115610183576001011561017f576001011561017b57600101156101775760010115610173576001011561016f576001011561016b57600101156101675760010115610163576001011561015f576001011561015b57600101156101575760010115610153576001011561014f576001011561014b57600101156101475760043610610143576326121ff05f3560e01c1461013a575f80fd5b60015f5260205ff35b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b9e506001809f905061009f565b9c5060019c610094565b9a5060019a610089565b985060019861007e565b9650600196610073565b9450600194610068565b925060019261005d565b9050600190610052565b506001610047565b50600161003e565b506001610035565b50600161002c565b506001610023565b50600161001a565b506001610011565b50600161000856', 200000)]).to.deep.equal(['26121ff0']);
      // Codex WH-AI R22, solc 0.8.28 legacy, optimizer off, payable fallbacks. F1: the union never takes
      // precision away: a 132-case `switch calldataload(4)` where `x`, `y` are 17 (a JUMPDEST) or `sub(18, 1)`
      // and the shift `z` is 224 in cases 0 and 1 and 130 other values elsewhere, then `shr(z, ...)`.
      expect([...pv.dispatchedSelectors('0x60806040526004361015610011575f5ffd5b5f5f5f6004355f811461043a576001811461044e57600281146104625760038114610477576004811461048c57600581146104a157600681146104b657600781146104cb57600881146104e057600981146104f557600a811461050a57600b811461051f57600c811461053457600d811461054957600e811461055e57600f81146105735760108114610588576011811461059d57601281146105b257601381146105c757601481146105dc57601581146105f15760168114610606576017811461061b5760188114610630576019811461064557601a811461065a57601b811461066f57601c811461068457601d811461069957601e81146106ae57601f81146106c357602081146106d857602181146106ed57602281146107025760238114610717576024811461072c57602581146107415760268114610756576027811461076b5760288114610780576029811461079557602a81146107aa57602b81146107bf57602c81146107d457602d81146107e957602e81146107fe57602f81146108135760308114610828576031811461083d57603281146108525760338114610867576034811461087c576035811461089157603681146108a657603781146108bb57603881146108d057603981146108e557603a81146108fa57603b811461090f57603c811461092457603d811461093957603e811461094e57603f81146109635760408114610978576041811461098d57604281146109a257604381146109b757604481146109c957604581146109db57604681146109ed57604781146109ff5760488114610a115760498114610a2357604a8114610a3557604b8114610a4757604c8114610a5957604d8114610a6b57604e8114610a7d57604f8114610a8f5760508114610aa15760518114610ab35760528114610ac55760538114610ad75760548114610ae95760558114610afb5760568114610b0d5760578114610b1f5760588114610b315760598114610b4357605a8114610b5557605b8114610b6757605c8114610b7957605d8114610b8b57605e8114610b9d57605f8114610baf5760608114610bc15760618114610bd35760628114610be55760638114610bf75760648114610c095760658114610c1b5760668114610c2d5760678114610c3f5760688114610c515760698114610c6357606a8114610c7557606b8114610c8757606c8114610c9957606d8114610cab57606e8114610cbd57606f8114610ccf5760708114610ce15760718114610cf35760728114610d055760738114610d175760748114610d295760758114610d3b5760768114610d4d5760778114610d5f5760788114610d715760798114610d8357607a8114610d9557607b8114610da757607c8114610db957607d8114610dcb57607e8114610ddd57607f8114610def5760808114610e015760818114610e135760828114610e255760838114610e37575f5ffd5b600160120393506011925060e09150610e45565b601193506001601203925060e09150610e45565b6011935060016012039250619c809150610e45565b6011935060016012039250619c7f9150610e45565b6011935060016012039250619c7e9150610e45565b6011935060016012039250619c7d9150610e45565b6011935060016012039250619c7c9150610e45565b6011935060016012039250619c7b9150610e45565b6011935060016012039250619c7a9150610e45565b6011935060016012039250619c799150610e45565b6011935060016012039250619c789150610e45565b6011935060016012039250619c779150610e45565b6011935060016012039250619c769150610e45565b6011935060016012039250619c759150610e45565b6011935060016012039250619c749150610e45565b6011935060016012039250619c739150610e45565b6011935060016012039250619c729150610e45565b6011935060016012039250619c719150610e45565b6011935060016012039250619c709150610e45565b6011935060016012039250619c6f9150610e45565b6011935060016012039250619c6e9150610e45565b6011935060016012039250619c6d9150610e45565b6011935060016012039250619c6c9150610e45565b6011935060016012039250619c6b9150610e45565b6011935060016012039250619c6a9150610e45565b6011935060016012039250619c699150610e45565b6011935060016012039250619c689150610e45565b6011935060016012039250619c679150610e45565b6011935060016012039250619c669150610e45565b6011935060016012039250619c659150610e45565b6011935060016012039250619c649150610e45565b6011935060016012039250619c639150610e45565b6011935060016012039250619c629150610e45565b6011935060016012039250619c619150610e45565b6011935060016012039250619c609150610e45565b6011935060016012039250619c5f9150610e45565b6011935060016012039250619c5e9150610e45565b6011935060016012039250619c5d9150610e45565b6011935060016012039250619c5c9150610e45565b6011935060016012039250619c5b9150610e45565b6011935060016012039250619c5a9150610e45565b6011935060016012039250619c599150610e45565b6011935060016012039250619c589150610e45565b6011935060016012039250619c579150610e45565b6011935060016012039250619c569150610e45565b6011935060016012039250619c559150610e45565b6011935060016012039250619c549150610e45565b6011935060016012039250619c539150610e45565b6011935060016012039250619c529150610e45565b6011935060016012039250619c519150610e45565b6011935060016012039250619c509150610e45565b6011935060016012039250619c4f9150610e45565b6011935060016012039250619c4e9150610e45565b6011935060016012039250619c4d9150610e45565b6011935060016012039250619c4c9150610e45565b6011935060016012039250619c4b9150610e45565b6011935060016012039250619c4a9150610e45565b6011935060016012039250619c499150610e45565b6011935060016012039250619c489150610e45565b6011935060016012039250619c479150610e45565b6011935060016012039250619c469150610e45565b6011935060016012039250619c459150610e45565b6011935060016012039250619c449150610e45565b6011935060016012039250619c439150610e45565b6011935060016012039250619c429150610e45565b6011935060016012039250619c419150610e45565b6011935060016012039250619c409150610e45565b60119350601192506175709150610e45565b601193506011925061756f9150610e45565b601193506011925061756e9150610e45565b601193506011925061756d9150610e45565b601193506011925061756c9150610e45565b601193506011925061756b9150610e45565b601193506011925061756a9150610e45565b60119350601192506175699150610e45565b60119350601192506175689150610e45565b60119350601192506175679150610e45565b60119350601192506175669150610e45565b60119350601192506175659150610e45565b60119350601192506175649150610e45565b60119350601192506175639150610e45565b60119350601192506175629150610e45565b60119350601192506175619150610e45565b60119350601192506175609150610e45565b601193506011925061755f9150610e45565b601193506011925061755e9150610e45565b601193506011925061755d9150610e45565b601193506011925061755c9150610e45565b601193506011925061755b9150610e45565b601193506011925061755a9150610e45565b60119350601192506175599150610e45565b60119350601192506175589150610e45565b60119350601192506175579150610e45565b60119350601192506175569150610e45565b60119350601192506175559150610e45565b60119350601192506175549150610e45565b60119350601192506175539150610e45565b60119350601192506175529150610e45565b60119350601192506175519150610e45565b60119350601192506175509150610e45565b601193506011925061754f9150610e45565b601193506011925061754e9150610e45565b601193506011925061754d9150610e45565b601193506011925061754c9150610e45565b601193506011925061754b9150610e45565b601193506011925061754a9150610e45565b60119350601192506175499150610e45565b60119350601192506175489150610e45565b60119350601192506175479150610e45565b60119350601192506175469150610e45565b60119350601192506175459150610e45565b60119350601192506175449150610e45565b60119350601192506175439150610e45565b60119350601192506175429150610e45565b60119350601192506175419150610e45565b60119350601192506175409150610e45565b601193506011925061753f9150610e45565b601193506011925061753e9150610e45565b601193506011925061753d9150610e45565b601193506011925061753c9150610e45565b601193506011925061753b9150610e45565b601193506011925061753a9150610e45565b60119350601192506175399150610e45565b60119350601192506175389150610e45565b60119350601192506175379150610e45565b60119350601192506175369150610e45565b60119350601192506175359150610e45565b60119350601192506175349150610e45565b60119350601192506175339150610e45565b60119350601192506175329150610e45565b60119350601192506175319150610e45565b601193506011925061753091505b50825f52816020526326121ff05f35821c03610e6457602a5f5260205ff35b5f5ffdfea2646970667358221220ba3d5414a4ea056a886cde42526812c3e53a7e93664807023a992cbb9692061b64736f6c634300081c0033')]).to.deep.equal(['26121ff0']);
      // F2: crowding keeps a call's return address: an internal `check(offset)` called from 258 sites
      // before the dispatcher, with a budget small enough to crowd.
      expect([...pv.dispatchedSelectors('0x60806040526004361015610011575f5ffd5b61001b6004610b3b565b6100256024610b3b565b61002f6044610b3b565b6100396064610b3b565b6100436084610b3b565b61004d60a4610b3b565b61005760c4610b3b565b61006160e4610b3b565b61006c610104610b3b565b610077610124610b3b565b610082610144610b3b565b61008d610164610b3b565b610098610184610b3b565b6100a36101a4610b3b565b6100ae6101c4610b3b565b6100b96101e4610b3b565b6100c4610204610b3b565b6100cf610224610b3b565b6100da610244610b3b565b6100e5610264610b3b565b6100f0610284610b3b565b6100fb6102a4610b3b565b6101066102c4610b3b565b6101116102e4610b3b565b61011c610304610b3b565b610127610324610b3b565b610132610344610b3b565b61013d610364610b3b565b610148610384610b3b565b6101536103a4610b3b565b61015e6103c4610b3b565b6101696103e4610b3b565b610174610404610b3b565b61017f610424610b3b565b61018a610444610b3b565b610195610464610b3b565b6101a0610484610b3b565b6101ab6104a4610b3b565b6101b66104c4610b3b565b6101c16104e4610b3b565b6101cc610504610b3b565b6101d7610524610b3b565b6101e2610544610b3b565b6101ed610564610b3b565b6101f8610584610b3b565b6102036105a4610b3b565b61020e6105c4610b3b565b6102196105e4610b3b565b610224610604610b3b565b61022f610624610b3b565b61023a610644610b3b565b610245610664610b3b565b610250610684610b3b565b61025b6106a4610b3b565b6102666106c4610b3b565b6102716106e4610b3b565b61027c610704610b3b565b610287610724610b3b565b610292610744610b3b565b61029d610764610b3b565b6102a8610784610b3b565b6102b36107a4610b3b565b6102be6107c4610b3b565b6102c96107e4610b3b565b6102d4610804610b3b565b6102df610824610b3b565b6102ea610844610b3b565b6102f5610864610b3b565b610300610884610b3b565b61030b6108a4610b3b565b6103166108c4610b3b565b6103216108e4610b3b565b61032c610904610b3b565b610337610924610b3b565b610342610944610b3b565b61034d610964610b3b565b610358610984610b3b565b6103636109a4610b3b565b61036e6109c4610b3b565b6103796109e4610b3b565b610384610a04610b3b565b61038f610a24610b3b565b61039a610a44610b3b565b6103a5610a64610b3b565b6103b0610a84610b3b565b6103bb610aa4610b3b565b6103c6610ac4610b3b565b6103d1610ae4610b3b565b6103dc610b04610b3b565b6103e7610b24610b3b565b6103f2610b44610b3b565b6103fd610b64610b3b565b610408610b84610b3b565b610413610ba4610b3b565b61041e610bc4610b3b565b610429610be4610b3b565b610434610c04610b3b565b61043f610c24610b3b565b61044a610c44610b3b565b610455610c64610b3b565b610460610c84610b3b565b61046b610ca4610b3b565b610476610cc4610b3b565b610481610ce4610b3b565b61048c610d04610b3b565b610497610d24610b3b565b6104a2610d44610b3b565b6104ad610d64610b3b565b6104b8610d84610b3b565b6104c3610da4610b3b565b6104ce610dc4610b3b565b6104d9610de4610b3b565b6104e4610e04610b3b565b6104ef610e24610b3b565b6104fa610e44610b3b565b610505610e64610b3b565b610510610e84610b3b565b61051b610ea4610b3b565b610526610ec4610b3b565b610531610ee4610b3b565b61053c610f04610b3b565b610547610f24610b3b565b610552610f44610b3b565b61055d610f64610b3b565b610568610f84610b3b565b610573610fa4610b3b565b61057e610fc4610b3b565b610589610fe4610b3b565b610594611004610b3b565b61059f611024610b3b565b6105aa611044610b3b565b6105b5611064610b3b565b6105c0611084610b3b565b6105cb6110a4610b3b565b6105d66110c4610b3b565b6105e16110e4610b3b565b6105ec611104610b3b565b6105f7611124610b3b565b610602611144610b3b565b61060d611164610b3b565b610618611184610b3b565b6106236111a4610b3b565b61062e6111c4610b3b565b6106396111e4610b3b565b610644611204610b3b565b61064f611224610b3b565b61065a611244610b3b565b610665611264610b3b565b610670611284610b3b565b61067b6112a4610b3b565b6106866112c4610b3b565b6106916112e4610b3b565b61069c611304610b3b565b6106a7611324610b3b565b6106b2611344610b3b565b6106bd611364610b3b565b6106c8611384610b3b565b6106d36113a4610b3b565b6106de6113c4610b3b565b6106e96113e4610b3b565b6106f4611404610b3b565b6106ff611424610b3b565b61070a611444610b3b565b610715611464610b3b565b610720611484610b3b565b61072b6114a4610b3b565b6107366114c4610b3b565b6107416114e4610b3b565b61074c611504610b3b565b610757611524610b3b565b610762611544610b3b565b61076d611564610b3b565b610778611584610b3b565b6107836115a4610b3b565b61078e6115c4610b3b565b6107996115e4610b3b565b6107a4611604610b3b565b6107af611624610b3b565b6107ba611644610b3b565b6107c5611664610b3b565b6107d0611684610b3b565b6107db6116a4610b3b565b6107e66116c4610b3b565b6107f16116e4610b3b565b6107fc611704610b3b565b610807611724610b3b565b610812611744610b3b565b61081d611764610b3b565b610828611784610b3b565b6108336117a4610b3b565b61083e6117c4610b3b565b6108496117e4610b3b565b610854611804610b3b565b61085f611824610b3b565b61086a611844610b3b565b610875611864610b3b565b610880611884610b3b565b61088b6118a4610b3b565b6108966118c4610b3b565b6108a16118e4610b3b565b6108ac611904610b3b565b6108b7611924610b3b565b6108c2611944610b3b565b6108cd611964610b3b565b6108d8611984610b3b565b6108e36119a4610b3b565b6108ee6119c4610b3b565b6108f96119e4610b3b565b610904611a04610b3b565b61090f611a24610b3b565b61091a611a44610b3b565b610925611a64610b3b565b610930611a84610b3b565b61093b611aa4610b3b565b610946611ac4610b3b565b610951611ae4610b3b565b61095c611b04610b3b565b610967611b24610b3b565b610972611b44610b3b565b61097d611b64610b3b565b610988611b84610b3b565b610993611ba4610b3b565b61099e611bc4610b3b565b6109a9611be4610b3b565b6109b4611c04610b3b565b6109bf611c24610b3b565b6109ca611c44610b3b565b6109d5611c64610b3b565b6109e0611c84610b3b565b6109eb611ca4610b3b565b6109f6611cc4610b3b565b610a01611ce4610b3b565b610a0c611d04610b3b565b610a17611d24610b3b565b610a22611d44610b3b565b610a2d611d64610b3b565b610a38611d84610b3b565b610a43611da4610b3b565b610a4e611dc4610b3b565b610a59611de4610b3b565b610a64611e04610b3b565b610a6f611e24610b3b565b610a7a611e44610b3b565b610a85611e64610b3b565b610a90611e84610b3b565b610a9b611ea4610b3b565b610aa6611ec4610b3b565b610ab1611ee4610b3b565b610abc611f04610b3b565b610ac7611f24610b3b565b610ad2611f44610b3b565b610add611f64610b3b565b610ae8611f84610b3b565b610af3611fa4610b3b565b610afe611fc4610b3b565b610b09611fe4610b3b565b610b14612004610b3b565b610b1f612024610b3b565b6326121ff05f3560e01c03610b3757602a5f5260205ff35b5f5ffd5b61ffff81351115610b4a575f5ffd5b5056fea264697066735822122040b10aef2994cb245a93c321bf84c454b6bab1f9b5b46db0cbd3e6c2f1e7656464736f6c634300081c0033', 10000)]).to.deep.equal(['26121ff0']);
      // F3: 15 flags, each `0` or (behind `if calldataload(...)`) `calldatasize()`, `calldataload(0)` or
      // `lt(calldatasize(), 4)`, then stored, fit 100,000 steps.
      expect([...pv.dispatchedSelectors('0x60806040526004361015610011575f5ffd5b5f6004351561001e573690505b5f6024351561002b573690505b5f60443515610038573690505b5f60643515610045573690505b5f60843515610052573690505b5f60a4351561005f573690505b5f60c4351561006c573690505b5f60e43515610079573690505b5f6101043515610087573690505b5f6101243515610095573690505b5f61014435156100a3573690505b5f61016435156100b1573690505b5f61018435156100bf573690505b5f6101a435156100cd573690505b5f6101c435156100db573690505b8e5f528d6020528c6040528b6060528a6080528960a0528860c0528760e05286610100528561012052846101405283610160528261018052816101a052806101c0525050505050505050505050505050506326121ff05f3560e01c0361014457602a5f5260205ff35b5f5ffdfea2646970667358221220a381515d5418b3cf7401e18bd6bcd26a848759be6196405687bc44483b7bab3064736f6c634300081c0033', 100000)]).to.deep.equal(['26121ff0']);
      expect([...pv.dispatchedSelectors('0x60806040526004361015610011575f5ffd5b5f6004351561001f575f3590505b5f6024351561002d575f3590505b5f6044351561003b575f3590505b5f60643515610049575f3590505b5f60843515610057575f3590505b5f60a43515610065575f3590505b5f60c43515610073575f3590505b5f60e43515610081575f3590505b5f6101043515610090575f3590505b5f610124351561009f575f3590505b5f61014435156100ae575f3590505b5f61016435156100bd575f3590505b5f61018435156100cc575f3590505b5f6101a435156100db575f3590505b5f6101c435156100ea575f3590505b8e5f528d6020528c6040528b6060528a6080528960a0528860c0528760e05286610100528561012052846101405283610160528261018052816101a052806101c0525050505050505050505050505050506326121ff05f3560e01c0361015357602a5f5260205ff35b5f5ffdfea2646970667358221220ea9c5b2b5bc1e49fa409049afcc98cc45096e67de1d98e19b454a6901b6bb3a164736f6c634300081c0033', 100000)]).to.deep.equal(['26121ff0']);
      expect([...pv.dispatchedSelectors('0x60806040526004361015610011575f5ffd5b5f60043515610021576004361090505b5f60243515610031576004361090505b5f60443515610041576004361090505b5f60643515610051576004361090505b5f60843515610061576004361090505b5f60a43515610071576004361090505b5f60c43515610081576004361090505b5f60e43515610091576004361090505b5f61010435156100a2576004361090505b5f61012435156100b3576004361090505b5f61014435156100c4576004361090505b5f61016435156100d5576004361090505b5f61018435156100e6576004361090505b5f6101a435156100f7576004361090505b5f6101c43515610108576004361090505b8e5f528d6020528c6040528b6060528a6080528960a0528860c0528760e05286610100528561012052846101405283610160528261018052816101a052806101c0525050505050505050505050505050506326121ff05f3560e01c0361017157602a5f5260205ff35b5f5ffdfea2646970667358221220d5f9c1cacbdd24db41118e6f1cd6ff2bbcd226ee187f690323195b4c5d7cc8dc64736f6c634300081c0033', 100000)]).to.deep.equal(['26121ff0']);
      // F4: crowding counts distinct stacks, not arrivals: `x` is 0x26121ff0, or 0xffffffff behind
      // `if lt(s, i)` for i = 1..257, so a JUMPDEST sees 258 ranges but two stacks.
      expect([...pv.dispatchedSelectors('0x60806040526004361015610011575f5ffd5b5f3560e01c6326121ff0600182101561002c5763ffffffff90505b600282101561003d5763ffffffff90505b600382101561004e5763ffffffff90505b600482101561005f5763ffffffff90505b60058210156100705763ffffffff90505b60068210156100815763ffffffff90505b60078210156100925763ffffffff90505b60088210156100a35763ffffffff90505b60098210156100b45763ffffffff90505b600a8210156100c55763ffffffff90505b600b8210156100d65763ffffffff90505b600c8210156100e75763ffffffff90505b600d8210156100f85763ffffffff90505b600e8210156101095763ffffffff90505b600f82101561011a5763ffffffff90505b601082101561012b5763ffffffff90505b601182101561013c5763ffffffff90505b601282101561014d5763ffffffff90505b601382101561015e5763ffffffff90505b601482101561016f5763ffffffff90505b60158210156101805763ffffffff90505b60168210156101915763ffffffff90505b60178210156101a25763ffffffff90505b60188210156101b35763ffffffff90505b60198210156101c45763ffffffff90505b601a8210156101d55763ffffffff90505b601b8210156101e65763ffffffff90505b601c8210156101f75763ffffffff90505b601d8210156102085763ffffffff90505b601e8210156102195763ffffffff90505b601f82101561022a5763ffffffff90505b602082101561023b5763ffffffff90505b602182101561024c5763ffffffff90505b602282101561025d5763ffffffff90505b602382101561026e5763ffffffff90505b602482101561027f5763ffffffff90505b60258210156102905763ffffffff90505b60268210156102a15763ffffffff90505b60278210156102b25763ffffffff90505b60288210156102c35763ffffffff90505b60298210156102d45763ffffffff90505b602a8210156102e55763ffffffff90505b602b8210156102f65763ffffffff90505b602c8210156103075763ffffffff90505b602d8210156103185763ffffffff90505b602e8210156103295763ffffffff90505b602f82101561033a5763ffffffff90505b603082101561034b5763ffffffff90505b603182101561035c5763ffffffff90505b603282101561036d5763ffffffff90505b603382101561037e5763ffffffff90505b603482101561038f5763ffffffff90505b60358210156103a05763ffffffff90505b60368210156103b15763ffffffff90505b60378210156103c25763ffffffff90505b60388210156103d35763ffffffff90505b60398210156103e45763ffffffff90505b603a8210156103f55763ffffffff90505b603b8210156104065763ffffffff90505b603c8210156104175763ffffffff90505b603d8210156104285763ffffffff90505b603e8210156104395763ffffffff90505b603f82101561044a5763ffffffff90505b604082101561045b5763ffffffff90505b604182101561046c5763ffffffff90505b604282101561047d5763ffffffff90505b604382101561048e5763ffffffff90505b604482101561049f5763ffffffff90505b60458210156104b05763ffffffff90505b60468210156104c15763ffffffff90505b60478210156104d25763ffffffff90505b60488210156104e35763ffffffff90505b60498210156104f45763ffffffff90505b604a8210156105055763ffffffff90505b604b8210156105165763ffffffff90505b604c8210156105275763ffffffff90505b604d8210156105385763ffffffff90505b604e8210156105495763ffffffff90505b604f82101561055a5763ffffffff90505b605082101561056b5763ffffffff90505b605182101561057c5763ffffffff90505b605282101561058d5763ffffffff90505b605382101561059e5763ffffffff90505b60548210156105af5763ffffffff90505b60558210156105c05763ffffffff90505b60568210156105d15763ffffffff90505b60578210156105e25763ffffffff90505b60588210156105f35763ffffffff90505b60598210156106045763ffffffff90505b605a8210156106155763ffffffff90505b605b8210156106265763ffffffff90505b605c8210156106375763ffffffff90505b605d8210156106485763ffffffff90505b605e8210156106595763ffffffff90505b605f82101561066a5763ffffffff90505b606082101561067b5763ffffffff90505b606182101561068c5763ffffffff90505b606282101561069d5763ffffffff90505b60638210156106ae5763ffffffff90505b60648210156106bf5763ffffffff90505b60658210156106d05763ffffffff90505b60668210156106e15763ffffffff90505b60678210156106f25763ffffffff90505b60688210156107035763ffffffff90505b60698210156107145763ffffffff90505b606a8210156107255763ffffffff90505b606b8210156107365763ffffffff90505b606c8210156107475763ffffffff90505b606d8210156107585763ffffffff90505b606e8210156107695763ffffffff90505b606f82101561077a5763ffffffff90505b607082101561078b5763ffffffff90505b607182101561079c5763ffffffff90505b60728210156107ad5763ffffffff90505b60738210156107be5763ffffffff90505b60748210156107cf5763ffffffff90505b60758210156107e05763ffffffff90505b60768210156107f15763ffffffff90505b60778210156108025763ffffffff90505b60788210156108135763ffffffff90505b60798210156108245763ffffffff90505b607a8210156108355763ffffffff90505b607b8210156108465763ffffffff90505b607c8210156108575763ffffffff90505b607d8210156108685763ffffffff90505b607e8210156108795763ffffffff90505b607f82101561088a5763ffffffff90505b608082101561089b5763ffffffff90505b60818210156108ac5763ffffffff90505b60828210156108bd5763ffffffff90505b60838210156108ce5763ffffffff90505b60848210156108df5763ffffffff90505b60858210156108f05763ffffffff90505b60868210156109015763ffffffff90505b60878210156109125763ffffffff90505b60888210156109235763ffffffff90505b60898210156109345763ffffffff90505b608a8210156109455763ffffffff90505b608b8210156109565763ffffffff90505b608c8210156109675763ffffffff90505b608d8210156109785763ffffffff90505b608e8210156109895763ffffffff90505b608f82101561099a5763ffffffff90505b60908210156109ab5763ffffffff90505b60918210156109bc5763ffffffff90505b60928210156109cd5763ffffffff90505b60938210156109de5763ffffffff90505b60948210156109ef5763ffffffff90505b6095821015610a005763ffffffff90505b6096821015610a115763ffffffff90505b6097821015610a225763ffffffff90505b6098821015610a335763ffffffff90505b6099821015610a445763ffffffff90505b609a821015610a555763ffffffff90505b609b821015610a665763ffffffff90505b609c821015610a775763ffffffff90505b609d821015610a885763ffffffff90505b609e821015610a995763ffffffff90505b609f821015610aaa5763ffffffff90505b60a0821015610abb5763ffffffff90505b60a1821015610acc5763ffffffff90505b60a2821015610add5763ffffffff90505b60a3821015610aee5763ffffffff90505b60a4821015610aff5763ffffffff90505b60a5821015610b105763ffffffff90505b60a6821015610b215763ffffffff90505b60a7821015610b325763ffffffff90505b60a8821015610b435763ffffffff90505b60a9821015610b545763ffffffff90505b60aa821015610b655763ffffffff90505b60ab821015610b765763ffffffff90505b60ac821015610b875763ffffffff90505b60ad821015610b985763ffffffff90505b60ae821015610ba95763ffffffff90505b60af821015610bba5763ffffffff90505b60b0821015610bcb5763ffffffff90505b60b1821015610bdc5763ffffffff90505b60b2821015610bed5763ffffffff90505b60b3821015610bfe5763ffffffff90505b60b4821015610c0f5763ffffffff90505b60b5821015610c205763ffffffff90505b60b6821015610c315763ffffffff90505b60b7821015610c425763ffffffff90505b60b8821015610c535763ffffffff90505b60b9821015610c645763ffffffff90505b60ba821015610c755763ffffffff90505b60bb821015610c865763ffffffff90505b60bc821015610c975763ffffffff90505b60bd821015610ca85763ffffffff90505b60be821015610cb95763ffffffff90505b60bf821015610cca5763ffffffff90505b60c0821015610cdb5763ffffffff90505b60c1821015610cec5763ffffffff90505b60c2821015610cfd5763ffffffff90505b60c3821015610d0e5763ffffffff90505b60c4821015610d1f5763ffffffff90505b60c5821015610d305763ffffffff90505b60c6821015610d415763ffffffff90505b60c7821015610d525763ffffffff90505b60c8821015610d635763ffffffff90505b60c9821015610d745763ffffffff90505b60ca821015610d855763ffffffff90505b60cb821015610d965763ffffffff90505b60cc821015610da75763ffffffff90505b60cd821015610db85763ffffffff90505b60ce821015610dc95763ffffffff90505b60cf821015610dda5763ffffffff90505b60d0821015610deb5763ffffffff90505b60d1821015610dfc5763ffffffff90505b60d2821015610e0d5763ffffffff90505b60d3821015610e1e5763ffffffff90505b60d4821015610e2f5763ffffffff90505b60d5821015610e405763ffffffff90505b60d6821015610e515763ffffffff90505b60d7821015610e625763ffffffff90505b60d8821015610e735763ffffffff90505b60d9821015610e845763ffffffff90505b60da821015610e955763ffffffff90505b60db821015610ea65763ffffffff90505b60dc821015610eb75763ffffffff90505b60dd821015610ec85763ffffffff90505b60de821015610ed95763ffffffff90505b60df821015610eea5763ffffffff90505b60e0821015610efb5763ffffffff90505b60e1821015610f0c5763ffffffff90505b60e2821015610f1d5763ffffffff90505b60e3821015610f2e5763ffffffff90505b60e4821015610f3f5763ffffffff90505b60e5821015610f505763ffffffff90505b60e6821015610f615763ffffffff90505b60e7821015610f725763ffffffff90505b60e8821015610f835763ffffffff90505b60e9821015610f945763ffffffff90505b60ea821015610fa55763ffffffff90505b60eb821015610fb65763ffffffff90505b60ec821015610fc75763ffffffff90505b60ed821015610fd85763ffffffff90505b60ee821015610fe95763ffffffff90505b60ef821015610ffa5763ffffffff90505b60f082101561100b5763ffffffff90505b60f182101561101c5763ffffffff90505b60f282101561102d5763ffffffff90505b60f382101561103e5763ffffffff90505b60f482101561104f5763ffffffff90505b60f58210156110605763ffffffff90505b60f68210156110715763ffffffff90505b60f78210156110825763ffffffff90505b60f88210156110935763ffffffff90505b60f98210156110a45763ffffffff90505b60fa8210156110b55763ffffffff90505b60fb8210156110c65763ffffffff90505b60fc8210156110d75763ffffffff90505b60fd8210156110e85763ffffffff90505b60fe8210156110f95763ffffffff90505b60ff82101561110a5763ffffffff90505b61010082101561111c5763ffffffff90505b61010182101561112e5763ffffffff90505b80820361113e57602a5f5260205ff35b5f5ffdfea2646970667358221220fd71b0adb883ac1a2b9ad2cd19f62cd4794a5d05cb7b422311637321e11e0e7764736f6c634300081c0033', 400000)]).to.deep.equal(['26121ff0']);
      // Codex WH-AI R23, solc 0.8.28 legacy, optimizer off, payable fallbacks. F1: an arrival that brings
      // computed a slot every earlier one brought pushed runs again: a 67-case `switch calldataload(4)`
      // with `x` 17 (a JUMPDEST), or `sub(18, 1)` in case 0, and the shift 224 in cases 0 and 1.
      expect([...pv.dispatchedSelectors('0x60806040526004361015610011575f5ffd5b5f5f6004355f81146102315760018114610241576002811461024e576003811461025c576004811461026a57600581146102785760068114610286576007811461029457600881146102a257600981146102b057600a81146102be57600b81146102cc57600c81146102da57600d81146102e857600e81146102f657600f811461030457601081146103125760118114610320576012811461032e576013811461033c576014811461034a5760158114610358576016811461036657601781146103745760188114610382576019811461039057601a811461039e57601b81146103ac57601c81146103ba57601d81146103c857601e81146103d657601f81146103e457602081146103f25760218114610400576022811461040e576023811461041c576024811461042a5760258114610438576026811461044657602781146104545760288114610462576029811461047057602a811461047e57602b811461048c57602c811461049a57602d81146104a857602e81146104b657602f81146104c457603081146104d257603181146104e057603281146104ee57603381146104fc576034811461050a5760358114610518576036811461052657603781146105345760388114610542576039811461055057603a811461055e57603b811461056c57603c811461057a57603d811461058857603e811461059657603f81146105a457604081146105b257604181146105c057604281146105ce575f5ffd5b6001601203925060e091506105d8565b6011925060e091506105d8565b6011925061753291506105d8565b6011925061753391506105d8565b6011925061753491506105d8565b6011925061753591506105d8565b6011925061753691506105d8565b6011925061753791506105d8565b6011925061753891506105d8565b6011925061753991506105d8565b6011925061753a91506105d8565b6011925061753b91506105d8565b6011925061753c91506105d8565b6011925061753d91506105d8565b6011925061753e91506105d8565b6011925061753f91506105d8565b6011925061754091506105d8565b6011925061754191506105d8565b6011925061754291506105d8565b6011925061754391506105d8565b6011925061754491506105d8565b6011925061754591506105d8565b6011925061754691506105d8565b6011925061754791506105d8565b6011925061754891506105d8565b6011925061754991506105d8565b6011925061754a91506105d8565b6011925061754b91506105d8565b6011925061754c91506105d8565b6011925061754d91506105d8565b6011925061754e91506105d8565b6011925061754f91506105d8565b6011925061755091506105d8565b6011925061755191506105d8565b6011925061755291506105d8565b6011925061755391506105d8565b6011925061755491506105d8565b6011925061755591506105d8565b6011925061755691506105d8565b6011925061755791506105d8565b6011925061755891506105d8565b6011925061755991506105d8565b6011925061755a91506105d8565b6011925061755b91506105d8565b6011925061755c91506105d8565b6011925061755d91506105d8565b6011925061755e91506105d8565b6011925061755f91506105d8565b6011925061756091506105d8565b6011925061756191506105d8565b6011925061756291506105d8565b6011925061756391506105d8565b6011925061756491506105d8565b6011925061756591506105d8565b6011925061756691506105d8565b6011925061756791506105d8565b6011925061756891506105d8565b6011925061756991506105d8565b6011925061756a91506105d8565b6011925061756b91506105d8565b6011925061756c91506105d8565b6011925061756d91506105d8565b6011925061756e91506105d8565b6011925061756f91506105d8565b6011925061757091506105d8565b6011925061757191506105d8565b6011925061757291505b50815f526326121ff05f35821c036105f357602a5f5260205ff35b5f5ffdfea26469706673582212205f674449c3c829d1c74b9ce27a928d553eeb186b2cfcaf59dfe6a6e8b707c85e64736f6c634300081c0033')]).to.deep.equal(['26121ff0']);
      // F2: only a value pushed before the continuation it equals is a return address: after
      // `check(4) check(36)`, 15 flags each 50 (the first call's continuation) or 18 fit the budget.
      expect([...pv.dispatchedSelectors('0x60806040526004361015610011575f5ffd5b610028565b61ffff81351115610025575f5ffd5b50565b6100326004610016565b61003c6024610016565b60326044351561004b57601290505b60326064351561005a57601290505b60326084351561006957601290505b603260a4351561007857601290505b603260c4351561008757601290505b603260e4351561009657601290505b603261010435156100a657601290505b603261012435156100b657601290505b603261014435156100c657601290505b603261016435156100d657601290505b603261018435156100e657601290505b60326101a435156100f657601290505b60326101c4351561010657601290505b60326101e4351561011657601290505b6032610204351561012657601290505b8e5f528d6020528c6040528b6060528a6080528960a0528860c0528760e05286610100528561012052846101405283610160528261018052816101a052806101c0526326121ff05f3560e01c0361018057602a5f5260205ff35b5f5ffdfea26469706673582212206728ab02529ce61b0e1ebfd68a46e1f289d4ffb868dcc4821baaecaf6837d40f64736f6c634300081c0033')]).to.deep.equal(['26121ff0']);
      // Opus R22-1 (solc 0.8.24 Yul, unoptimized): `h(0)` returns to offset 8, then 15 flags each 8 or 9,
      // checked twice: data equal to a continuation is a return address only while that call jumps.
      expect([...pv.dispatchedSelectors('0x6100085f610277565b600860043561026f575b6008602435610267575b600860443561025f575b6008606435610257575b600860843561024f575b600860a435610247575b600860c43561023f575b600860e435610237575b6008916101043561022d575b60089361012435610223575b60089561014435610219575b6008976101643561020f575b60089961018435610205575b60089b6101a4356101fb575b60089d6101c4356101f1575b80156101ed5781156101e95782156101e55783156101e15784156101dd5785156101d95786156101d55787156101d15788156101cd5789156101c9578a156101c5578b156101c1578c156101bd578d156101b9578e156101b557156101b157156101ad57156101a957156101a557156101a1571561019d571561019957156101955715610191571561018d571561018957156101855715610181571561017d57156101795760043610610175576326121ff05f3560e01c1461016c575f80fd5b60015f5260205ff35b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b5f80fd5b9d5060099d6100ac565b9b5060099b6100a0565b9950600999610094565b9750600997610088565b955060099561007c565b9350600993610070565b9150600991610064565b506009610058565b50600961004e565b506009610044565b50600961003a565b506009610030565b506009610026565b50600961001c565b506009610012565b6001905256')]).to.deep.equal(['26121ff0']);
      // Return addresses through crowding (Codex WH-AI R23 F1, F2; Opus R22-1). Slot 0 is chosen by
      // `callvalue()`: J1 and J2 are calls to a shared body that return to r1 (stops) or r2 (the only
      // dispatcher); K is `sub(r, 0)`; C is r pushed at the end of the code. The body calls a helper
      // that returns at once 300 times (it crowds at this budget), then jumps to slot 0. A rerun keeps
      // the strongest kind some path brought, a return address arriving where only a plain push came
      // runs again, and `and(s, sub(s, 0))` at the body's start keeps the return address on top.
      const returns = (alts, andBody = false) => {
        const DISPATCH = ['6000', '35', '60e0', '1c', cases(['26121ff0']), '00'];
        const parts = [GUARD]; const tail = []; const placed = new Set();
        alts.forEach((a, i) => {
          if (i < alts.length - 1) parts.push('34', { to: 'a' + (i + 1) }, '57');
          const r = a.endsWith('1') ? 'r1' : 'r2';
          if (a[0] === 'J') {
            parts.push({ to: r }, { to: 'm' }, '56', { label: r }, r === 'r1' ? '00' : DISPATCH);
            placed.add(r);
          } else if (a[0] === 'K') parts.push('6000', { to: r }, '03', { to: 'm' }, '56');
          else { parts.push({ to: 't' + i }, '56'); tail.push({ label: 't' + i }, { to: r }, { to: 'm' }, '56'); }
          if (i < alts.length - 1) parts.push({ label: 'a' + (i + 1) });
        });
        for (const r of ['r1', 'r2']) if (!placed.has(r)) parts.push('56', { label: r }, r === 'r1' ? '00' : DISPATCH);
        parts.push({ label: 'm' });
        if (andBody) parts.push('5f', '81', '03', '90', '16'); // PUSH0 DUP2 SUB SWAP1 AND
        for (let c = 0; c < 300; c += 1) parts.push({ to: 'c' + c }, { to: 'h' }, '56', { label: 'c' + c });
        parts.push('56', BODY, { label: 'h' }, '56', tail);
        return asm(parts);
      };
      expect([...pv.dispatchedSelectors(returns(['K1', 'K2', 'J2']), 6000)]).to.deep.equal(['26121ff0']);
      expect([...pv.dispatchedSelectors(returns(['K1', 'C2', 'J2']), 6000)]).to.deep.equal(['26121ff0']);
      expect([...pv.dispatchedSelectors(returns(['J1', 'J2'], true), 6000)]).to.deep.equal(['26121ff0']);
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
