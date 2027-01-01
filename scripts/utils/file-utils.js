const fs = require('fs');
const path = require('path');
const { SAFE_CONTRACT_NAME_PATTERN } = require('./constants');

/**
 * @param {string} filename - A single path component.
 * @returns {{valid: boolean, error?: string}}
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
 * @param {string} contractName
 * @returns {{valid: boolean, error?: string}}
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
 * Rejects any part that fails validateSafeFilename before joining it to baseDir.
 * @param {string} baseDir - Nonempty base directory.
 * @param {...string} parts
 * @returns {{valid: boolean, path?: string, error?: string}}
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
 * Read directly to avoid a race between an existence check and the read.
 * @param {string} filePath
 * @returns {{success: boolean, content?: string, error?: string}}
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
 * @param {string} dirPath
 * @returns {{success: boolean, entries?: string[], error?: string}}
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
 * @param {string} dirPath
 * @returns {boolean} False if statSync fails or the path is not a directory.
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
