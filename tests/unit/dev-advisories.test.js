/**
 * Accepted dev-only advisories (issue #123, scripts/accepted-advisories.json). Each record holds
 * while package-lock.json (what `npm ci` installs, and what Dependabot edits) has the toolchain it
 * was checked with: when hardhat or zod moves, this fails and asks for the advisory to be checked
 * again. check-audit.js does the same when the advisory's affected range changes, which a fix can
 * do without any lockfile change. Only the first two tests read the live record and lockfile; the
 * rest use fixed ones, so following any outcome the message names leaves them green.
 */
const fs = require('fs');
const path = require('path');
const { expect } = require('chai');

const { AUDIT_ARGS, ROOT: AUDIT_ROOT, advisoriesIn, auditCommand, decide, unaccepted } = require('../../scripts/check-audit');
const { EXIT_CODES } = require('../../scripts/utils/constants');

const ROOT = path.join(__dirname, '..', '..');
const { advisories: ACCEPTED } = require('../../scripts/accepted-advisories.json');

/** semver order for x.y.z with an optional prerelease: is `version` below `limit`? */
function below(version, limit) {
  const parse = v => {
    // Build metadata (+...) plays no part in the order.
    const s = String(v).split('+')[0];
    const dash = s.indexOf('-');
    const core = dash < 0 ? s : s.slice(0, dash);
    return { nums: core.split('.').map(Number), pre: dash < 0 ? null : s.slice(dash + 1).split('.') };
  };
  const a = parse(version);
  const b = parse(limit);
  for (let i = 0; i < 3; i++) if (a.nums[i] !== b.nums[i]) return a.nums[i] < b.nums[i];
  // Same x.y.z: a prerelease comes before the release.
  if (a.pre && !b.pre) return true;
  if (!a.pre) return false;
  // Two prereleases: identifier by identifier, numbers numerically and below names, and a
  // shorter list first when one is a prefix of the other.
  for (let i = 0; i < Math.max(a.pre.length, b.pre.length); i++) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined) return true;
    if (y === undefined) return false;
    if (x === y) continue;
    const xn = /^\d+$/.test(x);
    const yn = /^\d+$/.test(y);
    if (xn && yn) return Number(x) < Number(y);
    if (xn !== yn) return xn;
    return x < y;
  }
  return false;
}

/**
 * Every installed copy of a package in a lockfile: [{ key, version, dev }]. The real name is the
 * entry's `name` (set for an npm alias) or else the folder after the last node_modules/; the root
 * ('') and workspace links (no version of their own) are not copies. Only `dev` is dev-only:
 * npm sets devOptional when a package is also an optional dependency of a non-dev one.
 */
function copies(lock, name) {
  const realName = (key, entry) => entry.name || key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length);
  return Object.entries(lock.packages || {})
    .filter(([key, entry]) => !entry.link && key.includes('node_modules/') && realName(key, entry) === name)
    .map(([key, entry]) => ({ key, version: entry.version, dev: entry.dev === true }));
}

/**
 * Lockfile entries (the root as '(root)') that depend on a package, by their real names: under
 * its own name, or under an npm alias ("zod3": "npm:zod@3").
 */
function dependents(lock, name) {
  const fields = ['dependencies', 'peerDependencies', 'optionalDependencies'];
  // An npm alias names its real package in the spec (npm ignores the prefix's case); otherwise
  // the key is the package.
  const target = (dep, spec) => (/^npm:(@?[^@]+)/i.exec(String(spec)) || [null, dep])[1];
  const names = (deps) => Object.entries(deps || {}).some(([dep, spec]) => target(dep, spec) === name);
  return Object.entries(lock.packages || {})
    .filter(([key, entry]) => [...fields, ...(key === '' ? ['devDependencies'] : [])].some(f => names(entry[f])))
    .map(([key, entry]) => (key === '' ? '(root)' : entry.name || key.slice(key.lastIndexOf('node_modules/') + 'node_modules/'.length)));
}

