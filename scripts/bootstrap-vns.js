#!/usr/bin/env node
/**
 * Bootstrap the full VNS stack on a VinuChain network.
 *
 * Testnet was deployed by hand and no bootstrap script survived, which is why
 * its history contains four burned controllers, three retired bulk renewals and
 * two contracts that are permanently dead. This script exists so mainnet is
 * deployed once, in the right order, from a reviewable artefact.
 *
 * WHY THE ORDER MATTERS. Five bindings are set in a constructor with no setter:
 *   ExponentialPremiumPriceOracle.usdOracle
 *   ETHRegistrarController.prices
 *   StaticBulkRenewal.controller
 *   PublicResolver._trustedETHController
 *   BaseRegistrarImplementation.baseNode
 * Anything binding the controller MUST be deployed after the final controller.
 * Testnet did the reverse; renewAll() and the resolver's trusted path have been
 * dead ever since.
 *
 * RESUMABILITY. 28 steps against real money. Progress is written to the state
 * file after every step, and a re-run skips completed steps once it has checked
 * that each deployed contract still has code. A failure at step 20 must never
 * redo step 1. Each transaction is saved before it is sent, so a run that dies
 * while sending or waiting never sends a second one, and a re-run must pass the
 * same flags for every step not yet done. After the last step the stack is checked; a failed check exits 1.
 *
 * Root.lock is deliberately NOT part of this script. It is irreversible and
 * lives in lock-vinu-root.js behind its own confirmation.
 *
 * Usage:
 *   node scripts/bootstrap-vns.js --network testnet --gateway-url <https URL>          # dry run (plan only)
 *   node scripts/bootstrap-vns.js --network testnet --gateway-url <https URL> --send   # execute
 *   node scripts/bootstrap-vns.js --network mainnet --gateway-url <https URL> --send   # execute
 *
 * Flags (any other flag or argument is refused):
 *   --network testnet|mainnet   default testnet
 *   --gateway-url <value>       required; repeat for more than one entry
 *   --metadata-uri <url>        default: the network's explorer metadata URL; an https URL,
 *                               checked like a gateway URL ({id} is kept as written)
 *   --initial-answer <integer>  VC/USD at 8 decimals for the oracle constructor, default 35270;
 *                               must lie within the oracle's min and max answer
 *   --send                      send transactions; without it the run is a dry run
 *
 * --gateway-url is required on both networks: the https URL of an ENSIP-21
 * batch gateway, or x-batch-gateway:true, written into the GatewayProvider at
 * deploy. Repeat it for more than one entry, in order. If the state file already
 * has step 27, the run stops unless that provider already holds exactly this
 * list. A resumed run also refuses --initial-answer once step 14 is done and
 * --metadata-uri once step 16 is done, since it would ignore them. Drop each
 * flag only once its step is done: if the run failed before that step, pass it
 * again, or the default is deployed (StaticMetadataService has no setter).
 *
 * Mainnet prerequisites: two FRESH funded EOAs (admin ~5 VC, updater ~1 VC),
 * and the oracle cron wired in the same batch — the oracle goes stale 12h after
 * the constructor's initial answer, after which rentPrice() reverts.
 *
 * Keys are read from .env (gitignored), and the names are PER NETWORK:
 *   testnet -> VNS_NAMESPACE_ADMIN_KEY,         VNS_ORACLE_UPDATER_KEY
 *   mainnet -> VNS_MAINNET_NAMESPACE_ADMIN_KEY, VNS_MAINNET_ORACLE_UPDATER_KEY
 * Mainnet deliberately does NOT fall back to the testnet names. Reusing a key
 * that has been used on a public testnet to own the mainnet namespace is the
 * failure this separation exists to prevent.
 */
'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { ethers } = require('ethers');
const { exitWhenPrinted } = require('./utils/exit');

const ROOT = path.join(__dirname, '..');
const ARTIFACTS = path.join(ROOT, 'contracts/vns/source/artifacts/contracts');

const NETWORKS = {
  testnet: {
    chainId: 206, rpc: 'https://testnet-rpc.vinuchain.org', state: 'deployment-testnet-bootstrap.json',
    adminKey: 'VNS_NAMESPACE_ADMIN_KEY', updaterKey: 'VNS_ORACLE_UPDATER_KEY',
  },
  mainnet: {
    chainId: 207, rpc: 'https://rpc.vinuchain.org', state: 'deployment-mainnet.json',
    adminKey: 'VNS_MAINNET_NAMESPACE_ADMIN_KEY', updaterKey: 'VNS_MAINNET_ORACLE_UPDATER_KEY',
  },
};

