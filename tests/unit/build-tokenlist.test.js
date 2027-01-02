const fs = require('fs');
const path = require('path');
const { expect } = require('chai');
const { buildTokenList, parseSemver } = require('../../scripts/build-tokenlist');

describe('build-tokenlist', () => {
  describe('parseSemver', () => {
    it('parses x.y.z', () => {
      expect(parseSemver('1.2.3')).to.deep.equal({ major: 1, minor: 2, patch: 3 });
    });
    it('refuses anything else', () => {
      expect(() => parseSemver('not-a-version')).to.throw('not a version: not-a-version');
    });
  });

  describe('buildTokenList', () => {
    const raw = 'https://raw.githubusercontent.com/VinuChain/Vinuchain-Lists/';
    const ref = 'v9.9.9';
    const list = buildTokenList(ref);

    it('produces a Uniswap-tokenlist shape', () => {
      expect(list).to.have.property('name');
      expect(list).to.have.property('timestamp');
      expect(list).to.have.property('version');
      expect(list.version).to.deep.equal({ major: 9, minor: 9, patch: 9 });
      expect(list.tokens).to.be.an('array').with.length.greaterThan(0);
    });

    it('every token carries chainId/address/symbol/name/decimals', () => {
      for (const t of list.tokens) {
        expect(t).to.include.all.keys('chainId', 'address', 'symbol', 'name', 'decimals');
        expect([206, 207]).to.include(t.chainId);
      }
    });

    it('is sorted by (chainId, address)', () => {
      const sorted = [...list.tokens].sort(
        (a, b) => a.chainId - b.chainId || a.address.localeCompare(b.address)
      );
      expect(list.tokens).to.deep.equal(sorted);
    });

    it('pins the list logoURI to the provided ref, as the VinuChain mark (a PNG in this repo)', () => {
      expect(list.logoURI).to.equal(`${raw}${ref}/assets/vc.png`);
      const file = path.join(__dirname, '..', '..', 'assets', 'vc.png');
      expect(fs.readFileSync(file).subarray(1, 4).toString('latin1')).to.equal('PNG');
    });

    it('pins repository logos covered by the release trigger and preserves external URLs', () => {
      const workflow = fs.readFileSync(path.join(__dirname, '..', '..', '.github', 'workflows', 'release.yml'), 'utf8');
      const gate = new RegExp(workflow.match(/grep -qE '([^']+)' <<< "\$\{CHANGED\}"/)[1]);
      const pinned = [list.logoURI];
      for (const { address, logoURI } of list.tokens) {
        const source = require(`../../tokens/${address}/${address}.json`).logoURI;
        if (source && !source.toLowerCase().startsWith(raw.toLowerCase())) {
          expect(logoURI, address).to.equal(source);
        } else {
          pinned.push(logoURI);
        }
      }
      const prefix = `${raw}${ref}/`;
      for (const uri of pinned) {
        expect(uri).to.be.a('string');
        expect(uri.slice(0, prefix.length), uri).to.equal(prefix);
        expect(uri.slice(prefix.length), uri).to.match(gate);
      }
      expect('labels/labels.json').to.not.match(gate); // not part of any release asset
    });

    it('is deterministic for the same ref (ignoring timestamp)', () => {
      const a = buildTokenList('v1.0.0');
      const b = buildTokenList('v1.0.0');
      delete a.timestamp;
      delete b.timestamp;
      expect(a).to.deep.equal(b);
    });
  });
});
