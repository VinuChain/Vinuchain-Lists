/**
 * The release archive, vinuchain-lists-registry-<tag>.tar.gz: built by
 * scripts/release/bundle-registry.sh from the list in scripts/release/archive-files.js. These
 * tests build it from this checkout and read it back.
 */

const { expect } = require('chai');
const { execFileSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const { EXCLUDED, archiveFiles } = require('../../scripts/release/archive-files');
const lic = require('../helpers/licences');

const ROOT = path.join(__dirname, '..', '..');
const BUNDLE = path.join(ROOT, 'scripts', 'release', 'bundle-registry.sh');
const workflow = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'release.yml'), 'utf8');
const EPOCH = 1700000000;

// The entries of a .tar.gz, read from the tar headers themselves rather than from a tar
// listing, whose format varies by tar and time zone. GNU long-name records are folded in.
function tarEntries(file) {
  const buf = zlib.gunzipSync(fs.readFileSync(file));
  const str = (o, n) => buf.toString('latin1', o, o + n).replace(/\0.*$/s, '');
  const num = (o, n) => parseInt(str(o, n).trim() || '0', 8);
  const entries = [];
  let longName = null;
  for (let off = 0; off + 512 <= buf.length && buf[off] !== 0; ) {
    const size = num(off + 124, 12);
    const type = str(off + 156, 1) || '0';
    const body = off + 512;
    if (type === 'L') {
      longName = buf.toString('latin1', body, body + size).replace(/\0.*$/s, '');
    } else {
      const prefix = str(off + 345, 155);
      const name = longName || (prefix ? `${prefix}/${str(off, 100)}` : str(off, 100));
      entries.push({ name, type, mode: num(off + 100, 8) & 0o7777, uid: num(off + 108, 8), gid: num(off + 116, 8), mtime: num(off + 136, 12) });
      longName = null;
    }
    off = body + Math.ceil(size / 512) * 512;
  }
  return entries;
}

