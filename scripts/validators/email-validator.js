/**
 * Email validation utilities
 */

const { DISPOSABLE_EMAIL_DOMAINS, RESERVED_EMAIL_DOMAINS } = require('../utils/constants');

function isValidEmailFormat(email) {
  if (typeof email !== 'string') return false;

  // Basic email regex (RFC 5322 simplified)
  const emailRegex = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*$/;

  return emailRegex.test(email);
}

function extractDomain(email) {
  if (!isValidEmailFormat(email)) return null;

  return email.split('@')[1].toLowerCase();
}

function isDisposableEmail(email) {
  const domain = extractDomain(email);
  if (!domain) return false;

  return DISPOSABLE_EMAIL_DOMAINS.includes(domain);
}

function isReservedEmail(email) {
  const domain = extractDomain(email);
  if (!domain) return false;

  return RESERVED_EMAIL_DOMAINS.includes(domain);
}

function validateEmail(email, fieldName = 'email') {
  const warnings = [];

  if (!isValidEmailFormat(email)) {
    return { valid: false, error: `${fieldName} has invalid format` };
  }

  if (isDisposableEmail(email)) {
    return {
      valid: false,
      error: `${fieldName} uses disposable email service (not allowed)`,
    };
  }

  if (isReservedEmail(email)) {
    return {
      valid: false,
      error: `${fieldName} uses reserved/test domain (not allowed)`,
    };
  }

  const domain = extractDomain(email);

  // Warn about common typos in popular domains
  const commonTypos = {
    'gmail.co': 'gmail.com',
    'gmial.com': 'gmail.com',
    'gmai.com': 'gmail.com',
    'outlook.co': 'outlook.com',
    'hotmail.co': 'hotmail.com',
    'yahoo.co': 'yahoo.com',
  };

  if (commonTypos[domain]) {
    warnings.push(`Possible typo in domain: did you mean ${commonTypos[domain]}?`);
  }

  return { valid: true, warnings };
}

module.exports = {
  isValidEmailFormat,
  extractDomain,
  isDisposableEmail,
  isReservedEmail,
  validateEmail,
};
