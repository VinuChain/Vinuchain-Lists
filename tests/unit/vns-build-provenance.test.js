const { expect } = require('chai');
const { createHash } = require('crypto');
const fs = require('fs');
const path = require('path');

// The recorded file hashes are those of the committed files, whose lines end in \n.
const text = (file) => fs.readFileSync(path.join(__dirname, '../../contracts/vns', file), 'utf8').replaceAll('\r\n', '\n');
const read = (file) => JSON.parse(text(file));
const sha256 = (value) => createHash('sha256').update(value).digest('hex');

describe('VNS build records', () => {
  it('build-provenance.json pins the committed artifacts, build-info and Hardhat config', () => {
    const { buildInfo, deployedArtifactHashes } = read('build-provenance.json');
    const pins = Object.values(deployedArtifactHashes);
    expect(pins).to.have.length(17);
    for (const { artifact, bytecodeHash, deployedBytecodeHash } of pins) {
      const { bytecode, deployedBytecode, buildInfoId } = read(artifact);
      expect([bytecodeHash, deployedBytecodeHash], artifact).to.deep.equal([bytecode, deployedBytecode].map((code) => `0x${sha256(code)}`));
      expect(buildInfo.files, artifact).to.include.keys(`source/artifacts/build-info/${buildInfoId}.json`);
    }
    for (const [file, hash] of Object.entries(buildInfo.files)) expect(sha256(text(file)), file).to.equal(hash);
    expect(sha256(text(buildInfo.hardhatConfig.path))).to.equal(buildInfo.hardhatConfig.sha256);
  });

  it('artifacts-manifest.json has the hashes of the committed artifacts, and the ABI copies match them', () => {
    const { artifactCount, entries } = read('artifacts-manifest.json');
    expect(entries).to.have.length(artifactCount);
    for (const entry of entries) {
      const artifact = read(entry.artifact);
      expect(read(entry.abi), entry.abi).to.deep.equal(artifact.abi);
      expect(entry, entry.artifact).to.include({
        artifactSha256: sha256(text(entry.artifact)),
        abiSha256: sha256(text(entry.abi)),
        bytecodeSha256: sha256(artifact.bytecode),
        deployedBytecodeSha256: sha256(artifact.deployedBytecode),
      });
    }
  }).timeout(20000);
});
