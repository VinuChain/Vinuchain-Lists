const fs = require('fs');
const path = require('path');
const { MAX_FILE_SIZE, EXIT_CODES } = require('./constants');

/**
 * @param {string} text
 * @returns {Object} Any JSON value, including primitives and null, with prototype pollution keys removed.
 * @throws {SyntaxError} If the JSON is invalid.
 */
function safeParse(text) {
  return JSON.parse(text, (key, value) => {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      return undefined;
    }
    return value;
  });
}

/**
 * @param {string} filePath
 * @param {number} maxSize - Byte limit, defaulting to MAX_FILE_SIZE.
 * @returns {Object} The value from safeParse, including primitives and null.
 * @throws {Error} If reading or parsing fails or the file exceeds maxSize.
 */
function safeReadJSON(filePath, maxSize = MAX_FILE_SIZE) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`File not found: ${filePath}`);
  }

  const stats = fs.statSync(filePath);
  if (stats.size > maxSize) {
    throw new Error(
      `File too large: ${stats.size} bytes (max: ${maxSize} bytes). File: ${filePath}`
    );
  }

  const content = fs.readFileSync(filePath, 'utf8');

  try {
    return safeParse(content);
  } catch (e) {
    if (e instanceof SyntaxError) {
      throw new Error(`Invalid JSON in ${path.basename(filePath)}: ${e.message}`);
    }
    throw e;
  }
}

/**
 * Prints the error and exits if the schema cannot be loaded.
 * @param {string} schemaPath
 * @param {string} schemaName - Label for error messages.
 * @returns {Object}
 */
function loadSchema(schemaPath, schemaName) {
  try {
    const content = fs.readFileSync(schemaPath, 'utf8');
    const schema = safeParse(content);

    if (typeof schema !== 'object' || schema === null) {
      throw new Error('Schema must be an object');
    }

    return schema;
  } catch (e) {
    console.error(`\x1b[31mFATAL: Failed to load ${schemaName}\x1b[0m`);
    console.error(`Path: ${schemaPath}`);
    console.error(`Error: ${e.message}`);
    process.exit(EXIT_CODES.FATAL_ERROR);
  }
}

/**
 * @param {string} str
 * @returns {string} Text without ANSI color codes or control characters.
 */
function sanitizeForTerminal(str) {
  if (typeof str !== 'string') return String(str);
  return str
    .replace(/\x1b\[[0-9;]*m/g, '') // Remove ANSI color codes
    .replace(/[\x00-\x1F\x7F-\x9F]/g, ''); // Remove other control characters
}

module.exports = {
  safeParse,
  safeReadJSON,
  loadSchema,
  sanitizeForTerminal,
};
