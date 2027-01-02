/**
 * The registry's rows that the live checks read, and which of them a change adds or edits.
 */

const fs = require('fs');
const path = require('path');
const { safeReadJSON } = require('./safe-json');

function loadTokens(tokensDir) {
  return fs
    .readdirSync(tokensDir)
    .filter(d => d.startsWith('0x'))
    .sort()
    .map(d => {
      const file = path.join(tokensDir, d, `${d}.json`);
      return safeReadJSON(file);
    });
}

function loadContracts(contractsDir) {
  const out = [];
  for (const projectSlug of fs.readdirSync(contractsDir).sort()) {
    if (!fs.statSync(path.join(contractsDir, projectSlug)).isDirectory()) continue;
    const infoPath = path.join(contractsDir, projectSlug, 'info.json');
    const info = safeReadJSON(infoPath);
    if (!Array.isArray(info.contracts)) throw new Error(`${projectSlug}: contracts must be an array`);
    for (const contract of info.contracts) {
      out.push({ projectSlug, contract });
    }
  }
  return out;
}

/** A row's key: `name` is a token's symbol or `<project>/<contract>`; for a URL, only the chain and URL. */
const rowKey = (chainId, name, address = '') => `${chainId} ${name} ${address.toLowerCase()}`;

function readRows(root) {
  const rows = new Map();
  const add = (row, ...key) => rows.set(rowKey(...key), JSON.stringify(row));
  for (const t of loadTokens(path.join(root, 'tokens'))) add(t, t.chainId, t.symbol, t.address);
  for (const { projectSlug, contract: c } of loadContracts(path.join(root, 'contracts'))) add(c, c.chainId, `${projectSlug}/${c.name}`, c.address);
  const { chains } = safeReadJSON(path.join(root, 'registry', 'chains.json'));
  const external = safeReadJSON(path.join(root, 'registry', 'external-tokens.json'));
  for (const t of external.tokens) add(t, t.chainId, t.symbol, t.address);
  for (const chain of [...chains, ...external.chains]) {
    const explorers = (chain.blockExplorers || []).flatMap(e => [e.url, e.apiUrl, e.restApiUrl]);
    for (const url of [...chain.rpcUrls, ...explorers]) add(true, chain.id, url);
    for (const [name, c] of Object.entries(chain.contracts || {})) add(c, chain.id, `chains/${name}`, c.address);
  }
  return rows;
}

/**
 * Returns `isNew(key)`: whether the registry at `root` has a row with that `rowKey` which the one at
 * `baseDir`, the registry before the change being checked, lacks or has with other contents. Without
 * `baseDir` nothing is new.
 */
function changesSince(baseDir, root) {
  if (!baseDir) return () => false;
  const before = readRows(baseDir);
  const now = readRows(root);
  return key => now.has(key) && now.get(key) !== before.get(key);
}

module.exports = { loadTokens, loadContracts, rowKey, changesSince };
