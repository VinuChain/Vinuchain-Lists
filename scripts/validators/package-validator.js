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
 * eth_getCode (a proxy's implementation found through its EIP-1967 slot with eth_getStorageAt), every listed RPC of every chain must answer that chain's eth_chainId
 * (an unreachable testnet RPC is a warning), and the current
 * Controller's defaultTickSpacing must agree with the current fee tiers, and each
 * mainnet contract row's ABI must match its deployed bytecode: fewer than half of
 * the ABI's function selectors appearing in the code as pushed constants is an
 * error (wrong ABI or wrong address); any missing selector is a warning. This
 * checks for a constant that appears in the code, not a function that is
 * dispatched (see pushedSelectors): it can miss a wrong ABI that shares constants
 * with the code, and the pinned codeHash is what pins the code. Only ABIs
 * attached to a mainnet row are compared.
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
    // An address in both lists on one chain is an error: getTokenStatus reports it blacklisted, but
    // the registry must not say both (tokens/<address>/ is named for the address: validate.js).
    const verified = model.tokens.find(v => `${v.chainId}:${v.address.toLowerCase()}` === key);
    if (verified) {
      errors.push(`blacklisted token ${t.address} on chain ${t.chainId} (registry/token-blacklist.json) is also a verified token (tokens/${verified.address}/${verified.address}.json, ${verified.symbol})`);
    }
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

// What solc writes for each key of its metadata map (docs.soliditylang.org, "Contract Metadata";
// CompilerStack::createCBORMetadata): the IPFS multihash (34 bytes), a Swarm hash (32 bytes), the
// compiler version as 3 bytes for a release or as text for a prerelease (Version.cpp's
// VersionStringStrict: `-prerelease`, then `+commit.` and 8 hex digits, with `.mod` for a build
// from a changed tree; a release's 3 bytes start with major version 0, as every solc release so
// far), and `experimental: true`. And the keys together, in solc's order: the hash (none with
// bytecodeHash none), then `experimental`, then `solc`, which every version from 0.5.9 writes.
// The limit: the 32 hash bytes, a release's minor and patch bytes and a prerelease's text can be
// anything of their form, so code placed in them still decodes as metadata; no format check can
// tell it apart (Opus R44-2, R45-3, Codex WH-AI R46 2). With the version last, no code can follow it.
const SOLC_VERSION_TEXT = /^[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?(\+commit\.[0-9a-f]{8}(\.mod)?)?$/;
// The keys in the order solc writes them (Opus R45-1): bzzr0 alone or with experimental (before
// 0.5.9), or at most one hash, then experimental, then solc.
const METADATA_KEY_ORDER = /^(bzzr0(,experimental)?|((ipfs|bzzr0|bzzr1),)?(experimental,)?solc)$/;
const METADATA_VALUES = {
  ipfs: (v, hash) => v.major === 2 && v.value === 34 && hash.startsWith('\x12\x20'), // sha2-256 multihash
  bzzr0: (v) => v.major === 2 && v.value === 32,
  bzzr1: (v) => v.major === 2 && v.value === 32,
  solc: (v, text) => (v.major === 2 && v.value === 3 && text.charCodeAt(0) === 0) || (v.major === 3 && SOLC_VERSION_TEXT.test(text)),
  experimental: (v) => v.b === 0xf5,
};

// Where the Solidity metadata starts, or the code's length when there is none. The last two bytes
// are the metadata's length, and the bytes before them must decode exactly as solc's CBOR map:
// each key one solc writes, once, with the value solc writes for it (METADATA_VALUES), in a set of
// keys solc writes. Codex WH-AI R43 1, R44 1 and R45 1, Neon substitute R14 1 and R16 2: bytes that
// only look like a map, followed by code, are not one.
function metadataStart(bytes) {
  if (bytes.length < 2) return bytes.length;
  const length = (bytes[bytes.length - 2] << 8) | bytes[bytes.length - 1];
  const end = bytes.length - 2;
  const start = end - length;
  if (start < 0) return bytes.length; // a negative start fails the map test too; this keeps reads inside the code
  let p = start;
  // p only moves forward, so a head or string that runs past the metadata (into the length bytes or
  // beyond the code) leaves p beyond its end, which the last test rejects. No length (0x0000) puts the
  // map head on the length's first byte, 0x00, which is no map.
  //
  // One CBOR head: its major type and argument. solc writes an argument inline, or in one more byte
  // (0x58, 0x78: CompilerStack's MetadataCBOREncoder) only when it is 24 or more; never wider.
  const head = () => {
    const b = bytes[p++];
    const info = b & 31;
    let value = info;
    if (info === 24) {
      value = bytes[p++];
      if (value < 24) return null; // Opus R44-1: solc writes a shorter argument inline
    } else if (info > 24) return null;
    return { major: b >> 5, value, b };
  };
  const string = (n) => {
    const s = bytes.subarray(p, p + n).toString('latin1');
    p += n;
    return s;
  };
  const map = head();
  if (!map || map.major !== 5) return bytes.length; // an empty map fails the key test below
  const seen = new Set();
  for (let k = 0; k < map.value; k += 1) {
    const key = head();
    if (!key || key.major !== 3) return bytes.length;
    const name = string(key.value);
    if (!Object.hasOwn(METADATA_VALUES, name) || seen.has(name)) return bytes.length;
    seen.add(name);
    const value = head();
    if (!value) return bytes.length;
    const text = value.major === 2 || value.major === 3 ? string(value.value) : '';
    if (!METADATA_VALUES[name](value, text)) return bytes.length;
  }
  if (!METADATA_KEY_ORDER.test([...seen].join())) return bytes.length;
  return p === end ? start : bytes.length;
}

/**
 * The selector-width constants a contract's code pushes: a linear scan, not an analysis of
 * the dispatcher. It walks the code one instruction at a time, so push data is never read as
 * instructions, and stops at the Solidity metadata (see metadataStart). Each PUSH1 to PUSH4
 * value is one 4-byte constant, left-padded with zeros, so a selector with leading zero bytes,
 * which solc pushes with a shorter PUSH, is found too; PUSH0 is 0x00000000.
 *
 * The limit, by design: this finds a constant that appears in the code, not a function that is
 * dispatched. A selector the code only uses as data reads present: one it passes to another
 * contract, and every selector of a child contract whose creation code it embeds (a factory
 * carries its pools' selectors). So an ABI that is wrong but shares most of its selectors with
 * the code passes, with a warning or with none. The pinned codeHash ties a row's address to its
 * exact bytecode; it says nothing about which ABI is attached, so a wrong ABI on a row whose
 * address and code are right is caught only by this check or by review.
 */
function pushedSelectors(code) {
  const bytes = Buffer.from(String(code || '').replace(/^0x/i, ''), 'hex');
  const end = metadataStart(bytes);
  const found = new Set();
  for (let i = 0; i < end; i += 1) {
    const op = bytes[i];
    if (op === 0x5f) found.add('00000000');
    if (op < 0x60 || op > 0x7f) continue;
    const n = op - 0x5f;
    if (n <= 4 && i + n < end) found.add(bytes.subarray(i + 1, i + 1 + n).toString('hex').padStart(8, '0'));
    i += n;
  }
  return found;
}

/**
 * Which of an ABI's function selectors appear in the deployed code as pushed constants (see
 * pushedSelectors): evidence that the ABI belongs to the code, not proof that each function is
 * dispatched. A list of codes is one contract seen through several bytecodes (a proxy shell and
 * its implementation): a selector in any of them counts.
 */
function selectorCoverage(abi, code) {
  const words = new Set();
  for (const c of Array.isArray(code) ? code : [code]) for (const w of pushedSelectors(c)) words.add(w);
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

/** 'error': under half the ABI's selectors appear in the code (wrong ABI or address); 'warn': some are missing. */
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
  // Every chain's exported RPCs must answer its own chain ID (Neon substitute R1 2: a testnet
  // URL pointing at mainnet). Any failure on mainnet is an error; on another chain an
  // endpoint answering the wrong chain is an error and an unreachable one a warning (testnet
  // outages are not registry errors).
  for (const chain of model.chains) {
    for (const rpc of chain.rpcUrls || []) {
      try {
        await onchain.probeEndpoint(rpc, chain.id, fetchImpl, timeoutMs);
        log(`ok   rpc ${rpc} (chain ${chain.id})`);
      } catch (e) {
        if (chain.id === MAINNET || e.chainMismatch) errors.push(`chain ${chain.id} rpcUrl ${rpc}: ${e.message}`);
        else warn(`chain ${chain.id} rpcUrl ${rpc} unreachable: ${e.message}`);
      }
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
    // A proxy row's ABI may describe the shell's own functions (admin, upgradeTo) or the
    // implementation's, so look in both codes. These are the bytes whose hashes
    // were just checked: fetching them again could analyse an implementation upgraded in
    // between (Neon substitute R4 1).
    const codes = [result.code];
    if (result.implCode) codes.push(result.implCode);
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
  pushedSelectors,
  metadataStart,
};
