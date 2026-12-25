const fs = require('fs');
const os = require('os');
const path = require('path');
const { expect } = require('chai');
const { loadMarketplaceEntries, buildNetworkMaps } = require('../../scripts/build-marketplace');

describe('build-marketplace', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  const add = (slug, text) => {
    fs.mkdirSync(path.join(dir, slug));
    fs.writeFileSync(path.join(dir, slug, 'info.json'), text);
  };
  const build = networks => buildNetworkMaps([{ slug: 'app', marketplace: { id: 'app', networks } }]);

  it('loads only projects with a marketplace block and lists each on its networks', () => {
    add('b', JSON.stringify({ marketplace: { id: 'b', networks: [206, 207] } }));
    add('a', JSON.stringify({ marketplace: { id: 'a', networks: [207] } }));
    add('c', '{}');
    const maps = buildNetworkMaps(loadMarketplaceEntries(dir));
    expect(maps.get(207).map(e => e.id)).to.deep.equal(['a', 'b']);
    expect(maps.get(206).map(e => e.id)).to.deep.equal(['b']);
  });

  it('fails on an unreadable info.json and names the project', () => {
    add('broken', '{bad');
    expect(() => loadMarketplaceEntries(dir)).to.throw('broken: Invalid JSON');
  });

  it('fails when networks is missing, empty, not an array or unknown', () => {
    for (const networks of [undefined, [], 207]) expect(() => build(networks)).to.throw('app: marketplace.networks must be');
    expect(() => build([999])).to.throw('app: marketplace.networks lists unknown chainId 999');
  });
});
