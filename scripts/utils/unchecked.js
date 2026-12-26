/**
 * Reports what an outage left unchecked, so that a run which passes does not read as "all checked".
 * Under GitHub Actions each line becomes a warning annotation, and at exit the lines are written to
 * the step output `unchecked`, a JSON array, for the pull request comment.
 */

const fs = require('fs');

function collectUnchecked() {
  const lines = [];
  if (process.env.GITHUB_ACTIONS !== 'true') return line => lines.push(line);
  process.on('exit', () => {
    if (lines.length && process.env.GITHUB_OUTPUT) fs.appendFileSync(process.env.GITHUB_OUTPUT, `unchecked=${JSON.stringify(lines)}\n`);
  });
  return line => {
    lines.push(line);
    // A workflow command ends at a line break, and % starts an escape.
    const escaped = line.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
    console.log(`::warning title=Not checked::${escaped}`);
  };
}

module.exports = { collectUnchecked };
