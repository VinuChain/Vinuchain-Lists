/**
 * Solidity source code validation utilities
 */

const { DANGEROUS_SOLIDITY_PATTERNS, MAX_SOLIDITY_FILE_SIZE } = require('../utils/constants');

const PATTERN_WARNINGS = {
  selfdestruct: 'Contains selfdestruct - verify this is intentional and safe',
  suicide: 'Contains suicide (deprecated) - use selfdestruct if needed',
  delegatecall: 'Contains delegatecall - potential proxy vulnerability, ensure target is trusted',
  txOrigin: 'Uses tx.origin - authentication bypass risk, use msg.sender instead',
  blockhash: 'Uses blockhash - can be manipulated by miners',
  callcode: 'Contains callcode (deprecated) - use delegatecall if needed',
};

function checkDangerousPatterns(content) {
  return Object.entries(DANGEROUS_SOLIDITY_PATTERNS)
    .filter(([, pattern]) => pattern.test(content))
    .map(([name]) => PATTERN_WARNINGS[name]);
}

/**
 * Validate Solidity file for a contract
 * @param {string} content - Solidity source code
 * @param {string} contractName - Expected contract name
 * @returns {{valid: boolean, error?: string, warnings?: string[]}} Validation result
 */
function validateSolidityFile(content, contractName) {
  const warnings = [];

  if (!content || content.trim().length === 0) {
    return { valid: false, error: 'Solidity file is empty' };
  }

  if (content.length > MAX_SOLIDITY_FILE_SIZE) {
    return {
      valid: false,
      error: `Solidity file too large: ${content.length} bytes (max: ${MAX_SOLIDITY_FILE_SIZE})`,
    };
  }

  if (!/\/\/\s*SPDX-License-Identifier:/.test(content)) {
    warnings.push('Missing SPDX license identifier');
  }

  // Without comments and strings
  const code = content.replace(/"(?:\\(?:\r\n|[^])|[^"\\\n])*"?|'(?:\\(?:\r\n|[^])|[^'\\\n])*'?|\/\*[^]*?(?:\*\/|$)|\/\/.*/g, ' ');
  const pragma = code.match(/pragma\s+solidity\s+([^;]{1,200});/);
  if (!pragma) {
    return { valid: false, error: 'Missing pragma solidity directive' };
  }
  const version = pragma[1].trim();

  // Warn about specific versions (should use range)
  if (/^[0-9]/.test(version) && !version.includes('^') && !version.includes('>')) {
    warnings.push(
      `Pragma uses exact version (${version}) - consider using range (e.g., ^0.8.0)`
    );
  }

  if (version.includes('0.4.') || version.includes('0.5.') || version.includes('0.6.')) {
    warnings.push(`Pragma uses old Solidity version (${version}) - consider upgrading`);
  }

  // Check for contract declaration with the expected name
  // Allow for inheritance clauses (is ...) and multi-line declarations
  const declaration = new RegExp(`\\b(contract|interface|library)\\s+${contractName}(?![\\w$])`).exec(code);

  if (!declaration || !code.includes('{', declaration.index)) {
    return {
      valid: false,
      error: `No declaration found for ${contractName} (expected contract, interface, library, or abstract contract)`,
    };
  }

  warnings.push(...checkDangerousPatterns(content));

  if (/assembly\s*\{/.test(content)) {
    warnings.push('Contains inline assembly - ensure it\'s necessary and reviewed');
  }

  if (/\.call\s*\(/.test(content) || /\.callcode\s*\(/.test(content)) {
    warnings.push('Contains low-level call - ensure proper error handling and reentrancy protection');
  }

  if (/ecrecover\s*\(/.test(content)) {
    warnings.push('Uses ecrecover - ensure signature malleability is handled');
  }

  if (/\.\s*transfer\s*\(/.test(content)) {
    warnings.push('Uses transfer() - if it sends the native coin, consider call() with value for better gas handling');
  }

  return { valid: true, warnings };
}

module.exports = {
  checkDangerousPatterns,
  validateSolidityFile,
};
