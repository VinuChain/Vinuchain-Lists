/**
 * Ends the process once everything printed so far has been handed over. A bare `process.exit()`
 * drops what a slow reader of a full pipe has not taken yet, on Linux and macOS, so a long list of
 * errors could lose its last ones (#204). The exit itself stays, so an open socket or timer cannot
 * keep a finished script alive.
 *
 * A reader that has gone away does not change the exit code, and one that takes nothing more is
 * given up on after `giveUpMs`.
 *
 * It returns before the process ends: the caller must stop there.
 */
function exitWhenPrinted(code, giveUpMs = 30_000) {
  const exit = () => process.exit(code);
  const { stdout, stderr } = process;
  // Without a listener, a write to a closed pipe (EPIPE) would end the process with code 1.
  for (const stream of [stdout, stderr]) stream.on('error', () => {});
  setTimeout(exit, giveUpMs).unref();
  stdout.write('', () => stderr.write('', exit));
}

module.exports = { exitWhenPrinted };
