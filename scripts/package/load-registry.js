/**
 * Loads every JSON source of the registry into one normalised model.
 *
 * This is the only place that knows where the facts live on disk. The
 * @vinu/registry build (build-package.js) emits TypeScript from this model, and
 * the package validator (validators/package-validator.js) checks it, so the JSON
 * stays the single source and the generated TypeScript is a build artifact.
 *
 * Sources:
 *   tokens/{address}/{address}.json   verified tokens
 *   contracts/{slug}/info.json        contract addresses per product and generation
 *   contracts/{slug}/*_abi.json       ABIs
 *   registry/chains.json              chain metadata
 *   registry/token-blacklist.json     tokens every app must hide
 *   registry/vinuswap.json            VinuSwap fee tiers, tick spacings, roles, pool blacklist
 *   registry/vinuswap-pools.json      VinuSwap pools whose two tokens are registry tokens
 *   registry/external-tokens.json     tokens on other chains, with their chains' RPCs
 *   labels/labels.json                names for addresses that are not tokens, contract rows or
 *                                     VinuSwap pools (validated, never built into the package)
 */

const fs = require('fs');
const path = require('path');

const { safeReadJSON } = require('../utils/safe-json');
const { findLogoFile } = require('../validators/logo-validator');

const ROOT = path.join(__dirname, '..', '..');
const CURRENT = 'current';

function coingeckoIdFromUrl(url) {
  if (typeof url !== 'string') return undefined;
  const m = /^https:\/\/(?:www\.)?coingecko\.com\/(?:[a-z]{2}\/)?coins\/([a-z0-9-]+)\/?$/.exec(url);
  return m ? m[1] : undefined;
}

// A repeated symbol must produce the same diagnostic regardless of directory order or locale.
function compareTokens(a, b) {
  if (a.chainId !== b.chainId) return a.chainId - b.chainId;
  if (a.symbol !== b.symbol) return a.symbol < b.symbol ? -1 : 1;
  const left = a.address.toLowerCase();
  const right = b.address.toLowerCase();
  return left === right ? 0 : left < right ? -1 : 1;
}

function loadTokens(root) {
  const tokensDir = path.join(root, 'tokens');
  return fs
    .readdirSync(tokensDir)
    .filter(d => d.startsWith('0x'))
    .sort() // Read malformed entries in a stable order, before their metadata is available.
    .map(d => {
      const t = safeReadJSON(path.join(tokensDir, d, `${d}.json`));
      const token = {
        chainId: t.chainId,
        address: t.address,
        symbol: t.symbol,
        name: t.name,
        decimals: t.decimals,
        status: 'verified',
      };
      if (t.logoURI) token.logoURI = t.logoURI;
      const logo = findLogoFile(path.join(tokensDir, d), d);
      if (logo.found) token.logoPath = `tokens/${d}/${path.basename(logo.path)}`;
      const coingeckoId = coingeckoIdFromUrl(t.coingecko);
      if (coingeckoId) token.coingeckoId = coingeckoId;
      if (t.project) token.project = t.project;
      if (t.website) token.website = t.website;
      token.codeHash = t.codeHash;
      return token;
    })
    .sort(compareTokens);
}

function loadProjects(root) {
  const contractsDir = path.join(root, 'contracts');
  const projects = {};
  const abis = {};
  for (const slug of fs.readdirSync(contractsDir).sort()) {
    const projectDir = path.join(contractsDir, slug);
    const infoPath = path.join(projectDir, 'info.json');
    if (!fs.existsSync(infoPath)) continue;
    const info = safeReadJSON(infoPath);
    projects[slug] = {
      name: info.name,
      website: info.website,
      contracts: info.contracts.map(c => {
        const contract = {
          name: c.name,
          artifact: c.artifact || c.name,
          chainId: c.chainId,
          generation: c.generation || CURRENT,
          address: c.address,
          type: c.type,
          codeHash: c.codeHash,
        };
        if (c.implCodeHash) contract.implCodeHash = c.implCodeHash;
        if (c.deployBlock !== undefined) contract.deployBlock = c.deployBlock;
        return contract;
      }),
    };
    abis[slug] = {};
    for (const file of fs.readdirSync(projectDir).sort()) {
      const m = /^([A-Z][A-Za-z0-9]*)_abi\.json$/.exec(file);
      if (m) abis[slug][m[1]] = safeReadJSON(path.join(projectDir, file));
    }
  }
  return { projects, abis };
}

