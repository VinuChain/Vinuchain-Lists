'use strict';

/**
 * The bash the tests start. On Windows a plain `bash` can be the WSL launcher in System32 or
 * WindowsApps instead of Git Bash, so only a bash inside a Git for Windows folder is used there,
 * wherever PATH lists it. Elsewhere it is `bash`, as before. (#225)
 */

const fs = require('fs');
const { win32 } = require('path');

const LAUNCHER = /\\(windows\\system32|windowsapps)\\/i;

function fileOnDisk(file) {
  try {
    return fs.statSync(file).isFile() ? fs.realpathSync.native(file) : undefined;
  } catch {
    return undefined;
  }
}

function resolveBash({ platform = process.platform, searchPath = process.env.PATH || '', realFile = fileOnDisk } = {}) {
  if (platform !== 'win32') return 'bash';
  for (const entry of searchPath.split(';')) {
    const dir = entry.replace(/"/g, '');
    if (!win32.isAbsolute(dir)) continue;
    // PATH lists cmd or bin, one level down, or usr\bin or mingw64\bin, two levels down.
    for (const up of ['..', '..\\..']) {
      const root = win32.resolve(dir, up);
      const [bash, ...proof] = ['bin\\bash.exe', 'cmd\\git.exe', 'usr\\bin\\msys-2.0.dll']
        .map(file => realFile(win32.join(root, file)));
      if ([bash, ...proof].every(file => file && !LAUNCHER.test(file))) return bash;
    }
  }
  throw new Error('These tests need Git for Windows: add its cmd folder (the one with git.exe) to PATH. ' +
    'The bash.exe in System32 or WindowsApps is not used.');
}

module.exports = { resolveBash };
