/**
 * What the licence checks of the npm package and the release archive share: the sources that
 * leave both, text that only those sources contain, and how THIRD_PARTY_NOTICES.md is read.
 */

const fs = require('fs');
const path = require('path');

// Sources whose upstream licence is not stated clearly. Neither the npm package nor the
// release archive ships them; the repository keeps them.
const EXCLUDED_SOURCES = [
  'contracts/vinuchain/SFC.sol',
  'contracts/vinuchain/NodeDriver.sol',
  'contracts/vinuchain/NodeDriverAuth.sol',
  'contracts/vinufinance/EmergencyWithdrawal.sol',
];

// Text found only in the excluded sources (and in files that embed them), so a copy of one
// inside another file, such as a compiler input JSON, is caught too. Function declarations
// never appear in ABI JSON, which ships.
const CONTENT_MARKERS = {
  'SFC.sol, NodeDriver.sol, NodeDriverAuth.sol': 'function _calcRawValidatorEpochBaseReward(',
  'EmergencyWithdrawal.sol': 'function collectEmergency(',
  'UniversalSigValidator.sol': 'function isValidSigImpl(',
};

// Shipped sources that are VinuChain's own and under the repository's MIT licence. Every other
// shipped source needs a row in THIRD_PARTY_NOTICES.md, so a new or missed third-party file fails.
const OWN_SOURCES = [
  'contracts/vinuchain/QuotaContract.sol',
  'contracts/vinuchain/QuotaContractV2.sol',
  'contracts/vinuchain/QuotaContractV2Legacy202605.sol',
  'contracts/vinuearn/interfaces/IERC20WithDecimals.sol',
  'contracts/vinuswap/Controller.sol',
  'contracts/vinuswap/ControllerLegacy202406.sol',
  'contracts/vinuswap/TieredDiscount.sol',
  'contracts/vns/VinuUsdOracle.sol',
  'contracts/vns/VinuUsdOraclePreCeiling.sol',
];

const REPO_ONLY_HEADING = '## Files not in the npm package';

// The first-column paths of THIRD_PARTY_NOTICES.md, split into the package section and the
// section for files the package leaves out. A cell listing several files names the later ones by base name in the first's folder.
function noticeRows(root) {
  const notices = fs.readFileSync(path.join(root, 'THIRD_PARTY_NOTICES.md'), 'utf8');
  const parts = notices.split(REPO_ONLY_HEADING);
  if (parts.length !== 2) throw new Error(`THIRD_PARTY_NOTICES.md needs one "${REPO_ONLY_HEADING}" section`);
  const rowsIn = text => {
    const out = [];
    for (const m of text.matchAll(/^\| `([^|]+)` \|/gm)) {
      const cells = m[1].split(/`, `/);
      const dir = path.posix.dirname(cells[0]);
      out.push(...cells.map((c, i) => (i === 0 ? c : `${dir}/${c}`)));
    }
    return new Set(out);
  };
  return { notices, packageRows: rowsIn(parts[0]), repoRows: rowsIn(parts[1]) };
}

const spdxOf = text => (text.match(/SPDX-License-Identifier:\s*([^\s*]+)/) || [])[1];

module.exports = { EXCLUDED_SOURCES, CONTENT_MARKERS, OWN_SOURCES, REPO_ONLY_HEADING, noticeRows, spdxOf };
