/**
 * Checks for the @vinu/registry package model (see scripts/package/load-registry.js).
 *
 * Off-chain (checkRegistry): JSON Schema for the registry/*.json and labels sources, EIP-55
 * checksums on every address the package exports, duplicate addresses, symbols
 * and names per chain, that every ABI parses, each chain's explorer API bases and native logo,
 * the apps list, the address labels, and the chains and tokens outside VinuChain
 * (RPC and explorer links, repeats, tokens on a chain the file does not describe and
 * chains with no tokens). The build refuses to emit a package that fails these.
 * VinuSwap pools (checkVinuswap): each listed pool's address is the CREATE2 address its
 * generation's factory and pool init code hash give, its tokens are registry tokens in
 * order, its fee is a recorded tier, and every generation's factory has a hash.
 *
 * Live (checkRegistryLive, read-only): compares what the package exports with
 * VinuChain mainnet (chain 207) and testnet (chain 206). Every contract row on
 * either chain, mainnet's multicall3 and the mainnet blacklisted tokens and pools
 * must have code, a labelled mainnet account must have none, pinned codeHashes
 * must match eth_getCode (a proxy's
 * implementation found through its EIP-1967 slot with eth_getStorageAt), every
 * listed RPC of every chain must answer that chain's eth_chainId (an unreachable
 * testnet RPC is a warning), the current Controller's defaultTickSpacing must agree
 * with the current fee tiers, and each contract row's ABI must match its deployed
 * bytecode: fewer than half of the ABI's function selectors appearing in the code
 * as pushed constants is an error (wrong ABI or wrong address), and so is any
 * missing selector (an ABI listing functions the code lacks; issue #110). This
 * checks for a constant that appears in the code, not a function that is
 * dispatched (see pushedSelectors): it can miss a wrong ABI whose selectors all
 * appear as constants in the code, and the pinned codeHash is what pins the code.
 * Only ABIs attached to a contract row are compared. Each listed VinuSwap pool is read
 * through Multicall3 (its factory, tokens, fee, tick spacing and the factory's getPool), and
 * any pool a factory reports for two registry tokens at a recorded fee tier that is neither
 * listed nor blacklisted is a warning. The testnet rows are checked
 * last; when no testnet RPC answers, or it stops partway, the rows left are skipped
 * with a warning (an error with ONCHAIN_STRICT_TESTNET=1, or when the RPC is still
 * rate-limited after the retries or refuses with a JSON-RPC error or an HTTP 4xx).
 *
 * Live, explorers (checkExplorersLive, read-only): each chain's explorer site, its
 * Etherscan-compatible API and its REST API must answer 200 with no redirect and the
 * right body shape. A testnet outage is a warning and a lasting rate limit an error, as for
 * its RPCs.
 *
 * Live (checkExternalTokensLive, read-only): every RPC listed in
 * registry/external-tokens.json must answer its chain's ID, and each token there is read
 * from one that does (falling back to the next when one fails partway): code hash, symbol(),
 * name(), decimals() and its EIP-1967 slot must match the row. An unreachable RPC, or every RPC
 * failing, is a warning (another chain's outage is not a registry error, nor is its rate limit),
 * except when every failure on that chain is a JSON-RPC error that is not a rate limit: then it is
 * an error.
 *
 * In all three, `options.isNew(key)` says whether the change being checked adds or edits a row or
 * URL (utils/registry-rows.js). This is its only live check, so an outage that leaves it unread is
 * an error on every chain.
 */

const fs = require('fs');
const path = require('path');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const { getAddress, Fragment, id: keccakId, AbiCoder, keccak256, getCreate2Address } = require('ethers');

const { safeReadJSON } = require('../utils/safe-json');
const { validateURL, validateURLs } = require('../utils/url-validator');
const { CURRENT, ROOT } = require('../package/load-registry');
const { rowKey } = require('../utils/registry-rows');
const { lookAlikeKey, createTokenCollisionCheck } = require('../utils/look-alike');

const MAINNET = 207;
const TESTNET = 206;

const SOURCES = [
  ['registry/chains.json', 'schemas/chains.schema.json'],
  ['registry/token-blacklist.json', 'schemas/token-blacklist.schema.json'],
  ['registry/vinuswap.json', 'schemas/vinuswap.schema.json'],
  ['registry/apps.json', 'schemas/apps.schema.json'],
  ['labels/labels.json', 'schemas/labels.schema.json'],
  ['registry/vinuswap-pools.json', 'schemas/vinuswap-pools.schema.json'],
  ['registry/external-tokens.json', 'schemas/external-tokens.schema.json'],
];

// Token and contract entries reuse the schemas validate.js applies, so the
// loader never sees malformed input even when this runs on its own.
function entrySources(root) {
  const out = [];
  const tokensDir = path.join(root, 'tokens');
  if (fs.existsSync(tokensDir)) {
    for (const d of fs.readdirSync(tokensDir).filter(d => d.startsWith('0x')).sort()) {
      out.push([`tokens/${d}/${d}.json`, 'schemas/token.schema.json']);
    }
  }
  const contractsDir = path.join(root, 'contracts');
  if (fs.existsSync(contractsDir)) {
    for (const slug of fs.readdirSync(contractsDir).sort()) {
      if (fs.existsSync(path.join(contractsDir, slug, 'info.json'))) {
        out.push([`contracts/${slug}/info.json`, 'schemas/contract.schema.json']);
      }
    }
  }
  return out;
}

// The registry sources and, unless sourcesOnly (npm run validate checks token and contract
// entries itself), every token and contract entry.
function checkSchemas(root, { sourcesOnly = false } = {}) {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const errors = [];
  const compiled = new Map();
  for (const [source, schema] of [...SOURCES, ...(sourcesOnly ? [] : entrySources(root))]) {
    if (!compiled.has(schema)) compiled.set(schema, ajv.compile(safeReadJSON(path.join(root, schema))));
    const validate = compiled.get(schema);
    let data;
    try {
      data = safeReadJSON(path.join(root, source));
    } catch (e) {
      errors.push(`${source}: ${e.message}`); // missing or not JSON: report it and check the rest
      continue;
    }
    if (!validate(data)) {
      for (const e of validate.errors) {
        errors.push(`${source}${e.instancePath || ''}: ${e.message}`);
      }
    }
  }
  return errors;
}

