// Loading this file, before anything is printed, is enough for a reader that goes away not to change
// a script's exit code. Without a listener, a write to a closed pipe (EPIPE) can end the script with
// code 1 at any point, and console.log only sometimes prevents that. A script whose output is its
// result has to check the write itself (build-tokenlist.js).
for (const stream of [process.stdout, process.stderr]) stream.on('error', () => {});

/**
 * Ends the process once everything printed so far has been handed over. A bare `process.exit()`
 * drops what a slow reader of a full pipe has not taken yet, on Linux and macOS, so a long list of
 * errors could lose its last ones (#204). The exit itself stays, so an open socket or timer cannot
 * keep a finished script alive.
 *
 * Nobody is waited for longer than `giveUpMs`: whatever has not been taken by then is dropped, also
 * from a reader still reading.
 *
 * It returns before the process ends: the caller must stop there.
 */
function exitWhenPrinted(code, giveUpMs = 30_000) {
  const exit = () => process.exit(code);
  setTimeout(exit, giveUpMs).unref();
  process.stdout.write('', () => process.stderr.write('', exit));
}

module.exports = { exitWhenPrinted };
