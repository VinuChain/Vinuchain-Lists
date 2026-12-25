#!/usr/bin/env node
/**
 * Unsigned transaction packet for the testnet VNS oracle redeploy (issue #129, chain 206).
 *
 *   node scripts/vns-redeploy/packet.js > packet.json    build it from the live chain
 *   node scripts/vns-redeploy/packet.js --serve packet.json    open the signing page
 *
 * Read-only: it never takes a key and never sends. The namespace admin signs each step in
 * their own wallet, through sign.html.
 *
 * The four contract addresses depend only on the admin's address and nonces, so the packet
 * pins the nonces. If the admin sends anything else first, build the packet again.
 */
const fs = require('fs');
const http = require('http');
const path = require('path');
const { Interface, JsonRpcProvider, concat, getCreateAddress } = require('ethers');
const stack = require('../deploy-vns-oracle-stack');
const { assertChain, resolveVnsOraclePrice } = require('../update-vns-oracle');

const CHAIN_ID = 206;
const RPC_URL = process.env.VNS_ORACLE_RPC_URL || 'https://testnet-rpc.vinuchain.org';
const PORT = 8129;
// Pinned: this branch's deployment record already names the new controller as the active one.
const OLD_CONTROLLER = '0x67f98dD44B88bE9fAB06e3b94C77EB2444E81695';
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
]);

/** Every step in signing order. Pure: the same inputs always give the same packet. */
function buildSteps({ admin, updater, firstNonce, contracts, price }) {
  const at = (name) => contracts[name].address;
  const [oracle, premium, controller, bulk] = [0, 1, 2, 3].map(
    (i) => getCreateAddress({ from: admin, nonce: firstNonce + i }),
  );
  const gate = 'The VNS app uses the new controller. This page can\'t check that, so wait for the go-ahead. It does check that the updater has written a price to the new oracle and that a name has been registered on the new controller.';

  const create = (title, name, args, address) => ({
    title,
    data: concat([stack.factory(name).bytecode, stack.factory(name).interface.encodeDeploy(args)]),
    creates: address,
  });
  const call = (title, to, fn, args, view, viewArgs, expect) => ({
    title,
    to,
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

  const undo = ({ title, to, data }) => ({ title, to, data, value: '0x0' });
  return {
    addresses: { oracle, premium, controller, bulk, oldController: OLD_CONTROLLER },
    steps,
    rollback: {
      revokeNewController: setController('new', controller, false).map(undo),
      restoreOldController: setController('old', OLD_CONTROLLER, true).map(undo),
    },
  };
}

async function buildPacket() {
  const deployment = JSON.parse(
    fs.readFileSync(path.join(__dirname, '../../contracts/vns/deployment-testnet.json'), 'utf8'),
  );
  const admin = deployment.roleOwners.namespaceAdmin.address;
  const updater = deployment.roleOwners.oracleUpdater.address;
  const provider = new JsonRpcProvider(RPC_URL);
  await assertChain(provider, CHAIN_ID, 'target');

  const [block, firstNonce, pending] = await Promise.all([
    provider.getBlockNumber(),
    provider.getTransactionCount(admin, 'latest'),
    provider.getTransactionCount(admin, 'pending'),
  ]);
  if (pending !== firstNonce) throw new Error(`The admin has ${pending - firstNonce} pending transaction(s); wait for them`);

  const price = await resolveVnsOraclePrice();
  const built = buildSteps({ admin, updater, firstNonce, contracts: deployment.contracts, price });
  // The old controller must be the one in use now, and the new one must not be allowed yet.
  for (const step of built.steps.filter((s) => s.check && s.to !== built.addresses.oracle)) {
    if ((await provider.call(step.check)) === step.check.expect) throw new Error(`Step ${step.step} is already done: ${step.title}`);
  }
  for (const step of built.steps.filter((s) => s.creates)) {
    if ((await provider.getCode(step.creates)) !== '0x') throw new Error(`${step.creates} already has code`);
  }
  // Run every call that doesn't depend on an earlier step; the fork rehearsal covers the rest.
  await provider.call({ from: admin, data: built.steps[0].data });
  for (const step of built.steps.filter((s) => s.to && s.to !== built.addresses.oracle)) {
    await provider.call({ from: admin, to: step.to, data: step.data });
  }
  return {
    issue: 'https://github.com/VinuChain/Vinuchain-Lists/issues/129',
    chainId: CHAIN_ID,
    builtAt: new Date().toISOString(),
    block,
    admin,
    updater,
    priceUsd: price.usd,
    answerUpdatedTopic: AnswerUpdated,
    nameRegisteredTopic: stack.factory('ETHRegistrarController').interface.getEvent('NameRegistered').topicHash,
    ...built,
  };
}

function serve(packetPath) {
  const files = {
    '/': ['text/html; charset=utf-8', path.join(__dirname, 'sign.html')],
    '/packet.json': ['application/json', packetPath],
  };
  http.createServer((req, res) => {
    const file = files[req.url];
    if (!file) return res.writeHead(404).end();
    return res.writeHead(200, { 'content-type': file[0], 'cache-control': 'no-store' }).end(fs.readFileSync(file[1]));
  }).listen(PORT, '127.0.0.1', () => console.log(`Open http://127.0.0.1:${PORT}/ in the browser that has the wallet`));
}

if (require.main === module) {
  const i = process.argv.indexOf('--serve');
  if (i > 0) serve(path.resolve(process.argv[i + 1]));
  else {
    buildPacket().then((packet) => console.log(JSON.stringify(packet, null, 2))).catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
  }
}

module.exports = { buildSteps };
