const { expect } = require('chai');
const fs = require('fs');
const path = require('path');

const { win32 } = path;
const { resolveBash } = require('../helpers/bash');

const system = 'C:\\Windows\\System32';
const git = 'D:\\Tools\\Portable Git';

// Model PATH lookup without ever starting a Windows launcher, even on regression.
function windows(dirs, files) {
  const realFile = (file) => files.find((entry) => entry.toLowerCase() === file.toLowerCase());
  const calls = [];
  function spawn(command) {
    const file = command === 'bash'
      ? dirs.map((dir) => realFile(win32.join(dir, 'bash.exe'))).find(Boolean)
      : command;
    calls.push(file);
  }
  const run = () => spawn(resolveBash({ platform: 'win32', searchPath: dirs.join(';'), realFile }));
  return { calls, run, spawn };
}

describe('Bash for the audit and release tests (#225)', () => {
  it('finds Git for Windows from git.exe even with the system launcher first', () => {
    const pc = windows([system, git + '\\cmd'], [
      system + '\\bash.exe', git + '\\cmd\\git.exe', git + '\\bin\\bash.exe',
      git + '\\usr\\bin\\bash.exe', git + '\\usr\\bin\\msys-2.0.dll',
    ]);
    pc.spawn('bash');
    pc.run();
    expect(pc.calls).to.deep.equal([system + '\\bash.exe', git + '\\bin\\bash.exe']);
  });

  const apps = 'C:\\Users\\x\\AppData\\Local\\Microsoft\\WindowsApps';
  const install = root => ['cmd\\git.exe', 'bin\\bash.exe', 'usr\\bin\\msys-2.0.dll'].map(f => root + '\\' + f);

  for (const dir of ['cmd', 'bin', 'usr\\bin', 'mingw64\\bin']) {
    it(`finds it from its ${dir} folder on PATH, after both WSL launchers`, () => {
      const pc = windows([system.toUpperCase(), apps, `"${git}\\${dir}"`], [
        system + '\\bash.exe', apps + '\\bash.exe', ...install(git),
      ]);
      pc.run();
      expect(pc.calls).to.deep.equal([git + '\\bin\\bash.exe']);
    });
  }

  it('rejects a Git-like folder inside System32 or WindowsApps, in any letter case', () => {
    for (const root of ['C:\\WINDOWS\\SYSTEM32\\git', apps.toLowerCase() + '\\git']) {
      const pc = windows([root + '\\cmd'], install(root));
      expect(pc.run, root).to.throw('These tests need Git for Windows');
      expect(pc.calls).to.deep.equal([]);
    }
  });

  it('fails before starting anything when PATH has no Git for Windows', () => {
    // A lone git.exe, a lone bash.exe and a relative entry are none of them an install.
    const pc = windows([system, 'C:\\shims\\cmd', 'C:\\msys\\usr\\bin', 'git\\cmd'], [
      system + '\\bash.exe', 'C:\\shims\\cmd\\git.exe', 'C:\\msys\\usr\\bin\\bash.exe', ...install('git'),
    ]);
    expect(pc.run).to.throw('These tests need Git for Windows');
    expect(pc.calls).to.deep.equal([]);
  });

  it('stays plain bash on Linux and macOS', () => {
    for (const platform of ['linux', 'darwin']) {
      expect(resolveBash({ platform, searchPath: '', realFile: () => undefined })).to.equal('bash');
    }
  });

  it('is what the audit and release tests start, including the nested shell', () => {
    for (const name of ['audit-alert.test.js', 'release-archive.test.js']) {
      const source = fs.readFileSync(path.join(__dirname, name), 'utf8');
      expect(source, name).to.not.match(/(spawn|exec)\w*\(\s*['"`]bash\b/);
      expect(source, name).to.not.include('bash "$1"');
    }
  });
});
