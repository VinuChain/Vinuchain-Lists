/**
 * Ethereum address validation utilities
 */

const { getAddress } = require('ethers');
const { ADDRESS_PATTERN } = require('./constants');

/**
 * Validate Ethereum address format (basic check)
 * @param {string} address - Address to validate
 * @returns {boolean} True if format is valid (0x + 40 hex chars)
 */
function isValidAddressFormat(address) {
  if (typeof address !== 'string') return false;
  return ADDRESS_PATTERN.test(address);
}

/**
 * Validate EIP-55 checksum for Ethereum address
 * @param {string} address - Address to validate
 * @param {string} context - Context for error messages (e.g., token name)
 * @returns {{valid: boolean, checksummed?: string, error?: string}} Validation result
 */
function validateEIP55Checksum(address, context = 'address') {
  if (!isValidAddressFormat(address)) {
    return {
      valid: false,
      error: `Invalid address format for ${context}: must be 0x + 40 hex characters`,
    };
  }

  if (address === '0x0000000000000000000000000000000000000000') {
    return {
      valid: false,
      error: `Zero address not allowed for ${context}`,
    };
  }

  try {
    const checksummed = getAddress(address);

    if (address !== checksummed) {
      return {
        valid: false,
        checksummed,
        error: `Invalid EIP-55 checksum for ${context}: should be ${checksummed}`,
      };
    }

    return { valid: true, checksummed };
  } catch (e) {
    return {
      valid: false,
      error: `Invalid address for ${context}: ${e.message}`,
    };
  }
}

/**
 * Validate directory name is an Ethereum address, which also rules out path traversal
 * @param {string} dirName - Directory name to validate
 * @returns {{valid: boolean, error?: string}} Validation result
 */
function validateAddressDirectory(dirName) {
  if (!isValidAddressFormat(dirName)) {
    return {
      valid: false,
      error: `Invalid address format in directory name: ${dirName}`,
    };
  }

  return { valid: true };
}

/**
 * Validate address matches expected directory name
 * @param {string} address - Address from JSON file
 * @param {string} dirName - Directory name
 * @returns {{valid: boolean, error?: string}} Validation result
 */
function validateAddressMatchesDirectory(address, dirName) {
  if (address !== dirName) {
    return {
      valid: false,
      error: `Address mismatch: directory is ${dirName}, but address field is ${address}`,
    };
  }
  return { valid: true };
}

/**
 * Full address validation pipeline
 * @param {string} address - Address to validate
 * @param {string} dirName - Directory name
 * @param {string} context - Context for errors
 * @returns {{valid: boolean, checksummed?: string, error?: string}} Validation result
 */
function validateTokenAddress(address, dirName, context) {
  const dirValidation = validateAddressDirectory(dirName);
  if (!dirValidation.valid) {
    return dirValidation;
  }

  const checksumValidation = validateEIP55Checksum(address, context);
  if (!checksumValidation.valid) {
    return checksumValidation;
  }

  const matchValidation = validateAddressMatchesDirectory(address, dirName);
  if (!matchValidation.valid) {
    return matchValidation;
  }

  return { valid: true, checksummed: checksumValidation.checksummed };
}

module.exports = {
  isValidAddressFormat,
  validateEIP55Checksum,
  validateAddressDirectory,
  validateAddressMatchesDirectory,
  validateTokenAddress,
};
