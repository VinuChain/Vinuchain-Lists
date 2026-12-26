// Rehearses the redeploy packet (#129) in its own order, through the real signing page, on a local
// fork of testnet. Nothing reaches the real chain: the public RPCs are only reachable through a proxy
// that allows reads, and transactions are only ever sent to 127.0.0.1. There is no key anywhere.
//   node rehearsal/drive.cjs [--safety-only]
const assert = require('assert/strict');
const { execFileSync, spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { Contract, Interface, JsonRpcProvider, getCreateAddress, id, keccak256, namehash, toQuantity } = require('ethers');
const { toOracleSourceTag } = require('../scripts/update-vns-oracle');

const ROOT = path.join(__dirname, '..');
const OUT = path.join(__dirname, 'out');
const TESTNET = 'https://testnet-rpc.vinuchain.org';
const MAINNET = 'https://rpc.vinuchain.org'; // only for the VC price in the VinuSwap pools
const FORK = 'http://127.0.0.1:8546';
const PAGE = 'http://127.0.0.1:8129/';
const HOUR = 3600;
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
  'the old oracle gets an update, as on the day',
  'no packet is built with a pool-only price, other limits, or the admin as the test account',
  'the packet builds and its addresses match the record',
  'a packet file that was changed is not served',
  'the page refuses a wrong account, chain and nonce, and a pending transaction',
  'rejecting in the wallet sends nothing, a transaction that never arrives stops the page, and it recovers',
  'steps 1-4 deploy the contracts with the expected address, code hash, limits and price',
  'after a reload the page continues at step 5, and the test registration waits for step 9',
  'steps 5-9 hand over the oracle and allow the new controller, despite a reverted step and an unrelated transaction',
  'the page refuses step 10 without the tick, and before the updater has written',
  'an update sent by hand works with the settings of a run by hand, and does not open step 10',
  'an update with an unknown source does not open step 10',
  'after 12 hours the new controller stops quoting, and an update starts it again',
  'an update that counts as scheduled works, and the health check passes',
  'the page refuses step 10 when the new price has less than 6 hours left',
  'the page refuses step 10 before a name is registered on the new controller',
  'the test account registers the test name through the page',
  'a name can be registered on the new controller, and still on the old one',
  'a name with a resolver and both reverse records registers, renews, and renews in bulk',
  'from step 9, the rollback withdraws the new controller, but not while the old price is too old',
  'steps 10-13 leave only the new controller working',
  'from step 13, the rollback restores the old controller first',
  'the old oracle takes an update again, and then the new controller can be withdrawn',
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
  'function nameExpires(uint256) view returns (uint256)',
  'function latestAnswer() view returns (int256)',
  'function updatedAt() view returns (uint256)',
  'function source() view returns (string)',
  'function latestStoredAnswer() view returns (int256)',
  'function maxAge() view returns (uint256)',
  'function minAnswer() view returns (int256)',
  'function maxAnswer() view returns (int256)',
  'function maxChangeBps() view returns (uint256)',
  'function usdOracle() view returns (address)',
  'function prices() view returns (address)',
  'function resolver(bytes32) view returns (address)',
  'function setLatestAnswer(int256, string)',
  'function name(bytes32) view returns (string)',
  'function nameForAddr(address) view returns (string)',
  'function minCommitmentAge() view returns (uint256)',
  'function rentPrice(string, uint256) view returns (tuple(uint256 base, uint256 premium))',
  `function makeCommitment(${registration}) view returns (bytes32)`,
  'function commit(bytes32)',
  `function register(${registration}) payable`,
  'function renew(string, uint256, bytes32) payable',
  'function renewAll(string[], uint256, bytes32) payable',
]);
const REGISTRARS = ['VNSBaseRegistrar', 'NameWrapper', 'ReverseRegistrar', 'DefaultReverseRegistrar'].map((name) => record.contracts[name].address);
const BUYER = '0x00000000000000000000000000000000000cA11E';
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
  // The workflow's settings. Only a scheduled run allows a single source.
  const scriptEnv = {
    ...process.env, VNS_ORACLE_RPC_URL: FORK, VNS_ORACLE_RPC_URLS: FORK, VNS_PRICE_RPC_URLS: mainnet.url,
    VNS_ORACLE_REQUIRE_POOL_GUARD: '0', VNS_ORACLE_MAX_DEVIATION_BPS: '500',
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

  // The real update script, with the settings of the workflow for a run by hand and for a scheduled one.
  const OLD_ORACLE = record.contracts.PreviousVinuUsdOracle.address;
  const update = async (address, how) => {
    const scheduled = how === 'scheduled' ? '1' : '0';
    const before = await at(address).updatedAt();
    await runScript(['-r', './rehearsal/impersonate-updater.cjs', 'scripts/update-vns-oracle.js', '--send'], {
      VNS_USD_ORACLE_ADDRESS: address, VNS_ORACLE_PRIVATE_KEY: 'no-key', REHEARSAL_UPDATER: UPDATER,
      VNS_ORACLE_SCHEDULED: scheduled, VNS_ORACLE_ALLOW_SINGLE_SOURCE: scheduled,
      // The old oracle is updated with the old record, which is on main before the merge and after a revert.
      ...(address === OLD_ORACLE && { VNS_EXPECTED_ORACLE_MAX_AGE_SECONDS: '86400' }),
    }, `update-${how}.log`);
    assert.ok((await at(address).updatedAt()) > before);
    const source = await at(address).source();
    console.log(`  ${how} update of ${address}: source ${source}`);
    assert.equal(source.endsWith('+manual'), how === 'manual');
  };
  const later = async (seconds) => {
    await fork('evm_increaseTime', seconds);
    await fork('evm_mine');
  };
  // Runs something and then puts the fork back as it was.
  const aside = async (run) => {
    const snapshot = await fork('evm_snapshot');
    await run();
    assert.equal(await fork('evm_revert', snapshot), true);
  };

  await check('the old oracle gets an update, as on the day', () => update(OLD_ORACLE, 'scheduled'));

  const packetFile = path.join(OUT, 'packet.json');
  const build = ['scripts/vns-redeploy/packet.js', BUYER, packetFile];
  await check('no packet is built with a pool-only price, other limits, or the admin as the test account', async () => {
    await assert.rejects(runScript(build, { VNS_ORACLE_DISABLE_COINGECKO: '1' }, 'no-coingecko.log'), /The start price must come from CoinGecko/);
    await assert.rejects(runScript(build, { VNS_ORACLE_MAX_AGE_SECONDS: '3600' }, 'other-limits.log'), /The oracle limits differ/);
    await assert.rejects(runScript([build[0], ADMIN, packetFile], {}, 'admin-test.log'), /must not be the admin/);
    assert.equal(fs.existsSync(packetFile), false);
  });

  let packet;
  await check('the packet builds and its addresses match the record', async () => {
    // CoinGecko sometimes refuses GitHub's addresses for a while.
    for (let tries = 1; ; tries += 1) {
      try { await runScript(build, {}, 'packet.log'); break; } catch (error) {
        if (tries === 8 || !/must come from CoinGecko/.test(error.message)) throw error;
        console.log('  no price from CoinGecko; trying again in 30 seconds');
        await sleep(30_000);
      }
    }
    console.log(fs.readFileSync(path.join(OUT, 'packet.log.err'), 'utf8').replace(/^/gm, '  '));
    packet = JSON.parse(fs.readFileSync(packetFile, 'utf8'));
    assert.equal(packet.steps.length, 13);
    assert.equal(packet.steps[0].nonce, live.admin);
    assert.match(packet.price.source, /^coingecko/);
    for (const [name, row] of Object.entries({ oracle: 'VinuUsdOracle', premium: 'ExponentialPremiumPriceOracle', controller: 'VNSRegistrarController', bulk: 'VNSBulkRenewal', oldOracle: 'PreviousVinuUsdOracle', oldController: 'PreviousVNSRegistrarController' })) {
      assert.ok(same(packet.addresses[name], record.contracts[row].address), name);
    }
  });
  await check('a packet file that was changed is not served', async () => {
    for (const [message, change] of [
      [/built from another version of this code\. Build it again/, (p) => { p.steps[4].data = p.steps[4].data.replace(UPDATER.slice(2).toLowerCase(), BUYER.slice(2).toLowerCase()); }],
      [/built from another version of this code\. Build it again/, (p) => { p.answerUpdatedTopic = p.nameRegisteredTopic; }],
      [/Step 1: the code differs/, (p) => { p.steps[0].code = p.steps[1].code; }],
      [/Step 3: the code differs/, (p) => { delete p.steps[2].code; }],
    ]) {
      const changed = structuredClone(packet);
      change(changed);
      assert.notDeepEqual(changed, packet);
      const file = path.join(OUT, 'changed.json');
      fs.writeFileSync(file, JSON.stringify(changed));
      await assert.rejects(runScript(['scripts/vns-redeploy/packet.js', '--serve', file], {}, 'changed.log'), message);
    }
  });
  const { oracle, premium, controller, bulk, oldController } = packet.addresses;
  start(process.execPath, ['scripts/vns-redeploy/packet.js', '--serve', packetFile], { cwd: ROOT, env: process.env }, 'serve.log');
  await until('the signing page', async () => (await fetch(PAGE)).ok, 20);

  // The stand-in wallet: it answers like a browser wallet and passes requests to the fork.
  const faults = {};
  // What the page is expected to ask for next, one list per page.
  const runs = {
    redeploy: { hash: '', from: ADMIN, steps: packet.steps, signed: [] },
    testName: { hash: '#test-name', from: BUYER, steps: packet.testName.steps, signed: [] },
    rollback: { hash: '#rollback', from: ADMIN, steps: packet.rollback, signed: [] },
  };
  let run = runs.redeploy;
  const asked = []; // what the page said when it asked the wallet
  async function wallet(method, params) {
    if (method === 'eth_requestAccounts') return [faults.account ?? run.from];
    if (method === 'eth_chainId' && faults.chain) return faults.chain;
    if (method === 'eth_getTransactionCount' && faults[params[1]]) return faults[params[1]];
    if (method !== 'eth_sendTransaction') {
      assert.ok(READS.has(method) || method === 'eth_estimateGas', `the page asked for ${method}`);
      return post(FORK, method, params);
    }
    asked.push(await page.$eval('#status', (element) => element.textContent));
    if (faults.lost) return `0x${'11'.repeat(32)}`;
    if (faults.reject) throw 'User rejected the request.'; // some wallets reject with a plain string
    const step = run.steps[run.signed.length];
    const { gas, value, ...tx } = params[0];
    assert.deepEqual([tx, params.length], [{
      from: run.from, ...(step.to && { to: step.to }), data: step.data, chainId: '0xce', nonce: await fork('eth_getTransactionCount', run.from, 'latest'),
    }, 1]);
    if (step.quote) {
      const { base, premium: extra } = await at(step.to).rentPrice(packet.testName.label, 28 * 86400);
      assert.equal(BigInt(value), ((base + extra) * 105n) / 100n);
      console.log(`  the test name costs ${base + extra} wei`);
    } else assert.equal(value, step.value);
    // The estimate itself changes a little with the time of the next block.
    const margin = Number(gas) / Number(await fork('eth_estimateGas', { ...tx, value }));
    assert.ok(margin > 1.24 && margin < 1.26, `the page must ask for 25% above the estimate, not ${margin}`);
    if (faults.revert) { // mined, but out of gas
      await fork('eth_sendTransaction', { ...tx, value, gas: toQuantity(30_000) }).catch(() => {});
      return (await fork('eth_getBlockByNumber', 'latest', false)).transactions[0];
    }
    const receipt = await send(FORK, { ...tx, value }, 25);
    run.signed.push({ title: step.title, gas: Number(receipt.gasUsed) });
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
    try { return { result: await wallet(method, params) }; } catch (error) { return { error: error.message ?? error, plain: !error.message }; }
  });
  await page.evaluateOnNewDocument(() => {
    window.ethereum = {
      async request({ method, params = [] }) {
        const { result, error, plain } = await window.rehearsalWallet(method, params);
        if (error) throw plain ? error : new Error(error);
        return result;
      },
    };
  });
  const ready = () => page.waitForFunction(() => {
    const button = document.getElementById('go');
    return !button.disabled || button.textContent === 'Done';
  }, { timeout: 60_000 });
  const text = (selector) => page.$eval(selector, (element) => element.textContent);
  const load = async (which = runs.redeploy) => {
    run = which;
    await page.goto('about:blank');
    await page.goto(PAGE + run.hash);
    await ready();
  };
  const press = async () => { await page.click('#go'); await ready(); return text('#status'); };
  const tick = () => page.click('#gate input');
  const shot = async (name) => {
    for (const value of ['light', 'dark']) {
      await page.emulateMediaFeatures([{ name: 'prefers-color-scheme', value }]);
      await page.screenshot({ path: path.join(OUT, `${name}-${value}.png`), fullPage: true });
    }
  };
  const signTo = async (last) => {
    const all = run.steps.length;
    while (run.signed.length < last) {
      const n = run.signed.length;
      assert.equal(await text('#go'), `Sign step ${n + 1} of ${all}`);
      assert.match(await press(), n + 1 === all ? /^All steps are done/ : new RegExp(`^${n + 1} of ${all} steps done and checked`));
      assert.equal(run.signed.length, n + 1);
    }
  };

  await check('the page refuses a wrong account, chain and nonce, and a pending transaction', async () => {
    await load();
    const n = live.admin;
    for (const [fault, message] of [
      [{ account: BUYER }, /^Stopped: Switch the wallet to 0x/],
      [{ chain: '0xcf' }, /^Stopped: Switch the wallet to chain 206; it is on 207/],
      [{ latest: toQuantity(n - 1), pending: toQuantity(n - 1) }, new RegExp(`needs nonce ${n}, but the admin's nonce is ${n - 1}\\. .*check again in a minute\\. .*sign nothing and tell the agent`)],
      [{ latest: toQuantity(n + 1), pending: toQuantity(n + 1) }, new RegExp(`needs nonce ${n}, but the admin's nonce is ${n + 1}\\. .*check again in a minute\\. .*sign nothing else: .*packet can't be used any more`)],
      [{ latest: toQuantity(n), pending: toQuantity(n + 1) }, /still pending/],
    ]) {
      Object.assign(faults, fault);
      assert.match(await press(), message);
      for (const key of Object.keys(faults)) delete faults[key];
    }
    assert.equal(Number(await fork('eth_getTransactionCount', ADMIN, 'latest')), n);
  });

  // The wallet reports a transaction that never arrives. The page's five minutes pass at once.
  const loses = async (message) => {
    await page.evaluate(() => { const real = window.setTimeout; window.setTimeout = (run) => real(run, 0); });
    faults.lost = true;
    assert.match(await press(), message);
    delete faults.lost;
    await load(run);
    assert.match(await press(), new RegExp(`^${run.signed.length} of ${run.steps.length} steps done`));
  };
  await check('rejecting in the wallet sends nothing, a transaction that never arrives stops the page, and it recovers', async () => {
    assert.match(await press(), /^0 of 13 steps done/);
    await shot('1-first-step');
    faults.reject = true;
    assert.match(await press(), /^Stopped: User rejected/);
    delete faults.reject;
    assert.equal(Number(await fork('eth_getTransactionCount', ADMIN, 'latest')), live.admin);
    assert.match(await press(), /^0 of 13 steps done/);
    await loses(/^Stopped: No receipt after 5 minutes\. .*If you cancelled it, sign nothing else: .*this packet can't be used any more/);
  });

  await check('steps 1-4 deploy the contracts with the expected address, code hash, limits and price', async () => {
    await signTo(4);
    const info = JSON.parse(fs.readFileSync(path.join(ROOT, 'contracts/vns/info.json'), 'utf8'));
    for (const step of packet.steps.slice(0, 4)) {
      const row = info.contracts.find((c) => c.chainId === 206 && same(c.address, step.creates));
      assert.equal(keccak256(await fork('eth_getCode', step.creates, 'latest')), row.codeHash, row.name);
    }
    const o = at(oracle);
    assert.deepEqual([await o.maxAge(), await o.minAnswer(), await o.maxAnswer(), await o.maxChangeBps()], [43_200n, 1000n, 1_000_000n, 2000n]);
    assert.equal(await o.latestAnswer(), BigInt(Math.round(packet.price.usd * 1e8)));
    assert.equal(await o.source(), toOracleSourceTag(packet.price.source));
    assert.ok(same(await at(premium).usdOracle(), oracle));
    assert.ok(same(await at(controller).prices(), premium));
    for (const who of [oracle, premium, controller]) assert.ok(same(await at(who).owner(), ADMIN));
  });

  await check('after a reload the page continues at step 5, and the test registration waits for step 9', async () => {
    await load(runs.testName);
    assert.match(await press(), /^Stopped: Steps 1 to 9 of the redeploy come first/);
    await load();
    assert.match(await press(), /^4 of 13 steps done and checked/);
  });

  const allowed = async (who) => Promise.all(REGISTRARS.map((registrar) => at(registrar).controllers(who)));
  const state = async (expectNew, expectOld) => {
    assert.deepEqual(await allowed(controller), Array(4).fill(expectNew), 'new controller');
    assert.deepEqual(await allowed(oldController), Array(4).fill(expectOld), 'old controller');
  };
  await check('steps 5-9 hand over the oracle and allow the new controller, despite a reverted step and an unrelated transaction', async () => {
    await signTo(5);
    await send(FORK, { from: ADMIN, to: ADMIN, value: '0x0' });
    await signTo(6);
    await loses(/^Stopped: No receipt after 5 minutes\. If you sped it up or cancelled it in the wallet, that is fine: check again$/);
    faults.revert = true;
    assert.match(await press(), /^Stopped: "Allow the new controller on NameWrapper" reverted: 0x/);
    delete faults.revert;
    assert.match(await press(), /^6 of 13 steps done/);
    await signTo(9);
    assert.equal(Number(await fork('eth_getTransactionCount', ADMIN, 'latest')), live.admin + 11);
    assert.ok(same(await at(oracle).owner(), UPDATER));
    await state(true, true);
  });

  // Ticks the box and expects step 10 to stay closed.
  const refuses = async (message) => {
    await load();
    assert.match(await press(), /^9 of 13 steps done/);
    await tick();
    assert.match(await press(), message);
    assert.equal(runs.redeploy.signed.length, 9);
  };
  await check('the page refuses step 10 without the tick, and before the updater has written', async () => {
    assert.equal(await text('#go'), 'Sign step 10 of 13');
    await shot('2-gate');
    assert.match(await press(), /^Stopped: Tick the box first/);
    await refuses(/^Stopped: The updater has not written to the new oracle yet/);
  });

  await check('an update sent by hand works with the settings of a run by hand, and does not open step 10', async () => {
    await update(oracle, 'manual');
    await refuses(/^Stopped: Every update of the new oracle so far was sent by hand or has an unknown source \(coingecko[^,]*\+manual\)/);
  });
  await check('an update with an unknown source does not open step 10', () => aside(async () => {
    const answer = await at(oracle).latestStoredAnswer();
    for (const source of ['', 'Coingecko', 'coingecko ', 'coingecko+v3-spot+timer', 'someone else']) {
      await send(FORK, { from: UPDATER, to: oracle, data: abi.encodeFunctionData('setLatestAnswer', [answer, source]) });
    }
    await refuses(/^Stopped: Every update .* unknown source \(.*\+manual, , Coingecko, coingecko , coingecko\+v3-spot\+timer, someone else\)/);
  }));

  const quotes = (where) => at(where).rentPrice('some-name', 28 * 86400);
  await check('after 12 hours the new controller stops quoting, and an update starts it again', () => aside(async () => {
    await quotes(controller);
    await later(12 * HOUR + 60);
    await assert.rejects(quotes(controller), /revert/i);
    await update(oracle, 'manual');
    await quotes(controller);
  }));

  // GitHub's own schedule has these settings, and so will a timer (#158), if there is one.
  await check('an update that counts as scheduled works, and the health check passes', async () => {
    await update(oracle, 'scheduled');
    await runScript(['scripts/check-vns-oracle.js'], { VNS_USD_ORACLE_ADDRESS: oracle }, 'check.log');
  });

  await check('the page refuses step 10 when the new price has less than 6 hours left', () => aside(async () => {
    await later(7 * HOUR);
    await refuses(/^Stopped: The new oracle's price must stay valid for at least 6 hours; it has [45]\.\d/);
  }));

  const YEAR = 365n * 86_400n;
  const NONE = `0x${'00'.repeat(32)}`;
  async function register(where, works, { resolver = `0x${'00'.repeat(20)}`, reverseRecord = 0 } = {}) {
    names += 1;
    const label = `rehearsal-129-${names}`;
    const request = [label, BUYER, YEAR, id(label), resolver, [], reverseRecord, NONE];
    const contract = at(where);
    const { base, premium: extra } = await contract.rentPrice(label, YEAR); // so a stale price can't pass for a refusal
    const commitment = await contract.makeCommitment(request);
    await send(FORK, { from: BUYER, to: where, data: abi.encodeFunctionData('commit', [commitment]) }, 20);
    await later(Number(await contract.minCommitmentAge()) + 1);
    const tx = { from: BUYER, to: where, value: toQuantity(base + extra), data: abi.encodeFunctionData('register', [request]) };
    if (!works) {
      await assert.rejects(send(FORK, tx), /eth_estimateGas: .*revert/i);
      return label;
    }
    const receipt = await send(FORK, tx, 20);
    console.log(`  registered ${label}: gas used ${Number(receipt.gasUsed)}, estimate ${receipt.estimate}`);
    assert.ok(same(await at(REGISTRARS[0]).ownerOf(BigInt(id(label))), BUYER));
    return label;
  }
  const works = async (onNew, onOld) => {
    await state(onNew, onOld);
    await register(controller, onNew);
    await register(oldController, onOld);
  };

  await check('the page refuses step 10 before a name is registered on the new controller', async () => {
    await register(oldController, true); // must not count
    await refuses(/^Stopped: No name has been registered on the new controller yet/);
  });

  await check('the test account registers the test name through the page', async () => {
    await load(runs.testName);
    faults.account = ADMIN;
    assert.match(await press(), new RegExp(`^Stopped: Switch the wallet to ${BUYER}`, 'i'));
    delete faults.account;
    assert.match(await press(), /^0 of 2 steps done/);
    await shot('3-test-name');
    const before = BigInt(await fork('eth_getBalance', BUYER, 'latest'));
    await signTo(1);
    // A commitment lasts 24 hours. After that the page asks for it again.
    await aside(async () => {
      await later(24 * HOUR);
      assert.match(await press(), /^0 of 2 steps done/);
      run.signed.length = 0;
      await signTo(1);
    });
    assert.match(await press(), /^Stopped: The commitment must be more than 60 seconds old/);
    await later(61);
    assert.match(await press(), /^1 of 2 steps done/);
    await signTo(2);
    assert.equal(asked.filter((line) => /It sends 1\d\d\d\.\d+ VC/.test(line)).length, 1, 'the page must show what the registration sends');
    assert.ok(same(await at(REGISTRARS[0]).ownerOf(BigInt(id(packet.testName.label))), BUYER));
    console.log(`  spent with gas: ${before - BigInt(await fork('eth_getBalance', BUYER, 'latest'))} wei`);
    await load(runs.testName);
    assert.match(await press(), /^All steps are done/);
  });

  await check('a name can be registered on the new controller, and still on the old one', () => works(true, true));

  let renewInBulk;
  await check('a name with a resolver and both reverse records registers, renews, and renews in bulk', async () => {
    const resolver = record.contracts.PublicResolver.address;
    const label = await register(controller, true, { resolver, reverseRecord: 3 });
    const name = `${label}.vinu`;
    assert.ok(same(await at(record.contracts.VNSRegistry.address).resolver(namehash(name)), resolver));
    assert.equal(await at(resolver).name(namehash(`${BUYER.slice(2).toLowerCase()}.addr.reverse`)), name);
    assert.equal(await at(REGISTRARS[3]).nameForAddr(BUYER), name);
    const expires = () => at(REGISTRARS[0]).nameExpires(BigInt(id(label)));
    const { base } = await at(controller).rentPrice(label, YEAR);
    const renewed = async (to, data) => {
      const before = await expires();
      await send(FORK, { from: BUYER, to, value: toQuantity(base * 2n), data }, 20);
      assert.equal(await expires(), before + YEAR);
    };
    await renewed(controller, abi.encodeFunctionData('renew', [label, YEAR, NONE]));
    renewInBulk = () => renewed(bulk, abi.encodeFunctionData('renewAll', [[label], YEAR, NONE]));
    await renewInBulk();
  });

  // Signs the last four steps of the rollback, which withdraw the new controller.
  const withdraw = async () => {
    assert.match(await press(), /^4 of 8 steps done/);
    await tick();
    runs.rollback.signed.length = 4;
    await signTo(8);
  };
  await check('from step 9, the rollback withdraws the new controller, but not while the old price is too old', () => aside(async () => {
    await load(runs.rollback);
    await later(19 * HOUR);
    assert.match(await press(), /^4 of 8 steps done.*\n.*Revoke the new controller on base registrar/);
    await shot('4-rollback');
    assert.match(await press(), /^Stopped: Tick the box first/);
    assert.match(await press(), /^4 of 8 steps done/);
    await tick();
    assert.match(await press(), /^Stopped: The old oracle's price must stay valid for at least 6 hours; it has [45]\.\d/);
    await state(true, true);
    await update(OLD_ORACLE, 'manual');
    await withdraw();
    await state(false, true);
    await update(oracle, 'manual'); // so that the refusal below isn't about the price
    await works(false, true);
  }));

  await check('steps 10-13 leave only the new controller working', async () => {
    await load();
    assert.match(await press(), /^9 of 13 steps done/);
    await tick();
    await signTo(13);
    await shot('5-done');
    await works(true, false);
    await renewInBulk(); // so it goes through the new controller
  });

  await check('from step 13, the rollback restores the old controller first', async () => {
    runs.rollback.signed.length = 0;
    await load(runs.rollback);
    assert.match(await press(), /^0 of 8 steps done.*\n.*Allow the old controller on base registrar/);
    await signTo(4);
    await works(true, true);
  });

  await check('the old oracle takes an update again, and then the new controller can be withdrawn', async () => {
    await later(23 * HOUR + 1800); // the old price is about to expire, and the new one has expired
    await update(OLD_ORACLE, 'manual');
    await load(runs.rollback);
    await withdraw();
    await update(oracle, 'manual');
    await works(false, true);
  });

  assert.deepEqual(testnet.stats.refused, []);
  assert.deepEqual(mainnet.stats.refused, []);
  const { signed } = runs.redeploy;
  assert.deepEqual(signed.map((s) => s.title), packet.steps.map((step) => step.title));
  assert.deepEqual(passed, CHECKS, 'not every check ran');
  const table = ['| Step | Transaction | Gas |', '|---|---|---|', ...signed.map((s, i) => `| ${i + 1} | ${s.title} | ${s.gas.toLocaleString('en-US')} |`),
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
