#!/usr/bin/env node
/**
 * Unsigned transaction packet for the testnet VNS oracle redeploy (issue #129, chain 206).
 *
 *   node scripts/vns-redeploy/packet.js <test account> packet.json    build it from the live chain
 *   node scripts/vns-redeploy/packet.js --serve packet.json    open the signing page
 *
 * Read-only: it never takes a key and never sends. The namespace admin signs each step in
 * their own wallet, through sign.html. The test account registers one name on the new
 * controller, so it needs VC and can't be the admin.
 *
 * The four contract addresses depend only on the admin's address and nonces, so the packet
 * pins the nonces of steps 1-4. If the admin sends anything else before step 4, build it again.
 */
const assert = require('assert/strict');
const { createHash } = require('crypto');
const fs = require('fs');
const http = require('http');
const path = require('path');
const { Interface, JsonRpcProvider, concat, formatEther, getAddress, getCreateAddress, id, keccak256 } = require('ethers');
const stack = require('../deploy-vns-oracle-stack');
const { assertChain, resolveVnsOraclePrice } = require('../update-vns-oracle');
const { hideRpcUrl } = require('../utils/rpc-origin');
const { exitWhenPrinted } = require('../utils/exit');

const CHAIN_ID = 206;
const RPC_URL = process.env.VNS_ORACLE_RPC_URL || 'https://testnet-rpc.vinuchain.org';
const PORT = 8129;
// Pinned: this branch's deployment record already names the new contracts as the active ones.
const OLD_CONTROLLER = '0x67f98dD44B88bE9fAB06e3b94C77EB2444E81695';
const OLD_ORACLE = '0xde7931dCA452Be9647e4AF13C92edCFac1f26d52';
const TEST_DURATION = 28 * 86400; // the controller's minimum
const USAGE = 'Usage: node scripts/vns-redeploy/packet.js <test account> packet.json, or --serve packet.json';
// What the updater writes as the source of an update that nobody started by hand (toOracleSourceTag).
const UNATTENDED_SOURCES = ['coingecko', 'coingecko+v3-spot', 'coingecko+v3-twap', 'coingecko-pool-advisory', 'v3-spot', 'v3-twap'];
const AnswerUpdated = '0x3a6572ea1297bf24b7675df92b4da4e352b3b5ed22760d3d646122465e1af623';

const abi = new Interface([
  'function owner() view returns (address)',
  'function prices() view returns (address)',
  'function usdOracle() view returns (address)',
  'function registrarController() view returns (address)',
  'function controllers(address) view returns (bool)',
  'function transferOwnership(address newOwner)',
  'function addController(address controller)',
  'function removeController(address controller)',
  'function setController(address controller, bool active)',
  'function latestStoredAnswer() view returns (int256)',
  'function updatedAt() view returns (uint256)',
  'function maxAge() view returns (uint256)',
]);
const controllerAbi = stack.factory('ETHRegistrarController').interface;
const readRecord = (file) => JSON.parse(fs.readFileSync(path.join(__dirname, '../../contracts/vns', file), 'utf8'));

// What the page shows for a call, to compare with the wallet.
const describe = (name, inputs, args) => [`${name}(`, ...inputs.map((input, i) => `  ${input.name || input.type}: ${args[i]}`), ')'];