// Every address the package exports, with its chain and a label for error messages.
function exportedAddresses(model) {
  const out = [];
  for (const chain of model.chains) {
    for (const [key, c] of Object.entries(chain.contracts)) {
      out.push({ label: `chain ${chain.id} contracts.${key}`, chainId: chain.id, address: c.address });
    }
  }
  for (const t of model.tokens) out.push({ label: `token ${t.symbol}`, chainId: t.chainId, address: t.address });
  for (const t of model.blacklistedTokens) {
    out.push({ label: `blacklisted token ${t.symbol}`, chainId: t.chainId, address: t.address });
    if (t.impersonates) out.push({ label: `blacklisted token ${t.symbol} impersonates`, chainId: t.chainId, address: t.impersonates });
  }
  for (const [slug, p] of Object.entries(model.projects)) {
    for (const c of p.contracts) {
      out.push({ label: `${slug}/${c.name} (${c.generation})`, chainId: c.chainId, address: c.address });
    }
  }
  for (const p of model.vinuswap.poolBlacklist) out.push({ label: 'blacklisted pool', chainId: p.chainId, address: p.address });
  for (const p of model.vinuswap.pools) {
    out.push({ label: `vinuswap pool ${p.address} (${p.generation})`, chainId: p.chainId, address: p.address });
    out.push({ label: `vinuswap pool ${p.address} token0`, chainId: p.chainId, address: p.token0 });
    out.push({ label: `vinuswap pool ${p.address} token1`, chainId: p.chainId, address: p.token1 });
  }
  for (const t of model.external.tokens) out.push({ label: `external token ${t.symbol} (chain ${t.chainId})`, chainId: t.chainId, address: t.address });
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

function checkDuplicates(model, root = ROOT) {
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
  const checkCollision = createTokenCollisionCheck(path.join(root, 'tokens'));
  for (const t of model.tokens) {
    seen(tokenAddr, `${t.chainId}:${t.address.toLowerCase()}`, `token ${t.symbol} ${t.address}`);
    const collision = checkCollision(t);
    if (collision) errors.push(collision);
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

  const poolAddr = new Map();
  const poolKey = new Map();
  for (const p of model.vinuswap.pools) {
    const key = `${p.chainId}:${p.address.toLowerCase()}`;
    seen(poolAddr, key, `vinuswap pool ${p.address}`);
    seen(poolKey, `${p.chainId}:${p.generation}:${p.token0.toLowerCase()}:${p.token1.toLowerCase()}:${p.fee}`,
      `vinuswap pool ${p.address} (${p.generation} ${p.token0}/${p.token1} fee ${p.fee})`);
    if (contractAddr.has(key)) errors.push(`vinuswap pool ${p.address} is a registry contract (${contractAddr.get(key)})`);
    if (pools.has(key)) errors.push(`vinuswap pool ${p.address} is blacklisted (registry/vinuswap.json poolBlacklist)`);
  }

  // External-chain tokens: one row per address, symbol and name (look-alikes count as the same) on
  // each chain, on a chain the file describes, and never on a VinuChain network (those belong in
  // tokens/).
  const externalChains = new Map();
  for (const c of model.external.chains) seen(externalChains, String(c.id), `external chain ${c.id}`);
  const externalAddr = new Map();
  const externalSymbol = new Map();
  const externalName = new Map();
  for (const t of model.external.tokens) {
    seen(externalAddr, `${t.chainId}:${t.address.toLowerCase()}`, `external token ${t.symbol} ${t.address} on ${t.chainId}`);
    seen(externalSymbol, `${t.chainId}:${lookAlikeKey(t.symbol)}`, `external token symbol ${t.symbol} on ${t.chainId}`);
    seen(externalName, `${t.chainId}:${lookAlikeKey(t.name)}`, `external token name ${t.name} on ${t.chainId}`);
    if (!externalChains.has(String(t.chainId))) errors.push(`external token ${t.symbol} ${t.address} is on chain ${t.chainId}, which registry/external-tokens.json does not describe`);
  }
  for (const c of model.external.chains) {
    if (model.chains.some(v => v.id === c.id)) errors.push(`external chain ${c.id} is a VinuChain network; its tokens belong in tokens/`);
    if (!model.external.tokens.some(t => t.chainId === c.id)) errors.push(`external chain ${c.id} has no tokens in registry/external-tokens.json`);
  }
  return errors;
}

// The schema's patterns let some bad links through, such as a port or a local or metadata name.
function checkExternalUrls(model) {
  return model.external.chains.flatMap(c => [...c.rpcUrls.map(url => ['rpcUrl', url]), ['explorer', c.explorer]]
    .map(([field, url]) => validateURL(url, `external chain ${c.id} ${field} ${url}`))
    .filter(r => !r.valid).map(r => r.error));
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
  const { poolInitCodeHash, poolInitCodeHashes, pools, chainId } = model.vinuswap;
  if (poolInitCodeHashes[CURRENT] !== poolInitCodeHash) {
    errors.push(`vinuswap poolInitCodeHashes.current ${poolInitCodeHashes[CURRENT]} differs from poolInitCodeHash ${poolInitCodeHash}`);
  }
  for (const generation of Object.keys(poolInitCodeHashes)) {
    if (!deployments[generation] || !deployments[generation].factory) {
      errors.push(`vinuswap poolInitCodeHashes.${generation}: generation ${generation} has no factory`);
    }
  }
  // And every generation's factory has a hash, so each generation's pools can be derived.
  for (const [generation, d] of Object.entries(deployments)) {
    if (d.factory && !poolInitCodeHashes[generation]) {
      errors.push(`vinuswap generation ${generation} has a factory but no poolInitCodeHashes entry`);
    }
  }
  // Every listed pool must be derivable: its address is the CREATE2 address its generation's
  // factory gives (token0, token1, fee) with that generation's init code hash. That ties each
  // row to its factory without a network call; validate:package:live reads the pool itself.
  const coder = AbiCoder.defaultAbiCoder();
  for (const p of pools) {
    const label = `vinuswap pool ${p.address} (${p.generation})`;
    if (p.chainId !== chainId) errors.push(`${label}: chain ${p.chainId}, but VinuSwap is on ${chainId}`);
    for (const side of ['token0', 'token1']) {
      const token = model.tokens.find(t => t.chainId === p.chainId && t.address.toLowerCase() === p[side].toLowerCase());
      if (!token) errors.push(`${label}: ${side} ${p[side]} is not a registry token`);
    }
    if (!(p.token0.toLowerCase() < p.token1.toLowerCase())) errors.push(`${label}: token0 must be the lower address`);
    if (!feeTiers.some(t => t.fee === p.fee)) errors.push(`${label}: fee ${p.fee} is not a recorded fee tier`);
    const factory = deployments[p.generation] && deployments[p.generation].factory;
    const hash = poolInitCodeHashes[p.generation];
    if (!factory || !hash) {
      errors.push(`${label}: generation ${p.generation} has no ${factory ? 'pool init code hash' : 'factory'}`);
      continue;
    }
    let derived;
    try {
      const salt = keccak256(coder.encode(['address', 'address', 'uint24'], [p.token0, p.token1, p.fee]));
      derived = getCreate2Address(factory, salt, hash);
    } catch (e) {
      errors.push(`${label}: cannot derive its address: ${e.message}`);
      continue;
    }
    if (derived.toLowerCase() !== p.address.toLowerCase()) {
      errors.push(`${label}: the ${p.generation} factory ${factory} derives ${derived} for ${p.token0}/${p.token1} fee ${p.fee}, not ${p.address}`);
    }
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
 * The selector-width constants a contract's code pushes: a linear scan, not an analysis of
 * the dispatcher. It walks the whole code one instruction at a time, so push data is never read
 * as instructions. Each PUSH1 to PUSH4 value is one 4-byte constant, left-padded with zeros, so
 * a selector with leading zero bytes, which solc pushes with a shorter PUSH, is found too; PUSH0
 * is 0x00000000.
 *
 * The limit, by design: this finds a constant that appears in the code, not a function that is
 * dispatched. A selector the code only uses as data reads present: one it passes to another
 * contract, and every selector of a child contract whose creation code it embeds (a factory
 * carries its pools' selectors). The metadata is scanned too, so a constant in it can read as
 * present; the trailer sits at the end, so it cannot shift the instructions before it. So an ABI
 * that is wrong but whose every selector appears as a constant in the code passes. The pinned
 * codeHash ties a row's address to its exact bytecode; it says nothing about which ABI is
 * attached, so a wrong ABI on a row whose address and code are right is caught only by this
 * check or by review.
 */
function pushedSelectors(code) {
  const bytes = Buffer.from(String(code || '').replace(/^0x/i, ''), 'hex');
  const end = bytes.length;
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

/**
 * 'wrong': under half the ABI's selectors appear in the code (wrong ABI or address);
 * 'incomplete': some are missing (an ABI that lists functions the code lacks); 'ok'. The live
 * check reports both failures as errors (issue #110: the check gates registry PRs).
 */
function classifyCoverage({ present, missing, total }) {
  if (!total) return 'ok';
  if (present.length * 2 < total) return 'wrong';
  return missing.length ? 'incomplete' : 'ok';
}

// Logos are served from this repository's main branch, so a logoURI names a file in it.
const RAW_BASE = 'https://raw.githubusercontent.com/VinuChain/vinuchain-lists/main/';

// Each explorer's API bases are fixed paths under its site (the schema already makes the site a
// bare https origin), and the native currency's logo is a small image in this repository.
function checkChains(model, root) {
  const { validateMagicBytes, LOGO_SIZE_WARNING } = require('./logo-validator');
  const errors = [];
  for (const chain of model.chains) {
    for (const explorer of chain.blockExplorers) {
      const label = `chain ${chain.id} explorer ${explorer.name}`;
      if (explorer.apiUrl !== `${explorer.url}/api`) errors.push(`${label}: apiUrl ${explorer.apiUrl} must be ${explorer.url}/api`);
      if (explorer.restApiUrl !== `${explorer.url}/api/v2`) errors.push(`${label}: restApiUrl ${explorer.restApiUrl} must be ${explorer.url}/api/v2`);
    }
    const logoURI = chain.nativeCurrency.logoURI;
    if (logoURI === undefined) continue;
    const label = `chain ${chain.id} nativeCurrency.logoURI ${logoURI}`;
    const rel = logoURI.startsWith(RAW_BASE) ? logoURI.slice(RAW_BASE.length) : null;
    if (!rel || !/^[A-Za-z0-9_-]+(\/[A-Za-z0-9_.-]+)*\.(png|jpe?g|webp)$/.test(rel) || rel.split('/').includes('..')) {
      errors.push(`${label}: must be ${RAW_BASE}<path to a .png, .jpg or .webp in this repository>`);
      continue;
    }
    const file = path.join(root, ...rel.split('/'));
    if (!fs.existsSync(file)) {
      errors.push(`${label}: ${rel} is not in this repository`);
      continue;
    }
    const size = fs.statSync(file).size;
    if (size > LOGO_SIZE_WARNING) errors.push(`${label}: ${rel} is ${size} bytes, over ${LOGO_SIZE_WARNING}`);
    const header = Buffer.alloc(12);
    const fd = fs.openSync(file, 'r');
    try { fs.readSync(fd, header, 0, 12, 0); } finally { fs.closeSync(fd); }
    const magic = validateMagicBytes(header, path.extname(rel).toLowerCase());
    if (!magic.valid) errors.push(`${label}: ${magic.error}`);
  }
  return errors;
}

// labels/labels.json: checksummed, one label per address and chain, and only for addresses the
// registry does not already describe on that chain (a token, blacklisted token, contract row or pool).
// Its links pass the same URL checks as token and contract links.
function checkLabels(model) {
  const errors = [];
  const labels = model.labels || [];
  const keyOf = (chainId, address) => `${chainId}:${String(address).toLowerCase()}`;
  // The first entry for an address names it: a verified token comes before the blacklisted one that
  // impersonates it and before the pools that hold it.
  const listed = new Map();
  for (const e of exportedAddresses(model)) {
    const key = keyOf(e.chainId, e.address);
    if (!listed.has(key)) listed.set(key, e.label);
  }
  const seen = new Set();
  for (const l of labels) {
    const label = `label ${l.name} ${l.address} (chain ${l.chainId})`;
    for (const e of validateURLs(l, ['source', 'website']).errors) errors.push(`${label}: ${e}`);
    let expected;
    try {
      expected = getAddress(String(l.address).toLowerCase());
    } catch {
      errors.push(`${label}: not an address`);
      continue;
    }
    if (l.address !== expected) errors.push(`${label}: not EIP-55 checksummed (expected ${expected})`);
    const key = keyOf(l.chainId, l.address);
    if (seen.has(key)) errors.push(`${label}: labelled twice on chain ${l.chainId}`);
    seen.add(key);
    const other = listed.get(key);
    if (other) errors.push(`${label}: already in the registry on that chain as ${other}; labels are for addresses it does not list`);
  }
  return errors;
}

// The width and height of a PNG (its IHDR chunk) or WebP (VP8, VP8L or VP8X), else null. It checks
// the marker before the size, not the rest of the image.
function imageSize(buf) {
  if (buf.length >= 24 && buf.toString('latin1', 1, 4) === 'PNG' && buf.toString('latin1', 12, 16) === 'IHDR') return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  if (buf.length >= 30 && buf.toString('latin1', 0, 4) === 'RIFF' && buf.toString('latin1', 8, 12) === 'WEBP') {
    const chunk = buf.toString('latin1', 12, 16);
    if (chunk === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) };
    if (chunk === 'VP8 ' && buf.readUIntBE(23, 3) === 0x9d012a) return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    if (chunk === 'VP8L' && buf[20] === 0x2f) {
      const bits = buf.readUInt32LE(21);
      return { width: (bits & 0x3fff) + 1, height: ((bits >>> 14) & 0x3fff) + 1 };
    }
  }
  return null;
}

// registry/apps.json: unique ids, valid and unique addresses, and every logo a square PNG or WebP of at most
// 100 KB in this repository (its type checked from its bytes, not its name).
function checkApps(root) {
  const { validateMagicBytes, LOGO_SIZE_WARNING } = require('./logo-validator');
  const errors = [];
  const { apps } = safeReadJSON(path.join(root, 'registry', 'apps.json'));
  const ids = new Set();
  const urls = new Set();
  for (const app of apps) {
    if (ids.has(app.id)) errors.push(`app ${app.id}: id listed twice`);
    ids.add(app.id);
    const { valid, error } = validateURL(app.url, `url ${app.url}`); // the schema's pattern lets some bad ones through
    if (valid) {
      const u = new URL(app.url);
      u.pathname = u.pathname.replace(/\/+$/, ''); // https://x.org/a and https://x.org/a/ are the same app
      if (urls.has(u.href)) errors.push(`app ${app.id}: url ${app.url} listed twice`);
      urls.add(u.href);
    } else {
      errors.push(`app ${app.id}: ${error}`);
    }
    const file = path.join(root, app.logo);
    if (!fs.existsSync(file)) {
      errors.push(`app ${app.id}: logo ${app.logo} is not in the repository`);
      continue;
    }
    const buf = fs.readFileSync(file);
    if (buf.length > LOGO_SIZE_WARNING) errors.push(`app ${app.id}: logo ${app.logo} is ${buf.length} bytes, over ${LOGO_SIZE_WARNING}`);
    const magic = validateMagicBytes(buf.subarray(0, 12), path.extname(file).toLowerCase());
    if (!magic.valid) errors.push(`app ${app.id}: logo ${app.logo}: ${magic.error}`);
    const size = imageSize(buf);
    if (!size || size.width !== size.height || size.width < 64) {
      errors.push(`app ${app.id}: logo ${app.logo} must be square and at least 64 px (${size ? `${size.width}x${size.height}` : 'size unreadable'})`);
    }
  }
  return errors;
}

function checkRegistry(model, root) {
  // The other checks read fields the schemas guarantee.
  const schemaErrors = checkSchemas(root);
  if (schemaErrors.length) return schemaErrors;
  return [
    ...checkChains(model, root),
    ...checkApps(root),
    ...checkLabels(model),
    ...checkChecksums(model),
    ...checkDuplicates(model, root),
    ...checkExternalUrls(model),
    ...checkAbis(model),
    ...checkVinuswap(model),
  ];
}

// --- live ---------------------------------------------------------------

// Ends an error about a listed URL that failed: the URL itself may be what is wrong.
const CHECK_THE_URL = '. If the URL is right, this is not an error in the registry: re-run the check.';

const DEFAULT_TICK_SPACING = keccakId('defaultTickSpacing(address,uint24)').slice(0, 10);

async function checkRegistryLive(model, options = {}) {
  const onchain = require('./onchain-validator');
  const { fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = options;
  const strictTestnet = options.strictTestnet === undefined
    ? process.env.ONCHAIN_STRICT_TESTNET === '1'
    : options.strictTestnet;
  // The public RPC rate-limits bursts (HTTP 429); pace calls so a full run stays under it.
  const paceMs = options.paceMs === undefined ? Number(process.env.PACKAGE_LIVE_PACE_MS || 250) : options.paceMs;
  const pace = () => new Promise(resolve => setTimeout(resolve, paceMs));
  const log = options.log || (() => {});
  const warn = options.warn || (line => log(`WARN ${line}`));
  const unchecked = options.unchecked || warn; // for a warning about something left unchecked
  const isNew = options.isNew || (() => false);

  // Error reporting has one mechanism (#131 review): every check below pushes into `errors`, and
  // `checking` names what is being checked. Any exception that ends the run gets both attached
  // in the one catch at the bottom (`collectedErrors`, `checking`), so the caller prints every
  // error found before it and what it was checking. Malformed data inside a row's EIP-1967 proxy
  // check (its slot or its implementation's code), in one read of a listed VinuSwap pool, or in the
  // code of a labelled account or a blacklisted address is an error on that item, and the run goes
  // on (exit 1). So is a null answer for a row's own code, which counts as no code. (Explorers are
  // checked separately, in checkExplorersLive.) An exception that stops the run (a failed mainnet
  // read, or malformed data anywhere else: a code answer at a row's own address that is neither
  // null nor valid, a chain head, an ABI that does not parse, an undecodable fee-tier answer, an
  // undecodable Multicall3 answer or completeness getPool answer) reaches that catch (the CLI exits
  // 2). A listed RPC failing its probe is caught below and recorded, not an exception that stops
  // the run.
  const errors = [];
  let checking = 'the live checks';

  async function run() {
    const mainnet = model.chains.find(c => c.id === MAINNET);
    if (!mainnet) return [`registry/chains.json has no chain ${MAINNET}`];
    checking = `the RPC for chain ${MAINNET}`;
    const url = await onchain.resolveCheckedRpc(MAINNET, fetchImpl, timeoutMs);
    // Every chain's exported RPCs must answer its own chain ID (Neon substitute R1 2: a testnet
    // URL pointing at mainnet). Any failure on mainnet is an error; on another chain an
    // endpoint answering the wrong chain or a malformed value, still rate-limited after the
    // retries or refusing (a JSON-RPC error or an HTTP 4xx), is an error and an unreachable one a
    // warning (testnet outages are not registry errors), unless the change being checked adds it.
    for (const chain of model.chains) {
      for (const rpc of chain.rpcUrls || []) {
        try {
          await onchain.probeEndpoint(rpc, chain.id, fetchImpl, timeoutMs);
          log(`ok   rpc ${rpc} (chain ${chain.id})`);
        } catch (e) {
          if (chain.id === MAINNET || !onchain.isOutage(e) || isNew(rowKey(chain.id, rpc))) errors.push(`chain ${chain.id} rpcUrl ${rpc}: ${e.message}${e.rpcFailure ? CHECK_THE_URL : ''}`);
          else unchecked(`chain ${chain.id} rpcUrl ${rpc} unreachable: ${e.message}`);
        }
      }
    }

    // The contract rows on one chain, as { slug, contract }.
    const rowsOn = chain => [
      ...Object.entries(chain.contracts || {}).map(([key, c]) => ({ slug: 'chains', contract: { name: key, chainId: chain.id, ...c } })),
      ...Object.entries(model.projects).flatMap(([slug, p]) => p.contracts.filter(c => c.chainId === chain.id).map(contract => ({ slug, contract }))),
    ];
    // The rows checkRows has not finished, for a message about where it stopped.
    let rowsLeft = [];

    // Each contract row's code (and codeHash pins) and its ABI's selectors, on one chain.
    const checkRows = async (rpcUrl, chain) => {
      const rows = rowsOn(chain);
      // A deployBlock is where a consumer starts scanning the contract's logs. It can only be
      // checked against the chain head here (a creation receipt needs the transaction hash,
      // and the public RPC no longer serves old state); the creation evidence for each value
      // is recorded next to the rows (contracts/vinuchain/README.md).
      let head;
      rowsLeft = rows;
      if (rows.some(r => r.contract.deployBlock !== undefined)) {
        checking = `the chain ${chain.id} head block`;
        await pace();
        head = await onchain.blockNumber(rpcUrl, fetchImpl, timeoutMs);
      }
      for (const [i, { slug, contract }] of rows.entries()) {
        rowsLeft = rows.slice(i);
        checking = `${slug}/${contract.name} ${contract.address}`;
        const beforeRow = errors.length;
        if (contract.deployBlock !== undefined && !(contract.deployBlock <= head)) {
          errors.push(`${slug}/${contract.name} ${contract.address} (chain ${chain.id}): deployBlock ${contract.deployBlock} is after the chain head ${head}`);
        }
        await pace();
        // A bad deployBlock says nothing about the code, so the code and ABI are still checked.
        const beforeCode = errors.length;
        const result = await onchain.checkContractCode(rpcUrl, contract, slug, fetchImpl, timeoutMs, { errors });
        const codeFailed = errors.length > beforeCode;
        if (errors.length === beforeRow) log(`ok   ${slug}/${contract.name} ${contract.address} (chain ${chain.id})`);
        const abi = slug === 'chains' ? undefined : model.abis[slug] && model.abis[slug][contract.artifact];
        if (!abi || codeFailed) continue;
        // A proxy row's ABI may describe the shell's own functions (admin, upgradeTo) or the
        // implementation's, so look in both codes. These are the bytes whose hashes
        // were just checked: fetching them again could analyse an implementation upgraded in
        // between (Neon substitute R4 1).
        const codes = [result.code];
        if (result.implCode) codes.push(result.implCode);
        const coverage = selectorCoverage(abi, codes);
        const { present, missing, total } = coverage;
        const verdict = classifyCoverage(coverage);
        const label = `${slug}/${contract.name} ${contract.address} (chain ${chain.id}): ${contract.artifact}_abi.json`;
        if (verdict === 'wrong') {
          errors.push(`${label} matches only ${present.length}/${total} function selectors in the deployed bytecode (wrong ABI or wrong address)`);
        } else if (verdict === 'incomplete') {
          errors.push(`${label} has ${missing.length}/${total} functions not in the deployed bytecode: ${missing.join(', ')}`);
        } else if (total) {
          log(`ok   ${slug}/${contract.name} ABI ${present.length}/${total} selectors (chain ${chain.id})`);
        }
      }
    };
    await checkRows(url, mainnet);

    const mustHaveCode = [
      ...model.blacklistedTokens.filter(t => t.chainId === MAINNET).map(t => [`blacklisted token ${t.symbol}`, t.address]),
      ...model.vinuswap.poolBlacklist.filter(p => p.chainId === MAINNET).map(p => ['blacklisted pool', p.address]),
    ];
    // Code is a hex string of at least one byte; any other answer but '0x' is malformed.
    const isCode = code => typeof code === 'string' && /^0x([0-9a-fA-F]{2})+$/.test(code);
    // A labelled account must still have no code (a contract there would need a contract row).
    for (const l of (model.labels || []).filter(x => x.chainId === MAINNET && x.kind === 'account')) {
      checking = `label ${l.name} ${l.address}`;
      await pace();
      const code = await onchain.getCode(url, l.address, fetchImpl, timeoutMs);
      // Only '0x' proves there is no code: a null or malformed answer must not pass.
      if (code === '0x') log(`ok   label ${l.name} ${l.address} (no code)`);
      else if (isCode(code)) errors.push(`label ${l.name} ${l.address}: has code on chain ${MAINNET}, but its kind is account`);
      else errors.push(`label ${l.name} ${l.address}: unexpected eth_getCode answer on chain ${MAINNET}: ${JSON.stringify(code)}`);
    }

    for (const [label, address] of mustHaveCode) {
      checking = `${label} ${address}`;
      await pace();
      const code = await onchain.getCode(url, address, fetchImpl, timeoutMs);
      if (isCode(code)) log(`ok   ${label} ${address}`);
      else if (code === '0x') errors.push(`${label} ${address}: no code on chain ${MAINNET}`);
      else errors.push(`${label} ${address}: unexpected eth_getCode answer on chain ${MAINNET}: ${JSON.stringify(code)}`);
    }

    if (model.vinuswap.chainId === MAINNET) {
      const { controller, factory } = model.vinuswap.deployments[CURRENT];
      const coder = AbiCoder.defaultAbiCoder();
      for (const tier of model.vinuswap.feeTiers) {
        checking = `vinuswap fee ${tier.fee} tick spacing`;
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

    // VinuSwap pools, read on chain through Multicall3 aggregate3 (the multicall3 whose code hash
    // is checked above), so a full run makes a few calls rather than hundreds of paced ones.
    {
      const coder = AbiCoder.defaultAbiCoder();
      const sel = sig => keccakId(sig).slice(0, 10);
      const zero = '0x0000000000000000000000000000000000000000';
      const pools = (model.vinuswap.pools || []).filter(x => x.chainId === MAINNET);
      const listedTokens = (model.tokens || [])
        .filter(t => t.chainId === MAINNET)
        .map(t => t.address)
        .sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : 1));
      const fees = (model.vinuswap.feeTiers || []).map(t => t.fee);
      const probes = [];
      for (let i = 0; i < listedTokens.length; i++) {
        for (let j = i + 1; j < listedTokens.length; j++) {
          for (const fee of fees) probes.push([listedTokens[i], listedTokens[j], fee]);
        }
      }
      const factories = Object.entries(model.vinuswap.deployments || {}).filter(([, d]) => d.factory);
      const getPoolCall = (a, b, fee) => sel('getPool(address,address,uint24)') + coder.encode(['address', 'address', 'uint24'], [a, b, fee]).slice(2);

      if (pools.length || (probes.length && factories.length)) {
        checking = 'the VinuSwap pools';
        const mainnetChain = model.chains.find(c => c.id === MAINNET);
        const multicall = mainnetChain && mainnetChain.contracts.multicall3 && mainnetChain.contracts.multicall3.address;
        if (!multicall) throw new Error(`chain ${MAINNET} has no multicall3, so the VinuSwap pools cannot be checked`);
        // calls: [target, allowFailure, callData]; returns [success, returnData] per call.
        const aggregate = async calls => {
          await pace();
          const data = sel('aggregate3((address,bool,bytes)[])') + coder.encode(['(address,bool,bytes)[]'], [calls]).slice(2);
          const [results] = coder.decode(['(bool,bytes)[]'], await onchain.ethCall(url, multicall, data, fetchImpl, timeoutMs));
          if (results.length !== calls.length) throw new Error(`Multicall3 returned ${results.length} results for ${calls.length} calls`);
          return results;
        };

        // Each listed pool: it was created by its generation's factory, holds the recorded tokens,
        // fee and tick spacing, and is what that factory's getPool returns. A read that fails,
        // returns nothing or returns data that does not decode is an error on that pool (an address
        // with no code returns nothing), and the run goes on. 50 pools (300 reads) per call.
        const READS = [['factory()', 'address'], ['token0()', 'address'], ['token1()', 'address'], ['fee()', 'uint24'], ['tickSpacing()', 'int24']];
        for (let start = 0; start < pools.length; start += 50) {
          const chunk = pools.slice(start, start + 50);
          checking = `vinuswap pools ${start + 1} to ${start + chunk.length} (Multicall3 ${multicall})`;
          const calls = [];
          for (const p of chunk) {
            for (const [sig] of READS) calls.push([p.address, true, sel(sig)]);
            calls.push([model.vinuswap.deployments[p.generation].factory, true, getPoolCall(p.token0, p.token1, p.fee)]);
          }
          const results = await aggregate(calls);
          chunk.forEach((p, n) => {
            const label = `vinuswap pool ${p.address} (${p.generation})`;
            const factory = model.vinuswap.deployments[p.generation].factory;
            const mine = results.slice(n * 6, n * 6 + 6);
            const decoded = mine.map(([ok, data], k) => {
              const type = k < 5 ? READS[k][1] : 'address';
              if (!ok || data === '0x') return undefined;
              try {
                return coder.decode([type], data)[0];
              } catch {
                return undefined;
              }
            });
            if (decoded.slice(0, 5).every(v => v === undefined)) {
              errors.push(`${label}: no pool at this address on chain ${MAINNET}`);
              return;
            }
            const before = errors.length;
            READS.forEach(([sig], k) => {
              if (decoded[k] === undefined) errors.push(`${label}: ${sig} reverted or returned no valid data`);
            });
            const live = {
              factory: decoded[0], token0: decoded[1], token1: decoded[2],
              fee: decoded[3] === undefined ? undefined : Number(decoded[3]),
              tickSpacing: decoded[4] === undefined ? undefined : Number(decoded[4]),
            };
            if (live.factory !== undefined && live.factory.toLowerCase() !== factory.toLowerCase()) errors.push(`${label}: factory() is ${live.factory}, not the ${p.generation} factory ${factory}`);
            for (const k of ['token0', 'token1']) {
              if (live[k] !== undefined && live[k].toLowerCase() !== p[k].toLowerCase()) errors.push(`${label}: ${k}() is ${live[k]}, registry says ${p[k]}`);
            }
            for (const k of ['fee', 'tickSpacing']) {
              if (live[k] !== undefined && live[k] !== p[k]) errors.push(`${label}: ${k}() is ${live[k]}, registry says ${p[k]}`);
            }
            const got = decoded[5];
            if (got === undefined) errors.push(`${label}: the ${p.generation} factory's getPool reverted or returned no valid data`);
            else if (got.toLowerCase() !== p.address.toLowerCase()) errors.push(`${label}: the factory's getPool returns ${got}`);
            if (errors.length === before) log(`ok   ${label}`);
          });
        }

        // The list is complete for the recorded fee tiers: every pool a factory's getPool reports
        // for two mainnet registry tokens at a recorded fee tier is listed or on the pool
        // blacklist. A pool at a fee that is not a recorded tier is not looked for. Anyone can
        // create a pool, so an unlisted one is a warning: it must not fail pull requests that don't
        // touch pools. One call per factory.
        const known = new Set([
          ...(model.vinuswap.pools || []).map(p => p.address.toLowerCase()),
          ...model.vinuswap.poolBlacklist.map(p => p.address.toLowerCase()),
        ]);
        if (probes.length && factories.length) {
          let unlisted = 0;
          for (const [generation, d] of factories) {
            checking = `the ${generation} factory's getPool for every pair of listed tokens (Multicall3 ${multicall})`;
            const results = await aggregate(probes.map(([a, b, fee]) => [d.factory, false, getPoolCall(a, b, fee)]));
            results.forEach(([, data], k) => {
              const [got] = coder.decode(['address'], data);
              if (got.toLowerCase() !== zero && !known.has(got.toLowerCase())) {
                unlisted++;
                const [a, b, fee] = probes[k];
                warn(`vinuswap pool ${got} (${generation} ${a}/${b} fee ${fee}) is not in registry/vinuswap-pools.json: add it, or add it to poolBlacklist`);
              }
            });
          }
          log(`${unlisted ? 'WARN' : 'ok  '} vinuswap pools of two listed tokens: ${probes.length * factories.length} getPool reads, ${unlisted} not listed`);
        }
      }
    }

    // Testnet rows get the same checks (issue #110), after every mainnet check, so a testnet
    // outage can never cut those short. A testnet outage is not a registry error: when no
    // testnet RPC answers, or one stops answering partway (an RPC failure reading any row's
    // code, proxy slot or implementation code), the rows not yet checked are skipped with a
    // warning naming where it stopped, and errors already found stand. That is outage policy,
    // not error reporting: any other exception is handled as on mainnet (see the top). An RPC
    // answering another chain's ID or a malformed value is an error. ONCHAIN_STRICT_TESTNET=1
    // makes an outage an error too, as it does for validate:onchain. An RPC still
    // rate-limited after the retries, or refusing with a JSON-RPC error or an HTTP 4xx, is up, not
    // down: the rows are skipped, but as an error (issue #167).
    const testnet = model.chains.find(c => c.id === TESTNET);
    const testnetRows = Object.values(model.projects).some(p => p.contracts.some(c => c.chainId === TESTNET));
    // As for mainnet above: rows on a chain the registry has no metadata for cannot be checked,
    // which must not read as a pass (Codex review of #131, 6).
    if (!testnet && testnetRows) errors.push(`registry/chains.json has no chain ${TESTNET}, but contract rows are on it`);
    if (testnet) {
      const outage = (line, e, rows) => {
        if (strictTestnet || !onchain.isOutage(e)) {
          errors.push(`${line}. ${onchain.NOT_A_REGISTRY_ERROR}`);
          return;
        }
        unchecked(line);
        const mine = rows.filter(({ slug, contract: c }) => isNew(rowKey(c.chainId, `${slug}/${c.name}`, c.address)));
        if (mine.length) errors.push(onchain.unreadChange(`chain ${TESTNET}`, mine.map(r => `${r.slug}/${r.contract.name}`)));
      };
      let testnetUrl;
      try {
        testnetUrl = await onchain.resolveCheckedRpc(TESTNET, fetchImpl, timeoutMs);
      } catch (e) {
        if (e.badAnswer) errors.push(`chain ${TESTNET}: ${e.message}`);
        else outage(`chain ${TESTNET} contract rows not checked: ${e.message}`, e, rowsOn(testnet));
      }
      if (testnetUrl) {
        try {
          await checkRows(testnetUrl, testnet);
        } catch (e) {
          if (!e.rpcFailure) throw e;
          outage(`chain ${TESTNET} check stopped at ${checking}; it and the rows after it were not checked (${rowsLeft.length} of ${rowsOn(testnet).length}): ${e.message}`, e, rowsLeft);
        }
      }
    }
    return errors;
  }

  try {
    return await run();
  } catch (e) {
    if (e && typeof e === 'object') {
      e.collectedErrors = errors.slice();
      e.checking = checking;
    }
    throw e;
  }
}

// Each explorer, read-only: the site and both API bases must answer 200 with no redirect, the
// Etherscan-compatible API's coinsupply a bare JSON number and the REST API's /stats a JSON
// object. The bare bases (/api answers 400, /api/v2 404) are not fetched: checkChains checks
// their strings. A 429, any 5xx (the CDN in front reports origin faults as 520 to 524) or a
// dropped connection is retried with backoff first, each retry logged as a RETRY line.
// On mainnet every failure is an error; on another chain an unreachable explorer or a 5xx is a
// warning (an error with strictTestnet), and any other failure an error, a 429 that outlasts the
// retries included: that explorer is up, but the URLs the package exports went unchecked.
async function checkExplorersLive(model, options = {}) {
  const onchain = require('./onchain-validator');
  const { fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = options;
  const strictTestnet = options.strictTestnet === undefined
    ? process.env.ONCHAIN_STRICT_TESTNET === '1'
    : options.strictTestnet;
  // Uses the RPC client's delays (Retry-After, or exponential backoff with the same cap) and, like
  // it, retries a 429, any 5xx, a timeout and a connection dropped while connecting or while
  // reading the body.
  const maxRetries = Math.max(0, options.maxRetries === undefined ? onchain.DEFAULT_MAX_RETRIES : options.maxRetries);
  const retryBaseMs = options.retryBaseMs === undefined ? onchain.DEFAULT_RETRY_BASE_MS : options.retryBaseMs;
  const log = options.log || (() => {});
  const unchecked = options.unchecked || options.warn || (line => log(`WARN ${line}`));
  const isNew = options.isNew || (() => false);
  const errors = [];
  const get = async (url) => {
    const retry = (res, attempt, reason) => onchain.waitToRetry(res, attempt, {
      url, method: `GET ${new URL(url).pathname}`, reason, maxRetries, baseMs: retryBaseMs, wait: options.sleep,
    });
    for (let attempt = 0; ; attempt++) {
      let res;
      let text;
      try {
        res = await fetchImpl(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json, text/html' } });
        text = await res.text();
      } catch (e) {
        if (attempt < maxRetries) { await retry(undefined, attempt, e.message); continue; }
        throw e;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < maxRetries) {
        await retry(res, attempt, `HTTP ${res.status}`);
        continue;
      }
      return { status: res.status, location: res.headers && res.headers.get ? res.headers.get('location') : null, text };
    }
  };
  for (const chain of model.chains) {
    for (const explorer of chain.blockExplorers) {
      const checks = [
        [explorer.url, `${explorer.url}/`, () => true, 'the site'],
        [explorer.apiUrl, `${explorer.apiUrl}?module=stats&action=coinsupply`, (body) => {
          const value = JSON.parse(body);
          return typeof value === 'number' && Number.isFinite(value);
        }, 'a bare JSON number'],
        [explorer.restApiUrl, `${explorer.restApiUrl}/stats`, (body) => {
          const value = JSON.parse(body);
          return value !== null && typeof value === 'object' && !Array.isArray(value);
        }, 'a JSON object'],
      ];
      // A testnet outage is not a registry error (as for its RPCs): unreachable or a 5xx after the
      // retries is a warning there, an error under strictTestnet or for a URL the change being
      // checked adds.
      for (const [listed, url, shapeOk, shape] of checks) {
        const lenient = chain.id !== MAINNET && !strictTestnet && !isNew(rowKey(chain.id, listed));
        const label = `chain ${chain.id} explorer ${url}`;
        let res;
        try {
          res = await get(url);
        } catch (e) {
          const line = `${label}: unreachable: ${e.message}`;
          if (lenient) unchecked(line); else errors.push(`${line}${CHECK_THE_URL}`);
          continue;
        }
        if (lenient && res.status >= 500) {
          unchecked(`${label}: answered ${res.status}`);
          continue;
        }
        if (res.status === 429) {
          errors.push(`${label}: still answered 429 after ${maxRetries} retries, so this URL was not checked. This is not an error in the registry: re-run the check.`);
          continue;
        }
        if (res.status !== 200) {
          errors.push(`${label}: answered ${res.status}${res.location ? ` (redirect to ${res.location})` : ''}, expected 200 with no redirect${res.status >= 500 ? CHECK_THE_URL : ''}`);
          continue;
        }
        let ok = false;
        try { ok = shapeOk(res.text); } catch { ok = false; }
        if (!ok) {
          errors.push(`${label}: answered 200 but not ${shape}: ${JSON.stringify(res.text.slice(0, 80))}`);
          continue;
        }
        log(`ok   ${label} (200, ${shape})`);
      }
    }
  }
  return errors;
}

// Read-only JSON-RPC to an external chain (validators/onchain-validator.js only talks to 206/207).
// A failed execution (code 3 or -32015, or a message or string `data` saying it reverted, hit an
// invalid opcode or jump, ran out of gas, overflowed its gas count, broke the stack or read return
// data that isn't there) is about the contract: a plain error.
// "Out of gas" counts even when it is the node's own eth_call gas cap: symbol(), name() and
// decimals() should never need more, so a token that does is reported. Anything else
// that goes wrong is the RPC's and is tagged `transport`, so the caller can try another RPC:
// unreachable, a timeout, a status that is not a 2xx, a body that is not a JSON-RPC object, a
// result that is missing or not well-formed hex (32 bytes for a storage slot), or any other
// JSON-RPC error. Failures are read and retried as the VinuChain RPC client does (classifyReply). A
// JSON-RPC error that is not a rate limit is also tagged `nodeError`: when every RPC fails that way,
// the caller reports an error rather than an outage. An HTTP 4xx without one is not: a firewall in
// front of another chain's public RPCs must not block a change here. A rate limit
// that outlasts the retries is tagged `rateLimited`, so the caller can say so.
const RESULT_SHAPE = {
  eth_chainId: /^0x[0-9a-f]+$/i,
  eth_getStorageAt: /^0x[0-9a-f]{64}$/i,
};
const HEX_DATA = /^0x([0-9a-f]{2})*$/i;
async function externalRpc(url, method, params, fetchImpl, timeoutMs) {
  const onchain = require('./onchain-validator');
  for (let attempt = 0; ; attempt++) {
    try {
      return await externalRpcOnce(url, method, params, fetchImpl, timeoutMs);
    } catch (e) {
      if (!e.retry || attempt >= onchain.DEFAULT_MAX_RETRIES) throw e;
      await onchain.waitToRetry(e.response, attempt, { url, method, reason: e.reason });
    }
  }
}

async function externalRpcOnce(url, method, params, fetchImpl, timeoutMs) {
  const transport = (message, extra = {}) => Object.assign(new Error(message), { transport: true }, extra);
  let res;
  let text;
  try {
    res = await fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs),
    });
    text = await res.text();
  } catch (e) {
    throw transport(e && e.name === 'TimeoutError' ? `${method} timed out after ${timeoutMs}ms` : String(e && e.message), { retry: true, reason: String(e && e.message) });
  }
  const { kind, reason, retry, error, body } = require('./onchain-validator').classifyReply(res.status, text, method);
  if (kind) {
    let message = `${method}: ${reason}`;
    if (error) {
      const standard = typeof error === 'object' && !Array.isArray(error);
      const { code, message: text2, data } = standard ? error : { message: typeof error === 'string' ? error : JSON.stringify(error) };
      message = `${method}: RPC error ${standard ? `${code}: ` : ''}${standard ? text2 : String(text2).slice(0, 120)}${typeof data === 'string' && data ? ` (${data.slice(0, 120)})` : ''}`;
    }
    if (kind === 'execution') throw new Error(message);
    throw transport(message, { retry, reason, response: res, rateLimited: kind === 'rateLimit', nodeError: kind === 'refusal' && Boolean(error) });
  }
  if (body === null || typeof body !== 'object' || Array.isArray(body)) throw transport(`${method}: response is not a JSON-RPC object`);
  const shape = RESULT_SHAPE[method] || HEX_DATA;
  if (typeof body.result !== 'string' || !shape.test(body.result)) {
    throw transport(`${method}: malformed result ${JSON.stringify(body.result === undefined ? null : body.result).slice(0, 80)}`);
  }
  return body.result;
}

const ERC20_READS = { symbol: '0x95d89b41', name: '0x06fdde03', decimals: '0x313ce567' };

// Each external-chain token, read-only. Every listed RPC must answer its chain's ID: a wrong
// chain is an error, an unreachable RPC a warning. Tokens are read from the RPCs that answered;
// when one fails partway (a transport failure, as externalRpc tags it), the token is read again
// from the next, with a warning, and when none is left the tokens not yet checked are named in a
// warning that says why (another chain's outage or rate limit is not a registry error, and must not
// block a change here), or in an error when every failure on that chain, at the chain ID probe or
// reading any token, was a refusal (see externalRpc: an RPC that refuses is not an outage). For
// each token, its code hash, symbol(),
// name() and decimals() must equal the row, and its EIP-1967 implementation slot must be zero
// unless the row pins the implementation's code as implCodeHash. A mismatch, missing code, a
// failed execution (see externalRpc) or an undecodable answer is an error on that token.
async function checkExternalTokensLive(model, options = {}) {
  const onchain = require('./onchain-validator');
  const { fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = options;
  const log = options.log || (() => {});
  const warn = options.warn || (line => log(`WARN ${line}`));
  const unchecked = options.unchecked || warn; // for a warning about something left unchecked
  const isNew = options.isNew || (() => false);
  const errors = [];
  const rpc = (url, method, params) => externalRpc(url, method, params, fetchImpl, timeoutMs);

  const readToken = async (url, t) => {
    const code = await rpc(url, 'eth_getCode', [t.address, 'latest']);
    if (!code || code === '0x') return { code: null };
    const call = data => rpc(url, 'eth_call', [{ to: t.address, data }, 'latest']);
    const read = { code, symbol: await call(ERC20_READS.symbol), name: await call(ERC20_READS.name), decimals: await call(ERC20_READS.decimals) };
    read.slot = await rpc(url, 'eth_getStorageAt', [t.address, onchain.EIP1967_IMPL_SLOT, 'latest']);
    const impl = onchain.parseEip1967Slot(read.slot);
    if (impl) read.implCode = await rpc(url, 'eth_getCode', [impl, 'latest']);
    read.impl = impl;
    return read;
  };

  for (const chain of model.external.chains) {
    const healthy = [];
    // Every failure on this chain, as externalRpc's errors: for rows the change being checked does
    // not touch, an error is reported instead of a warning only when all of them are refusals
    // (nodeError), so one outage or rate limit anywhere keeps it a warning.
    const chainFailures = [];
    const refusedOnly = () => chainFailures.length > 0 && chainFailures.every(e => e.nodeError);
    // A refusal (nodeError) and a rate limit are named as such; anything else is unreachable.
    const kindOf = e => (e.nodeError ? 'refused' : e.rateLimited ? `rate-limited after ${onchain.DEFAULT_MAX_RETRIES} retries` : 'unreachable');
    const kinds = new Set();
    const symbols = list => list.map(x => x.symbol).join(', ');
    const notChecked = (why, list, detail = '') => {
      const line = `external chain ${chain.id} (${chain.name}): ${why} (${[...kinds].join(', ')}), ${list.length} token(s) not checked (${symbols(list)})${detail}`;
      if (refusedOnly()) {
        errors.push(`${line}${CHECK_THE_URL}`);
        return;
      }
      unchecked(line);
      const mine = list.filter(t => isNew(rowKey(t.chainId, t.symbol, t.address)));
      if (mine.length) errors.push(onchain.unreadChange(`external chain ${chain.id} (${chain.name})`, mine.map(t => t.symbol)));
    };
    for (const candidate of chain.rpcUrls) {
      try {
        const id = Number(BigInt(await rpc(candidate, 'eth_chainId', [])));
        if (id !== chain.id) {
          errors.push(`external chain ${chain.id} rpcUrl ${candidate}: answers chain ${id}`);
          kinds.add('on another chain');
          continue;
        }
        healthy.push(candidate);
        log(`ok   external chain ${chain.id} rpcUrl ${candidate}`);
      } catch (e) {
        chainFailures.push(e);
        kinds.add(kindOf(e));
        const line = `external chain ${chain.id} rpcUrl ${candidate} ${kindOf(e)}: ${e.message}`;
        if (isNew(rowKey(chain.id, candidate))) errors.push(`${line}. This change adds this URL${CHECK_THE_URL}`);
        else unchecked(line);
      }
    }
    const tokens = model.external.tokens.filter(t => t.chainId === chain.id);
    if (!healthy.length) {
      notChecked('no usable RPC', tokens);
      continue;
    }
    // One RPC at a time: after a handover, the later tokens stay on the next RPC.
    let current = 0;
    const failures = [];
    for (let i = 0; i < tokens.length; i++) {
      const t = tokens[i];
      const label = `external token ${t.symbol} ${t.address} (chain ${chain.id})`;
      let read = null;
      while (current < healthy.length) {
        try {
          read = await readToken(healthy[current], t);
          break;
        } catch (e) {
          if (!e.transport) { read = { error: e.message }; break; }
          chainFailures.push(e);
          kinds.add(kindOf(e));
          failures.push(`${healthy[current]}: ${e.message}`);
          if (current + 1 < healthy.length) warn(`external chain ${chain.id} rpcUrl ${healthy[current]} failed reading ${t.symbol} (${e.message}); continuing with ${healthy[current + 1]}`);
          current++;
        }
      }
      if (!read) {
        notChecked('every RPC failed partway', tokens.slice(i), `: ${failures.join('; ')}`);
        break;
      }
      if (read.error) { errors.push(`${label}: ${read.error}`); continue; }
      if (!read.code) { errors.push(`${label}: no code at the address`); continue; }
      const before = errors.length;
      const hash = keccak256Hex(read.code);
      if (hash !== t.codeHash) errors.push(`${label}: code hash ${hash}, registry says ${t.codeHash}`);
      let symbol;
      let name;
      let decimals;
      try {
        symbol = onchain.decodeAbiString(read.symbol);
        name = onchain.decodeAbiString(read.name);
        decimals = Number(BigInt(read.decimals));
      } catch (e) {
        errors.push(`${label}: undecodable answer: ${e.message}`);
        continue;
      }
      if (symbol !== t.symbol) errors.push(`${label}: symbol() is ${JSON.stringify(symbol)}, registry says ${JSON.stringify(t.symbol)}`);
      if (name !== t.name) errors.push(`${label}: name() is ${JSON.stringify(name)}, registry says ${JSON.stringify(t.name)}`);
      if (decimals !== t.decimals) errors.push(`${label}: decimals() is ${decimals}, registry says ${t.decimals}`);
      if (read.impl) {
        const implHash = read.implCode && read.implCode !== '0x' ? keccak256Hex(read.implCode) : null;
        if (!t.implCodeHash) errors.push(`${label}: is an EIP-1967 proxy (implementation ${read.impl}); pin its code as implCodeHash`);
        else if (implHash !== t.implCodeHash) errors.push(`${label}: implementation ${read.impl} code hash ${implHash}, registry says ${t.implCodeHash}`);
      } else if (t.implCodeHash) {
        errors.push(`${label}: has implCodeHash, but its EIP-1967 implementation slot is zero`);
      }
      if (errors.length === before) log(`ok   ${label}`);
    }
  }
  return errors;
}

const keccak256Hex = code => require('ethers').keccak256(code);

module.exports = {
  checkRegistry,
  checkRegistryLive,
  checkExplorersLive,
  checkExternalTokensLive,
  checkChains,
  checkApps,
  imageSize,
  checkLabels,
  checkSchemas,
  SOURCES,
  checkChecksums,
  checkDuplicates,
  checkAbis,
  checkVinuswap,
  exportedAddresses,
  selectorCoverage,
  classifyCoverage,
  pushedSelectors,
};
