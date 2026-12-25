const fs = require('fs');
const os = require('os');
const path = require('path');
const { expect } = require('chai');
const { loadTokens, loadContracts } = require('../../scripts/validate-onchain');

describe('validate-onchain loaders', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onchain-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('fails on missing registry data instead of skipping it', () => {
    const missing = path.join(dir, 'missing');
    expect(() => loadTokens(missing)).to.throw('ENOENT');
    expect(() => loadContracts(missing)).to.throw('ENOENT');

    fs.writeFileSync(path.join(dir, '.DS_Store'), ''); // a stray file is not a project
    const project = path.join(dir, 'project');
    fs.mkdirSync(project);
    expect(() => loadContracts(dir)).to.throw('File not found');
    fs.writeFileSync(path.join(project, 'info.json'), '{"contracts":{}}');
    expect(() => loadContracts(dir)).to.throw('project: contracts must be an array');
    fs.writeFileSync(path.join(project, 'info.json'), '{"contracts":[{"name":"A"}]}');
    expect(loadContracts(dir)).to.deep.equal([{ projectSlug: 'project', contract: { name: 'A' } }]);
  });
});