// A throwaway git repository holding the given files, for checks that must not touch this one.
function fixtureRepo(dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  execFileSync('git', ['init', '-q'], { cwd: dir, stdio: 'pipe' });
  for (const [name, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
    fs.writeFileSync(path.join(dir, name), text);
  }
  return dir;
}

describe('release archive', function () {
  this.timeout(120000);
  let tmp;
  let archive;
  let listed;

  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vinu-archive-'));
    archive = path.join(tmp, 'a.tar.gz');
    const env = { ...process.env, SOURCE_DATE_EPOCH: String(EPOCH) };
    execFileSync('bash', [BUNDLE, archive], { cwd: ROOT, env, stdio: 'pipe' });
    // Relative paths and cwd: tar on Windows reads C:\\... as a remote host.
    listed = execFileSync('tar', ['-tzf', 'a.tar.gz'], { cwd: tmp, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
      .split('\n')
      .filter(Boolean);
    fs.mkdirSync(path.join(tmp, 'x'));
    execFileSync('tar', ['-xzf', path.join('..', 'a.tar.gz')], { cwd: path.join(tmp, 'x') });
  });

  after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  it('holds exactly the listed committed files, sorted', () => {
    expect(listed).to.deep.equal(archiveFiles(ROOT));
    // Every entry is a tracked file, checked against git directly rather than through the list.
    const tracked = new Set(execFileSync('git', ['ls-files', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 }).split('\0'));
    for (const file of listed) expect(tracked.has(file), `${file} is not tracked`).to.equal(true);
    // The folders the README names, each with at least one file.
    for (const root of ['tokens', 'contracts', 'schemas', 'registry', 'LICENSES']) {
      expect(listed.some(f => f.startsWith(`${root}/`)), root).to.equal(true);
    }
    expect(listed).to.include.members(['LICENSE', 'THIRD_PARTY_NOTICES.md', 'registry/chains.json', 'schemas/token.schema.json']);
    // vns/abis and the rest of the VNS build tree stay in the archive.
    expect(listed.some(f => f.startsWith('contracts/vns/abis/'))).to.equal(true);
    expect(listed).to.include('contracts/vns/source/contracts/registry/ENSRegistry.sol');
  });

  it('leaves out the excluded sources by path, keeping their ABIs', () => {
    for (const e of EXCLUDED) {
      expect(listed.filter(f => (e.endsWith('/') ? f.startsWith(e) : f === e)), e).to.deep.equal([]);
    }
    for (const file of lic.EXCLUDED_SOURCES) {
      expect(EXCLUDED, file).to.include(file);
      expect(listed, file).to.include(file.replace(/\.sol$/, '_abi.json'));
    }
  });

  it('leaves out every copy of an excluded source by content', () => {
    for (const file of listed) {
      const text = fs.readFileSync(path.join(tmp, 'x', file), 'latin1');
      for (const [source, marker] of Object.entries(lic.CONTENT_MARKERS)) {
        expect(text.includes(marker), `${file} contains text of ${source}`).to.equal(false);
      }
    }
  });

  it('carries every licence text the notices link to', () => {
    const { notices } = lic.noticeRows(ROOT);
    const linked = [...new Set(notices.match(/LICENSES\/[A-Za-z0-9.-]+\.txt/g))];
    expect(linked).to.have.length.of.at.least(9);
    for (const file of linked) expect(listed, file).to.include(file);
    // And no licence text sits unlinked.
    expect(listed.filter(f => f.startsWith('LICENSES/')).sort()).to.deep.equal(linked.sort());
  });

  it('is reproducible: the same commit and time give the same bytes', () => {
    const again = path.join(tmp, 'b.tar.gz');
    const env = { ...process.env, SOURCE_DATE_EPOCH: String(EPOCH) };
    execFileSync('bash', [BUNDLE, again], { cwd: ROOT, env, stdio: 'pipe' });
    expect(fs.readFileSync(again).equals(fs.readFileSync(archive))).to.equal(true);
    // Neither build can rely on the checkout: every entry carries the pinned time, mode and owner.
    const entries = tarEntries(archive);
    expect(entries.map(e => e.name)).to.deep.equal(listed);
    for (const e of entries) {
      expect({ type: e.type, mode: e.mode.toString(8), uid: e.uid, gid: e.gid, mtime: e.mtime }, e.name)
        .to.deep.equal({ type: '0', mode: '644', uid: 0, gid: 0, mtime: EPOCH });
    }
  });

  it('pins the mode of a file that is executable in the checkout', () => {
    // A shebang line makes Git Bash report a file as executable; chmod does it elsewhere.
    const repo = fixtureRepo(path.join(tmp, 'mode'), {
      'tokens/run.json': '#!/bin/sh\n{}\n',
      'scripts/release/archive-files.js': "process.stdout.write('tokens/run.json\\0');\n",
    });
    fs.chmodSync(path.join(repo, 'tokens', 'run.json'), 0o775);
    const out = path.join(tmp, 'mode.tar.gz');
    execFileSync('bash', [BUNDLE, out], { cwd: repo, env: { ...process.env, SOURCE_DATE_EPOCH: String(EPOCH) }, stdio: 'pipe' });
    expect(tarEntries(out).map(e => [e.name, e.mode.toString(8)])).to.deep.equal([['tokens/run.json', '644']]);
  });

  it('lists only tracked files, never an untracked one in the same folders', () => {
    const repo = fixtureRepo(path.join(tmp, 'untracked'), { 'tokens/a.json': '{}\n', 'LICENSE': 'x\n' });
    execFileSync('git', ['add', '.'], { cwd: repo, stdio: 'pipe' });
    fs.writeFileSync(path.join(repo, 'tokens', 'b.json'), '{}\n');
    fs.writeFileSync(path.join(repo, 'LICENSES.txt'), 'x\n');
    expect(archiveFiles(repo)).to.deep.equal(['LICENSE', 'tokens/a.json']);
  });

  it('fails when the list step fails or tar cannot read a listed file', () => {
    const env = { ...process.env, SOURCE_DATE_EPOCH: String(EPOCH) };
    const run = (repo, out) => {
      try {
        execFileSync('bash', [BUNDLE, out], { cwd: repo, env, stdio: 'pipe' });
        return 0;
      } catch (e) {
        return e.status;
      }
    };
    // No archive-files.js: node fails before tar runs.
    const noList = fixtureRepo(path.join(tmp, 'nolist'), { 'tokens/a.json': '{}\n' });
    expect(run(noList, path.join(tmp, 'nolist.tar.gz')), 'missing list script').to.not.equal(0);
    // The list names a file that is not there: tar fails inside the pipe to gzip.
    const missing = fixtureRepo(path.join(tmp, 'missing'), {
      'scripts/release/archive-files.js': "process.stdout.write('tokens/gone.json\\0');\n",
    });
    expect(run(missing, path.join(tmp, 'missing.tar.gz')), 'tar failure in the pipe').to.not.equal(0);
  });

  it('is the only way release.yml builds the archive, and a change to it cuts a release', () => {
    expect(workflow.match(/bash scripts\/release\/bundle-registry\.sh "dist\/vinuchain-lists-registry-\$\{(TAG|CANDIDATE)\}\.tar\.gz"/g)).to.have.length(2);
    expect(workflow).to.not.match(/tar --sort|-cf - tokens/);
    const gate = workflow.match(/if grep -qE '([^']+)' <<< "\$\{CHANGED\}"/)[1];
    const re = new RegExp(gate, 'm');
    for (const changed of ['LICENSE', 'THIRD_PARTY_NOTICES.md', 'LICENSES/GPL-2.0.txt', 'scripts/release/archive-files.js', 'contracts/vns/x.sol']) {
      expect(re.test(changed), changed).to.equal(true);
    }
    expect(re.test('README.md')).to.equal(false);
  });

  it("matches the README's release triggers and recovery diff to the workflow's change check", () => {
    const gate = workflow.match(/if grep -qE '([^']+)' <<< "\$\{CHANGED\}"/)[1];
    // The gate's paths: '^(a|b)/' folders, '^(c|d)$' files, '^e\.js$' files and '^f/.*\.(x|y)$' file types.
    const paths = [];
    for (const alt of gate.split(/\|(?![^(]*\))/)) {
      const types = alt.match(/^\^([a-z]+\/)\.\*\\\.\(([^)]+)\)\$$/);
      if (types) {
        for (const t of types[2].split('|')) paths.push(...(t === 'jpe?g' ? ['jpg', 'jpeg'] : [t]).map(e => `${types[1]}*.${e}`));
        continue;
      }
      const m = alt.match(/^\^\(([^)]+)\)(\/|\$)$/) || alt.match(/^\^([^()]+)()\$$/);
      expect(m, `gate part ${alt}`).to.not.equal(null);
      for (const p of m[1].split('|')) paths.push(p.replace(/\\\./g, '.') + (m[2] === '/' ? '/' : ''));
    }
    const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8').replace(/\r\n/g, '\n');
    const diff = readme.match(/git diff --quiet --no-renames <registry commit> origin\/main -- ([^`]+)`/)[1];
    const diffPaths = diff.split(/\s+/).filter(Boolean).map(p => p.replace(/^'(.*)'$/, '$1').replace(/^:\//, ''));
    expect(diffPaths.sort()).to.deep.equal(paths.map(p => p.replace(/\/$/, '')).sort());
    const triggers = readme.match(/Releases are cut \*\*automatically\*\*[^]*?publishes a new patch/)[0];
    for (const p of paths) expect(triggers, p).to.include(p.includes('*') ? `the images in \`${p.split('*')[0]}\`` : `\`${p}\``);
  });
});