function loadChains(root) {
  const { chains } = safeReadJSON(path.join(root, 'registry', 'chains.json'));
  return chains.map(c => ({
    id: c.id,
    key: c.key,
    name: c.name,
    testnet: c.testnet,
    nativeCurrency: c.nativeCurrency,
    rpcUrls: c.rpcUrls,
    blockExplorers: c.blockExplorers,
    contracts: c.contracts,
  }));
}

function loadExternal(root) {
  const { chains, tokens } = safeReadJSON(path.join(root, 'registry', 'external-tokens.json'));
  return { chains, tokens: [...tokens].sort(compareTokens) };
}

function loadBlacklist(root) {
  const { tokens } = safeReadJSON(path.join(root, 'registry', 'token-blacklist.json'));
  return tokens.map(t => ({ ...t, status: 'blacklisted' }));
}

// 500 -> 0.05%, 10000 -> 1.00%, 50 -> 0.005%: two decimals minimum, four maximum.
function feeLabel(fee) {
  return `${(fee / 10000).toFixed(4).replace(/0{1,2}$/, '')}%`;
}

// registry/vinuswap-pools.json, each pool with the file's chainId.
function loadPools(root) {
  const src = safeReadJSON(path.join(root, 'registry', 'vinuswap-pools.json'));
  return src.pools.map(p => ({ chainId: src.chainId, ...p }));
}

// Resolves the role map (factory, router, ...) against contracts/vinuswap for
// every generation, so apps import `vinuswapDeployments.current.factory`
// instead of hardcoding addresses. A legacy generation only lists the roles it
// actually deployed.
function buildVinuswap(root, projects) {
  const src = safeReadJSON(path.join(root, 'registry', 'vinuswap.json'));
  const rows = (projects.vinuswap ? projects.vinuswap.contracts : []).filter(
    c => c.chainId === src.chainId
  );
  const generations = [...new Set(rows.map(c => c.generation))].sort((a, b) =>
    a === CURRENT ? -1 : b === CURRENT ? 1 : b.localeCompare(a)
  );
  const deployments = {};
  for (const generation of generations) {
    const deployment = {};
    // By contract name, not artifact: a generation whose contract has an older
    // ABI ships it under its own artifact (legacy-2024-06's Controller uses
    // ControllerLegacy202406) and still fills the same role.
    for (const [role, name] of Object.entries(src.contractRoles)) {
      const match = rows.filter(c => c.generation === generation && c.name === name);
      if (match.length > 1) {
        throw new Error(`vinuswap ${generation}: more than one ${name} on chain ${src.chainId}`);
      }
      if (match.length === 1) deployment[role] = match[0].address;
    }
    deployments[generation] = deployment;
  }
  return {
    chainId: src.chainId,
    contractRoles: src.contractRoles,
    poolInitCodeHash: src.poolInitCodeHash,
    poolInitCodeHashes: src.poolInitCodeHashes,
    deployments,
    feeTiers: src.feeTiers.map(t => ({
      fee: t.fee,
      label: feeLabel(t.fee),
      tickSpacing: t.tickSpacing,
    })),
    poolBlacklist: src.poolBlacklist.map(p => ({ chainId: src.chainId, ...p })),
    pools: loadPools(root),
  };
}

function loadRegistry(root = ROOT) {
  const { projects, abis } = loadProjects(root);
  return {
    chains: loadChains(root),
    tokens: loadTokens(root),
    blacklistedTokens: loadBlacklist(root),
    external: loadExternal(root),
    projects,
    abis,
    vinuswap: buildVinuswap(root, projects),
    labels: safeReadJSON(path.join(root, 'labels', 'labels.json')).labels,
  };
}

/** The `legacy-YYYY-MM` generation for a contract deployed at a block timestamp (seconds, UTC). */
function legacyGeneration(timestampSeconds) {
  const t = Number(timestampSeconds);
  if (!Number.isFinite(t) || t <= 0) throw new Error(`invalid block timestamp ${timestampSeconds}`);
  return `legacy-${new Date(t * 1000).toISOString().slice(0, 7)}`;
}

module.exports = { loadRegistry, coingeckoIdFromUrl, feeLabel, legacyGeneration, ROOT, CURRENT };
