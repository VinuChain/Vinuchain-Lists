/**
 * Safe file operation utilities
 */

const fs = require('fs');
const path = require('path');
const { SAFE_CONTRACT_NAME_PATTERN } = require('./constants');

/**
 * Validate filename is safe (no path traversal)
 * @param {string} filename - Filename to validate
 * @returns {{valid: boolean, error?: string}} Validation result
 */
function validateSafeFilename(filename) {
  if (typeof filename !== 'string') {
    return { valid: false, error: 'Filename must be a string' };
  }

  if (filename.includes('..') || filename.includes('/') || filename.includes('\\')) {
    return { valid: false, error: `Path traversal detected in filename: ${filename}` };
  }

  if (filename.includes('\0')) {
    return { valid: false, error: 'Filename contains null byte' };
  }

  if (/[\x00-\x1F\x7F]/.test(filename)) {
    return { valid: false, error: 'Filename contains control characters' };
  }

  return { valid: true };
}

/**
 * Validate contract name for safety
 * @param {string} contractName - Contract name to validate
 * @returns {{valid: boolean, error?: string}} Validation result
 */
function validateContractName(contractName) {
  if (typeof contractName !== 'string') {
    return { valid: false, error: 'Contract name must be a string' };
  }

  if (!SAFE_CONTRACT_NAME_PATTERN.test(contractName)) {
    return {
      valid: false,
      error: `Invalid contract name: ${contractName}. Must be PascalCase alphanumeric.`,
    };
  }

  return { valid: true };
}

/**
 * Join parts to a base directory; validateSafeFilename keeps every part inside it
 * @param {string} baseDir - Base directory path, not empty
 * @param {...string} parts - Path parts to join
 * @returns {{valid: boolean, path?: string, error?: string}} Validation result
 */
function safePathJoin(baseDir, ...parts) {
  for (const part of parts) {
    const validation = validateSafeFilename(part);
    if (!validation.valid) {
      return validation;
    }
  }

  return { valid: true, path: path.join(baseDir, ...parts) };
}

function readError(e, target, kind) {
  if (e.code === 'ENOENT') return `${kind} not found: ${path.basename(target)}`;
  if (e.code === 'EACCES') return `Permission denied: ${path.basename(target)}`;
  return `Error reading ${kind.toLowerCase()}: ${e.message}`;
}

/**
 * Safely read file with existence check in single operation
 * Avoids TOCTOU race condition
 * @param {string} filePath - Path to read
 * @returns {{success: boolean, content?: string, error?: string}} Read result
 */
function safeReadFile(filePath) {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    return { success: true, content };
  } catch (e) {
    return { success: false, error: readError(e, filePath, 'File') };
  }
}

/**
 * Get directory entries with error handling
 * @param {string} dirPath - Directory to read
 * @returns {{success: boolean, entries?: string[], error?: string}} Read result
 */
function safeReadDir(dirPath) {
  try {
    const entries = fs.readdirSync(dirPath);
    return { success: true, entries };
  } catch (e) {
    return { success: false, error: readError(e, dirPath, 'Directory') };
  }
}

/**
 * Check if path is a directory
 * @param {string} dirPath - Path to check
 * @returns {boolean} True if path is a directory
 */
function isDirectory(dirPath) {
  try {
    const stats = fs.statSync(dirPath);
    return stats.isDirectory();
  } catch {
    return false;
  }
}

module.exports = {
  validateSafeFilename,
  validateContractName,
  safePathJoin,
  safeReadFile,
  safeReadDir,
  isDirectory,
};