// namehash("vinu") and labelhash("vinu"). BaseRegistrar takes the NAMEhash as
// its immutable baseNode; Root.setSubnodeOwner takes the LABELhash. Swapping
// them yields a stack that deploys cleanly and resolves nothing.
const NAMEHASH_VINU  = '0x8b2c096e21786c9afa7a1fedd1b69a27848cce61a49ec6363cd582b31efa6694';
const LABELHASH_VINU = '0xf51f7b42cfc94df97ddae258deab475433ad9c881402cfc605a5e6b28b861605';
const LABELHASH_REVERSE = ethers.keccak256(ethers.toUtf8Bytes('reverse'));
const LABELHASH_ADDR = ethers.keccak256(ethers.toUtf8Bytes('addr'));
const NAMEHASH_REVERSE = ethers.namehash('reverse');

// Mainnet launch parameters, decided 2026-08-21.
const PARAMS = {
  rentPrices: [0n, 0n, 20294266869609n, 5073566717402n, 158548959919n], // $640/$160/$5 per yr for 3/4/5+
  startPremium: 10n ** 26n,   // $100M
  premiumDays: 21n,
  minCommitmentAge: 60n,
  maxCommitmentAge: 86400n,
  oracleMaxAge: 43200n,       // 12h — contract ceiling, testnet's 86400 cannot deploy
  oracleMinAnswer: 1000n,     // $0.00001 at 8 decimals
  oracleMaxAnswer: 1000000000n, // $10.00 — widening later is capped at 2x width per tx
  oracleMaxChangeBps: 2000n,  // already at MAX_CHANGE_BPS_CEILING
};

const ART = {
  ENSRegistry: 'registry/ENSRegistry.sol/ENSRegistry.json',
  Root: 'root/Root.sol/Root.json',
  ReverseRegistrar: 'reverseRegistrar/ReverseRegistrar.sol/ReverseRegistrar.json',
  DefaultReverseRegistrar: 'reverseRegistrar/DefaultReverseRegistrar.sol/DefaultReverseRegistrar.json',
  DefaultReverseResolver: 'reverseResolver/DefaultReverseResolver.sol/DefaultReverseResolver.json',
  BaseRegistrarImplementation: 'ethregistrar/BaseRegistrarImplementation.sol/BaseRegistrarImplementation.json',
  OwnedResolver: 'resolvers/OwnedResolver.sol/OwnedResolver.json',
  VinuUsdOracle: 'ethregistrar/VinuUsdOracle.sol/VinuUsdOracle.json',
  ExponentialPremiumPriceOracle: 'ethregistrar/ExponentialPremiumPriceOracle.sol/ExponentialPremiumPriceOracle.json',
  StaticMetadataService: 'wrapper/StaticMetadataService.sol/StaticMetadataService.json',
  NameWrapper: 'wrapper/NameWrapper.sol/NameWrapper.json',
  ETHRegistrarController: 'ethregistrar/ETHRegistrarController.sol/ETHRegistrarController.json',
  StaticBulkRenewal: 'ethregistrar/StaticBulkRenewal.sol/StaticBulkRenewal.json',
  PublicResolver: 'resolvers/PublicResolver.sol/PublicResolver.json',
  GatewayProvider: 'ccipRead/GatewayProvider.sol/GatewayProvider.json',
  UniversalResolver: 'universalResolver/UniversalResolver.sol/UniversalResolver.json',
};

const artifact = (n) => JSON.parse(fs.readFileSync(path.join(ARTIFACTS, ART[n]), 'utf8'));

function readKey(name) {
  const src = fs.readFileSync(path.join(ROOT, '.env'), 'utf8');
  const m = src.match(new RegExp(`^${name}=["' ]*(?:0x)?([0-9a-fA-F]{64})`, 'm'));
  if (!m) throw new Error(`${name} not found in .env`);
  return '0x' + m[1];
}

// A flag that is present must have a value; a following flag is not one
// (`--metadata-uri --gateway-url https://…` would otherwise deploy
// "--gateway-url" as the metadata URI). The `--flag=value` form is refused
// rather than silently ignored (`--network=mainnet` used to run testnet).
function arg(flag, fallback, argv = process.argv) {
  refuseEqualsForm(flag, argv);
  const i = argv.indexOf(flag);
  if (i === -1) return fallback;
  const value = argv[i + 1];
  if (missingValue(value)) {
    throw new Error(`${flag} needs a value`);
  }
  return value;
}

// No value this script takes starts with '-', so a following token that does is a
// flag (or a mistyped one, such as `-send`), not the value.
function missingValue(value) {
  return value === undefined || value === '' || value.startsWith('-');
}

// Every flag this script takes. Anything else on the command line is refused
// before any check that needs the network: a typo such as `--sned` or
// `--gateway https://…` must not turn a meant-to-send run into a silent dry run,
// or deploy the defaults in place of a value that was meant to be passed.
const VALUE_FLAGS = ['--network', '--metadata-uri', '--initial-answer'];
const REPEATABLE_FLAGS = ['--gateway-url'];
const SWITCHES = ['--send'];
const ALL_FLAGS = [...VALUE_FLAGS, ...REPEATABLE_FLAGS, ...SWITCHES].join(', ');

