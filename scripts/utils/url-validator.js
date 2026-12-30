const net = require('net');
const {
  MAX_URL_LENGTH,
  URL_HTTPS_PATTERN,
  BLOCKED_HOSTNAMES,
} = require('./constants');

/**
 * Checks the format only. validateURL also parses the URL and checks credentials, host and port.
 * @param {string} urlString
 * @returns {{valid: boolean, error?: string}}
 */
function validateURLFormat(urlString) {
  if (typeof urlString !== 'string') {
    return { valid: false, error: 'URL must be a string' };
  }

  if (urlString.length > MAX_URL_LENGTH) {
    return {
      valid: false,
      error: `URL too long: ${urlString.length} chars (max: ${MAX_URL_LENGTH})`,
    };
  }

  if (/[\n\r]/.test(urlString)) {
    return { valid: false, error: 'URL contains newline characters' };
  }

  if (/\s/.test(urlString)) {
    return { valid: false, error: 'URL contains whitespace' };
  }

  if (!URL_HTTPS_PATTERN.test(urlString)) {
    return { valid: false, error: 'URL must start with https:// and be properly formatted' };
  }

  return { valid: true };
}

/**
 * Blocks IP addresses, listed local and metadata hosts, and their subdomains.
 * @param {string} hostname
 * @returns {boolean}
 */
function isBlockedHost(hostname) {
  // URL.hostname keeps the brackets on IPv6 and any trailing dots
  const host = hostname.toLowerCase().replace(/^\[|\]$|\.+$/g, '');

  return net.isIP(host) !== 0 || BLOCKED_HOSTNAMES.some(name => host === name || host.endsWith(`.${name}`));
}

/**
 * @param {string} urlString
 * @param {string} fieldName - Label for error messages.
 * @returns {{valid: boolean, error?: string}}
 */
function validateURL(urlString, fieldName = 'URL') {
  const formatCheck = validateURLFormat(urlString);
  if (!formatCheck.valid) {
    return { valid: false, error: `${fieldName}: ${formatCheck.error}` };
  }

  try {
    const url = new URL(urlString);

    // https://real.example@evil.example/ goes to evil.example
    if (url.username || url.password) {
      return { valid: false, error: `${fieldName} must not contain a username or password` };
    }

    if (isBlockedHost(url.hostname)) {
      return {
        valid: false,
        error: `${fieldName} hostname is blocked (potential SSRF): ${url.hostname}. IP addresses and local names are not allowed`,
      };
    }

    // url.port is empty for 443, the HTTPS default
    if (url.port) {
      return {
        valid: false,
        error: `${fieldName} uses non-standard HTTPS port: ${url.port}`,
      };
    }

    return { valid: true };
  } catch (e) {
    return { valid: false, error: `${fieldName} is not a valid URL: ${e.message}` };
  }
}

/**
 * @param {Object} obj
 * @param {string[]} urlFields - Fields to check when their values are present.
 * @returns {{valid: boolean, errors: string[]}}
 */
function validateURLs(obj, urlFields) {
  const errors = [];

  for (const field of urlFields) {
    const value = obj[field];

    if (value === undefined || value === null) {
      continue;
    }

    const result = validateURL(value, field);
    if (!result.valid) {
      errors.push(result.error);
    }
  }

  return {
    valid: errors.length === 0,
    errors,
  };
}

module.exports = {
  validateURLFormat,
  validateURL,
  validateURLs,
  isBlockedHost,
};
