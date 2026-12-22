/**
 * Checks for the @vinu/registry package model (see scripts/package/load-registry.js).
 *
 * Off-chain (checkRegistry): JSON Schema for the registry/*.json sources, EIP-55
 * checksums on every address the package exports, duplicate symbol and address
 * pairs, and that every ABI parses. The build refuses to emit a package that
 * fails these.
 *
 * Live (checkRegistryLive, read-only): compares what the package exports with
 * VinuChain mainnet (chain 207). Every contract, the chain's multicall3 and the
 * blacklisted tokens and pools must have code, pinned codeHashes must match
 * eth_getCode, every listed RPC must answer eth_chainId 207, and the current
 * Controller's defaultTickSpacing must agree with the current fee tiers, and each
 * mainnet contract row's ABI must describe its deployed bytecode: fewer than half
 * of the ABI's function selectors in the code's dispatcher is an error (wrong ABI
 * or wrong address); any missing selector is a warning. This is heuristic
 * evidence (see selectorCoverage), and only ABIs attached to a mainnet row are
 * compared.
 * Testnet (206) entries are covered by `npm run validate:onchain` and skipped here.
 */

const fs = require('fs');
const path = require('path');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const { getAddress, Fragment, id: keccakId, AbiCoder } = require('ethers');

const { safeReadJSON } = require('../utils/safe-json');
const { CURRENT } = require('../package/load-registry');

const MAINNET = 207;

const SOURCES = [
  ['registry/chains.json', 'schemas/chains.schema.json'],
  ['registry/token-blacklist.json', 'schemas/token-blacklist.schema.json'],
  ['registry/vinuswap.json', 'schemas/vinuswap.schema.json'],
];

// Token and contract entries reuse the schemas validate.js applies, so the
// loader never sees malformed input even when this runs on its own.
function entrySources(root) {
  const out = [];
  const tokensDir = path.join(root, 'tokens');
  if (fs.existsSync(tokensDir)) {
    for (const d of fs.readdirSync(tokensDir).filter(d => d.startsWith('0x'))) {
      out.push([`tokens/${d}/${d}.json`, 'schemas/token.schema.json']);
    }
  }
  const contractsDir = path.join(root, 'contracts');
  if (fs.existsSync(contractsDir)) {
    for (const slug of fs.readdirSync(contractsDir)) {
      if (fs.existsSync(path.join(contractsDir, slug, 'info.json'))) {
        out.push([`contracts/${slug}/info.json`, 'schemas/contract.schema.json']);
      }
    }
  }
  return out;
}

function checkSchemas(root) {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const errors = [];
  const compiled = new Map();
  for (const [source, schema] of [...SOURCES, ...entrySources(root)]) {
    if (!compiled.has(schema)) compiled.set(schema, ajv.compile(safeReadJSON(path.join(root, schema))));
    const validate = compiled.get(schema);
    if (!validate(safeReadJSON(path.join(root, source)))) {
      for (const e of validate.errors) {
        errors.push(`${source}${e.instancePath || ''}: ${e.message}`);
      }
    }
  }
  return errors;
}

// Every address the package exports, with a label for error messages.
function exportedAddresses(model) {
  const out = [];
  for (const chain of model.chains) {
    for (const [key, c] of Object.entries(chain.contracts)) {
      out.push({ label: `chain ${chain.id} contracts.${key}`, address: c.address });
    }
  }
  for (const t of model.tokens) out.push({ label: `token ${t.symbol}`, address: t.address });
  for (const t of model.blacklistedTokens) {
    out.push({ label: `blacklisted token ${t.symbol}`, address: t.address });
    if (t.impersonates) out.push({ label: `blacklisted token ${t.symbol} impersonates`, address: t.impersonates });
  }
  for (const [slug, p] of Object.entries(model.projects)) {
    for (const c of p.contracts) {
      out.push({ label: `${slug}/${c.name} (${c.generation})`, address: c.address });
    }
  }
  for (const p of model.vinuswap.poolBlacklist) out.push({ label: 'blacklisted pool', address: p.address });
  return out;
}

