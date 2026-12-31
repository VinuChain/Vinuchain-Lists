const { getAddress } = require('ethers');
const { ADDRESS_PATTERN } = require('./constants');

/**
 * @param {string} address
 * @returns {boolean} True for exactly 0x followed by 40 hex digits.
 */
function isValidAddressFormat(address) {
  if (typeof address !== 'string') return false;
  return ADDRESS_PATTERN.test(address);
}

/**
 * @param {string} address
 * @param {string} context - Label for error messages, such as a token name.
 * @returns {{valid: boolean, checksummed?: string, error?: string}}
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
 * Requiring a hex address also rules out path traversal.
 * @param {string} dirName
 * @returns {{valid: boolean, error?: string}}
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
 * @param {string} address - Address from the JSON file.
 * @param {string} dirName
 * @returns {{valid: boolean, error?: string}}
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
 * @param {string} address
 * @param {string} dirName
 * @param {string} context - Label for errors from validateEIP55Checksum.
 * @returns {{valid: boolean, checksummed?: string, error?: string}}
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
