/**
 * scripts/bootstrap-vns.js must refuse to start without a usable --gateway-url,
 * before it reads a key, calls an RPC or sends anything (#141). The script is
 * run as a child process with every connection and every `.env` read blocked
 * (tests/helpers/no-network.js), so a check placed too late shows up as
 * NETWORK_ATTEMPTED or KEY_READ_ATTEMPTED, even on a machine that has a `.env`.
 */
const path = require('path');
const { spawnSync } = require('child_process');
const { expect } = require('chai');
const { Wallet, keccak256 } = require('ethers');

const ROOT = path.join(__dirname, '..', '..');
const SCRIPT = path.join(ROOT, 'scripts', 'bootstrap-vns.js');
const NO_NETWORK = path.join(ROOT, 'tests', 'helpers', 'no-network.js');
const STUB = path.join(ROOT, 'tests', 'helpers', 'stub-chain.js');
const MAINNET_STATE = path.join(ROOT, 'contracts', 'vns', 'deployment-mainnet.json');
const TESTNET_STATE = path.join(ROOT, 'contracts', 'vns', 'deployment-testnet-bootstrap.json');
const { arg, checkArgv, requireGateways, requireMetadataUri, requireInitialAnswer, ignoredFlags, gatewayMismatch, State, sendOnce, LOCAL_BATCH_GATEWAY } = require(SCRIPT);

function run(...args) {
  return runWith([], {}, ...args);
}

// Each child process is stopped after this long. A test may shorten it.
let childLimitMs = 60000;

// The current test's most recent child. A failed test prints it (afterEach below), because an
// assertion on the child's output shows only the start of the text it got.
let lastChild = null;

function reportLastChild(test, log = console.error) {
  if (test.state === 'failed' && lastChild) log(`"${test.title}" failed; its last ${describeChild(lastChild)}`);
}

// How a child ended and what it printed.
function describeChild(r) {
  return `child process: status ${r.status}, signal ${r.signal}, spawn error ${r.error ? r.error.code || r.error.message : 'none'}\nstderr: ${r.stderr || '(empty)'}\nstdout: ${r.stdout || '(empty)'}`;
}

function runWith(preloads, env, ...args) {
  const r = spawnSync(process.execPath, ['-r', NO_NETWORK, ...preloads.flatMap(p => ['-r', p]), SCRIPT, ...args], {
    cwd: ROOT,
    env: { ...process.env, ...env },
    encoding: 'utf8',
    timeout: childLimitMs,
  });
  lastChild = r;
  // The script itself only ever exits 0 or 1: anything else is a child that did not start, was
  // stopped or crashed. Node also exits 1 on a missing module or an uncaught error, which looks
  // like a refusal here; the output checks fail on it, and reportLastChild prints the real error.
  if (r.error || r.signal || ![0, 1].includes(r.status)) throw new Error(`ended unexpectedly: ${describeChild(r)}`);
  return r;
}

function expectStatus(r, status) {
  expect(r.status, describeChild(r)).to.equal(status);
}

function expectStoppedEarly(r, message) {
  expectStatus(r, 1);
  expect(r.stderr).to.include(message);
  expect(r.stderr).to.not.include('NETWORK_ATTEMPTED');
  expect(r.stderr).to.not.include('KEY_READ_ATTEMPTED');
  expect(r.stdout).to.equal('');
}