function checkChecksums(model) {
  const errors = [];
  for (const { label, address } of exportedAddresses(model)) {
    let expected;
    try {
      expected = getAddress(String(address).toLowerCase());
    } catch (e) {
      errors.push(`${label}: not an address: ${address}`);
      continue;
    }
    if (address !== expected) errors.push(`${label}: ${address} is not EIP-55 checksummed (expected ${expected})`);
  }
  return errors;
}

function checkDuplicates(model) {
  const errors = [];
  const seen = (map, key, label) => {
    if (map.has(key)) errors.push(`${label} duplicates ${map.get(key)}`);
    else map.set(key, label);
  };

  const chainIds = new Map();
  const chainKeys = new Map();
  for (const c of model.chains) {
    seen(chainIds, String(c.id), `chain ${c.key} id ${c.id}`);
    seen(chainKeys, c.key, `chain key ${c.key}`);
  }

  const tokenAddr = new Map();
  const tokenSymbol = new Map();
  for (const t of model.tokens) {
    seen(tokenAddr, `${t.chainId}:${t.address.toLowerCase()}`, `token ${t.symbol} ${t.address}`);
    seen(tokenSymbol, `${t.chainId}:${t.symbol}`, `token symbol ${t.symbol} on ${t.chainId}`);
  }

  const blacklisted = new Map();
  for (const t of model.blacklistedTokens) {
    const key = `${t.chainId}:${t.address.toLowerCase()}`;
    seen(blacklisted, key, `blacklisted token ${t.address}`);
    if (tokenAddr.has(key)) errors.push(`blacklisted token ${t.address} is also a verified token (${tokenAddr.get(key)})`);
    if (t.impersonates && !tokenAddr.has(`${t.chainId}:${t.impersonates.toLowerCase()}`)) {
      errors.push(`blacklisted token ${t.address} impersonates ${t.impersonates}, which is not a verified token`);
    }
  }

  // An address names one contract per chain, whichever project lists it. A
  // token's own contract (e.g. vitainu/VitaInu) legitimately repeats its token row.
  const contractAddr = new Map();
  for (const [slug, p] of Object.entries(model.projects)) {
    for (const c of p.contracts) {
      seen(contractAddr, `${c.chainId}:${c.address.toLowerCase()}`, `${slug}/${c.name} ${c.address}`);
    }
  }

  const pools = new Map();
  for (const p of model.vinuswap.poolBlacklist) {
    const key = `${p.chainId}:${p.address.toLowerCase()}`;
    seen(pools, key, `blacklisted pool ${p.address}`);
    if (contractAddr.has(key)) errors.push(`blacklisted pool ${p.address} is a registry contract (${contractAddr.get(key)})`);
  }

  const fees = new Map();
  for (const t of model.vinuswap.feeTiers) seen(fees, String(t.fee), `fee tier ${t.fee}`);
  return errors;
}

function checkAbis(model) {
  const errors = [];
  for (const [slug, abis] of Object.entries(model.abis)) {
    for (const [name, abi] of Object.entries(abis)) {
      if (!Array.isArray(abi) || abi.length === 0) {
        errors.push(`${slug}/${name}_abi.json: ABI must be a non-empty array`);
        continue;
      }
      // Fragment.from per entry, not new Interface(abi): Interface skips a
      // fragment it cannot parse with a console warning instead of throwing.
      abi.forEach((entry, i) => {
        try {
          Fragment.from(entry);
        } catch (e) {
          errors.push(`${slug}/${name}_abi.json: does not parse: entry ${i}: ${e.shortMessage || e.message}`);
        }
      });
    }
    for (const c of model.projects[slug].contracts) {
      if (!abis[c.artifact]) errors.push(`${slug}/${c.name}: no ABI ${c.artifact}_abi.json`);
    }
  }
  return errors;
}

