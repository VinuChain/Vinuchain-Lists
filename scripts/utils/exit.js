/**
 * Ends the process once everything printed so far has been handed over. A bare `process.exit()`
 * drops what a slow reader of a full pipe has not taken yet, on Linux and macOS, so a long list of
 * errors could lose its last ones (#204). The exit itself stays, so an open socket or timer cannot
 * keep a finished script alive.
 *
 * It returns before the process ends: the caller must stop there.
 */
function exitWhenPrinted(code) {
  process.stdout.write('', () => process.stderr.write('', () => process.exit(code)));
}

module.exports = { exitWhenPrinted };