describe('bootstrap-vns.js --gateway-url', function () {
  this.timeout(0); // each child process has its own limit (runWith)

  beforeEach(() => { lastChild = null; });
  afterEach(function () { reportLastChild(this.currentTest); });

  describe('the test helper', () => {
    it('reports how a child ended when it was stopped, crashed or exited with the wrong status', () => {
      const ok = ['--network', 'testnet'];
      const limit = childLimitMs;
      childLimitMs = 1;
      try {
        expect(() => run(...ok)).to.throw(/ended unexpectedly: child process: status null, signal SIGTERM, spawn error ETIMEDOUT/);
      } finally {
        childLimitMs = limit;
      }
      // Node refuses this option and exits 9 before the script loads.
      expect(() => runWith([], { NODE_OPTIONS: '--no-such-option' }, ...ok)).to.throw(/status 9, signal null, spawn error none\nstderr: .*no-such-option/);
      expect(() => expectStatus(run(...ok), 0)).to.throw(/status 1, signal null, spawn error none\nstderr: FAILED: --gateway-url is required/);
    });

    it("prints a failed test's last child, even one that crashed with the exit status of a refusal", () => {
      const printed = [];
      const log = text => printed.push(text);
      reportLastChild({ state: 'failed', title: 'no child yet' }, log);
      const r = runWith(['./no-such-preload.js'], {}, '--network', 'testnet');
      expect(() => expectStoppedEarly(r, 'FAILED: --gateway-url is required')).to.throw(/to include 'FAILED: --gateway-url is required'/);
      reportLastChild({ state: 'passed', title: 'passed' }, log);
      expect(printed).to.deep.equal([]);
      reportLastChild({ state: 'failed', title: 'crashed' }, log);
      expect(printed).to.have.length(1);
      expect(printed[0]).to.match(/^"crashed" failed; its last child process: status 1, signal null, spawn error none\nstderr: [^]*Cannot find module '\.\/no-such-preload\.js'/);
    });
  });

  describe('run as a script', () => {
    for (const network of ['testnet', 'mainnet']) {
      it(`refuses to start on ${network} without --gateway-url, before any connection or key read`, () => {
        expectStoppedEarly(run('--network', network), 'FAILED: --gateway-url is required');
      });

      it(`refuses to start on ${network} with --send and no --gateway-url`, () => {
        expectStoppedEarly(run('--network', network, '--send'), 'FAILED: --gateway-url is required');
      });
    }

    it('does not take the next flag as the URL', () => {
      expectStoppedEarly(run('--network', 'testnet', '--gateway-url', '--send'), 'FAILED: --gateway-url is required');
    });

    it('rejects a malformed URL before any connection', () => {
      expectStoppedEarly(run('--network', 'mainnet', '--gateway-url', 'https:g.example'), 'must be an https URL');
      expectStoppedEarly(run('--network', 'mainnet', '--gateway-url', 'https:g.example'), 'or x-batch-gateway:true (repeat the flag for more than one gateway)');
    });

    it('does not let another flag swallow --gateway-url as its value', () => {
      expectStoppedEarly(
        run('--network', 'mainnet', '--metadata-uri', '--gateway-url', 'https://g.example/'),
        'FAILED: --metadata-uri needs a value'
      );
    });

    it('refuses --network=mainnet instead of running testnet', () => {
      expectStoppedEarly(run('--network=mainnet', '--gateway-url', 'https://g.example/'), 'FAILED: write --network <value>, not --network=<value>');
    });

    it('refuses an unknown flag, a stray argument or a repeated flag before any connection', () => {
      const ok = ['--gateway-url', 'https://g.example/'];
      expectStoppedEarly(run('--network', 'mainnet', ...ok, '--sned'), 'FAILED: unknown flag "--sned"');
      expectStoppedEarly(run('--network', 'mainnet', '--gateway', 'https://g.example/'), 'FAILED: unknown flag "--gateway"');
      expectStoppedEarly(run('--network', 'mainnet', ...ok, 'send'), 'FAILED: unexpected argument "send"');
      expectStoppedEarly(run('--network', 'testnet', '--network', 'mainnet', ...ok), 'FAILED: --network is given more than once');
      expectStoppedEarly(run('--network', 'mainnet', ...ok, '--send=false'), 'FAILED: --send takes no value');
      expectStoppedEarly(run('--network', 'mainnet', ...ok, '--sned'), 'the flags are --network, --metadata-uri, --initial-answer, --gateway-url, --send');
    });

    it('reports an empty value as missing and a dash-led one as an unknown flag', () => {
      const ok = ['--gateway-url', 'https://g.example/'];
      expectStoppedEarly(run('--network', '', ...ok), 'FAILED: --network needs a value');
      expectStoppedEarly(run('--network', 'mainnet', '--gateway-url', ''), 'FAILED: --gateway-url is required');
      expectStoppedEarly(run('--network', 'mainnet', ...ok, '--metadata-uri', '-send'), 'FAILED: unknown flag "-send"');
      expectStoppedEarly(run('--network', 'mainnet', ...ok, '--initial-answer', '-5'), 'FAILED: unknown flag "-5"');
    });

    it('checks --initial-answer before any connection', () => {
      const ok = ['--network', 'mainnet', '--gateway-url', 'https://g.example/'];
      expectStoppedEarly(run(...ok, '--initial-answer', ' '), 'FAILED: --initial-answer " " must be a whole number');
      expectStoppedEarly(run(...ok, '--initial-answer', '999'), "FAILED: --initial-answer 999 is outside the oracle's bounds");
    });

    it('checks --metadata-uri before any connection', () => {
      const ok = ['--network', 'mainnet', '--gateway-url', 'https://g.example/'];
      expectStoppedEarly(run(...ok, '--metadata-uri', ' '), 'FAILED: --metadata-uri " " must be an https URL');
      expectStoppedEarly(run(...ok, '--metadata-uri', 'http://m.example/{id}'), 'FAILED: --metadata-uri "http://m.example/{id}" must be an https URL');
    });

    it('refuses a network name that is only an Object property', () => {
      for (const name of ['constructor', 'toString', '__proto__']) {
        expectStoppedEarly(run('--network', name, '--gateway-url', 'https://g.example/'), `FAILED: unknown network ${name}`);
      }
    });

    for (const values of [['https://gateway.example/'], [LOCAL_BATCH_GATEWAY], ['https://ccip.example', LOCAL_BATCH_GATEWAY]]) {
      it(`gets past the check with ${JSON.stringify(values)} and only then reaches for the network`, () => {
        // Positive control: the same harness does see a connection attempt once
        // the checks pass, so the tests above prove the checks run first.
        const r = run('--network', 'testnet', ...values.flatMap(v => ['--gateway-url', v]));
        expectStatus(r, 1);
        expect(r.stderr).to.not.include('--gateway-url');
        expect(r.stderr).to.include('NETWORK_ATTEMPTED');
      });
    }
  });

  describe('a resumed run whose step 27 is done (fake chain 206, throwaway keys)', () => {
    // The committed testnet state file has every step done, so a testnet run
    // would skip deploying a GatewayProvider and never use the flag.
    const fs = require('fs');

    // --send is safe here: every step is recorded as done, connections are blocked, and the
    // stub refuses any request that sends.
    for (const [mode, flags] of [['DRY RUN', []], ['SEND', ['--send']]]) it(`stops before any step when the deployed provider holds another gateway (${mode})`, () => {
      const before = fs.readFileSync(TESTNET_STATE, 'utf8');
      const r = runWith([STUB], {}, '--network', 'testnet', '--gateway-url', 'https://g.example/', ...flags);
      expectStatus(r, 1);
      expect(r.stdout).to.include(`mode           : ${mode}\n`);
      expect(r.stderr).to.include(
        'ABORT: the GatewayProvider at 0x60492a1DF04AD0fA091A1fCA01e09458eAEb54FB (step 27, already deployed, so this run would not redeploy it) holds ["https://offchain-resolver.vinuchain.org/"]'
      );
      expect(r.stderr).to.include('setGateways(["https://g.example/"])');
      expect(r.stdout).to.not.match(/\[01-/);
      expect(fs.readFileSync(TESTNET_STATE, 'utf8')).to.equal(before);
    });

    it('carries on when it already holds exactly this gateway', () => {
      const r = runWith([STUB], { STUB_GATEWAYS: '["https://g.example/"]' }, '--network', 'testnet', '--gateway-url', 'https://g.example/');
      expectStatus(r, 0);
      expect(r.stderr).to.equal('');
      expect(r.stdout).to.match(/\[27-GatewayProvider\] GatewayProvider +SKIP/);
      // Step 16 is done, so the header names the deployed service, not the default URI.
      expect(r.stdout).to.include('metadata uri   : already deployed at 0x65B9F1a44064d08244aBACF9049d11c9aca73496 (step 16)');
      expect(r.stdout).to.not.include('name-services/metadata');
    });

    it('compares a multi-entry list whole, in order', () => {
      const list = JSON.stringify(['https://g.example/', LOCAL_BATCH_GATEWAY]);
      const ok = runWith([STUB], { STUB_GATEWAYS: list }, '--network', 'testnet', '--gateway-url', 'https://g.example/', '--gateway-url', LOCAL_BATCH_GATEWAY);
      expectStatus(ok, 0);
      expect(ok.stderr).to.equal('');
      expect(ok.stdout).to.match(/\[27-GatewayProvider\] GatewayProvider +SKIP/);
      const partial = runWith([STUB], { STUB_GATEWAYS: list }, '--network', 'testnet', '--gateway-url', 'https://g.example/');
      expectStatus(partial, 1);
      expect(partial.stderr).to.include('pass the list it holds, one --gateway-url per entry, in order');
    });

    it('checks there is code at the recorded provider before reading its gateways', () => {
      const r = runWith([STUB], { STUB_NO_CODE: '0x60492a1DF04AD0fA091A1fCA01e09458eAEb54FB' }, '--network', 'testnet', '--gateway-url', 'https://g.example/');
      expectStatus(r, 1);
      expect(r.stderr).to.include('state says GatewayProvider at 0x60492a1DF04AD0fA091A1fCA01e09458eAEb54FB but there is no code there');
      expect(r.stdout).to.not.match(/\[01-/);
    });

    it('checks there is code at a recorded contract before skipping its step', () => {
      const root = JSON.parse(fs.readFileSync(TESTNET_STATE, 'utf8')).contracts.Root.address;
      const r = runWith([STUB], { STUB_NO_CODE: root, STUB_GATEWAYS: '["https://g.example/"]' }, '--network', 'testnet', '--gateway-url', 'https://g.example/');
      expectStatus(r, 1);
      expect(r.stderr).to.include(`state says Root at ${root} but there is no code there`);
      expect(r.stdout).to.match(/\[01-ENSRegistry\] ENSRegistry +SKIP/);
      expect(r.stdout).to.not.match(/\[02-/);
    });

    it('exits 1 when the checks after a --send run fail, and 0 when they pass', () => {
      const { id, namehash, AbiCoder } = require('ethers');
      const state = JSON.parse(fs.readFileSync(TESTNET_STATE, 'utf8')).contracts;
      const calls = Object.fromEntries([
        ['owner(bytes32)', 'address', state.BaseRegistrarImplementation.address],
        ['baseNode()', 'bytes32', namehash('vinu')],
        ['paused()', 'bool', false],
        ['rentPrice(string,uint256)', 'tuple(uint256,uint256)', [1n, 0n]],
        ['controllers(address)', 'bool', true],
        ['locked(bytes32)', 'bool', false],
      ].map(([sig, type, value]) => [id(sig).slice(0, 10), AbiCoder.defaultAbiCoder().encode([type], [value])]));
      const send = overrides => runWith(
        [STUB],
        { STUB_GATEWAYS: '["https://g.example/"]', STUB_CALLS: JSON.stringify({ ...calls, ...overrides }) },
        '--network', 'testnet', '--gateway-url', 'https://g.example/', '--send'
      );
      const before = fs.readFileSync(TESTNET_STATE, 'utf8');

      expectStatus(send({}), 0);
      // Every check fails at once: wrong values, a zero price, and reads the node refuses.
      const zero = `0x${'0'.repeat(64)}`;
      const refused = { error: { code: -32005, message: 'rate limit exceeded' } };
      const r = send(Object.fromEntries([
        ['owner(bytes32)', zero],
        ['baseNode()', refused],
        ['paused()', `0x${'0'.repeat(63)}1`],
        ['rentPrice(string,uint256)', zero + zero.slice(2)],
        ['controllers(address)', zero],
        ['locked(bytes32)', refused],
      ].map(([sig, value]) => [id(sig).slice(0, 10), value])));
      expectStatus(r, 1);
      expect(r.stderr).to.include('verification failed: registry.owner(vinu), baseRegistrar.baseNode, controller.paused(), rentPrice(14 chars, 1y), root.controllers(admin), root.locked(vinu)\n');
      expect(fs.readFileSync(TESTNET_STATE, 'utf8')).to.equal(before);
    });

    it('refuses --initial-answer and --metadata-uri when their steps are done, before any connection or key read', () => {
      // No stub: the refusal must come before the network and the keys.
      const before = fs.readFileSync(TESTNET_STATE, 'utf8');
      for (const flags of [[], ['--send']]) {
        const ok = ['--network', 'testnet', '--gateway-url', 'https://g.example/', ...flags];
        expectStoppedEarly(run(...ok, '--initial-answer', '35270'), 'ABORT: --initial-answer only feeds step 14-VinuUsdOracle');
        expectStoppedEarly(run(...ok, '--metadata-uri', 'https://m.example/{id}'), 'ABORT: --metadata-uri only feeds step 16-StaticMetadataService');
      }
      expect(fs.readFileSync(TESTNET_STATE, 'utf8')).to.equal(before);
    });
  });

  describe('a fresh mainnet dry run (fake chain 207, throwaway keys)', () => {
    const fs = require('fs');

    // STUB_HIDE_STATE makes the run fresh whether or not the real mainnet state file exists
    // (a real mainnet bootstrap commits it), and makes any write to it throw.
    const snapshot = file => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null);

    it('plans step 27 with the whole gateway list, in order, and writes nothing', () => {
      const before = snapshot(MAINNET_STATE);
      const r = runWith([STUB], { STUB_CHAIN_ID: '207', STUB_HIDE_STATE: 'deployment-mainnet.json' }, '--network', 'mainnet',
        '--gateway-url', 'https://ccip.example/{sender}/{data}.json', '--gateway-url', LOCAL_BATCH_GATEWAY,
        '--initial-answer', '40001', '--metadata-uri', 'https://m.example/meta/{id}');
      expect(r.stderr).to.equal('');
      expectStatus(r, 0);
      // On a fresh run both flags reach their steps.
      expect(r.stdout).to.match(/^\[14-VinuUsdOracle\] VinuUsdOracle +would deploy\(40001, coingecko, /m);
      expect(r.stdout).to.match(/^\[16-StaticMetadataService\] StaticMetadataService +would deploy\(https:\/\/m\.example\/meta\/\{id\}\)$/m);
      expect(r.stdout).to.include('network        : mainnet (chain 207)');
      expect(r.stdout).to.include('mode           : DRY RUN');
      const step27 = r.stdout.split('\n').filter(l => l.startsWith('[27-GatewayProvider]'));
      expect(step27).to.have.length(1);
      expect(step27[0]).to.match(
        /^\[27-GatewayProvider\] GatewayProvider +would deploy\(0x[0-9a-fA-F]{40}, \["https:\/\/ccip\.example\/\{sender\}\/\{data\}\.json","x-batch-gateway:true"\]\)$/
      );
      expect(r.stdout).to.match(/\[28-UniversalResolver\] UniversalResolver +would deploy\(0x[0-9a-fA-F]{40}, <ENSRegistry>, <GatewayProvider>\)/);
      expect(r.stdout).to.include('DRY RUN complete');
      expect(snapshot(MAINNET_STATE)).to.equal(before);
    });

    it('hides a state file that exists: the committed testnet one plans from step 1', () => {
      const before = snapshot(TESTNET_STATE);
      expect(before, 'the committed testnet state file').to.not.equal(null);
      const r = runWith([STUB], { STUB_HIDE_STATE: 'deployment-testnet-bootstrap.json' }, '--network', 'testnet', '--gateway-url', 'https://g.example/');
      expectStatus(r, 0);
      expect(r.stderr).to.equal('');
      expect(r.stdout).to.match(/^\[01-ENSRegistry\] ENSRegistry +would deploy\(\)$/m);
      expect(r.stdout).to.not.include('SKIP');
      // With no optional flags, testnet's defaults reach steps 14 and 16.
      expect(r.stdout).to.include('metadata uri   : https://testnet.vinuexplorer.org/name-services/metadata/{id}');
      expect(r.stdout).to.match(/^\[14-VinuUsdOracle\] VinuUsdOracle +would deploy\(35270, coingecko, /m);
      expect(r.stdout).to.match(/^\[16-StaticMetadataService\] StaticMetadataService +would deploy\(https:\/\/testnet\.vinuexplorer\.org\/name-services\/metadata\/\{id\}\)$/m);
      expect(snapshot(TESTNET_STATE)).to.equal(before);
    });

    it('deploys mainnet\'s defaults when no optional flag is given', () => {
      const before = snapshot(MAINNET_STATE);
      const r = runWith([STUB], { STUB_CHAIN_ID: '207', STUB_HIDE_STATE: 'deployment-mainnet.json' }, '--network', 'mainnet', '--gateway-url', 'https://g.example/');
      expectStatus(r, 0);
      expect(r.stderr).to.equal('');
      expect(r.stdout).to.match(/^\[14-VinuUsdOracle\] VinuUsdOracle +would deploy\(35270, coingecko, /m);
      expect(r.stdout).to.match(/^\[16-StaticMetadataService\] StaticMetadataService +would deploy\(https:\/\/mainnet\.vinuexplorer\.org\/name-services\/metadata\/\{id\}\)$/m);
      expect(snapshot(MAINNET_STATE)).to.equal(before);
    });

    it('stops when the RPC answers another chain', () => {
      const r = runWith([STUB], { STUB_CHAIN_ID: '206', STUB_HIDE_STATE: 'deployment-mainnet.json' }, '--network', 'mainnet', '--gateway-url', 'https://g.example/');
      expectStatus(r, 1);
      expect(r.stderr).to.include('RPC is chain 206, expected 207 for mainnet');
    });
  });

  describe('State and sendOnce', () => {
    const fs = require('fs');
    let dir, file;
    beforeEach(() => {
      dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'vns-state-'));
      file = path.join(dir, 'state.json');
    });
    afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

    // The script's own sending path runs on a real EVM in tests/hardhat/bootstrap-vns.hh.test.js.
    // This fake holds the cases a local chain cannot produce. `mined` maps a hash to its status.
    const wallet = new Wallet(`0x${'5'.repeat(64)}`);
    const signTx = tx => wallet.signTransaction({ nonce: 0, gasLimit: 21000n, gasPrice: 1n, chainId: 206, ...tx });
    const fakeSigner = (mined, known = {}) => {
      const sent = [];
      return {
        sent,
        address: wallet.address,
        populateTransaction: async tx => ({ ...tx, nonce: 9 }),
        signTransaction: signTx,
        provider: {
          getTransactionReceipt: async hash => (hash in mined ? { hash, status: mined[hash] } : null),
          getTransaction: async hash => known[hash] || null,
          broadcastTransaction: async raw => {
            if (known.refuse) throw new Error('nonce too low');
            sent.push(raw);
            return { wait: async () => ({ hash: keccak256(raw), status: 1 }) };
          },
        },
      };
    };
    const request = { to: `0x${'11'.repeat(20)}`, data: '0x1234' };
    const BB = `0x${'bb'.repeat(32)}`;
    const REVERTED = `0x${'cc'.repeat(32)}`;

    it('writes the chain id and constants that the lock and transfer scripts read, and refuses another chain', () => {
      new State(file, 207).record('01-x', {});
      const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
      const testnet = require('../../contracts/vns/deployment-testnet.json');
      expect(saved.chainId).to.equal(207);
      expect(saved.constants).to.deep.equal(testnet.constants);
      expect(() => new State(file, 206)).to.throw('is for chain 207, not 206');
    });

    it('sends a new transaction when the earlier one reverted', async () => {
      const state = new State(file, 206);
      const raw = await signTx(request);
      state.submit('03-x', { hash: keccak256(raw), raw });
      const signer = fakeSigner({ [keccak256(raw)]: 0 });
      const receipt = await sendOnce(state, '03-x', signer, request);
      expect(signer.sent).to.have.length(1);
      expect(signer.sent[0]).to.not.equal(raw);
      expect(state.submitted('03-x')).to.deep.equal({ hash: receipt.hash, raw: signer.sent[0] });
    });

    it('takes a replacement whose hash was put in by hand only if it does the same, mined or not', async () => {
      const state = new State(file, 206);
      const raw = await signTx(request);
      state.submit('03-x', { hash: keccak256(raw), raw });
      const stuck = await sendOnce(state, '03-x', fakeSigner({}, { refuse: true }), request).catch(e => e);
      expect(stuck.message).to.include('(nonce too low)').and.to.include('replace "hash" with that one\'s hash');

      state.submit('03-x', { hash: BB, raw });
      for (const [mined, how] of [[{ [BB]: 1 }, 'already sent'], [{}, 'signed, and may have been sent,']]) {
        const known = other => ({ [BB]: { ...request, from: wallet.address, wait: async () => ({ hash: BB, status: 1 }), ...other } });
        const same = fakeSigner(mined, known());
        expect(await sendOnce(state, '03-x', same, request)).to.deep.equal({ hash: BB, status: 1 });
        expect(same.sent).to.have.length(0);
        for (const other of [{ data: '0x' }, { to: null }, { from: `0x${'22'.repeat(20)}` }]) {
          const signer = fakeSigner(mined, known(other));
          const error = await sendOnce(state, '03-x', signer, request).catch(e => e);
          expect(error.message).to.include(`${how} as ${BB}, with other arguments or another key`);
          expect(signer.sent).to.have.length(0);
        }
      }
    });

    it('sends nothing for an unknown hash, an entry that is only a hash, or changed arguments', async () => {
      const raw = await signTx(request);
      const own = { hash: keccak256(raw), raw };
      for (const [entry, wanted, message] of [
        [{ hash: BB, raw }, request, `the RPC does not have transaction ${BB}`],
        [BB, request, 'must be an object whose "hash"'],
        [{ raw }, request, 'must be an object whose "hash"'],
        [{ hash: '', raw }, { ...request, data: '0x99' }, 'must be an object whose "hash"'],
        [{ hash: REVERTED, raw }, request, `already sent as ${REVERTED}, with other arguments`],
        [own, { ...request, data: '0x99' }, `only if the chain does not know that hash and nonce 0 of ${wallet.address} is unused`],
      ]) {
        const state = new State(file, 206);
        state.submit('03-x', entry);
        const signer = fakeSigner({ [REVERTED]: 0 }, { [REVERTED]: { ...request, data: '0x', from: wallet.address } });
        const error = await sendOnce(state, '03-x', signer, wanted).catch(e => e);
        expect(error.message).to.include(message);
        expect(signer.sent).to.have.length(0);
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).submitted['03-x']).to.deep.equal(entry);
      }
    });
  });

  describe('requireGateways', () => {
    const list = (...values) => () => requireGateways(['node', 'script', ...values.flatMap(v => ['--gateway-url', v])]);
    const check = value => list(value);

    it('returns each value exactly as written, in order', () => {
      expect(check('https://g.example/{sender}/{data}.json')()).to.deep.equal(['https://g.example/{sender}/{data}.json']);
      expect(check('https://ccip.example')()).to.deep.equal(['https://ccip.example']);
      expect(check(LOCAL_BATCH_GATEWAY)()).to.deep.equal(['x-batch-gateway:true']);
      expect(list('https://ccip-v3.ens.xyz', LOCAL_BATCH_GATEWAY)()).to.deep.equal(['https://ccip-v3.ens.xyz', 'x-batch-gateway:true']);
      expect(check('https://g.example/?q=a@b')()).to.deep.equal(['https://g.example/?q=a@b']);
    });

    it('requires the flag and a value for every occurrence', () => {
      expect(() => requireGateways(['node', 'script'])).to.throw('--gateway-url is required');
      expect(check('')).to.throw('--gateway-url is required');
      expect(check('--send')).to.throw('--gateway-url is required');
      expect(() => requireGateways(['node', 'script', '--gateway-url', 'https://g.example/', '--gateway-url'])).to.throw('--gateway-url is required');
    });

    it('refuses the --gateway-url=value form', () => {
      expect(() => requireGateways(['node', 'script', '--gateway-url=https://g.example/'])).to.throw('write --gateway-url <value>, not --gateway-url=<value>');
    });

    it('asks for an ENSIP-21 batch gateway', () => {
      expect(() => requireGateways(['node', 'script'])).to.throw('ENSIP-21 batch gateway');
    });

    it('rejects values new URL() would repair, and values a client would refuse', () => {
      for (const v of [
        'https:g.example', ' https://g.example/ ', 'https://g.example/ x', 'https:///g.example', 'https:\\\\g.example', 'https:/g.example',
        'https://g.example\\path', 'https://g.example/a\\b', 'https://g.exa\u200Bmple/', 'https://g.example/\u0007', 'https://g.example/\u00e9',
        'https://@g.example', 'https://user:pw@g.example/', 'https://user@g.example/', 'https://g.example/"x"',
        'https://ccip-v3.ens.xyz/,x-batch-gateway:true',
      ]) {
        expect(check(v), JSON.stringify(v)).to.throw('must be an https URL');
      }
    });

    it('rejects other schemes and other x- values', () => {
      for (const v of ['http://g.example/', 'ftp://g.example/', 'offchain-resolver', 'x-batch-gateway:false', 'X-BATCH-GATEWAY:TRUE']) {
        expect(check(v), v).to.throw('must be an https URL');
      }
    });

    it('requires the host to be written the way a client reads it', () => {
      for (const [v, host] of [
        ['https://g.example:/', 'g.example'],
        ['https://127.1/', '127.0.0.1'],
        ['https://%67.example/', 'g.example'],
      ]) {
        expect(check(v), v).to.throw(`which a client reads as "${host}"`);
      }
      expect(check('https://G.Example:443/x')()).to.deep.equal(['https://G.Example:443/x']);
      expect(check('https://g.example:8443/')()).to.deep.equal(['https://g.example:8443/']);
      expect(check('https://[::1]/')()).to.deep.equal(['https://[::1]/']);
      // A host that is literally named https, with a port, is not a second scheme.
      expect(check('https://https:443/')()).to.deep.equal(['https://https:443/']);
    });

    it('rejects an empty host label and port 0, which new URL() keeps', () => {
      for (const v of ['https://.vinuchain.org/', 'https://ccip..ens.xyz/', 'https://g.example../', 'https://./', 'https://../', 'https://%2e.example/']) {
        expect(check(v), v).to.throw('names a host with an empty label');
      }
      for (const v of ['https://g.example:0/', 'https://g.example:00/', 'https://[::1]:0/']) {
        expect(check(v), v).to.throw('uses port 0');
      }
      // One trailing dot is a fully qualified name, and dots in the path are the server's.
      expect(check('https://g.example./')()).to.deep.equal(['https://g.example./']);
      expect(check('https://g.example/a..b')()).to.deep.equal(['https://g.example/a..b']);
    });

    it('rejects a host name too long for DNS, which new URL() keeps', () => {
      const label = n => 'a'.repeat(n);
      const longest = `${label(63)}.${label(63)}.${label(63)}.${label(61)}`; // 253 characters
      for (const host of [`${label(63)}.example`, longest, `${longest}.`]) {
        expect(check(`https://${host}/`)(), host).to.deep.equal([`https://${host}/`]);
      }
      for (const host of [`${label(64)}.example`, `g.${label(64)}`, `${longest}a`, `${longest}a.`]) {
        expect(check(`https://${host}/`), host).to.throw('names a host too long for DNS');
      }
      expect(check(`https://g.example/${label(300)}`)()).to.have.length(1);
    });

    it('rejects a character no host name can have, which new URL() keeps', () => {
      for (const v of ['https://$HOST/', 'https://${HOST}/', 'https://{host}/', 'https://{sender}.g.example/', 'https://*.g.example/',
        'https://g.example)', 'https://g.example;/', "https://g.example'/", 'https://g.example&/', 'https://$HOST:8443/']) {
        expect(check(v), v).to.throw('which has a character no host name can have');
      }
      // Hyphens, underscores, IP addresses and punycode are kept, and templates in the path and query.
      for (const v of ['https://ccip-v3.ens_x.example/', 'https://93.184.216.34/', 'https://[2606:4700::1111]/', 'https://xn--bcher-kva.example/',
        'https://g.example/{sender}/$x*(y);z', "https://g.example/?d={data}&n='1'"]) {
        expect(check(v)(), v).to.deep.equal([v]);
      }
    });

    it('says when the scheme is written twice', () => {
      expect(check('https://https://g.example/')).to.throw('writes the scheme twice');
      expect(check('https://HTTP://g.example/')).to.throw('writes the scheme twice');
      expect(check('https://https//g.example/')).to.throw('writes the scheme twice');
      expect(check('https://https:/g.example/')).to.throw('writes the scheme twice');
      expect(check('https://http:/g.example/')).to.throw('writes the scheme twice');
      expect(check('https://https')).to.throw('writes the scheme twice');
      expect(check('https://https:')).to.throw('writes the scheme twice');
      expect(check('https://https?x')).to.throw('writes the scheme twice');
    });

    it('refuses a fragment, which a client never sends', () => {
      expect(check('https://g.example/#{sender}')).to.throw('must be an https URL');
      expect(check('https://g.example#x')).to.throw('must be an https URL');
    });

    it('refuses a dash-led value as missing', () => {
      expect(check('-send')).to.throw('--gateway-url is required');
    });

    it('rejects a value that still does not parse, and a repeated entry', () => {
      expect(check('https://[bad')).to.throw('is not a URL');
      expect(check('https://g.example.:443x/')).to.throw('is not a URL');
      expect(list('https://g.example/', 'https://g.example/')).to.throw('with an entry repeated');
      // The same gateway written two ways is one entry.
      expect(list('https://g.example', 'https://G.example:443/')).to.throw('with an entry repeated');
      expect(list('https://g.example/a', 'https://g.example/b')()).to.have.length(2);
    });
  });

  describe('arg', () => {
    it('returns the fallback when the flag is absent', () => {
      expect(arg('--network', 'testnet', ['node', 'script'])).to.equal('testnet');
    });

    it('refuses the --flag=value form instead of ignoring it', () => {
      expect(() => arg('--network', 'testnet', ['node', 'script', '--network=mainnet'])).to.throw('write --network <value>, not --network=<value>');
      expect(() => arg('--initial-answer', '1', ['node', 'script', '--initial-answer=2'])).to.throw('write --initial-answer <value>');
    });

    it('throws when the flag has no value', () => {
      expect(() => arg('--network', 'testnet', ['node', 'script', '--network'])).to.throw('--network needs a value');
      expect(() => arg('--network', 'testnet', ['node', 'script', '--network', ''])).to.throw('--network needs a value');
      expect(() => arg('--metadata-uri', 'x', ['node', 'script', '--metadata-uri', '--send'])).to.throw(
        '--metadata-uri needs a value'
      );
      expect(() => arg('--metadata-uri', 'x', ['node', 'script', '--metadata-uri', '-send'])).to.throw(
        '--metadata-uri needs a value'
      );
    });
  });

  describe('requireMetadataUri', () => {
    it('returns an https URL exactly as written, {id} included', () => {
      expect(requireMetadataUri('https://mainnet.vinuexplorer.org/name-services/metadata/{id}')).to.equal(
        'https://mainnet.vinuexplorer.org/name-services/metadata/{id}'
      );
      expect(requireMetadataUri('https://M.example:443/{id}')).to.equal('https://M.example:443/{id}');
    });

    it('applies the gateway URL checks', () => {
      for (const v of ['https://m.example/a b', 'https://m.example/\u00e9', 'https://m.example\\{id}', 'https://m.example/"x"',
        'https://user:pw@m.example/{id}', 'http://m.example/{id}', 'https://m.example/#x']) {
        expect(() => requireMetadataUri(v), v).to.throw('--metadata-uri');
        expect(() => requireMetadataUri(v), v).to.throw('must be an https URL');
      }
      expect(() => requireMetadataUri('https://https://m.example/{id}')).to.throw('--metadata-uri "https://https://m.example/{id}" writes the scheme twice');
      for (const v of ['https://[bad', 'https://m.example:99999/', 'https://:443/']) {
        expect(() => requireMetadataUri(v), v).to.throw(`--metadata-uri ${JSON.stringify(v)} is not a URL`);
      }
      expect(() => requireMetadataUri('https://127.1/{id}')).to.throw('which a client reads as "127.0.0.1"');
      expect(() => requireMetadataUri('https://m..example/{id}')).to.throw('--metadata-uri "https://m..example/{id}" names a host with an empty label');
      expect(() => requireMetadataUri(`https://${'m'.repeat(64)}.example/{id}`)).to.throw('names a host too long for DNS');
      expect(() => requireMetadataUri('https://{id}.m.example/')).to.throw('--metadata-uri "https://{id}.m.example/" names host "{id}.m.example", which has a character no host name can have');
      expect(() => requireMetadataUri('https://m.example:0/{id}')).to.throw('--metadata-uri "https://m.example:0/{id}" uses port 0');
    });
  });

  describe('ignoredFlags', () => {
    const state = (...done) => ({ file: 'state.json', done: step => done.includes(step) });
    const argv = ['node', 'script', '--initial-answer', '1', '--metadata-uri', 'https://m.example/'];

    it('allows both flags when neither step is done, and either flag when only the other step is', () => {
      expect(ignoredFlags(state(), argv)).to.equal(null);
      expect(ignoredFlags(state('14-VinuUsdOracle'), ['node', 'script', '--metadata-uri', 'https://m.example/'])).to.equal(null);
      expect(ignoredFlags(state('16-StaticMetadataService'), ['node', 'script', '--initial-answer', '1'])).to.equal(null);
      expect(ignoredFlags(state('14-VinuUsdOracle', '16-StaticMetadataService'), ['node', 'script'])).to.equal(null);
    });

    it('names each flag whose step is done', () => {
      const one = ignoredFlags(state('14-VinuUsdOracle'), argv);
      expect(one).to.include('--initial-answer only feeds step 14-VinuUsdOracle, which the state file state.json records as done');
      expect(one).to.not.include('--metadata-uri');
      const both = ignoredFlags(state('14-VinuUsdOracle', '16-StaticMetadataService'), argv);
      expect(both).to.include('--initial-answer only feeds step 14-VinuUsdOracle');
      expect(both).to.include('--metadata-uri only feeds step 16-StaticMetadataService');
    });
  });

  describe('requireInitialAnswer', () => {
    it('takes a whole number within the oracle bounds', () => {
      expect(requireInitialAnswer('35270')).to.equal(35270n);
      expect(requireInitialAnswer('1000')).to.equal(1000n);
      expect(requireInitialAnswer('1000000000')).to.equal(1000000000n);
    });

    it('refuses anything else', () => {
      for (const v of [' ', '', '1e3', '0x10', '3.5', '+5']) {
        expect(() => requireInitialAnswer(v), JSON.stringify(v)).to.throw('must be a whole number');
      }
      for (const v of ['999', '0', '1000000001']) {
        expect(() => requireInitialAnswer(v), v).to.throw("outside the oracle's bounds");
      }
    });
  });

  describe('checkArgv', () => {
    const argv = (...a) => () => checkArgv(['node', 'script', ...a]);

    it('accepts every flag the script takes, with --gateway-url repeated', () => {
      expect(argv('--network', 'mainnet', '--gateway-url', 'https://a.example/', '--gateway-url', LOCAL_BATCH_GATEWAY,
        '--metadata-uri', 'https://m.example/{id}', '--initial-answer', '35270', '--send')).to.not.throw();
      expect(argv('--gateway-url', 'https://g.example/?a=b')).to.not.throw();
      expect(argv()).to.not.throw();
    });

    it('refuses unknown flags and stray arguments', () => {
      expect(argv('--sned')).to.throw('unknown flag "--sned"');
      expect(argv('-n', 'mainnet')).to.throw('unknown flag "-n"');
      expect(argv('--dry-run')).to.throw('unknown flag "--dry-run"');
      expect(argv('--network', 'mainnet', 'extra')).to.throw('unexpected argument "extra"');
      expect(argv('mainnet')).to.throw('unexpected argument "mainnet"');
      expect(argv('--network', '')).to.not.throw(); // reported by arg() as a missing value
      expect(argv('--metadata-uri', '-send')).to.throw('unknown flag "-send"');
    });

    it('refuses a single-value flag or a switch given twice', () => {
      for (const f of ['--network', '--metadata-uri', '--initial-answer']) {
        expect(argv(f, 'a', f, 'b'), f).to.throw(`${f} is given more than once`);
      }
      expect(argv('--send', '--send')).to.throw('--send is given more than once');
    });

    it('refuses every --flag=value form', () => {
      expect(argv('--send=true')).to.throw('--send takes no value');
      expect(argv('--network=mainnet')).to.throw('write --network <value>, not --network=<value>');
      expect(argv('--gateway-url=https://g.example/')).to.throw('write --gateway-url <value>');
      expect(argv('--bogus=1')).to.throw('unknown flag "--bogus"');
    });
  });

  describe('gatewayMismatch (an already-deployed step 27)', () => {
    const at = '0x60492a1DF04AD0fA091A1fCA01e09458eAEb54FB';

    it('accepts a provider that holds exactly this list, in order', () => {
      expect(gatewayMismatch(at, ['https://g.example/'], ['https://g.example/'])).to.equal(null);
      expect(gatewayMismatch(at, ['https://g.example/', LOCAL_BATCH_GATEWAY], ['https://g.example/', LOCAL_BATCH_GATEWAY])).to.equal(null);
    });

    it('explains any other list, and points to setGateways', () => {
      const dead = ['https://offchain-resolver.vinuchain.org/'];
      const msg = gatewayMismatch(at, dead, ['https://g.example/']);
      expect(msg).to.include(at);
      expect(msg).to.include('would not redeploy it');
      expect(msg).to.include('setGateways(["https://g.example/"])');
      expect(gatewayMismatch(at, ['https://g.example/', LOCAL_BATCH_GATEWAY], ['https://g.example/'])).to.not.equal(null);
      expect(gatewayMismatch(at, [LOCAL_BATCH_GATEWAY, 'https://g.example/'], ['https://g.example/', LOCAL_BATCH_GATEWAY])).to.not.equal(null);
      expect(gatewayMismatch(at, [], ['https://g.example/'])).to.not.equal(null);
    });
  });
});