function checkVinuswap(model) {
  const errors = [];
  const { deployments, contractRoles, feeTiers } = model.vinuswap;
  const current = deployments[CURRENT];
  if (!current) return ['vinuswap: no current deployment'];
  for (const role of Object.keys(contractRoles)) {
    if (!current[role]) errors.push(`vinuswap current deployment has no ${role} (${contractRoles[role]})`);
  }
  for (const tier of feeTiers) {
    if (tier.tickSpacing[CURRENT] === undefined) {
      errors.push(`vinuswap fee tier ${tier.fee}: tickSpacing has no ${CURRENT} entry (record 0 if the Controller has no default)`);
    }
    for (const generation of Object.keys(tier.tickSpacing)) {
      if (!deployments[generation]) {
        errors.push(`vinuswap fee tier ${tier.fee}: generation ${generation} has no contracts`);
      }
    }
  }
  return errors;
}

/**
 * The selectors solc's function dispatcher branches on. Heuristic: it recognises the
 * shapes solc emits for a dispatcher case, not every way bytecode can compare a value.
 * Walks the opcodes (so push data is never read as an opcode and nothing is matched at
 * a misaligned offset) and keeps a 1- to 4-byte PUSH immediate only when it is one
 * dispatcher case: the selector compared with the calldata selector already on the
 * stack, and the result feeding a conditional jump to a constant destination:
 *   `DUPn|SHR|JUMPDEST|JUMPI|POP PUSHn sel EQ|SUB PUSHm dest JUMPI` (legacy codegen's `DUP1 ... EQ`;
 *     via-IR's `DUP2 ... EQ`, a last case straight after `SHR` or after the previous
 *     case's `JUMPI` or `JUMPI POP`, or a `SUB` that jumps away
 *     when the selector differs), or
 *   `PUSHn sel DUP2 EQ PUSHm dest JUMPI`.
 * solc pushes each selector with the shortest
 * PUSH that fits (PUSH3 for 0x00115269), so the immediate is left-padded to 4 bytes.
 * A value the code only compares (`x == 0xcc7a262e` in a function body, whose result
 * is returned rather than jumped on) or pushes to build calldata for another contract
 * is not a dispatcher case and is not counted.
 *
 * The walk stops where the outer contract's code ends: at the first instruction-
 * aligned INVALID (0xfe) that is followed by the trailing metadata (0xa264 /
 * 0xa265) or by another contract's prologue (`PUSH1|PUSH2 <ptr> [DUP1...] PUSH1 0x40 MSTORE`;
 * optimized via-IR code has a DUP1 there).
 * solc appends the creation code of contracts it deploys (a factory's pools) after
 * that INVALID, and their dispatchers must not count for the outer contract.
 */
const CODE_END_AFTER_INVALID = /^(a26[45]|60[0-9a-f]{2}(?:80)*604052|61[0-9a-f]{4}(?:80)*604052)/;

