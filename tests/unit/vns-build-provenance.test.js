const { expect } = require('chai');
const { createHash } = require('crypto');
const fs = require('fs');
const path = require('path');

const VNS = path.join(__dirname, '../../contracts/vns');
const read = (file) => JSON.parse(fs.readFileSync(path.join(VNS, file), 'utf8'));

describe('contracts/vns/build-provenance.json', () => {
  it('pins the artifacts that are committed', () => {
    const sha256 = (text) => `0x${createHash('sha256').update(text).digest('hex')}`;
    const pins = Object.values(read('build-provenance.json').deployedArtifactHashes);
    expect(pins).to.have.length(17);
    for (const { artifact, bytecodeHash, deployedBytecodeHash } of pins) {
      const { bytecode, deployedBytecode } = read(artifact);
      expect([bytecodeHash, deployedBytecodeHash], artifact).to.deep.equal([sha256(bytecode), sha256(deployedBytecode)]);
    }
  });
});
