#!/usr/bin/env node

/**
 * Runs `npm audit --json` over every dependency, dev ones included (the oracle update workflows run
 * dev dependencies such as ethers with a signing key), and fails on any advisory that is not in
 * scripts/accepted-advisories.json for the package it affects. Exit codes: 0 only accepted
 * advisories (or none at all), 1 another advisory, an accepted one whose affected range changed
 * (a fix may be out), or one the audit no longer reports (a stale record, or an audit that missed
 * the dev dependencies), 2 `npm audit` gave no usable report or counted no dependencies. CI runs
 * it in validate.yml, and every day on main in audit.yml.
 *
 *   npm run audit:check
 */

const { spawnSync } = require('child_process');
const path = require('path');
const { EXIT_CODES } = require('./utils/constants');
const { exitWhenPrinted } = require('./utils/exit');

const ROOT = path.join(__dirname, '..');
const ACCEPTED = require(path.join(__dirname, 'accepted-advisories.json')).advisories;
// --include overrides any omit (NODE_ENV=production, omit=dev in an npmrc), and offline=false
// stops an npmrc from answering from the cache with an empty report. --package-lock=true audits
// the lockfile, which is what `npm ci` installs (with package-lock=false npm resolves a new tree),
// and --registry asks the public registry, because a mirror may answer without advisories.
const AUDIT_ARGS = ['audit', '--json', '--include=dev', '--include=optional', '--include=peer', '--offline=false',
  '--package-lock=true', '--registry=https://registry.npmjs.org/'];

/**
 * Advisory IDs (GHSA-…) in an `npm audit --json` report, each with the packages it affects and
 * their affected ranges: Map(id => Map(package => Set(range))).
 */
function advisoriesIn(report) {
  const found = new Map();
  for (const [name, entry] of Object.entries((report && report.vulnerabilities) || {})) {
    for (const via of entry.via || []) {
      if (typeof via !== 'object' || via === null) continue;
      const id = /GHSA(-[23456789cfghjmpqrvwx]{4}){3}/.exec(String(via.url || ''));
      const key = id ? id[0] : `${via.source || via.title || 'unknown advisory'}`;
      if (!found.has(key)) found.set(key, new Map());
      const packages = found.get(key);
      if (!packages.has(name)) packages.set(name, new Set());
      packages.get(name).add(String(via.range));
    }
  }
  return found;
}

/**
 * The advisories in a report that are not accepted, as "ID (packages)" lines. A record accepts
 * its advisory in its own package only.
 */
function unaccepted(report, accepted) {
  const ok = new Set(accepted.map(a => `${a.id} ${a.package}`));
  return [...advisoriesIn(report)]
    .map(([id, packages]) => [id, [...packages.keys()].filter(name => !ok.has(`${id} ${name}`)).sort()])
    .filter(([, names]) => names.length)
    .map(([id, names]) => `${id} (${names.join(', ')})`);
}

/** Accepted advisories whose affected range is not the one they were accepted with. */
function rangeChanges(report, accepted) {
  const seen = advisoriesIn(report);
  const text = ranges => [...ranges].sort().join(', ');
  return accepted.flatMap(a => {
    const now = seen.get(a.id) && seen.get(a.id).get(a.package);
    const then = [].concat(a.range);
    return !now || text(now) === text(then) ? []
      : [`FAIL the affected range of ${a.id} (${a.package}) is now ${text(now)}, accepted with ${text(then)}: a fix may be out, so check it again (${a.issue}), then take the fix and drop the record, or update its range and fixedIn and the README evidence`];
  });
}

/**
 * The verdict on one `npm audit` run ({ status, stdout, stderr, error } as spawnSync gives it):
 * { code, lines }, with lines for stderr when code is not 0.
 */
function decide(run, accepted) {
  const fatal = line => ({ code: EXIT_CODES.FATAL_ERROR, lines: [line] });
  if (run.error) return fatal(`npm audit did not run to completion: ${run.error.message}`);
  let report;
  try {
    report = JSON.parse(run.stdout);
  } catch {
    return fatal(`npm audit gave no JSON report (exit ${run.status}): ${String(run.stderr || '').slice(0, 300)}`);
  }
  if (report === null || typeof report !== 'object') return fatal('npm audit gave a report that is not an object');
  if (report.error) {
    return fatal(`npm audit failed: ${report.error.summary || report.message || JSON.stringify(report.error)}`);
  }
  // npm 9 and 10.0 print { message, statusCode } with no `error` key when the request fails.
  if (report.auditReportVersion !== 2 || report.vulnerabilities === null || typeof report.vulnerabilities !== 'object' || Array.isArray(report.vulnerabilities)) {
    return fatal(`npm audit gave no audit report${report.message ? `: ${report.message}` : ''}`);
  }
  // An audit of nothing (no lockfile, an empty tree) is not a pass. npm's metadata counts do not
  // show whether dev dependencies were omitted (an --omit=dev run still counts them), so
  // AUDIT_ARGS's --include flags, not this check, keep them in.
  const total = report.metadata && report.metadata.dependencies && report.metadata.dependencies.total;
  if (!(total > 0)) return fatal('npm audit counted no dependencies, so nothing was audited');
  const seen = advisoriesIn(report);
  const notAccepted = unaccepted(report, accepted).map(line => `FAIL advisory not accepted: ${line}`);
  const changed = rangeChanges(report, accepted);
  const stale = accepted.filter(a => !(seen.has(a.id) && seen.get(a.id).has(a.package))).map(a => `FAIL accepted advisory ${a.id} (${a.package}) is not in the audit: if it no longer applies, drop its record (${a.issue}); if it should, the audit did not cover the dev dependencies`);
  if (notAccepted.length || changed.length || stale.length) {
    const lines = [...notAccepted, ...changed, ...stale];
    if (notAccepted.length) lines.push('', `${notAccepted.length} advisory(ies) not accepted: fix each, or review it and record it in scripts/accepted-advisories.json.`);
    return { code: EXIT_CODES.VALIDATION_ERROR, lines };
  }
  return { code: EXIT_CODES.SUCCESS, lines: [seen.size ? `Only accepted advisories: ${[...seen.keys()].join(', ')}.` : 'No advisories.'] };
}

/** spawnSync's arguments for the audit, run from the repository root wherever it is started. */
function auditCommand(platform = process.platform) {
  // A full report can pass spawnSync's 1 MB default buffer.
  const options = { encoding: 'utf8', cwd: ROOT, maxBuffer: 64 * 1024 * 1024 };
  // A fixed command string: on Windows npm is a .cmd, which needs a shell.
  return platform === 'win32'
    ? [`npm ${AUDIT_ARGS.join(' ')}`, { ...options, shell: true }]
    : ['npm', AUDIT_ARGS, options];
}

function main() {
  const run = spawnSync(...auditCommand());
  const { code, lines } = decide(run, ACCEPTED);
  (code === EXIT_CODES.SUCCESS ? console.log : console.error)(lines.join('\n'));
  exitWhenPrinted(code);
}

if (require.main === module) main();

module.exports = { AUDIT_ARGS, ROOT, advisoriesIn, auditCommand, decide, unaccepted };