function dispatchedSelectors(code) {
  const hex = String(code || '').toLowerCase().replace(/^0x/, '');
  const ops = [];
  for (let i = 0; i + 2 <= hex.length; ) {
    const op = parseInt(hex.slice(i, i + 2), 16);
    if (op === 0xfe && CODE_END_AFTER_INVALID.test(hex.slice(i + 2, i + 16))) break;
    i += 2;
    let immediate = null;
    if (op >= 0x60 && op <= 0x7f) {
      const n = op - 0x5f;
      if (i + n * 2 <= hex.length) immediate = hex.slice(i, i + n * 2);
      i += n * 2;
    }
    ops.push([op, immediate]);
  }
  const SUB = 0x03;
  const EQ = 0x14;
  const SHR = 0x1c;
  const POP = 0x50;
  const JUMPI = 0x57;
  const JUMPDEST = 0x5b;
  const DUP2 = 0x81;
  const at = k => (ops[k] ? ops[k][0] : undefined);
  // `PUSHm dest JUMPI` at k: a conditional jump to a constant destination.
  const jumpsOn = k => at(k) >= 0x60 && at(k) <= 0x62 && at(k + 1) === JUMPI;
  // What leaves the calldata selector on top of the stack just before a case's PUSH.
  const selectorOnTop = op =>
    (op >= 0x80 && op <= 0x8f) || op === SHR || op === JUMPDEST || op === JUMPI || op === POP;
  const selectors = new Set();
  for (let k = 0; k < ops.length; k++) {
    const [op, immediate] = ops[k];
    if (op < 0x60 || op > 0x63 || immediate === null) continue; // PUSH1..PUSH4 only
    const compareForm = selectorOnTop(at(k - 1)) && (at(k + 1) === EQ || at(k + 1) === SUB) && jumpsOn(k + 2);
    const dup2Form = at(k + 1) === DUP2 && at(k + 2) === EQ && jumpsOn(k + 3);
    if (compareForm || dup2Form) selectors.add(immediate.padStart(8, '0'));
  }
  return selectors;
}

/**
 * Which of an ABI's function selectors the deployed dispatcher handles. Heuristic
 * evidence both ways, not proof: a present selector means the code has a
 * dispatcher-shaped branch on it (see dispatchedSelectors); a missing one means no
 * such branch was found, which for solc output means the contract has no such
 * function, but a dispatcher shape the scan does not recognise would also miss.
 */
function selectorCoverage(abi, code) {
  // A list of codes is one contract seen through several bytecodes (a proxy shell and
  // its implementation): a call reaches whichever dispatcher handles the selector.
  const words = new Set();
  for (const c of Array.isArray(code) ? code : [code]) for (const w of dispatchedSelectors(c)) words.add(w);
  const present = [];
  const missing = [];
  for (const entry of abi) {
    if (entry.type !== 'function') continue;
    const fn = Fragment.from(entry);
    const selector = keccakId(fn.format('sighash')).slice(2, 10);
    (words.has(selector) ? present : missing).push(fn.name);
  }
  return { present, missing, total: present.length + missing.length };
}

/** 'error': under half the ABI's functions are deployed (wrong ABI or address); 'warn': some are missing. */
function classifyCoverage({ present, missing, total }) {
  if (!total) return 'ok';
  if (present.length * 2 < total) return 'error';
  return missing.length ? 'warn' : 'ok';
}

function checkRegistry(model, root) {
  return [
    ...checkSchemas(root),
    ...checkChecksums(model),
    ...checkDuplicates(model),
    ...checkAbis(model),
    ...checkVinuswap(model),
  ];
}

// --- live ---------------------------------------------------------------

const DEFAULT_TICK_SPACING = keccakId('defaultTickSpacing(address,uint24)').slice(0, 10);

