/**
 * Structured logging utility
 */

const { COLORS, LOG_LEVELS } = require('./constants');
const { sanitizeForTerminal } = require('./safe-json');

let errorCount = 0;
let warningCount = 0;
let infoCount = 0;

// Log format: 'human' or 'json'
const logFormat = process.env.LOG_FORMAT || 'human';

const STYLES = {
  [LOG_LEVELS.ERROR]: { color: COLORS.RED, icon: '❌' },
  [LOG_LEVELS.WARN]: { color: COLORS.YELLOW, icon: '⚠️ ' },
  [LOG_LEVELS.INFO]: { color: COLORS.BLUE, icon: 'ℹ️ ' },
  [LOG_LEVELS.SUCCESS]: { color: COLORS.GREEN, icon: '✅' },
  [LOG_LEVELS.DEBUG]: { color: COLORS.CYAN, icon: '🔍' },
};

/**
 * Base logging function
 * @param {string} level - Log level
 * @param {string} message - Log message
 * @param {Object} fields - Extra fields for JSON output
 */
function log(level, message, fields = {}) {
  const sanitizedMessage = sanitizeForTerminal(message);

  if (logFormat === 'json') {
    const logEntry = {
      timestamp: new Date().toISOString(),
      level,
      message: sanitizedMessage,
      ...fields,
    };
    console.log(JSON.stringify(logEntry));
  } else {
    const { color, icon } = STYLES[level];
    console.log(`${color}${icon} ${sanitizedMessage}${COLORS.RESET}`);
  }
}

/**
 * Log error message and increment counter
 * @param {string} message - Error message
 */
function error(message) {
  log(LOG_LEVELS.ERROR, message);
  errorCount++;
}

/**
 * Log warning message and increment counter
 * @param {string} message - Warning message
 */
function warn(message) {
  log(LOG_LEVELS.WARN, message);
  warningCount++;
}

/**
 * Log info message and increment counter
 * @param {string} message - Info message
 */
function info(message) {
  log(LOG_LEVELS.INFO, message);
  infoCount++;
}

/**
 * Log success message
 * @param {string} message - Success message
 */
function success(message) {
  log(LOG_LEVELS.SUCCESS, message);
}

/**
 * Log debug message
 * @param {string} message - Debug message
 */
function debug(message) {
  if (process.env.DEBUG) {
    log(LOG_LEVELS.DEBUG, message);
  }
}

/**
 * Log section header
 * @param {string} title - Section title
 */
function section(title) {
  const sanitized = sanitizeForTerminal(title);
  if (logFormat === 'json') {
    log(LOG_LEVELS.INFO, sanitized, { type: 'section' });
  } else {
    console.log(`\n${COLORS.MAGENTA}${'='.repeat(60)}${COLORS.RESET}`);
    console.log(`${COLORS.MAGENTA}${sanitized}${COLORS.RESET}`);
    console.log(`${COLORS.MAGENTA}${'='.repeat(60)}${COLORS.RESET}\n`);
  }
}

/**
 * Log validation summary
 */
function summary() {
  section('Validation Summary');

  const total = errorCount + warningCount;

  if (logFormat === 'json') {
    log(LOG_LEVELS.INFO, 'Validation complete', {
      errors: errorCount,
      warnings: warningCount,
      info: infoCount,
      total,
    });
  } else {
    console.log(`${COLORS.BLUE}Total issues: ${total}${COLORS.RESET}`);
    console.log(`  ${COLORS.RED}Errors: ${errorCount}${COLORS.RESET}`);
    console.log(`  ${COLORS.YELLOW}Warnings: ${warningCount}${COLORS.RESET}`);
    console.log(`  ${COLORS.CYAN}Info: ${infoCount}${COLORS.RESET}`);
  }
}

/**
 * Get current counters
 * @returns {{errors: number, warnings: number}} Counters
 */
function getCounters() {
  return {
    errors: errorCount,
    warnings: warningCount,
  };
}

module.exports = {
  error,
  warn,
  info,
  success,
  debug,
  section,
  summary,
  getCounters,
};
