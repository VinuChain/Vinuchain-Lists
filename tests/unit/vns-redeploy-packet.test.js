/**
 * scripts/vns-redeploy/packet.js (#129): the unsigned steps the namespace admin signs.
 */
const { expect } = require('chai');
const { spawn, spawnSync } = require('child_process');
const { createHash } = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Interface, id } = require('ethers');
const { factory } = require('../../scripts/deploy-vns-oracle-stack');
const { toOracleSourceTag } = require('../../scripts/update-vns-oracle');
const { assertPlausiblePrice, assertRecordedLimits, assertUnchanged, assemble } = require('../../scripts/vns-redeploy/packet');

const deployment = JSON.parse(
  fs.readFileSync(path.join(__dirname, '../../contracts/vns/deployment-testnet.json'), 'utf8'),
);
const admin = deployment.roleOwners.namespaceAdmin.address;
const updater = deployment.roleOwners.oracleUpdater.address;
const OLD = '0x67f98dD44B88bE9fAB06e3b94C77EB2444E81695';
const TEST_ACCOUNT = '0x00000000000000000000000000000000000cA11E';
const price = { usd: 0.0002, source: 'coingecko' };
const build = (firstNonce) => assemble({ deployment, firstNonce, price, testAccount: TEST_ACCOUNT, block: 7 });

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
    // The old controller comes back before the new one goes, so one of them always works.
    expect(rollback.map(decode)).to.deep.equal([...allow(OLD), ...revoke(controller)]);
    expect(rollback.map((s) => Boolean(s.gate))).to.deep.equal([false, false, false, false, true, false, false, false]);
  });

  it('deploys with the constructor arguments the record names', () => {
    const { steps, addresses } = build(45);
    const args = ['VinuUsdOracle', 'ExponentialPremiumPriceOracle', 'ETHRegistrarController', 'StaticBulkRenewal'].map((name, i) => {
      const { bytecode, interface: contract } = factory(name);
      expect(steps[i].data.startsWith(bytecode)).to.equal(true);
      return contract._decodeParams(contract.deploy.inputs, `0x${steps[i].data.slice(bytecode.length)}`).toArray(true);
    });
    const { oracleStack: recorded } = deployment;
    expect(args[0].map(String)).to.deep.equal(['20000', 'coingecko', recorded.oracleMaxAgeSeconds,
      recorded.minOracleAnswer, recorded.maxOracleAnswer, recorded.maxOracleChangeBps]);
    const rates = recorded.verification.priceOracle;
    expect(args[1].flat().map(String)).to.deep.equal([addresses.oracle,
      ...[1, 2, 3, 4, 5].map((n) => rates[`price${n}Letter`]), recorded.startPremium, recorded.premiumDays]);
    expect(args[2].map(String)).to.deep.equal([registrars[0], addresses.premium, recorded.minCommitmentAge,
      recorded.maxCommitmentAge, registrars[2], registrars[3], at('VNSRegistry')]);
    expect(args[3]).to.deep.equal([addresses.controller]);
  });

  it('deploys at the addresses the registry record and the updater workflow name', () => {
    const { addresses, steps } = build(45);
    expect(steps.slice(0, 4).map((s) => s.creates)).to.deep.equal([
      at('VinuUsdOracle'), at('ExponentialPremiumPriceOracle'), at('VNSRegistrarController'), at('VNSBulkRenewal'),
    ]);
    const workflow = fs.readFileSync(path.join(__dirname, '../../.github/workflows/vns-oracle-update.yml'), 'utf8');
    expect(workflow).to.include(`VNS_USD_ORACLE_ADDRESS: '${addresses.oracle}'`);
  });

  it('registers the test name for the test account, for 28 days', () => {
    const { testName, addresses } = build(45);
    const controller = factory('ETHRegistrarController').interface;
    const [commit, register] = testName.steps;
    expect([commit.to, register.to]).to.deep.equal([addresses.controller, addresses.controller]);
    const [registration] = controller.parseTransaction(register).args;
    expect(registration.toArray(true)).to.deep.equal(['redeploy-test-7', TEST_ACCOUNT, 2_419_200n, id('redeploy-test-7'),
      `0x${'0'.repeat(40)}`, [], 0n, `0x${'0'.repeat(64)}`]);
    expect(controller.parseTransaction(commit).args[0]).to.equal(controller.parseTransaction(commit.check).args[0]);
  });

  it('refuses a price that is not from CoinGecko or is far from the old oracle, and changed limits', () => {
    assertPlausiblePrice({ usd: 0.0002, source: 'coingecko+v3-spot' }, 24_000n);
    expect(() => assertPlausiblePrice({ usd: 0.0002, source: 'v3-spot' }, 20_000n)).to.throw('must come from CoinGecko');
    expect(() => assertPlausiblePrice(price, 26_000n)).to.throw('more than 20% away');
    assertRecordedLimits(price, deployment);
    const oracleStack = { ...deployment.oracleStack, oracleMaxAgeSeconds: '3600' };
    expect(() => assertRecordedLimits(price, { oracleStack })).to.throw('limits differ');
  });

  it('knows every source that the updater can write for an update that nobody started by hand', () => {
    const updaterCode = fs.readFileSync(path.join(__dirname, '../../scripts/update-vns-oracle.js'), 'utf8');
    const named = updaterCode.match(/\bsource: .*'.*/g).flatMap((line) => line.match(/'[^']+'/g)).map((text) => toOracleSourceTag(text.slice(1, -1)));
    expect(build(45).unattendedSources).to.have.members([...new Set(named)]);
  });

  it('never prints the RPC URL, which can hold a key', function () {
    this.timeout(60_000);
    const key = 'secret-key-0123456789';
    const root = path.join(__dirname, '../..');
    const preloads = ['no-network.js', 'stub-chain.js'].flatMap((file) => ['-r', path.join(root, 'tests/helpers', file)]);
    const { status, stdout, stderr } = spawnSync(process.execPath, [...preloads, 'scripts/vns-redeploy/packet.js', TEST_ACCOUNT, os.devNull], {
      cwd: root,
      encoding: 'utf8',
      timeout: 50_000,
      env: {
        ...process.env,
        VNS_ORACLE_RPC_URL: `https://rpc.example/v1/${key}`,
        // The error holds the full URL (requestUrl) and the key on its own.
        STUB_CHAIN_HTTP_ERROR: `server response 401 Unauthorized: Cannot POST /v1/${key}`,
      },
    });
    const output = stdout + stderr;
    expect(status, output).to.equal(1);
    expect(output).to.include('401 Unauthorized: Cannot POST /v1/[hidden]');
    expect(output).to.include('"requestUrl": "https://rpc.example"');
    expect(output).to.not.include(key);
  });

  it('refuses to serve a packet that was changed after it was built', function () {
    this.timeout(20_000); // it builds the packet once for each change
    const packet = JSON.parse(JSON.stringify({ builtAt: 'today', oldOracleAnswer: '20000', ...build(45) }));
    for (const step of packet.steps.slice(0, 4)) step.code = '0x00';
    // Everything but the code is right. The rehearsal serves a packet with the real code.
    expect(() => assertUnchanged(packet)).to.throw('Step 1: the code differs');
    for (const change of [
      (p) => { p.steps[4].data = p.steps[4].data.replace(/.$/, '0'); },
      (p) => { p.steps[4].call[1] = '  newOwner: someone else'; },
      (p) => { p.rollback.reverse(); },
      (p) => { delete p.steps[9].gate; },
      (p) => { p.testName.steps[1].to = OLD; },
      (p) => { p.admin = updater; },
      (p) => { p.answerUpdatedTopic = p.nameRegisteredTopic; },
      (p) => { p.selectors.maxAge = p.selectors.updatedAt; },
      (p) => { p.block = 1; },
      (p) => { p.note = 'an extra field'; },
      (p) => { p.unattendedSources.push('coingecko+manual'); },
    ]) {
      const changed = structuredClone(packet);
      change(changed);
      expect(() => assertUnchanged(changed)).to.throw('The packet file was changed');
    }
  });

  describe('the command itself, on a chain that is ready for the redeploy', function () {
    this.timeout(60_000);
    const root = path.join(__dirname, '../..');
    let dir;
    let file;
    let preload;
    const running = [];
    before(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'packet-'));
      preload = path.join(dir, 'chain.js');
      // Only the price RPC goes down, after it has passed the script's own check. ethers then reports
      // that on stdout every second, without end.
      fs.writeFileSync(preload, `const fs = require('fs');
const { JsonRpcProvider, keccak256 } = require(${JSON.stringify(require.resolve('ethers'))});
const CODE = '0x6000';
const word = (n) => '0x' + n.toString(16).padStart(64, '0');
const read = fs.readFileSync;
fs.readFileSync = function (file, ...rest) {
  const text = read.call(this, file, ...rest);
  if (!/vns.info\\.json$/.test(String(file))) return text;
  const info = JSON.parse(text);
  for (const row of info.contracts) row.codeHash = keccak256(CODE);
  return JSON.stringify(info);
};
globalThis.fetch = async (url, { body } = {}) => {
  if (!body) return Response.json({ vinuchain: { usd: 0.0002, last_updated_at: Math.floor(Date.now() / 1000) } });
  return Response.json({ jsonrpc: '2.0', id: 1, result: JSON.parse(body).method === 'eth_chainId' ? '0xcf' : '0x7' });
};
const answers = {
  eth_chainId: () => '0xce', eth_blockNumber: () => '0x7', eth_getTransactionCount: () => '0x2d',
  eth_getCode: () => '0x', eth_getBalance: () => '0x0',
  eth_call: ([{ to, data }]) => {
    if (!to) return CODE;
    if (data === ${JSON.stringify(id('latestStoredAnswer()').slice(0, 10))}) return word(20000);
    return word(data.toLowerCase().includes(${JSON.stringify(OLD.slice(2).toLowerCase())}) ? 1 : 0);
  },
};
JsonRpcProvider.prototype._send = async function (payload) {
  const { url } = this._getConnection();
  if (url.includes('partial.test')) {
    return [payload].flat().map(({ id, method }) => (method === 'eth_chainId' ? { id, result: '0xcf' } : { id, error: { code: -32000, message: 'no' } }));
  }
  if (url.includes('error-page.test')) throw new Error('server response 500 ' + url + ' ' + 'x'.repeat(5000));
  if (!url.includes('target.test')) throw new Error('the price RPC is down');
  return [payload].flat().map(({ id, method, params }) => ({ id, result: answers[method](params) }));
};`);
    });
    beforeEach(() => { file = path.join(fs.mkdtempSync(path.join(dir, 'run-')), 'packet.json'); });
    afterEach(async () => {
      for (const { child, closed } of running.splice(0)) {
        child.kill('SIGKILL');
        await closed;
      }
    });
    after(() => fs.rmSync(dir, { recursive: true, force: true }));

    // `shell` runs first, in the same process that then becomes the script.
    const start = (args, shell, extraEnv) => {
      const needed = /^(PATH|SYSTEMROOT|TEMP|TMP|TMPDIR|HOME|USERPROFILE)$/i;
      const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => needed.test(name)));
      Object.assign(env, { VNS_ORACLE_RPC_URL: 'https://target.test', VNS_ORACLE_ALLOW_SINGLE_SOURCE: '1' }, extraEnv);
      const node = [process.execPath, '-r', preload, 'scripts/vns-redeploy/packet.js', ...args];
      const [command, ...rest] = shell ? ['sh', '-c', `${shell}; exec "$@"`, 'sh', ...node] : node;
      const child = spawn(command, rest, { cwd: root, env });
      const run = { child, stdout: '', stderr: '' };
      for (const name of ['stdout', 'stderr']) child[name].on('data', (text) => { run[name] += text; });
      run.closed = new Promise((resolve) => { child.once('close', (code) => { run.code = code; resolve(run); }); });
      running.push(run);
      return run;
    };
    const run = (...args) => start(...args).closed;

    it('writes the whole packet and ends, although the price RPC went down', async () => {
      const { code, stdout, stderr } = await run([TEST_ACCOUNT, file]);
      expect(code, stderr).to.equal(0);
      expect(stdout).to.include('failed to detect network'); // that is what must stay out of the packet
      const packet = JSON.parse(fs.readFileSync(file, 'utf8'));
      expect(packet.steps.map(({ nonce }) => nonce)).to.deep.equal(Array.from({ length: 13 }, (_, i) => 45 + i));
      expect(packet.steps[0].code).to.equal('0x6000');
    });

    for (const [host, reason] of [['partial.test', 'missing revert data'], ['error-page.test', 'server response 500 https://error-page.test xxx']]) {
      it(`says why the pools gave no price, in short and without the key: ${host}`, async () => {
        const { code, stderr } = await run([TEST_ACCOUNT, file], '', { VNS_PRICE_RPC_URL: `https://${host}/v2/a-key-of-16-or-more` });
        expect(code, stderr).to.equal(0);
        const start = 'No price from the VinuSwap pools, so nothing confirms the one from CoinGecko: ';
        const line = stderr.split('\n').find((text) => text.startsWith(start + reason));
        expect(line, stderr).to.have.lengthOf(start.length + 200);
        expect(stderr).not.to.include('a-key-of-16-or-more');
        expect(JSON.parse(fs.readFileSync(file, 'utf8')).price.source).to.equal('coingecko');
      });
    }

    it('fails when the packet can\'t be written', async () => {
      const { code, stderr } = await run([TEST_ACCOUNT, path.dirname(file)]);
      expect(code).to.equal(1);
      expect(stderr).to.match(/EISDIR|EPERM|EACCES/);
    });

    for (const [name, target, shell, error] of [
      ['a full disk', '/dev/full', '', 'ENOSPC'],
      ['a disk with room for only part of it', null, 'ulimit -f 8', 'EFBIG'],
    ]) {
      it(`fails on ${name}`, async function () {
        if (process.platform !== 'linux') this.skip();
        const { code, stderr } = await run([TEST_ACCOUNT, target ?? file], shell);
        expect(code, stderr).to.equal(1);
        expect(stderr).to.include(error);
        if (!target) expect(fs.statSync(file).size).to.be.within(1, 8 * 1024); // it was cut short
        expect(stderr.trim().split('\n').pop()).to.equal(target
          ? 'No new packet was written.'
          : `No new packet was written. ${file} is NOT a complete packet. Don't use it; build it again.`);
      });
    }

    it('leaves an earlier packet alone when no new one can be built, and says which one it is', async () => {
      expect((await run([TEST_ACCOUNT, file])).code).to.equal(0);
      const earlier = fs.readFileSync(file);
      const { code, stderr } = await run([admin, file]);
      expect(code).to.equal(1);
      const hash = createHash('sha256').update(earlier).digest('hex');
      expect(stderr.trim().split('\n')).to.deep.equal([
        'The test account must not be the admin or the updater',
        `No new packet was written. ${file} is from an EARLIER build: ${JSON.parse(earlier).builtAt}, block 7, SHA-256 ${hash}. Use it only if step 1 was already signed from it.`,
      ]);
      expect(fs.readFileSync(file).equals(earlier)).to.equal(true);
    });

    for (const [name, content, leftover] of [
      ['a file that was cut short', '{"builtAt": "2026', (f) => ` ${f} is NOT a complete packet. Don't use it; build it again.`],
      ['another JSON file', '{"name": "x"}', (f) => ` ${f} is NOT a complete packet. Don't use it; build it again.`],
      ['no file', null, () => ''],
    ]) {
      it(`says what a failed build leaves: ${name}`, async () => {
        if (content) fs.writeFileSync(file, content);
        const { code, stderr } = await run([admin, file]);
        expect(code).to.equal(1);
        expect(stderr.trim().split('\n').pop()).to.equal(`No new packet was written.${leftover(file)}`);
        expect(fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null).to.equal(content);
      });
    }

    it('asks for the file name, so that no packet is lost', async () => {
      const { code, stderr } = await run([TEST_ACCOUNT]);
      expect([code, stderr.trim()]).to.deep.equal([1, 'Usage: node scripts/vns-redeploy/packet.js <test account> packet.json, or --serve packet.json']);
    });

    it('says so when another page is still running', async () => {
      expect((await run([TEST_ACCOUNT, file])).code).to.equal(0);
      const first = start(['--serve', file]);
      // If something else holds the port here, the first one stops for the reason that is tested.
      await Promise.race([first.closed, new Promise((resolve) => { first.child.stdout.once('data', resolve); })]);
      const { code, stderr } = await run(['--serve', file]);
      expect(code).to.equal(1);
      expect(stderr).to.match(/^listen EADDRINUSE: address already in use 127\.0\.0\.1:8129\s*$/);
    });
  });
});