function checkArgv(argv = process.argv) {
  const args = argv.slice(2);
  const seen = new Set();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    const eq = a.indexOf('=');
    if (a.startsWith('--') && eq !== -1) {
      const flag = a.slice(0, eq);
      if (SWITCHES.includes(flag)) throw new Error(`${flag} takes no value: write ${flag}`);
      if (VALUE_FLAGS.includes(flag) || REPEATABLE_FLAGS.includes(flag)) refuseEqualsForm(flag, argv);
      throw new Error(`unknown flag ${JSON.stringify(flag)}; the flags are ${ALL_FLAGS}`);
    }
    if (SWITCHES.includes(a)) {
      if (seen.has(a)) throw new Error(`${a} is given more than once`);
      seen.add(a);
      continue;
    }
    if (VALUE_FLAGS.includes(a) || REPEATABLE_FLAGS.includes(a)) {
      if (VALUE_FLAGS.includes(a)) {
        if (seen.has(a)) throw new Error(`${a} is given more than once`);
        seen.add(a);
      }
      const value = args[i + 1];
      // A missing value is reported by the flag's own check below, which says what the
      // value must be. An empty one is still the flag's (skip it, so it is not taken for a
      // stray argument); a token starting with '-' is the next flag, checked on its own.
      if (value !== undefined && !value.startsWith('-')) i++;
      continue;
    }
    if (a.startsWith('-')) throw new Error(`unknown flag ${JSON.stringify(a)}; the flags are ${ALL_FLAGS}`);
    throw new Error(`unexpected argument ${JSON.stringify(a)}: every value follows its flag`);
  }
}

function refuseEqualsForm(flag, argv) {
  if (argv.some(a => a.startsWith(`${flag}=`))) {
    throw new Error(`write ${flag} <value>, not ${flag}=<value>`);
  }
}

// ENSIP-21's special value: the client batches locally and needs no server.
// Only some clients support it (viem does), so on its own it may not be enough.
const LOCAL_BATCH_GATEWAY = 'x-batch-gateway:true';

// The GatewayProvider (step 27) takes its gateway list in the constructor, and
// the UniversalResolver is bound to it as its batchGatewayProvider, so a wrong
// list is deployed for good unless the owner later calls setGateways. The
// UniversalResolver sends its CCIP-read lookups through an ENSIP-21 batch
// gateway (IBatchGateway.query), so each entry must be one, not an ordinary
// CCIP-read gateway. There is no default: the old one,
// https://offchain-resolver.vinuchain.org/, has no DNS record (2026-12-24), and
// both testnet GatewayProviders still hold it (contracts/vns/README.md).
//
// Repeat --gateway-url for more than one entry, in order (ENS's own list is
// https://ccip-v3.ens.xyz then x-batch-gateway:true). Checked before any RPC
// call, key read or transaction. Each value is deployed exactly as written, so
// it is checked as written: printable ASCII only, with no backslash,
// double quote, comma or # (a client never sends the fragment), then
// https://host with no credentials, the scheme written once, no empty host
// label, no host name too long for DNS, only letters, digits, - and _ in a host
// name's labels, no port 0, and the host written the way the URL parser reads
// it (case and an explicit :443 aside). new URL() alone would accept and quietly
// repair `https:host`, padded or zero-width characters and backslashes, and its
// normalised form would percent-encode the {sender} and {data} templates. Two
// entries a client would read as the same URL count as a repeat.
function requireGateways(argv = process.argv) {
  refuseEqualsForm('--gateway-url', argv);
  const values = [];
  argv.forEach((a, i) => {
    if (a === '--gateway-url') values.push(argv[i + 1]);
  });
  if (values.length === 0 || values.some(missingValue)) {
    throw new Error(`--gateway-url is required: pass the https URL of an ENSIP-21 batch gateway (the UniversalResolver's batchGatewayProvider), or ${LOCAL_BATCH_GATEWAY}; repeat the flag for more than one. There is no default, because the GatewayProvider is deployed with them.`);
  }
  for (const value of values) checkGateway(value);
  // Compare what a client would connect to: https://g.example and https://G.example:443/
  // are one gateway.
  const keys = values.map(v => (v === LOCAL_BATCH_GATEWAY ? v : new URL(v).href));
  if (new Set(keys).size !== keys.length) {
    throw new Error(`--gateway-url lists ${JSON.stringify(values)}, with an entry repeated`);
  }
  return values;
}

function checkGateway(value) {
  if (value === LOCAL_BATCH_GATEWAY) return;
  checkHttpsUrl('--gateway-url', value, `, or ${LOCAL_BATCH_GATEWAY} (repeat the flag for more than one gateway)`);
}