/** All of the packet that follows from these inputs: the same ones always give the same packet. */
function assemble({ deployment, firstNonce, price, testAccount, block }) {
  const { contracts, roleOwners } = deployment;
  const admin = roleOwners.namespaceAdmin.address;
  const updater = roleOwners.oracleUpdater.address;
  const at = (name) => contracts[name].address;
  const [oracle, premium, controller, bulk] = [0, 1, 2, 3].map(
    (i) => getCreateAddress({ from: admin, nonce: firstNonce + i }),
  );
  const gate = 'The VNS app uses the new controller, and nobody restarted the run that updated the new oracle. This page can\'t check those two, so wait for the go-ahead. It does check that an update that isn\'t marked as sent by hand has reached the new oracle, that its price stays valid for at least 6 hours, and that a name has been registered on the new controller.';

  const create = (title, name, args, address) => {
    const { bytecode, interface: contract } = stack.factory(name);
    return {
      title,
      call: describe(`new ${name}`, contract.deploy.inputs, args),
      data: concat([bytecode, contract.encodeDeploy(args)]),
      creates: address,
    };
  };
  const call = (title, to, fn, args, view, viewArgs, expect) => ({
    title,
    to,
    call: describe(fn, abi.getFunction(fn).inputs, args),
    data: abi.encodeFunctionData(fn, args),
    check: {
      to,
      data: abi.encodeFunctionData(view, viewArgs),
      expect: abi.encodeFunctionResult(view, [expect]),
    },
  });

  const registrars = [
    ['base registrar', at('VNSBaseRegistrar')],
    ['NameWrapper', at('NameWrapper')],
    ['ReverseRegistrar', at('ReverseRegistrar')],
    ['DefaultReverseRegistrar', at('DefaultReverseRegistrar')],
  ];
  // The base registrar has addController/removeController; the other three have setController.
  const setController = (who, address, active) => registrars.map(([name, to], i) => {
    const title = `${active ? 'Allow' : 'Revoke'} the ${who} controller on ${name}`;
    return i === 0
      ? call(title, to, active ? 'addController' : 'removeController', [address], 'controllers', [address], active)
      : call(title, to, 'setController', [address, active], 'controllers', [address], active);
  });

  const steps = [
    create('Deploy VinuUsdOracle', 'VinuUsdOracle', stack.vinuUsdOracleArgs(price), oracle),
    create('Deploy ExponentialPremiumPriceOracle', 'ExponentialPremiumPriceOracle',
      [oracle, stack.RENT_PRICES, stack.START_PREMIUM, stack.PREMIUM_DAYS], premium),
    create('Deploy ETHRegistrarController', 'ETHRegistrarController',
      [at('VNSBaseRegistrar'), premium, stack.MIN_COMMITMENT_AGE, stack.MAX_COMMITMENT_AGE,
        at('ReverseRegistrar'), at('DefaultReverseRegistrar'), at('VNSRegistry')], controller),
    create('Deploy StaticBulkRenewal', 'StaticBulkRenewal', [controller], bulk),
    call('Give the new VinuUsdOracle to the updater', oracle, 'transferOwnership', [updater], 'owner', [], updater),
    ...setController('new', controller, true),
    ...setController('old', OLD_CONTROLLER, false).map((step, i) => (i === 0 ? { ...step, gate } : step)),
  ].map((step, i) => ({ step: i + 1, nonce: firstNonce + i, value: '0x0', ...step }));

  const undo = (step) => ({ value: '0x0', ...step });
  const undoGate = 'You were asked to withdraw the new controller too, and the VNS app uses the old controller again. This page can\'t check that. It does check that the old oracle\'s price stays valid for at least 6 hours.';
  return {
    issue: 'https://github.com/VinuChain/Vinuchain-Lists/issues/129',
    chainId: CHAIN_ID,
    block,
    admin,
    updater,
    price: { usd: price.usd, source: price.source },
    answerUpdatedTopic: AnswerUpdated,
    unattendedSources: UNATTENDED_SOURCES,
    nameRegisteredTopic: controllerAbi.getEvent('NameRegistered').topicHash,
    selectors: { updatedAt: abi.getFunction('updatedAt').selector, maxAge: abi.getFunction('maxAge').selector },
    addresses: { oracle, premium, controller, bulk, oldController: OLD_CONTROLLER, oldOracle: OLD_ORACLE },
    steps,
    // Signed in this order, so the new controller can't be withdrawn while the old one isn't allowed.
    rollback: [
      ...setController('old', OLD_CONTROLLER, true),
      ...setController('new', controller, false).map((step, i) => (i === 0 ? { ...step, gate: undoGate } : step)),
    ].map(undo),
    testName: buildTestName({ controller, account: testAccount, label: `redeploy-test-${block}` }),
  };
}

/** The cheapest registration there is: a name of 5 or more characters, for the shortest time. */
function buildTestName({ controller, account, label }) {
  const registration = {
    label, owner: account, duration: TEST_DURATION, secret: id(label), resolver: `0x${'0'.repeat(40)}`, data: [], reverseRecord: 0, referrer: `0x${'0'.repeat(64)}`,
  };
  const encode = (fn, args) => controllerAbi.encodeFunctionData(fn, args);
  const commitment = keccak256(`0x${encode('makeCommitment', [registration]).slice(10)}`); // keccak256(abi.encode(registration))
  const committed = { to: controller, data: encode('commitments', [commitment]) };
  return {
    account,
    label,
    steps: [
      {
        title: `Commit to the test name ${label}`,
        to: controller,
        value: '0x0',
        call: describe('commit', [{ name: 'commitment' }], [commitment]),
        data: encode('commit', [commitment]),
        check: { ...committed, within: Number(stack.MAX_COMMITMENT_AGE) },
      },
      {
        title: `Register the test name ${label}`,
        to: controller,
        call: describe('register', Object.keys(registration).map((name) => ({ name })), Object.values(registration)),
        data: encode('register', [registration]),
        check: { to: controller, data: encode('available', [label]), expect: controllerAbi.encodeFunctionResult('available', [false]) },
        // The page reads the price and the commitment's age just before it asks the wallet.
        quote: encode('rentPrice', [label, TEST_DURATION]),
        after: { ...committed, seconds: Number(stack.MIN_COMMITMENT_AGE) },
      },
    ],
  };
}