/** Problems with one accepted record against a lockfile; empty when it still holds. */
function recordProblems(record, lock) {
  const missing = ['id', 'issue', 'package', 'range', 'checkedWith', 'reachedOnlyThrough', 'reason'].filter(f => !record[f]);
  // null is an answer (no fixed release); leaving it out is not.
  if (record.fixedIn === undefined) missing.push('fixedIn');
  if (record.checkedWith && !record.checkedWith[record.package]) missing.push(`checkedWith.${record.package}`);
  if (missing.length) return [`the record ${record.id || '(no id)'} has no ${missing.join(', ')} (see the description in scripts/accepted-advisories.json)`];
  const problems = [];
  const dropCheck = record.dropCheck ? ` and ${record.dropCheck}` : '';
  const outcomes = `Check ${record.id} again (${record.issue}): `
    + `(1) if every installed ${record.package} is outside the advisory's affected range${dropCheck}, drop the record and the README note; `
    + `(2) if the ${record.package} change breaks something, revert it; `
    + `(3) if it is still affected with no fix, update checkedWith (one version, or a list when copies differ) and the README versions.`;
  for (const [name, checked] of Object.entries(record.checkedWith)) {
    const expected = [].concat(checked);
    const found = copies(lock, name);
    if (!found.length) {
      problems.push(`${name} is no longer in package-lock.json (accepted with ${expected.join(', ')}). ${outcomes}`);
      continue;
    }
    for (const c of found) {
      if (!c.dev) problems.push(`${c.key} ${c.version} is not dev-only, so ${record.id} may reach package users: fix it before anything else.`);
      if (!expected.includes(c.version)) problems.push(`the toolchain changed: ${c.key} is ${c.version}, accepted with ${expected.join(', ')}. ${outcomes}`);
    }
  }
  // The acceptance rests on who reaches the package: anything else that depends on it needs a
  // fresh look (it may run at build or package time, or with untrusted input).
  for (const who of dependents(lock, record.package)) {
    if (!record.reachedOnlyThrough.includes(who)) {
      problems.push(`${who} now depends on ${record.package}; ${record.id} was accepted only for ${record.reachedOnlyThrough.join(', ')}. `
        + `Remove that dependency, or, if it is dev-only and never gives ${record.package} untrusted input, add it to reachedOnlyThrough and update the README evidence.`);
    }
  }
  // The record holds while at least one copy is still affected (below the first fixed release).
  // With no fixed release every copy is, until the audit's range says otherwise.
  // A package that is gone was reported above.
  const installed = copies(lock, record.package);
  if (installed.length && !installed.some(c => record.fixedIn === null || below(c.version, record.fixedIn))) {
    problems.push(`no installed ${record.package} is below ${record.fixedIn} (the first fixed release). ${outcomes}`);
  }
  return problems;
}

