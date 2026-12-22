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
 * Controller's defaultTickSpacing must agree with the current fee tiers.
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
    for (const generation of Object.keys(tier.tickSpacing)) {
      if (!deployments[generation]) {
        errors.push(`vinuswap fee tier ${tier.fee}: generation ${generation} has no contracts`);
      }
    }
  }
  return errors;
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
      const expected = tier.tickSpacing[CURRENT] || 0;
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
};