/** The limits come from environment variables with defaults, so a leftover variable must not change them. */
function assertRecordedLimits(price, { oracleStack: recorded }) {
  const limits = stack.vinuUsdOracleArgs(price).slice(2).map(String);
  assert.deepEqual(
    limits,
    [recorded.oracleMaxAgeSeconds, recorded.minOracleAnswer, recorded.maxOracleAnswer, recorded.maxOracleChangeBps],
    'The oracle limits differ from deployment-testnet.json; check the VNS_ORACLE_* environment variables',
  );
}

/** The updater keeps the old oracle near the market price, so a start price far from it is suspect. */
function assertPlausiblePrice(price, oldAnswer) {
  if (!price.source.startsWith('coingecko')) throw new Error(`The start price must come from CoinGecko, not ${price.source}. Try again later`);
  const [answer] = stack.vinuUsdOracleArgs(price);
  const difference = answer > oldAnswer ? answer - oldAnswer : oldAnswer - answer;
  if (difference * 5n > oldAnswer) throw new Error(`The start price ${answer} is more than 20% away from the old oracle's ${oldAnswer}. Check both`);
}

/** The page expects this code on the chain, so it must be the code whose hash info.json has. */
function assertRecordedCode({ step, creates, code }, info) {
  const row = info.contracts.find((c) => c.chainId === CHAIN_ID && c.address === creates);
  if (!row || row.codeHash !== keccak256(code ?? '0x')) throw new Error(`Step ${step}: the code differs from info.json's row for ${creates}`);
}

async function buildPacket(account) {
  const deployment = readRecord('deployment-testnet.json');
  const info = readRecord('info.json');
  const admin = deployment.roleOwners.namespaceAdmin.address;
  const updater = deployment.roleOwners.oracleUpdater.address;
  const testAccount = getAddress(account);
  if ([admin, updater].includes(testAccount)) throw new Error('The test account must not be the admin or the updater');
  const provider = new JsonRpcProvider(RPC_URL);
  await assertChain(provider, CHAIN_ID, 'target');

  const [block, firstNonce, pending] = await Promise.all([
    provider.getBlockNumber(),
    provider.getTransactionCount(admin, 'latest'),
    provider.getTransactionCount(admin, 'pending'),
  ]);
  if (pending !== firstNonce) throw new Error(`The admin has ${pending - firstNonce} pending transaction(s); wait for them`);

  console.error('Reading the price. This can take 10 minutes if the price RPC doesn\'t answer');
  const price = await resolveVnsOraclePrice();
  if (price.poolError) {
    const reason = price.poolError.replace(/\s+/g, ' ').slice(0, 200); // an ethers error can quote a whole reply
    console.error(`No price from the VinuSwap pools, so nothing confirms the one from CoinGecko: ${reason}`);
  }
  assertRecordedLimits(price, deployment);
  const oldAnswer = BigInt(await provider.call({ to: OLD_ORACLE, data: abi.encodeFunctionData('latestStoredAnswer') }));
  assertPlausiblePrice(price, oldAnswer);

  const built = assemble({ deployment, firstNonce, price, testAccount, block });
  // The old controller must be the one in use now, and the new one must not be allowed yet.
  for (const step of built.steps.filter((s) => s.check && s.to !== built.addresses.oracle)) {
    if ((await provider.call(step.check)) === step.check.expect) throw new Error(`Step ${step.step} is already done: ${step.title}`);
  }
  for (const step of built.steps.filter((s) => s.creates)) {
    if ((await provider.getCode(step.creates)) !== '0x') throw new Error(`${step.creates} already has code`);
    // A simulated deployment returns the code that the page then expects on chain.
    step.code = await provider.call({ from: admin, data: step.data });
    assertRecordedCode(step, info);
  }
  // Run every call that doesn't depend on an earlier step; the fork rehearsal covers the rest.
  for (const step of built.steps.filter((s) => s.to && s.to !== built.addresses.oracle)) {
    await provider.call({ from: admin, to: step.to, data: step.data });
  }
  const [answer] = stack.vinuUsdOracleArgs(price);
  const cost = (stack.RENT_PRICES[4] * BigInt(TEST_DURATION) * 10n ** 8n) / answer;
  console.error(`${built.steps[0].call.join('\n')}\nThe old oracle's stored answer: ${oldAnswer}`);
  console.error(`The test registration costs about ${formatEther(cost)} VC; ${testAccount} has ${formatEther(await provider.getBalance(testAccount))} VC`);
  return { builtAt: new Date().toISOString(), oldOracleAnswer: String(oldAnswer), ...built };
}

