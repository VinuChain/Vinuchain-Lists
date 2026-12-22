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
      // A JUMPDEST reached by more than 256 new stacks is crowded: 15 independent flags, each `17` (a
      // JUMPDEST) or `18` behind `if calldataload(...)`, then `if iszero(f) { revert(0, 0) }` for each, in a
      // payable fallback (solc 0.8.28 legacy, optimizer off), are 2 ** 15 stacks otherwise; crowded, they
      // fit 100,000 steps (Codex WH-AI R21 F2).
      expect([...pv.dispatchedSelectors('0x60806040526004361015610011575f5ffd5b60116004351561002057601290505b60116024351561002f57601290505b60116044351561003e57601290505b60116064351561004d57601290505b60116084351561005c57601290505b601160a4351561006b57601290505b601160c4351561007a57601290505b601160e4351561008957601290505b6011610104351561009957601290505b601161012435156100a957601290505b601161014435156100b957601290505b601161016435156100c957601290505b601161018435156100d957601290505b60116101a435156100e957601290505b60116101c435156100f957601290505b8e610102575f5ffd5b8d61010b575f5ffd5b8c610114575f5ffd5b8b61011d575f5ffd5b8a610126575f5ffd5b8961012f575f5ffd5b88610138575f5ffd5b87610141575f5ffd5b8661014a575f5ffd5b85610153575f5ffd5b8461015c575f5ffd5b83610165575f5ffd5b8261016e575f5ffd5b81610177575f5ffd5b80610180575f5ffd5b6326121ff05f3560e01c0361019157005b5f5ffdfea26469706673582212204c3cb9f173bbc2487fbe2240f6784d0452061442895fe8aab7fc382c40fc5d0564736f6c634300081c0033', 100000)]).to.deep.equal(['26121ff0']);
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
