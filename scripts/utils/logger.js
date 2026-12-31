const { COLORS, LOG_LEVELS } = require('./constants');
const { sanitizeForTerminal } = require('./safe-json');

// Only error(), warn() and info() contribute to the validation summary.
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
 * @param {string} level
 * @param {string} message
 * @param {Object} fields - Extra fields for JSON output.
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

/** @param {string} message */
function error(message) {
  log(LOG_LEVELS.ERROR, message);
  errorCount++;
}

/** @param {string} message */
function warn(message) {
  log(LOG_LEVELS.WARN, message);
  warningCount++;
}

/** @param {string} message */
function info(message) {
  log(LOG_LEVELS.INFO, message);
  infoCount++;
}

/** @param {string} message */
function success(message) {
  log(LOG_LEVELS.SUCCESS, message);
}

/** @param {string} message */
function debug(message) {
  if (process.env.DEBUG) {
    log(LOG_LEVELS.DEBUG, message);
  }
}

/** @param {string} title */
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

/** @returns {{errors: number, warnings: number}} */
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
