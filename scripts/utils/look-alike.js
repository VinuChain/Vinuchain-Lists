'use strict';

const fs = require('fs');
const path = require('path');
const { safeReadJSON, sanitizeForTerminal } = require('./safe-json');

// The schemas limit symbols and names to printable ASCII.
function lookAlikeKey(text) {
  return text.toLowerCase().replace(/ /g, '').replace(/[i1]/g, 'l').replace(/0/g, 'o');
}

function loadCollisionAllowlist(tokensDir, warn) {
  const file = path.join(tokensDir, 'symbol-collisions.allowlist.json');
  if (fs.existsSync(file)) {
    try {
      const data = safeReadJSON(file);
      return {
        symbols: new Set((data.symbols || []).map(String)),
        names: new Set((data.names || []).map(String)),
      };
    } catch (e) {
      warn(`Could not read symbol-collisions allowlist: ${sanitizeForTerminal(e.message)}`);
    }
  }
  return { symbols: new Set(), names: new Set() };
}

// Permissions cover spellings on a chain, not addresses. Each spelling needs permission,
// whichever token was read first. Repeated names share one lower-case key.
function collisionError(field, token, previous, allowed) {
  if (!previous) return;
  const keys = new Set([previous[field], token[field]].map(value =>
    `${token.chainId}:${field === 'name' ? value.toLowerCase() : value}`));
  const missing = [...keys].filter(key => !allowed.has(key));
  if (!missing.length) return;

  return `Duplicate token ${field} "${token[field]}" on chain ${token.chainId}: ` +
    `${token.address} collides with ${previous.address} ("${previous[field]}"). ` +
    `For a legitimate listing, add ${missing.map(key => JSON.stringify(key)).join(' and ')} ` +
    `to ${field}s in tokens/symbol-collisions.allowlist.json.`;
}

// Both the directory validator and the package build check local tokens, in different orders.
function createTokenCollisionCheck(tokensDir, warn = console.warn) {
  const allowed = loadCollisionAllowlist(tokensDir, warn);
  const exactSymbols = new Map();
  const symbols = new Map();
  const names = new Map();

  return token => {
    const { chainId, symbol, name, address } = token;
    // tokensBySymbol has only one slot per symbol, even among approved look-alikes.
    const exact = `${chainId}:${symbol}`;
    if (exactSymbols.has(exact)) {
      return `Duplicate token symbol "${symbol}" on chain ${chainId}: ${address} duplicates ` +
        `${exactSymbols.get(exact)}. Symbols must be unique on each chain.`;
    }
    const symbolKey = `${chainId}:${lookAlikeKey(symbol)}`;
    const nameKey = `${chainId}:${lookAlikeKey(name)}`;
    const error = collisionError('symbol', token, symbols.get(symbolKey), allowed.symbols) ||
      collisionError('name', token, names.get(nameKey), allowed.names);
    if (error) return error;

    exactSymbols.set(exact, address);
    symbols.set(symbolKey, token);
    names.set(nameKey, token);
  };
}

module.exports = { lookAlikeKey, createTokenCollisionCheck };