// A URL that is deployed as written: checked as written, so what is deployed is
// what a client connects to. `alternative` ends the format message.
function checkHttpsUrl(flag, value, alternative = '') {
  const bad = `${flag} ${JSON.stringify(value)} must be an https URL written as https://host/... in printable ASCII, with no spaces, backslashes, double quotes, commas, # (a client never sends the fragment) or credentials${alternative}`;
  if (/[^\x21-\x7e]|[\\",#]/.test(value) || !/^https:\/\/[^/?#@]+/.test(value)) throw new Error(bad);
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${flag} ${JSON.stringify(value)} is not a URL`);
  }
  if (url.username || url.password || /^https:\/\/[^/?#]*@/.test(value)) throw new Error(bad);
  // The host must be written the way the URL parser reads it, so what is
  // deployed is what a client connects to: no empty port, no second scheme, no
  // shortened IPv4 address and no percent-encoded host. Case and an explicit
  // :443 are the only differences allowed.
  const written = value.match(/^https:\/\/([^/?#]+)/)[1].toLowerCase().replace(/:443$/, '');
  if (/^https:\/\/https?(:?[/?]|:?$)/i.test(value)) {
    throw new Error(`${flag} ${JSON.stringify(value)} writes the scheme twice; write it once, as https://host/...`);
  }
  // new URL() keeps all of these, but no client can connect to them. A single
  // trailing dot is a valid fully qualified name. Ports that browsers and
  // fetch block (6000, say) are left to the operator: other clients can use them.
  // So are local, private and single-label hosts, which some clients can reach.
  if (/^\.|\.\./.test(url.hostname)) {
    throw new Error(`${flag} ${JSON.stringify(value)} names a host with an empty label (a leading or doubled dot)`);
  }
  const name = url.hostname.replace(/\.$/, '');
  if (name.length > 253 || name.split('.').some(label => label.length > 63)) {
    throw new Error(`${flag} ${JSON.stringify(value)} names a host too long for DNS (63 characters a label, 253 in all)`);
  }
  // An unexpanded $HOST, a {sender} in the host, a wildcard or a stray bracket.
  // Templates belong in the path or query. An IPv6 address is in [brackets].
  if (!name.startsWith('[') && !/^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/.test(name)) {
    throw new Error(`${flag} ${JSON.stringify(value)} names host ${JSON.stringify(name)}, which has a character no host name can have (only letters, digits, - and _, with dots between labels)`);
  }
  if (url.port === '0') throw new Error(`${flag} ${JSON.stringify(value)} uses port 0, which no client can connect to`);
  if (written !== url.host) {
    throw new Error(`${flag} ${JSON.stringify(value)} names host ${JSON.stringify(written)}, which a client reads as ${JSON.stringify(url.host)}; write the host as ${JSON.stringify(url.host)}`);
  }
}

// The StaticMetadataService's URI is deployed as written too, and that contract
// has no setter, so it gets the same checks as a gateway URL.
function requireMetadataUri(value) {
  checkHttpsUrl('--metadata-uri', value);
  return value;
}

// The oracle's constructor answer, VC/USD at 8 decimals: digits only (BigInt(' ') is 0n),
// and within the bounds the oracle is deployed with, checked before any connection.
function requireInitialAnswer(value) {
  if (!/^[0-9]+$/.test(value)) throw new Error(`--initial-answer ${JSON.stringify(value)} must be a whole number (VC/USD at 8 decimals)`);
  const answer = BigInt(value);
  if (answer < PARAMS.oracleMinAnswer || answer > PARAMS.oracleMaxAnswer) {
    throw new Error(`--initial-answer ${value} is outside the oracle's bounds, ${PARAMS.oracleMinAnswer} to ${PARAMS.oracleMaxAnswer}`);
  }
  return answer;
}

// A resumed run skips steps already in the state file, including step 27, so
// the flags would not reach chain. Returns why the existing provider does not
// hold exactly this list, in this order, or null when it does.
function gatewayMismatch(address, held, wanted) {
  if (held.length === wanted.length && held.every((g, i) => g === wanted[i])) return null;
  return `the GatewayProvider at ${address} (step 27, already deployed, so this run would not redeploy it) holds ${JSON.stringify(held)}, not ${JSON.stringify(wanted)}. Its owner must call setGateways(${JSON.stringify(wanted)}) first; this script does not. Or pass the list it holds, one --gateway-url per entry, in order.`;
}

// A resumed run skips steps already in the state file, so a flag that only
// feeds such a step would be silently ignored. Returns why, or null.
function ignoredFlags(state, argv = process.argv) {
  const feeds = [['--initial-answer', '14-VinuUsdOracle'], ['--metadata-uri', '16-StaticMetadataService']];
  const ignored = feeds.filter(([flag, step]) => argv.includes(flag) && state.done(step));
  if (ignored.length === 0) return null;
  return ignored.map(([flag, step]) => `${flag} only feeds step ${step}, which the state file ${state.file} records as done, so this run would ignore it`).join('; ') + '. Drop the flag, or change the deployed contract another way.';
}

class State {
  constructor(file, chainId) {
    this.file = file;
    this.data = {
      // lock-vinu-root.js and transfer-vns-ownership.js read these two from the mainnet file.
      chainId,
      constants: { namehashVinu: NAMEHASH_VINU, labelhashVinu: LABELHASH_VINU },
      contracts: {},
      steps: {},
      ...(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : {}),
    };
    if (this.data.chainId !== chainId) throw new Error(`${file} is for chain ${this.data.chainId}, not ${chainId}`);
  }
  done(step) { return Boolean(this.data.steps[step]); }
  addr(name) { return this.data.contracts[name]?.address; }
  // A signed transaction ({ hash, raw }) whose result is not recorded yet.
  submitted(step) {
    const tx = this.data.submitted?.[step];
    if (tx !== undefined && !/^0x[0-9a-f]{64}$/i.test(tx?.hash)) {
      throw new Error(`step ${step}: its "submitted" entry in ${this.file} must be an object whose "hash" is a transaction hash`);
    }
    return tx;
  }
  submit(step, tx) {
    this.data.submitted = { ...this.data.submitted, [step]: tx };
    this.save();
  }
  record(step, payload) {
    this.data.steps[step] = { at: new Date().toISOString(), ...payload };
    if (this.data.submitted) delete this.data.submitted[step];
    if (Object.keys(this.data.submitted || {}).length === 0) delete this.data.submitted;
    this.save();
  }
  recordContract(name, address, txHash, blockNumber) {
    this.data.contracts[name] = { address, transactionHash: txHash, blockNumber };
    this.save();
  }
  // Through a second file, so a full disk or a kill cannot leave half a record.
  save() {
    fs.writeFileSync(`${this.file}.tmp`, JSON.stringify(this.data, null, 2) + '\n');
    fs.renameSync(`${this.file}.tmp`, this.file);
  }
}

// Sends a step's transaction and returns its receipt. The signed transaction is saved before
// it goes out, so whatever happens next, a re-run sends that same transaction or picks up its
// receipt, and never sends a second one: step 3, for one, would then revert for ever.
// An entry whose hash was replaced by hand (a wallet speed-up) is checked on chain, not sent.
async function sendOnce(state, step, signer, { to = null, data }) {
  const { provider } = signer;
  const lower = (a) => a?.toLowerCase();
  let { hash, raw } = state.submitted(step) || {};
  let replacement;
  if (hash) {
    const receipt = await provider.getTransactionReceipt(hash);
    const reverted = receipt?.status === 0;
    const own = Boolean(raw) && ethers.keccak256(raw) === hash;
    // Our own reverted transaction may have had wrong flags, and the new one may differ.
    if (!(own && reverted)) {
      const sent = receipt || !own ? await provider.getTransaction(hash) : ethers.Transaction.from(raw);
      if (!sent) throw new Error(`step ${step}: the RPC does not have transaction ${hash}. Check the hash in ${state.file}, and run again`);
      if (lower(sent.to) !== lower(to) || sent.data !== data || lower(sent.from) !== lower(signer.address)) {
        throw new Error(`step ${step} was ${receipt ? 'already sent' : 'signed, and may have been sent,'} as ${hash}, with other arguments or another key than this run has. ${receipt || !own
          ? `Run again with the flags and keys of that run. If you put that hash in by hand, it does something else: delete this step's "submitted" entry in ${state.file}`
          : `Run again with the flags and keys of that run. Or, only if the chain does not know that hash and nonce ${sent.nonce} of ${signer.address} is unused, delete this step's "submitted" entry in ${state.file}`}`);
      }
      if (receipt && !reverted) return receipt;
      if (!receipt && !own) replacement = sent;
    }
    if (reverted) raw = null; // it changed nothing, so send a new one
  }
  if (!raw && !replacement) {
    raw = await signer.signTransaction(await signer.populateTransaction({ to, data }));
    hash = ethers.keccak256(raw);
    state.submit(step, { hash, raw });
  }
  try {
    // A node refuses a transaction it already has, so ask for it before giving up.
    const tx = replacement || await provider.broadcastTransaction(raw).catch(async (e) => {
      const known = await provider.getTransaction(hash).catch(() => null);
      if (known) return known;
      throw e;
    });
    return await tx.wait();
  } catch (e) {
    if (e.code === 'CALL_EXCEPTION') throw new Error(`step ${step} reverted in ${hash}; run again to send a new transaction`);
    throw new Error(`step ${step}: no result for ${hash} (${e.shortMessage || e.message}). Run again: it is sent again or picked up. If that keeps failing, look at this step's "submitted" entry in ${state.file}. If another transaction took its nonce and does the same (a wallet speed-up), replace "hash" with that one's hash. If the other one does something else, or the node refuses this one for its fee and it was never mined, delete the entry`);
  }
}

// Dry-run lines print a list argument as JSON, so every entry of the gateway
// list shows, and an entry containing a comma could not be mistaken for two.
const showArg = (a) => (Array.isArray(a) ? JSON.stringify(a.map(String)) : String(a));

async function main() {
  checkArgv();
  const netName = arg('--network', 'testnet');
  if (!Object.hasOwn(NETWORKS, netName)) throw new Error(`unknown network ${netName}`);
  const net = NETWORKS[netName];
  const send = process.argv.includes('--send');

  const gateways = requireGateways();
  const metadataUri = requireMetadataUri(arg('--metadata-uri', netName === 'mainnet'
    ? 'https://mainnet.vinuexplorer.org/name-services/metadata/{id}'
    : 'https://testnet.vinuexplorer.org/name-services/metadata/{id}'));
  const initialAnswer = requireInitialAnswer(arg('--initial-answer', '35270')); // 8 decimals
  const state = new State(path.join(ROOT, 'contracts/vns', net.state), net.chainId);
  const ignored = ignoredFlags(state);
  if (ignored) throw new Error(`ABORT: ${ignored}`);

  // No cache: ethers would reuse a nonce for 250 ms, and so sign the next step with a used one.
  const provider = new ethers.JsonRpcProvider(net.rpc, undefined, { staticNetwork: true, cacheTimeout: -1 });
  const chainId = Number((await provider.getNetwork()).chainId);
  if (chainId !== net.chainId) throw new Error(`RPC is chain ${chainId}, expected ${net.chainId} for ${netName}`);

  const admin = new ethers.Wallet(readKey(net.adminKey), provider);
  const updater = new ethers.Wallet(readKey(net.updaterKey), provider);

  console.log(`network        : ${netName} (chain ${chainId})`);
  console.log(`admin          : ${admin.address}  ${ethers.formatEther(await provider.getBalance(admin.address))} VC`);
  console.log(`updater        : ${updater.address}  ${ethers.formatEther(await provider.getBalance(updater.address))} VC`);
  console.log(`state file     : ${state.file}`);
  console.log(`gateways       : ${JSON.stringify(gateways)}`);
  // Once step 16 is done the flag is refused, so metadataUri is only the default: say what is deployed instead.
  console.log(`metadata uri   : ${state.done('16-StaticMetadataService')
    ? `already deployed at ${state.addr('StaticMetadataService')} (step 16)`
    : metadataUri}`);
  console.log(`mode           : ${send ? 'SEND' : 'DRY RUN'}`);
  console.log('');

  // Chain governance must never own any part of VNS. Deploying as the final
  // owner is also what lets us skip the ten transferOwnership txs testnet needed.
  const FORBIDDEN = '0xf9c82b1117e8bea97843042521b8fbc93044f347';
  for (const w of [admin, updater]) {
    if (w.address.toLowerCase() === FORBIDDEN) {
      throw new Error('ABORT: chain-governance EOA must not own VNS');
    }
  }
  if (admin.address.toLowerCase() === updater.address.toLowerCase()) {
    throw new Error('ABORT: admin and updater must be different keys — the whole point of the split is that the unattended cron key cannot administer the namespace');
  }
  // Belt and braces on the per-network key names above: even if someone copies a
  // testnet key into the mainnet variable, refuse it. A key that has signed on a
  // public testnet must not own the mainnet namespace.
  if (netName === 'mainnet') {
    for (const [label, testnetVar] of [['admin', 'VNS_NAMESPACE_ADMIN_KEY'], ['updater', 'VNS_ORACLE_UPDATER_KEY']]) {
      let testnetAddr = null;
      try { testnetAddr = new ethers.Wallet(readKey(testnetVar)).address.toLowerCase(); } catch { /* absent is fine */ }
      const live = (label === 'admin' ? admin : updater).address.toLowerCase();
      if (testnetAddr && testnetAddr === live) {
        throw new Error(`ABORT: mainnet ${label} key is the same as ${testnetVar} — mainnet needs a fresh EOA`);
      }
    }
  }

  const requireCode = async (name, a) => {
    if (await provider.getCode(a) === '0x') throw new Error(`state says ${name} at ${a} but there is no code there`);
  };

  if (state.done('27-GatewayProvider')) {
    const existing = state.addr('GatewayProvider');
    await requireCode('GatewayProvider', existing);
    const held = await new ethers.Contract(existing, ['function gateways() view returns (string[])'], provider).gateways();
    const problem = gatewayMismatch(existing, [...held], gateways);
    if (problem) throw new Error(`ABORT: ${problem}`);
  }

  const plan = (step, label, action) => {
    const sent = state.submitted(step);
    console.log(`[${step}] ${label.padEnd(30)} ${sent ? `signed as ${sent.hash} and may have been sent, result not recorded` : `would ${action}`}`);
  };

  const deploy = async (step, name, signer, args) => {
    if (state.done(step)) {
      const a = state.addr(name);
      await requireCode(name, a);
      console.log(`[${step}] ${name.padEnd(30)} SKIP (already at ${a})`);
      return a;
    }
    if (!send) { plan(step, name, `deploy(${args.map(showArg).join(', ')})`); return `<${name}>`; }
    const art = artifact(name);
    const f = new ethers.ContractFactory(art.abi, art.bytecode, signer);
    const rcpt = await sendOnce(state, step, signer, { data: (await f.getDeployTransaction(...args)).data });
    const a = rcpt.contractAddress;
    state.recordContract(name, a, rcpt.hash, rcpt.blockNumber);
    state.record(step, { action: 'deploy', name, address: a, tx: rcpt.hash });
    console.log(`[${step}] ${name.padEnd(30)} ${a}`);
    return a;
  };

  const call = async (step, label, signer, to, abi, fn, args) => {
    if (state.done(step)) { console.log(`[${step}] ${label.padEnd(30)} SKIP`); return; }
    if (!send) { plan(step, label, `call ${fn}(${args.map(showArg).join(', ')})`); return; }
    const r = await sendOnce(state, step, signer, { to, data: new ethers.Interface(abi).encodeFunctionData(fn, args) });
    state.record(step, { action: fn, label, to, tx: r.hash, block: r.blockNumber });
    console.log(`[${step}] ${label.padEnd(30)} ${r.hash}`);
  };

  // ---- 1-4: registry + root, with the controller granted to the admin itself ----
  const ens = await deploy('01-ENSRegistry', 'ENSRegistry', admin, []);
  const root = await deploy('02-Root', 'Root', admin, [ens]);
  await call('03-registry.setOwner(root)', 'registry.setOwner -> Root', admin, ens,
    ['function setOwner(bytes32,address)'], 'setOwner', [ethers.ZeroHash, root]);
  // Root.lock is onlyOwner but setSubnodeOwner is onlyController. Granting a
  // throwaway here and forgetting to revoke it is exactly how testnet left the
  // retired governance EOA able to reassign the whole TLD.
  await call('04-root.setController(admin)', 'root.setController(admin)', admin, root,
    ['function setController(address,bool)'], 'setController', [admin.address, true]);

  // ---- 5-9: reverse registrars ----
  const revReg = await deploy('05-ReverseRegistrar', 'ReverseRegistrar', admin, [ens]);
  const defRevReg = await deploy('06-DefaultReverseRegistrar', 'DefaultReverseRegistrar', admin, []);
  await deploy('07-DefaultReverseResolver', 'DefaultReverseResolver', admin, [defRevReg]);
  await call('08-root.setSubnodeOwner(reverse)', 'root.setSubnodeOwner(reverse)', admin, root,
    ['function setSubnodeOwner(bytes32,address)'], 'setSubnodeOwner', [LABELHASH_REVERSE, admin.address]);
  await call('09-registry.setSubnodeOwner(addr.reverse)', 'registry addr.reverse', admin, ens,
    ['function setSubnodeOwner(bytes32,bytes32,address)'], 'setSubnodeOwner',
    [NAMEHASH_REVERSE, LABELHASH_ADDR, revReg]);

  // ---- 10-13: base registrar owns .vinu ----
  const baseReg = await deploy('10-BaseRegistrar', 'BaseRegistrarImplementation', admin, [ens, NAMEHASH_VINU]);
  await call('11-root.setSubnodeOwner(vinu)', 'root.setSubnodeOwner(vinu)', admin, root,
    ['function setSubnodeOwner(bytes32,address)'], 'setSubnodeOwner', [LABELHASH_VINU, baseReg]);
  const ownedResolver = await deploy('12-OwnedResolver', 'OwnedResolver', admin, []);
  await call('13-baseRegistrar.setResolver', 'baseRegistrar.setResolver', admin, baseReg,
    ['function setResolver(address)'], 'setResolver', [ownedResolver]);

  // ---- 14-15: oracle stack, owned by the UPDATER only for the push oracle ----
  const usdOracle = await deploy('14-VinuUsdOracle', 'VinuUsdOracle', updater,
    [initialAnswer, 'coingecko', PARAMS.oracleMaxAge, PARAMS.oracleMinAnswer,
     PARAMS.oracleMaxAnswer, PARAMS.oracleMaxChangeBps]);
  // Deployed by ADMIN, not the updater: testnet gave this to the unattended CI
  // key, which let a cron key rewrite the entire rent curve via setRentPrices.
  const priceOracle = await deploy('15-ExponentialPremiumPriceOracle', 'ExponentialPremiumPriceOracle', admin,
    [usdOracle, PARAMS.rentPrices, PARAMS.startPremium, PARAMS.premiumDays]);

  // ---- 16-23: wrapper + controller, then authorise ----
  const metadata = await deploy('16-StaticMetadataService', 'StaticMetadataService', admin, [metadataUri]);
  const wrapper = await deploy('17-NameWrapper', 'NameWrapper', admin, [ens, baseReg, metadata]);
  await call('18-baseRegistrar.addController(wrapper)', 'baseReg.addController(wrapper)', admin, baseReg,
    ['function addController(address)'], 'addController', [wrapper]);
  const controller = await deploy('19-ETHRegistrarController', 'ETHRegistrarController', admin,
    [baseReg, priceOracle, PARAMS.minCommitmentAge, PARAMS.maxCommitmentAge, revReg, defRevReg, ens]);
  await call('20-baseRegistrar.addController(controller)', 'baseReg.addController(ctrl)', admin, baseReg,
    ['function addController(address)'], 'addController', [controller]);
  await call('21-nameWrapper.setController', 'wrapper.setController(ctrl)', admin, wrapper,
    ['function setController(address,bool)'], 'setController', [controller, true]);
  await call('22-reverseRegistrar.setController', 'revReg.setController(ctrl)', admin, revReg,
    ['function setController(address,bool)'], 'setController', [controller, true]);
  await call('23-defaultReverseRegistrar.setController', 'defRevReg.setController(ctrl)', admin, defRevReg,
    ['function setController(address,bool)'], 'setController', [controller, true]);

  // ---- 24-26: everything that binds the controller immutably comes AFTER it ----
  await deploy('24-StaticBulkRenewal', 'StaticBulkRenewal', admin, [controller]);
  const publicResolver = await deploy('25-PublicResolver', 'PublicResolver', admin,
    [ens, wrapper, controller, revReg]);
  await call('26-reverseRegistrar.setDefaultResolver', 'revReg.setDefaultResolver', admin, revReg,
    ['function setDefaultResolver(address)'], 'setDefaultResolver', [publicResolver]);

  // ---- 27-28: resolution surface ----
  const gateway = await deploy('27-GatewayProvider', 'GatewayProvider', admin, [admin.address, gateways]);
  await deploy('28-UniversalResolver', 'UniversalResolver', admin, [admin.address, ens, gateway]);

  if (!send) {
    console.log('\nDRY RUN complete — no transactions sent. Re-run with --send.');
    console.log('Root.lock(vinu) is NOT part of this script; it is irreversible (lock-vinu-root.js).');
    return;
  }

  // ---- 29: verify ----
  console.log('\n=== verification ===');
  const failures = [];
  const verify = async (name, read, ok, show = String) => {
    let result;
    try {
      const value = await read();
      result = `${show(value)} ${ok(value) ? 'OK' : 'MISMATCH'}`;
      if (!ok(value)) failures.push(name);
    } catch (e) {
      result = `FAILED: ${e.shortMessage || e.message}`;
      failures.push(name);
    }
    console.log(`${name.padEnd(26)}: ${result}`);
  };
  const reg = new ethers.Contract(ens, ['function owner(bytes32) view returns (address)'], provider);
  await verify('registry.owner(vinu)', () => reg.owner(NAMEHASH_VINU), (a) => a.toLowerCase() === baseReg.toLowerCase());
  const br = new ethers.Contract(baseReg, ['function baseNode() view returns (bytes32)'], provider);
  await verify('baseRegistrar.baseNode', () => br.baseNode(), (node) => node === NAMEHASH_VINU);
  const ctl = new ethers.Contract(controller,
    ['function paused() view returns (bool)', 'function rentPrice(string,uint256) view returns (tuple(uint256,uint256))'], provider);
  await verify('controller.paused()', () => ctl.paused(), (paused) => !paused);
  await verify('rentPrice(14 chars, 1y)', () => ctl.rentPrice('bootstrapsmoke', 31536000n), (p) => p[0] > 0n,
    (p) => `${ethers.formatEther(p[0] + p[1])} VC`);

  const rootC = new ethers.Contract(root,
    ['function controllers(address) view returns (bool)', 'function locked(bytes32) view returns (bool)'], provider);
  await verify('root.controllers(admin)', () => rootC.controllers(admin.address), Boolean);
  // Either value is fine: locking is a separate, irreversible decision (lock-vinu-root.js).
  await verify('root.locked(vinu)', () => rootC.locked(LABELHASH_VINU), () => true);
  const provided = new ethers.Contract(gateway, ['function gateways() view returns (string[])'], provider);
  await verify('gateways()', () => provided.gateways(), (held) => !gatewayMismatch(gateway, [...held], gateways), showArg);

  console.log(`\nWrote ${state.file}`);
  console.log('NEXT: wire the oracle cron BEFORE 12h elapse, or latestAnswer() reverts StaleAnswer and rentPrice() with it.');
  if (failures.length > 0) throw new Error(`verification failed: ${failures.join(', ')}`);
}

if (require.main === module) {
  main().catch((e) => { console.error('FAILED:', e.message); exitWhenPrinted(1); });
}

module.exports = { arg, checkArgv, requireGateways, requireMetadataUri, requireInitialAnswer, ignoredFlags, gatewayMismatch, State, sendOnce, LOCAL_BATCH_GATEWAY };
