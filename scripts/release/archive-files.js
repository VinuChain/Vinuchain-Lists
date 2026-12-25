#!/usr/bin/env node
/**
 * The files of the release archive, vinuchain-lists-registry-<tag>.tar.gz.
 *
 * The archive holds the registry data (tokens/, contracts/, schemas/, registry/) and the licence
 * files, committed or staged: the list comes from `git ls-files`, so an untracked file in a
 * working tree never gets in. It leaves out the sources whose upstream licence is not stated clearly,
 * and the compiler output that contains one of them, as text or as bytecode (EXCLUDED, below).
 *
 * Run as a script, it prints the list NUL-separated and sorted by byte value. bundle-registry.sh
 * saves it to a file, then gives it to `git checkout-index` and to tar; release.yml builds the archive only through that
 * script, so the release and its rebuild for a replacement tag cannot drift apart.
 */

const { execFileSync } = require('child_process');
const path = require('path');

const ROOTS = ['tokens', 'contracts', 'schemas', 'registry', 'LICENSE', 'THIRD_PARTY_NOTICES.md', 'LICENSES'];

// A path, or a folder ending in '/'.
const EXCLUDED = [
  'contracts/vinuchain/SFC.sol',
  'contracts/vinuchain/NodeDriver.sol',
  'contracts/vinuchain/NodeDriverAuth.sol',
  'contracts/vinuchain/verification/',
  'contracts/vinufinance/EmergencyWithdrawal.sol',
  'contracts/vns/source/contracts/utils/UniversalSigValidator.sol',
  // Its artifacts, which hold its bytecode. The ABI copies under contracts/vns/abis/ stay.
  'contracts/vns/source/artifacts/contracts/utils/UniversalSigValidator.sol/',
  // The solc 0.8.26 build-info file embeds UniversalSigValidator.sol, with sources of other npm
  // packages.
  'contracts/vns/source/artifacts/build-info/solc-0_8_26-1202656001d821082cbbfd9e195672a31750ff6c.json',
];

const isExcluded = file => EXCLUDED.some(e => (e.endsWith('/') ? file.startsWith(e) : file === e));

function archiveFiles(root = path.join(__dirname, '..', '..')) {
  const out = execFileSync('git', ['ls-files', '-z', '--', ...ROOTS], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  return out
    .split('\0')
    .filter(f => f && !isExcluded(f))
    .sort((a, b) => Buffer.compare(Buffer.from(a), Buffer.from(b)));
}

if (require.main === module) {
  process.stdout.write(archiveFiles().map(f => `${f}\0`).join(''));
}

module.exports = { ROOTS, EXCLUDED, isExcluded, archiveFiles };