describe('accepted dev-only advisories (#123)', () => {
  it('ships no runtime dependency, so no advisory in the dev toolchain reaches package users', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
    for (const field of ['dependencies', 'peerDependencies', 'optionalDependencies', 'bundleDependencies', 'bundledDependencies']) {
      expect(pkg[field], `package.json ${field}`).to.equal(undefined);
    }
  });

  it('every accepted record still matches the dev-only toolchain in package-lock.json', () => {
    const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'package-lock.json'), 'utf8'));
    for (const record of ACCEPTED) expect(recordProblems(record, lock), record.id).to.deep.equal([]);
  });

  describe('the record check', () => {
    // A fixed record and lockfile, so these hold whatever the live ones become.
    const record = {
      id: 'GHSA-mrhx-c7xc-m3w5',
      issue: 'https://github.com/VinuChain/Vinuchain-Lists/issues/123',
      package: 'zod',
      range: '<4.6.6',
      fixedIn: '4.6.6',
      checkedWith: { hardhat: '3.25.0', zod: '3.25.76' },
      reachedOnlyThrough: ['hardhat'],
      reason: 'dev-only',
      dropCheck: 'hardhat still rejects a bad config',
    };
    const LOCK = {
      packages: {
        // The root is named like the package, so only the node_modules/ rule keeps it out.
        '': { name: 'zod', version: '1.0.0' },
        'node_modules/hardhat': { version: '3.25.0', dev: true, dependencies: { zod: '^3.23.8' } },
        'node_modules/zod': { version: '3.25.76', dev: true },
      },
    };
    const withLock = (edit, r = record) => {
      const l = JSON.parse(JSON.stringify(LOCK));
      edit(l.packages);
      return recordProblems(r, l).join('\n');
    };

    it('holds for the toolchain it was accepted with', () => {
      expect(withLock(() => {})).to.equal('');
    });

    it('fails on a hardhat or zod bump, a second zod copy at another version, a missing package or a copy that is not dev-only', () => {
      expect(withLock(p => { p['node_modules/hardhat'].version = '3.26.0'; })).to.include('node_modules/hardhat is 3.26.0, accepted with 3.25.0');
      expect(withLock(p => { p['node_modules/zod'].version = '4.6.7'; }))
        .to.include('node_modules/zod is 4.6.7, accepted with 3.25.76')
        .and.include('no installed zod is below 4.6.6');
      expect(withLock(p => { p['node_modules/hardhat/node_modules/zod'] = { version: '4.0.0', dev: true }; }))
        .to.include('node_modules/hardhat/node_modules/zod is 4.0.0, accepted with 3.25.76');
      expect(withLock(p => { p['node_modules/hardhat/node_modules/zod'] = { version: '3.25.76', dev: true }; }), 'same version').to.equal('');
      expect(withLock(p => { delete p['node_modules/hardhat']; })).to.include('hardhat is no longer in package-lock.json');
      expect(withLock(p => { delete p['node_modules/zod'].dev; })).to.include('node_modules/zod 3.25.76 is not dev-only');
    });

    it('finds a copy installed under an npm alias, and skips another package aliased to the name', () => {
      expect(withLock(p => { p['node_modules/zod3'] = { name: 'zod', version: '3.24.0', dev: true }; }))
        .to.include('node_modules/zod3 is 3.24.0, accepted with 3.25.76');
      expect(withLock(p => { p['node_modules/other/node_modules/zod'] = { name: '@x/zod-fork', version: '9.0.0', dev: true }; })).to.equal('');
    });

    it('skips workspace links, and does not count a devOptional copy as dev-only', () => {
      expect(withLock(p => { p['node_modules/zod2'] = { name: 'zod', link: true, resolved: 'packages/zod' }; })).to.equal('');
      // devOptional: also an optional dependency of a non-dev package, so it can reach users.
      expect(withLock(p => { delete p['node_modules/zod'].dev; p['node_modules/zod'].devOptional = true; })).to.include('node_modules/zod 3.25.76 is not dev-only');
    });

    it('fails when anything but the listed packages depends on the advisory\'s package', () => {
      expect(withLock(p => { p['node_modules/ajv-thing'] = { version: '1.0.0', dev: true, peerDependencies: { zod: '^3' } }; }))
        .to.include('ajv-thing now depends on zod; GHSA-mrhx-c7xc-m3w5 was accepted only for hardhat. Remove that dependency, or, if it is dev-only and never gives zod untrusted input, add it to reachedOnlyThrough and update the README evidence.');
      // Under an npm alias, with or without a version.
      expect(withLock(p => { p['node_modules/aliaser'] = { version: '1.0.0', dev: true, dependencies: { zod3: 'npm:zod@3.25.76' } }; })).to.include('aliaser now depends on zod');
      expect(withLock(p => { p['node_modules/aliaser'] = { version: '1.0.0', dev: true, dependencies: { z: 'npm:zod' } }; })).to.include('aliaser now depends on zod');
      expect(withLock(p => { p['node_modules/aliaser'] = { version: '1.0.0', dev: true, dependencies: { z: 'NPM:zod@3.25.76' } }; })).to.include('aliaser now depends on zod');
      expect(withLock(p => { p['node_modules/other'] = { version: '1.0.0', dev: true, dependencies: { zod3: 'npm:zod-fork@1' } }; })).to.equal('');
      // Another package installed under the name zod is not a zod dependent.
      expect(withLock(p => { p['node_modules/other'] = { version: '1.0.0', dev: true, dependencies: { zod: 'npm:@x/zod-fork@9' } }; })).to.equal('');
      expect(withLock(p => { p[''].devDependencies = { zod: '^3' }; })).to.include('(root) now depends on zod');
      expect(withLock(p => { p['node_modules/x'] = { name: 'hardhat-alias-free', version: '1.0.0', dev: true, optionalDependencies: { zod: '^3' } }; }))
        .to.include('hardhat-alias-free now depends on zod');
    });

    it('names all three outcomes in its message', () => {
      const message = withLock(p => { p['node_modules/hardhat'].version = '3.26.0'; });
      expect(message).to.include("affected range and hardhat still rejects a bad config, drop the record")
        .and.include('if the zod change breaks something, revert it').and.include('update checkedWith');
    });

    it('accepts an advisory with no fixed release, in any package, without hardhat in its message', () => {
      const ws = { ...record, package: 'ws', range: '>=0', fixedIn: null, checkedWith: { ws: '8.0.0' }, dropCheck: undefined };
      const add = version => p => { p['node_modules/ws'] = { version, dev: true }; p['node_modules/hardhat'].dependencies.ws = '^8'; };
      expect(withLock(add('8.0.0'), ws)).to.equal('');
      expect(withLock(() => {}, ws)).to.match(/^ws is no longer in package-lock\.json/).and.not.include('is below');
      expect(withLock(p => { delete p['node_modules/zod']; })).to.include('zod is no longer in package-lock.json').and.not.include('is below');
      expect(withLock(add('8.1.0'), ws)).to.include('node_modules/ws is 8.1.0, accepted with 8.0.0')
        .and.include("affected range, drop the record").and.not.match(/config|TypeError|is below/);
    });

    it('names what an incomplete record lacks', () => {
      for (const field of ['issue', 'range', 'fixedIn', 'checkedWith', 'reachedOnlyThrough', 'reason']) {
        expect(withLock(() => {}, { ...record, [field]: undefined }), field).to.include(`the record GHSA-mrhx-c7xc-m3w5 has no ${field} (see`);
      }
      expect(withLock(() => {}, { ...record, checkedWith: { hardhat: '3.25.0' } })).to.include('has no checkedWith.zod (see');
    });

    it('can be updated as the message says: a bumped hardhat, then mixed zod copies', () => {
      const bumped = { ...record, checkedWith: { hardhat: '3.26.0', zod: '3.25.76' } };
      expect(withLock(p => { p['node_modules/hardhat'].version = '3.26.0'; }, bumped)).to.equal('');
      // A fixed zod 4 beside the affected zod 3: both listed, and the record still holds.
      const mixed = { ...record, checkedWith: { hardhat: '3.25.0', zod: ['3.25.76', '4.6.6'] } };
      expect(withLock(p => { p['node_modules/other/node_modules/zod'] = { version: '4.6.6', dev: true }; }, mixed)).to.equal('');
    });

    it('orders versions as semver does, prereleases included', () => {
      expect(below('3.25.76', '4.6.6')).to.equal(true);
      expect(below('4.6.5', '4.6.6')).to.equal(true);
      expect(below('4.6.6-beta.1', '4.6.6')).to.equal(true);
      expect(below('4.6.6', '4.6.6')).to.equal(false);
      expect(below('4.6.6', '4.6.6-beta.1')).to.equal(false);
      expect(below('4.10.0', '4.6.6')).to.equal(false);
      expect(below('5.0.0', '4.6.6')).to.equal(false);
      expect(below('4.6.6-beta.9', '4.6.6-beta.10')).to.equal(true);
      expect(below('4.6.6-beta.10', '4.6.6-beta.9')).to.equal(false);
      expect(below('4.6.6-1', '4.6.6-alpha')).to.equal(true);
      expect(below('4.6.6-alpha', '4.6.6-alpha.1')).to.equal(true);
      expect(below('4.6.6-alpha.1', '4.6.6-alpha.1')).to.equal(false);
      expect(below('4.6.5+b', '4.6.6')).to.equal(true);
      expect(below('4.6.6-rc.1+b', '4.6.6-rc.2')).to.equal(true);
      expect(below('4.6.6+b', '4.6.6')).to.equal(false);
    });
  });

  describe('scripts/check-audit.js', () => {
    const ID = 'GHSA-mrhx-c7xc-m3w5';
    const accepted = [{ id: ID, package: 'zod', range: '<4.6.6', issue: 'https://github.com/VinuChain/Vinuchain-Lists/issues/123' }];
    // The shape `npm audit --json` gives: the advisory on the package it is in, and package
    // names on the packages that reach it.
    const META = { dependencies: { prod: 1, dev: 135, optional: 41, peer: 0, peerOptional: 0, total: 135 } };
    const report = extra => ({
      auditReportVersion: 2,
      metadata: META,
      vulnerabilities: {
        zod: { via: [{ source: 1243066, url: `https://github.com/advisories/${ID}`, title: 'Zod can exhaust memory', range: '<4.6.6' }] },
        hardhat: { via: ['zod', '@nomicfoundation/hardhat-zod-utils'] },
        ...extra,
      },
    });
    const ran = body => ({ status: 1, stdout: typeof body === 'string' ? body : JSON.stringify(body), stderr: '' });

    it('audits every dependency type in the lockfile, online, against the public registry, from the repository root, whatever the npm config says', () => {
      expect(AUDIT_ARGS).to.include.members(['--json', '--include=dev', '--include=optional', '--include=peer', '--offline=false',
        '--package-lock=true', '--registry=https://registry.npmjs.org/']);
      expect(AUDIT_ROOT).to.equal(ROOT);
      const [cmd, args, options] = auditCommand('linux');
      expect([cmd, args, options.cwd]).to.deep.equal(['npm', AUDIT_ARGS, ROOT]);
      const [line, winOptions] = auditCommand('win32');
      expect(line).to.equal(`npm ${AUDIT_ARGS.join(' ')}`);
      expect(winOptions).to.include({ cwd: ROOT, shell: true, maxBuffer: 64 * 1024 * 1024 });
      expect(options.maxBuffer).to.equal(64 * 1024 * 1024);
    });

    it('passes a report with only the accepted advisory, and fails on any other', () => {
      expect([...advisoriesIn(report()).keys()]).to.deep.equal([ID]);
      expect(unaccepted(report(), accepted)).to.deep.equal([]);
      expect(unaccepted(report({ ws: { via: [{ source: 1, url: 'https://github.com/advisories/GHSA-3h5v-q93c-6h6q' }] } }), accepted))
        .to.deep.equal(['GHSA-3h5v-q93c-6h6q (ws)']);
      expect(decide(ran(report()), accepted)).to.deep.equal({ code: EXIT_CODES.SUCCESS, lines: [`Only accepted advisories: ${ID}.`] });
      const other = decide(ran(report({ ws: { via: [{ source: 1, url: 'https://github.com/advisories/GHSA-3h5v-q93c-6h6q' }] } })), accepted);
      expect(other.code).to.equal(EXIT_CODES.VALIDATION_ERROR);
      expect(other.lines).to.deep.equal(['FAIL advisory not accepted: GHSA-3h5v-q93c-6h6q (ws)', '',
        '1 advisory(ies) not accepted: fix each, or review it and record it in scripts/accepted-advisories.json.']);
    });

    it('fails when an accepted advisory\'s affected range changes, since a fix may be out', () => {
      const via = range => ({ source: 1, url: `https://github.com/advisories/${ID}`, range });
      const zod = (...ranges) => decide(ran(report({ zod: { via: ranges.map(via) } })), accepted);
      const patched = zod('<3.25.77 || >=4.0.0 <4.6.6');
      expect(patched.code).to.equal(EXIT_CODES.VALIDATION_ERROR);
      expect(patched.lines).to.have.length(1);
      expect(patched.lines[0]).to.include(`FAIL the affected range of ${ID} (zod) is now <3.25.77 || >=4.0.0 <4.6.6, accepted with <4.6.6: a fix may be out`);
      // Some advisories come as one entry per release line; a record can list them in any order.
      expect(zod('<4.6.6', '>=5.0.0 <5.0.2').code).to.equal(EXIT_CODES.VALIDATION_ERROR);
      const listed = [{ ...accepted[0], range: ['>=5.0.0 <5.0.2', '<4.6.6'] }];
      expect(decide(ran(report({ zod: { via: [via('<4.6.6'), via('>=5.0.0 <5.0.2')] } })), listed).code).to.equal(EXIT_CODES.SUCCESS);
      expect(zod(undefined).code, 'a report with no range').to.equal(EXIT_CODES.VALIDATION_ERROR);
    });

    it('accepts an advisory only in the package its record names', () => {
      const via = [{ source: 1, url: `https://github.com/advisories/${ID}`, range: '<4.6.6' }];
      expect(unaccepted(report({ 'zod-fork': { via } }), accepted)).to.deep.equal([`${ID} (zod-fork)`]);
      const moved = decide(ran({ auditReportVersion: 2, metadata: META, vulnerabilities: { 'zod-fork': { via } } }), accepted);
      expect(moved.lines[0]).to.equal(`FAIL advisory not accepted: ${ID} (zod-fork)`);
      expect(moved.lines[1]).to.match(/^FAIL accepted advisory GHSA-mrhx-c7xc-m3w5 \(zod\) is not in the audit/);
    });

    it('says "No advisories." for a clean audit with nothing accepted', () => {
      expect(decide(ran({ auditReportVersion: 2, metadata: META, vulnerabilities: {} }), [])).to.deep.equal({ code: EXIT_CODES.SUCCESS, lines: ['No advisories.'] });
    });

    it('fails on an advisory with no GHSA ID rather than skipping it, and skips null via entries', () => {
      expect(unaccepted(report({ x: { via: [{ source: 99, title: 'something' }] } }), accepted)).to.deep.equal(['99 (x)']);
      expect(unaccepted(report({ y: { via: [{ title: 'only a title' }] } }), accepted)).to.deep.equal(['only a title (y)']);
      expect(unaccepted(report({ z: { via: [null, 'zod'] } }), accepted)).to.deep.equal([]);
    });

    it('fails an empty audit, or one that lost an accepted advisory, instead of passing it', () => {
      const empty = decide(ran({ auditReportVersion: 2, metadata: META, vulnerabilities: {} }), accepted);
      expect(empty.code).to.equal(EXIT_CODES.VALIDATION_ERROR);
      // Only the stale record: no hint to record an advisory that is already recorded.
      expect(empty.lines).to.have.length(1);
      expect(empty.lines[0]).to.match(new RegExp(`^FAIL accepted advisory ${ID} \\(zod\\) is not in the audit`));
    });

    it('is fatal when npm gives no usable report', () => {
      const fatal = run => {
        const v = decide(run, accepted);
        expect(v.code, v.lines[0]).to.equal(EXIT_CODES.FATAL_ERROR);
        return v.lines[0];
      };
      expect(fatal({ error: new Error('spawn npm ENOENT') })).to.equal('npm audit did not run to completion: spawn npm ENOENT');
      expect(fatal(ran({ auditReportVersion: 2, vulnerabilities: {}, metadata: { dependencies: { total: 0 } } }))).to.equal('npm audit counted no dependencies, so nothing was audited');
      expect(fatal(ran({ auditReportVersion: 2, vulnerabilities: {} }))).to.equal('npm audit counted no dependencies, so nothing was audited');
      expect(fatal({ status: 1, stdout: '', stderr: 'boom' })).to.equal('npm audit gave no JSON report (exit 1): boom');
      expect(fatal(ran('null'))).to.equal('npm audit gave a report that is not an object');
      // Current npm: an error object whose summary can be empty, with the reason in `message`.
      expect(fatal(ran({ message: 'request to registry failed', error: { summary: '', detail: '' } }))).to.equal('npm audit failed: request to registry failed');
      expect(fatal(ran({ error: { summary: 'ENOAUDIT' } }))).to.equal('npm audit failed: ENOAUDIT');
      // npm 9 and 10.0: { message, statusCode } with no error key.
      expect(fatal(ran({ message: 'getaddrinfo ENOTFOUND', statusCode: 500 }))).to.equal('npm audit gave no audit report: getaddrinfo ENOTFOUND');
      expect(fatal(ran({ auditReportVersion: 1, advisories: {} }))).to.equal('npm audit gave no audit report');
      expect(fatal(ran({ auditReportVersion: 2, vulnerabilities: [] }))).to.equal('npm audit gave no audit report');
      expect(fatal(ran({ auditReportVersion: 2, vulnerabilities: null }))).to.equal('npm audit gave no audit report');
      expect(fatal(ran({ error: { code: 'E500' } }))).to.equal('npm audit failed: {"code":"E500"}');
      expect(fatal({ status: 1, stdout: '', stderr: 'x'.repeat(400) })).to.equal(`npm audit gave no JSON report (exit 1): ${'x'.repeat(300)}`);
    });
  });
});
