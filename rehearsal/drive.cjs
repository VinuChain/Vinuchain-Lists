// Rehearses the redeploy packet (#129) in its own order, through the real signing page, on a local
// fork of testnet. Nothing reaches the real chain: the public RPCs are only reachable through a proxy
// that allows reads, and transactions are only ever sent to 127.0.0.1. There is no key anywhere.
//   node rehearsal/drive.cjs [--safety-only]
const assert = require('assert/strict');
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { Contract, Interface, JsonRpcProvider, getCreateAddress, id, toQuantity } = require('ethers');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(__dirname, 'out');
const TESTNET = 'https://testnet-rpc.vinuchain.org';
const MAINNET = 'https://rpc.vinuchain.org'; // only for the VC price in the VinuSwap pools
const FORK = 'http://127.0.0.1:8546';
const PAGE = 'http://127.0.0.1:8129/';
const record = JSON.parse(fs.readFileSync(path.join(ROOT, 'contracts/vns/deployment-testnet.json'), 'utf8'));
const ADMIN = record.roleOwners.namespaceAdmin.address;
const UPDATER = record.roleOwners.oracleUpdater.address;

// Every check has to run, in this order. A missing one fails the job.
const CHECKS = [
  'a send to a non-local address is refused',
  'the read-only proxy refuses sends and forwards none',
  'the code under test is exactly the pull request',
  'the live chain is 206 and the admin nonce is the one the record expects',
  'the fork starts at the pinned block with the same nonces',
  'the packet builds and its addresses match the record',
  'the page refuses a wrong account, chain and nonce, and a pending transaction',
  'rejecting in the wallet sends nothing, and the page recovers',
  'steps 1-4 deploy the contracts at the expected addresses',
  'after a reload the page continues at step 5',
  'steps 5-9 hand over the oracle and allow the new controller',
  'the page refuses step 10 without the tick, and before the updater has written',
  'the updater script writes to the new oracle, and the health check passes',
  'the page still refuses step 10 before a name is registered on the new controller',
  'a name can be registered on the new controller, and still on the old one',
  'rollback A leaves only the old controller working',
  'steps 10-13 leave only the new controller working',
  'rollback B restores the old controller',
  'rollback B and then A leave only the old controller working',
];
const passed = [];
async function check(name, run) {
  assert.equal(name, CHECKS[passed.length], 'checks out of order');
  await run();
  passed.push(name);
  console.log(`PASS ${passed.length}/${CHECKS.length} ${name}`);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

async function post(url, method, params) {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const { result, error } = await response.json();
  if (error) throw Object.assign(new Error(`${method}: ${error.message}`), { rpc: error });
  return result;
}

// The only way this driver sends a transaction.
// `margin` is added to the estimate, in percent.
async function send(url, tx, margin = 0) {
  if (new URL(url).hostname !== '127.0.0.1') throw new Error('Refused: transactions go to 127.0.0.1 only');
  const estimate = Number(await post(url, 'eth_estimateGas', [tx]));
  const gas = toQuantity(Math.ceil((estimate * (100 + margin)) / 100));
  const hash = await post(url, 'eth_sendTransaction', [{ ...tx, gas }]);
  const receipt = await post(url, 'eth_getTransactionReceipt', [hash]);
  assert.equal(Number(receipt.status), 1, `${hash} reverted`);
  receipt.estimate = estimate;
  return receipt;
}
const fork = (method, ...params) => post(FORK, method, params);

const READS = new Set([
  'eth_blockNumber', 'eth_call', 'eth_chainId', 'eth_feeHistory', 'eth_gasPrice', 'eth_getBalance',
  'eth_getBlockByHash', 'eth_getBlockByNumber', 'eth_getCode', 'eth_getLogs', 'eth_getStorageAt',
  'eth_getTransactionByHash', 'eth_getTransactionCount', 'eth_getTransactionReceipt',
  'eth_maxPriorityFeePerGas', 'net_version', 'web3_clientVersion',
]);
const proxies = [];
async function readOnlyProxy(upstream) {
  const stats = { forwarded: 0, refused: [] };
  const server = http.createServer(async (req, res) => {
    let body = '';
    for await (const chunk of req) body += chunk;
    const reply = (value) => res.setHeader('content-type', 'application/json').end(JSON.stringify(value));
    let request;
    try {
      request = JSON.parse(body);
      const bad = [].concat(request).map((r) => r.method).filter((method) => !READS.has(method));
      if (bad.length) {
        stats.refused.push(...bad);
        return reply({ jsonrpc: '2.0', id: request.id ?? null, error: { code: -32601, message: `Refused: read-only proxy (${bad})` } });
      }
      stats.forwarded += 1;
      const answer = await fetch(upstream, { method: 'POST', headers: { 'content-type': 'application/json' }, body, signal: AbortSignal.timeout(20_000) });
      return res.setHeader('content-type', 'application/json').end(await answer.text());
    } catch (error) {
      return reply({ jsonrpc: '2.0', id: request?.id ?? null, error: { code: -32000, message: `proxy: ${error.message}` } });
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  proxies.push(server);
  return { url: `http://127.0.0.1:${server.address().port}`, stats };
}

const children = [];
function start(command, args, options, log) {
  const child = spawn(command, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  const file = fs.createWriteStream(path.join(OUT, log));
  child.stdout.pipe(file);
  child.stderr.pipe(fs.createWriteStream(path.join(OUT, `${log}.err`)));
  children.push(child);
  return child;
}
async function until(what, probe, tries = 90) {
  for (let i = 0; i < tries; i += 1) {
    if (await probe().catch(() => false)) return;
    await sleep(1000);
  }
  throw new Error(`Timed out waiting for ${what}`);
}

const registration = 'tuple(string label, address owner, uint256 duration, bytes32 secret, address resolver, bytes[] data, uint8 reverseRecord, bytes32 referrer)';
const abi = new Interface([
  'function controllers(address) view returns (bool)',
  'function owner() view returns (address)',
  'function ownerOf(uint256) view returns (address)',
  'function updatedAt() view returns (uint256)',
  'function source() view returns (string)',
  'function minCommitmentAge() view returns (uint256)',
  'function rentPrice(string, uint256) view returns (tuple(uint256 base, uint256 premium))',
  `function makeCommitment(${registration}) view returns (bytes32)`,
  'function commit(bytes32)',
  `function register(${registration}) payable`,
]);
const REGISTRARS = ['VNSBaseRegistrar', 'NameWrapper', 'ReverseRegistrar', 'DefaultReverseRegistrar'].map((name) => record.contracts[name].address);
const BUYER = '0x00000000000000000000000000000000000ca11e';
let names = 0;

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const testnet = await readOnlyProxy(TESTNET);
  const mainnet = await readOnlyProxy(MAINNET);

  // The parameters are empty, so even a broken guard could send nothing.
  await check('a send to a non-local address is refused', () => assert.rejects(send(TESTNET, {}), /Refused: transactions go to 127\.0\.0\.1 only/));
  await check('the read-only proxy refuses sends and forwards none', async () => {
    for (const { url, stats } of [testnet, mainnet]) {
      for (const method of ['eth_sendTransaction', 'eth_sendRawTransaction']) {
        await assert.rejects(post(url, method, []), /Refused: read-only proxy/);
      }
      assert.equal(stats.forwarded, 0);
      assert.equal(stats.refused.length, 2);
      stats.refused.length = 0;
    }
  });
  if (process.argv.includes('--safety-only')) return;

  await check('the code under test is exactly the pull request', () => {
    const git = (...args) => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim().split('\n');
    const head = process.env.PACKET_HEAD;
    assert.match(head, /^[0-9a-f]{40}$/);
    const other = git('diff', '--name-only', head, 'HEAD').filter((file) => !file.startsWith('rehearsal/') && file !== '.github/workflows/rehearse-129.yml');
    assert.deepEqual(other, []);
    console.log(`#160 head: ${head}`);
  });

  let live;
  await check('the live chain is 206 and the admin nonce is the one the record expects', async () => {
    const read = (method, ...params) => post(testnet.url, method, params);
    const expected = [...Array(1000).keys()].find((nonce) => same(getCreateAddress({ from: ADMIN, nonce }), record.oracleStack.newUsdOracle));
    assert.ok(expected !== undefined, 'the record names an oracle that the admin cannot deploy');
    const nonce = async (who, tag) => Number(await read('eth_getTransactionCount', who, tag));
    live = {
      chainId: Number(await read('eth_chainId')),
      block: Number(await read('eth_blockNumber')) - 5,
      admin: await nonce(ADMIN, 'latest'),
      updater: await nonce(UPDATER, 'latest'),
    };
    console.log(`Chain ${live.chainId}, fork block ${live.block}, admin nonce ${live.admin} (record expects ${expected}), updater nonce ${live.updater}`);
    assert.equal(live.chainId, 206);
    assert.equal(live.admin, expected, `THE ADMIN'S LIVE NONCE HAS MOVED: it is ${live.admin}, but the packet's addresses need ${expected}. Build a new packet and update #160`);
    assert.equal(await nonce(ADMIN, 'pending'), expected, 'the admin has a pending transaction');
  });

  await check('the fork starts at the pinned block with the same nonces', async () => {
    start(process.execPath, [path.join(path.dirname(require.resolve('hardhat/package.json')), 'dist/src/cli.js'), 'node', '--port', '8546'], {
      cwd: __dirname, env: { ...process.env, FORK_SOURCE: testnet.url, FORK_BLOCK: String(live.block) },
    }, 'fork.log');
    await until('the fork', async () => (await fork('eth_chainId')) !== undefined);
    assert.equal(Number(await fork('eth_chainId')), 206);
    assert.equal(Number(await fork('eth_blockNumber')), live.block);
    await fork('evm_mine'); // reads at the fork block itself need the real chain's hardfork history
    assert.equal(Number(await fork('eth_getTransactionCount', ADMIN, 'latest')), live.admin);
    for (const who of [ADMIN, UPDATER, BUYER]) await fork('hardhat_impersonateAccount', who);
    await fork('hardhat_setBalance', BUYER, toQuantity(10n ** 25n));
  });

  const provider = new JsonRpcProvider(FORK, 206, { staticNetwork: true, cacheTimeout: -1 });
  const at = (address) => new Contract(address, abi, provider);
  // As in the scheduled workflow, so a rate-limited CoinGecko can't stop the rehearsal.
  const scriptEnv = {
    ...process.env, VNS_ORACLE_RPC_URL: FORK, VNS_ORACLE_RPC_URLS: FORK, VNS_PRICE_RPC_URLS: mainnet.url,
    VNS_ORACLE_ALLOW_SINGLE_SOURCE: '1', VNS_ORACLE_REQUIRE_POOL_GUARD: '0',
  };
  // The proxies run in this process, so scripts that use them must not block it.
  const runScript = (args, env, log) => new Promise((resolve, reject) => {
    const child = start(process.execPath, args, { cwd: ROOT, env: { ...scriptEnv, ...env } }, log);
    child.on('close', (code) => setTimeout(() => {
      if (!code) return resolve();
      const tail = [log, `${log}.err`].map((file) => fs.readFileSync(path.join(OUT, file), 'utf8').slice(-800)).join('\n');
      return reject(new Error(`${args.join(' ')} exited ${code}: ${tail}`));
    }, 200));
  });

  const packetFile = path.join(OUT, 'packet.json');
  let packet;
  await check('the packet builds and its addresses match the record', async () => {
    await runScript(['scripts/vns-redeploy/packet.js'], {}, 'packet.json');
    packet = JSON.parse(fs.readFileSync(packetFile, 'utf8'));
    assert.equal(packet.steps.length, 13);
    assert.equal(packet.steps[0].nonce, live.admin);
    for (const [name, row] of Object.entries({ oracle: 'VinuUsdOracle', premium: 'ExponentialPremiumPriceOracle', controller: 'VNSRegistrarController', bulk: 'VNSBulkRenewal' })) {
      assert.ok(same(packet.addresses[name], record.contracts[row].address), name);
    }
  });
  const { oracle, controller, oldController } = packet.addresses;
  start(process.execPath, ['scripts/vns-redeploy/packet.js', '--serve', packetFile], { cwd: ROOT, env: process.env }, 'serve.log');
  await until('the signing page', async () => (await fetch(PAGE)).ok, 20);

  // The stand-in wallet: it answers like a browser wallet and passes requests to the fork.
  const faults = {};
  const signed = [];
  async function wallet(method, params) {
    if (method === 'eth_requestAccounts') return [faults.account ?? ADMIN];
    if (method === 'eth_chainId' && faults.chain) return faults.chain;
    if (method === 'eth_getTransactionCount' && faults[params[1]]) return faults[params[1]];
    if (method !== 'eth_sendTransaction') {
      assert.ok(READS.has(method) || method === 'eth_estimateGas', `the page asked for ${method}`);
      return post(FORK, method, params);
    }
    if (faults.reject) throw new Error('User rejected the request.');
    const step = packet.steps[signed.length];
    const { gas, ...tx } = params[0];
    assert.deepEqual([tx, params.length], [{ from: ADMIN, ...(step.to && { to: step.to }), data: step.data, value: step.value }, 1]);
    assert.equal(Number(gas), Math.ceil(Number(await fork('eth_estimateGas', tx)) * 1.25), 'the page must ask for 25% above the estimate');
    const receipt = await send(FORK, tx, 25);
    signed.push({ step: step.step, title: step.title, gas: Number(receipt.gasUsed) });
    return receipt.transactionHash;
  }

  const { launch } = await import('puppeteer-core');
  const browser = await launch({
    executablePath: process.env.CHROME || '/usr/bin/google-chrome',
    args: ['--no-sandbox', '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1'],
  });
  children.push({ kill: () => browser.close().catch(() => {}) });
  const page = await browser.newPage();
  await page.setViewport({ width: 900, height: 1100 });
  await page.exposeFunction('rehearsalWallet', async (method, params) => {
    try { return { result: await wallet(method, params) }; } catch (error) { return { error: error.message }; }
  });
  await page.evaluateOnNewDocument(() => {
    window.ethereum = {
      async request({ method, params = [] }) {
        const { result, error } = await window.rehearsalWallet(method, params);
        if (error) throw new Error(error);
        return result;
      },
    };
  });
  const ready = () => page.waitForFunction(() => {
    const button = document.getElementById('go');
    return !button.disabled || button.textContent === 'Done';
  }, { timeout: 60_000 });
  const text = (selector) => page.$eval(selector, (element) => element.textContent);
  const load = async () => { await page.goto(PAGE); await ready(); };
  const press = async () => { await page.click('#go'); await ready(); return text('#status'); };
  const shot = async (name) => {
    for (const value of ['light', 'dark']) {
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value }]);
      await page.screenshot({ path: path.join(OUT, `${name}-${value}.png`), fullPage: true });
    }
  };
  const signTo = async (last) => {
    while (signed.length < last) {
      const n = signed.length;
      assert.equal(await text('#go'), `Sign step ${n + 1} of 13`);
      assert.match(await press(), n + 1 === 13 ? /^All steps are done/ : new RegExp(`^${n + 1} of 13 steps done and checked`));
      assert.equal(signed.length, n + 1);
    }
  };

  await check('the page refuses a wrong account, chain and nonce, and a pending transaction', async () => {
    await load();
    const n = live.admin;
    for (const [fault, message] of [
      [{ account: BUYER }, /^Stopped: Switch the wallet to 0x/],
      [{ chain: '0xcf' }, /^Stopped: Switch the wallet to chain 206; it is on 207/],
      [{ latest: toQuantity(n - 1), pending: toQuantity(n - 1) }, /outside this packet/],
      [{ latest: toQuantity(n + 14), pending: toQuantity(n + 14) }, /outside this packet/],
      [{ latest: toQuantity(n + 1), pending: toQuantity(n + 1) }, /^Stopped: Step 1: no contract at/],
      [{ latest: toQuantity(n), pending: toQuantity(n + 1) }, /still pending/],
    ]) {
      Object.assign(faults, fault);
      assert.match(await press(), message);
      for (const key of Object.keys(faults)) delete faults[key];
    }
    assert.equal(Number(await fork('eth_getTransactionCount', ADMIN, 'latest')), n);
  });

  await check('rejecting in the wallet sends nothing, and the page recovers', async () => {
    assert.match(await press(), /^0 of 13 steps done/);
    await shot('1-first-step');
    faults.reject = true;
    assert.match(await press(), /^Stopped: User rejected/);
    delete faults.reject;
    assert.equal(Number(await fork('eth_getTransactionCount', ADMIN, 'latest')), live.admin);
    assert.match(await press(), /^0 of 13 steps done/);
  });

  await check('steps 1-4 deploy the contracts at the expected addresses', async () => {
    await signTo(4);
    for (const step of packet.steps.slice(0, 4)) assert.notEqual(await fork('eth_getCode', step.creates, 'latest'), '0x');
  });

  await check('after a reload the page continues at step 5', async () => {
    await load();
    assert.match(await press(), /^4 of 13 steps done and checked/);
  });

  const allowed = async (who) => Promise.all(REGISTRARS.map((registrar) => at(registrar).controllers(who)));
  const state = async (expectNew, expectOld) => {
    assert.deepEqual(await allowed(controller), Array(4).fill(expectNew), 'new controller');
    assert.deepEqual(await allowed(oldController), Array(4).fill(expectOld), 'old controller');
  };
  await check('steps 5-9 hand over the oracle and allow the new controller', async () => {
    await signTo(9);
    assert.ok(same(await at(oracle).owner(), UPDATER));
    await state(true, true);
  });

  await check('the page refuses step 10 without the tick, and before the updater has written', async () => {
    assert.equal(await text('#go'), 'Sign step 10 of 13');
    await shot('2-gate');
    assert.match(await press(), /^Stopped: Tick the box first/);
    assert.match(await press(), /^9 of 13 steps done/);
    await page.click('#gate input');
    assert.match(await press(), /^Stopped: The updater has not written to the new oracle yet/);
    assert.equal(signed.length, 9);
  });

  await check('the updater script writes to the new oracle, and the health check passes', async () => {
    // First by hand, as in the runbook, then as the schedule does it, which also checks the
    // 24-hour limit against the new oracle's own events.
    for (const scheduled of ['0', '1']) {
      const before = await at(oracle).updatedAt();
      await runScript(['-r', './rehearsal/impersonate-updater.cjs', 'scripts/update-vns-oracle.js', '--send'], {
        VNS_USD_ORACLE_ADDRESS: oracle, VNS_ORACLE_PRIVATE_KEY: 'no-key', REHEARSAL_UPDATER: UPDATER,
        VNS_ORACLE_SCHEDULED: scheduled,
      }, `update-${scheduled}.log`);
      assert.ok((await at(oracle).updatedAt()) > before);
      const source = await at(oracle).source();
      console.log(`  ${scheduled === '1' ? 'scheduled' : 'manual'} update: source ${source}`);
      assert.equal(source.endsWith('+manual'), scheduled === '0');
    }
    await runScript(['scripts/check-vns-oracle.js'], { VNS_USD_ORACLE_ADDRESS: oracle }, 'check.log');
  });

  const YEAR = 365n * 86_400n;
  async function register(where, works) {
    names += 1;
    const label = `rehearsal-129-${names}`;
    const request = [label, BUYER, YEAR, id(label), '0x0000000000000000000000000000000000000000', [], 0, `0x${'00'.repeat(32)}`];
    const contract = at(where);
    const { base, premium } = await contract.rentPrice(label, YEAR); // so a stale price can't pass for a refusal
    const commitment = await contract.makeCommitment(request);
    await send(FORK, { from: BUYER, to: where, data: abi.encodeFunctionData('commit', [commitment]) }, 20);
    await fork('evm_increaseTime', Number(await contract.minCommitmentAge()) + 1);
    await fork('evm_mine');
    const tx = { from: BUYER, to: where, value: toQuantity(base + premium), data: abi.encodeFunctionData('register', [request]) };
    if (!works) {
      await assert.rejects(send(FORK, tx), /eth_estimateGas: .*revert/i);
      return;
    }
    const receipt = await send(FORK, tx, 20);
    console.log(`  registered ${label}: gas used ${Number(receipt.gasUsed)}, estimate ${receipt.estimate}`);
    assert.ok(same(await at(REGISTRARS[0]).ownerOf(BigInt(id(label))), BUYER));
  }
  const works = async (onNew, onOld) => {
    await state(onNew, onOld);
    await register(controller, onNew);
    await register(oldController, onOld);
  };
  const rollback = async (name) => {
    for (const { to, data, value } of packet.rollback[name]) await send(FORK, { from: ADMIN, to, data, value });
  };

  await check('the page still refuses step 10 before a name is registered on the new controller', async () => {
    await register(oldController, true); // must not count
    assert.match(await press(), /^9 of 13 steps done/);
    await page.click('#gate input');
    assert.match(await press(), /^Stopped: No name has been registered on the new controller yet/);
    assert.equal(signed.length, 9);
  });

  await check('a name can be registered on the new controller, and still on the old one', () => works(true, true));

  await check('rollback A leaves only the old controller working', async () => {
    const snapshot = await fork('evm_snapshot');
    await rollback('revokeNewController');
    await works(false, true);
    assert.equal(await fork('evm_revert', snapshot), true);
  });

  await check('steps 10-13 leave only the new controller working', async () => {
    await load();
    assert.match(await press(), /^9 of 13 steps done/);
    await page.click('#gate input');
    await signTo(13);
    await shot('3-done');
    await works(true, false);
  });

  await check('rollback B restores the old controller', async () => {
    await rollback('restoreOldController');
    await works(true, true);
  });

  await check('rollback B and then A leave only the old controller working', async () => {
    await rollback('revokeNewController');
    await works(false, true);
  });

  assert.deepEqual(testnet.stats.refused, []);
  assert.deepEqual(mainnet.stats.refused, []);
  assert.deepEqual(signed.map((s) => s.step), [...Array(13).keys()].map((i) => i + 1));
  assert.deepEqual(passed, CHECKS, 'not every check ran');
  const table = ['| Step | Transaction | Gas |', '|---|---|---|', ...signed.map((s) => `| ${s.step} | ${s.title} | ${s.gas.toLocaleString('en-US')} |`),
    `| | Total | ${signed.reduce((sum, s) => sum + s.gas, 0).toLocaleString('en-US')} |`].join('\n');
  const summary = `All ${CHECKS.length} checks passed on #160 head ${process.env.PACKET_HEAD}, chain 206, fork block ${live.block}, admin nonce ${live.admin}, updater nonce ${live.updater}.\n\n${table}\n`;
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
}

main().catch((error) => {
  process.exitCode = 1;
  console.error(`FAIL after ${passed.length}/${CHECKS.length} checks, in: ${CHECKS[passed.length] ?? 'the final check'}\n${error.stack}`);
  const log = path.join(OUT, 'fork.log');
  // The node prints its well-known development keys at startup; keep them out of the log.
  if (fs.existsSync(log)) console.error(fs.readFileSync(log, 'utf8').split('\n').filter((line) => !/private key|account #/i.test(line)).slice(-40).join('\n'));
}).finally(() => {
  for (const child of children) child.kill();
  for (const server of proxies) server.close();
  setTimeout(() => process.exit(), 2000).unref();
});