async function checkRegistryLive(model, options = {}) {
  const onchain = require('./onchain-validator');
  const { fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = options;
  // The public RPC rate-limits bursts (HTTP 429); pace calls so a full run stays under it.
  const paceMs = options.paceMs === undefined ? Number(process.env.PACKAGE_LIVE_PACE_MS || 250) : options.paceMs;
  const pace = () => new Promise(resolve => setTimeout(resolve, paceMs));
  const log = options.log || (() => {});
  const warn = options.warn || (line => log(`WARN ${line}`));
  const errors = [];
  const mainnet = model.chains.find(c => c.id === MAINNET);
  if (!mainnet) return [`registry/chains.json has no chain ${MAINNET}`];
  const url = await onchain.resolveCheckedRpc(MAINNET, fetchImpl, timeoutMs);
  for (const rpc of mainnet.rpcUrls) {
    try {
      await onchain.probeEndpoint(rpc, MAINNET, fetchImpl, timeoutMs);
      log(`ok   rpc ${rpc}`);
    } catch (e) {
      errors.push(`chain ${MAINNET} rpcUrl ${rpc}: ${e.message}`);
    }
  }

  const pinned = [];
  for (const [key, c] of Object.entries(mainnet.contracts)) {
    pinned.push({ slug: 'chains', contract: { name: key, chainId: MAINNET, ...c } });
  }
  for (const [slug, p] of Object.entries(model.projects)) {
    for (const c of p.contracts) if (c.chainId === MAINNET) pinned.push({ slug, contract: c });
  }
  for (const { slug, contract } of pinned) {
    await pace();
    const result = await onchain.checkContractCode(url, contract, slug, fetchImpl, timeoutMs);
    errors.push(...result.errors);
    if (!result.errors.length) log(`ok   ${slug}/${contract.name} ${contract.address}`);
    const abi = slug === 'chains' ? undefined : model.abis[slug] && model.abis[slug][contract.artifact];
    if (!abi || result.errors.length) continue;
    await pace();
    // A proxy row's ABI may describe the shell's own functions (admin, upgradeTo) or the
    // implementation's, so compare against both dispatchers.
    const codes = [await onchain.getCode(url, contract.address, fetchImpl, timeoutMs)];
    if (contract.implCodeHash) {
      await pace();
      const impl = await onchain.readEip1967Impl(url, contract.address, fetchImpl, timeoutMs);
      if (impl) {
        await pace();
        codes.push(await onchain.getCode(url, impl, fetchImpl, timeoutMs));
      }
    }
    const coverage = selectorCoverage(abi, codes);
    const { present, missing, total } = coverage;
    const verdict = classifyCoverage(coverage);
    const label = `${slug}/${contract.name} ${contract.address}: ${contract.artifact}_abi.json`;
    if (verdict === 'error') {
      errors.push(`${label} matches only ${present.length}/${total} function selectors in the deployed bytecode (wrong ABI or wrong address)`);
    } else if (verdict === 'warn') {
      warn(`${label} has ${missing.length}/${total} functions not in the deployed bytecode: ${missing.join(', ')}`);
    } else if (total) {
      log(`ok   ${slug}/${contract.name} ABI ${present.length}/${total} selectors`);
    }
  }

  const mustHaveCode = [
    ...model.blacklistedTokens.filter(t => t.chainId === MAINNET).map(t => [`blacklisted token ${t.symbol}`, t.address]),
    ...model.vinuswap.poolBlacklist.filter(p => p.chainId === MAINNET).map(p => ['blacklisted pool', p.address]),
  ];
  for (const [label, address] of mustHaveCode) {
    await pace();
    const code = await onchain.getCode(url, address, fetchImpl, timeoutMs);
    if (!code || code === '0x') errors.push(`${label} ${address}: no code on chain ${MAINNET}`);
    else log(`ok   ${label} ${address}`);
  }

  if (model.vinuswap.chainId === MAINNET) {
    const { controller, factory } = model.vinuswap.deployments[CURRENT];
    const coder = AbiCoder.defaultAbiCoder();
    for (const tier of model.vinuswap.feeTiers) {
      const data = DEFAULT_TICK_SPACING + coder.encode(['address', 'uint24'], [factory, tier.fee]).slice(2);
      await pace();
      const raw = await onchain.ethCall(url, controller, data, fetchImpl, timeoutMs);
      const live = Number(coder.decode(['int24'], raw)[0]);
      const expected = tier.tickSpacing[CURRENT];
      if (live !== expected) {
        errors.push(`vinuswap fee ${tier.fee}: Controller.defaultTickSpacing is ${live}, registry says ${expected}`);
      } else {
        log(`ok   vinuswap fee ${tier.fee} tickSpacing ${live}`);
      }
    }
  }
  return errors;
}

module.exports = {
  checkRegistry,
  checkRegistryLive,
  checkSchemas,
  checkChecksums,
  checkDuplicates,
  checkAbis,
  checkVinuswap,
  exportedAddresses,
  selectorCoverage,
  classifyCoverage,
  dispatchedSelectors,
};
