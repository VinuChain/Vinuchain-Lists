'use strict';

// The RPC client reads these on import. Use its default retry count and request timeout,
// and shorten the backoff for tests and the scripts they start.
delete process.env.ONCHAIN_RPC_MAX_RETRIES;
delete process.env.ONCHAIN_RPC_TIMEOUT_MS;
process.env.ONCHAIN_RPC_RETRY_BASE_MS = '1';

const warn = console.warn;
console.warn = (...args) => { if (!String(args[0]).startsWith('RETRY ')) warn(...args); };

/**
 * Runs `body` on a fake clock: a wait ends at once. Returns the waits asked for, in ms, leaving out the
 * RPC client's 10-second request timeouts, which keep running on the real clock.
 */
async function recordWaits(body) {
  const real = globalThis.setTimeout;
  const waits = [];
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 10_000) return real(fn, ms, ...args);
    waits.push(ms);
    return real(fn, 0, ...args);
  };
  try {
    await body();
  } finally {
    globalThis.setTimeout = real;
  }
  return waits;
}

module.exports = { recordWaits };