/** Stops unless the file is what this code builds from the file's own price, block, first nonce and test account. */
function assertUnchanged(packet) {
  const deployment = readRecord('deployment-testnet.json');
  const { builtAt, oldOracleAnswer, price, block, steps, testName } = packet;
  assertRecordedLimits(price, deployment);
  assertPlausiblePrice(price, BigInt(oldOracleAnswer));
  const built = assemble({ deployment, firstNonce: steps[0].nonce, price, testAccount: testName.account, block });
  const creations = steps.slice(0, 4);
  creations.forEach(({ code }, i) => { built.steps[i].code = code; });
  assert.deepEqual(
    packet,
    { builtAt, oldOracleAnswer, ...JSON.parse(JSON.stringify(built)) },
    'The packet file was changed, or it was built from another version of this code. Build it again',
  );
  const info = readRecord('info.json');
  creations.forEach((step) => assertRecordedCode(step, info));
}

function serve(packetPath) {
  const body = fs.readFileSync(packetPath);
  assertUnchanged(JSON.parse(body));
  const files = {
    '/': ['text/html; charset=utf-8', fs.readFileSync(path.join(__dirname, 'sign.html'))],
    '/packet.json': ['application/json', body],
  };
  http.createServer((req, res) => {
    const file = files[req.url];
    // The host check stops a website that points its own name at 127.0.0.1.
    if (!file || req.headers.host !== `127.0.0.1:${PORT}`) return res.writeHead(404).end();
    return res.writeHead(200, {
      'content-type': file[0], 'cache-control': 'no-store', 'x-frame-options': 'DENY', 'content-security-policy': "frame-ancestors 'none'",
    }).end(file[1]);
  }).on('error', fail).listen(PORT, '127.0.0.1', () => {
    console.log(`Open http://127.0.0.1:${PORT}/ in the browser that has the wallet`);
    console.log(`Test registration: http://127.0.0.1:${PORT}/#test-name  Rollback: http://127.0.0.1:${PORT}/#rollback`);
    console.log(`The page must show SHA-256 ${createHash('sha256').update(body).digest('hex')}`);
  });
}

function fail(error, leftover) {
  console.error(hideRpcUrl(error.message, RPC_URL)); // an ethers error can quote the URL, which can hold a key
  if (leftover) console.error(leftover);
  exitWhenPrinted(1);
}

/** What a failed build leaves at `file`, so that nobody takes an earlier packet for a new one. */
function describeLeftover(file) {
  let body;
  try {
    if (!fs.statSync(file, { throwIfNoEntry: false })?.isFile()) return 'No new packet was written.';
    body = fs.readFileSync(file);
  } catch (error) {
    return `No new packet was written. The file that is already there can't be read: ${error.message}`;
  }
  let packet;
  try {
    packet = JSON.parse(body);
  } catch { /* cut short, or something else */ }
  if (!packet?.builtAt) return `No new packet was written. ${file} is NOT a complete packet. Don't use it; build it again.`;
  // Not deleted: after step 1 is signed, it can't be built again.
  const hash = createHash('sha256').update(body).digest('hex');
  return `No new packet was written. ${file} is from an EARLIER build: ${packet.builtAt}, block ${packet.block}, SHA-256 ${hash}. Use it only if step 1 was already signed from it.`;
}

if (require.main === module) {
  const i = process.argv.indexOf('--serve');
  if (i > 0) {
    try {
      if (!process.argv[i + 1]) throw new Error(USAGE);
      serve(path.resolve(process.argv[i + 1]));
    } catch (error) {
      fail(error);
    }
  } else if (!process.argv[3]) {
    fail(new Error(USAGE));
  } else {
    buildPacket(process.argv[2]).then((packet) => {
      // Not through stdout: ethers prints there too, and Node ignores a write to a redirected file that is cut short.
      fs.writeFileSync(process.argv[3], `${JSON.stringify(packet, null, 2)}\n`);
      exitWhenPrinted(0); // ethers would go on asking a price RPC that stopped answering
    }).catch((error) => fail(error, describeLeftover(process.argv[3])));
  }
}

module.exports = { assertPlausiblePrice, assertRecordedLimits, assertUnchanged, assemble };
