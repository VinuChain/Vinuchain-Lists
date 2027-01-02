/**
 * The duplicate checks compare look-alike symbols and names as equal (issue #199): l, I and 1, O and 0,
 * in any case and spacing.
 */
'use strict';

const { expect } = require('chai');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { getAddress } = require('ethers');

const { loadRegistry, ROOT } = require('../../scripts/package/load-registry');
const { buildPackage } = require('../../scripts/package/build-package');
const pv = require('../../scripts/validators/package-validator');

const VINU = '0x00c1E515EA9579856304198EFb15f525A0bb50f6';
// Addresses on either side of VINU in directory order.
const EARLIER = '0x0000000000000000000000000000000000000001';
const COPY = getAddress('0xffffffffffffffffffffffffffffffffffffffff');

describe('look-alike duplicates (issue #199)', function () {
  this.timeout(60_000);
  const model = loadRegistry(ROOT);

  describe('tokens/', () => {
    // Runs validateTokens on a folder holding VINU and a copy of it with the given changes. A new
    // process each time, because validate.js keeps what it has seen.
    const validate = (change, allowlist, address = COPY) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vinu-look-alike-'));
      const dir = path.join(root, 'tokens');
      try {
        const source = path.join(ROOT, 'tokens', VINU);
        fs.cpSync(source, path.join(dir, VINU), { recursive: true });
        fs.mkdirSync(path.join(dir, address));
        for (const file of fs.readdirSync(source)) fs.copyFileSync(path.join(source, file), path.join(dir, address, file.replace(VINU, address)));
        const token = JSON.parse(fs.readFileSync(path.join(source, `${VINU}.json`), 'utf8'));
        const copy = { ...token, address, ...change };
        fs.writeFileSync(path.join(dir, address, `${address}.json`), JSON.stringify(copy));
        if (allowlist) fs.writeFileSync(path.join(dir, 'symbol-collisions.allowlist.json'), JSON.stringify(allowlist));
        const script = `const n = require(${JSON.stringify(path.join(ROOT, 'scripts/validate.js'))}).validateTokens(${JSON.stringify(dir)}); console.log('COUNT ' + n);`;
        const run = spawnSync(process.execPath, ['-e', script], { cwd: ROOT, encoding: 'utf8' });
        const output = run.stdout + run.stderr;
        expect(output).to.match(/COUNT \d/);
        const tokens = address === EARLIER ? [copy, ...model.tokens] : [...model.tokens, copy];
        const errors = pv.checkDuplicates({ ...model, tokens }, root);
        return { count: Number(/COUNT (\d+)/.exec(output)[1]), output, errors };
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    };

    it('accepts a token whose symbol and name are different', () => {
      const { count, output } = validate({ symbol: 'OTHER', name: 'Other' });
      expect(count, output).to.equal(2);
    });

    for (const [what, name] of [['a small L for the I', 'Vita lnu'], ['a 1 for the I', 'Vita 1nu'], ['no space', 'VitaInu'], ['another case', 'VITA INU']]) {
      it(`rejects a listed name with ${what}`, () => {
        const { count, output } = validate({ symbol: 'OTHER', name });
        expect(count, output).to.equal(1);
        expect(output).to.include(`Duplicate token name "${name}" on chain 207`).and.include('"Vita Inu"');
      });
    }

    it('rejects a listed symbol with a 1 for the I', () => {
      const { count, output } = validate({ symbol: 'V1NU', name: 'Other' });
      expect(count, output).to.equal(1);
      expect(output).to.include('Duplicate token symbol "V1NU" on chain 207').and.include('"VINU"');
    });

    it('compares O and 0 as equal', () => {
      const { lookAlikeKey } = require('../../scripts/utils/look-alike');
      expect(lookAlikeKey('0BSR')).to.equal(lookAlikeKey('OBSR'));
      expect(lookAlikeKey('VIN')).to.not.equal(lookAlikeKey('VIR'));
    });

    for (const [field, change, original, variant] of [
      ['symbols', { symbol: 'V1NU', name: 'Other' }, '207:VINU', '207:V1NU'],
      ['names', { symbol: 'OTHER', name: 'Vita lnu' }, '207:vita inu', '207:vita lnu'],
    ]) {
      for (const [order, address, first, second] of [
        ['before', EARLIER, variant, original], ['after', COPY, original, variant],
      ]) {
        it(`requires both ${field} only on the same chain, copy ${order} VINU`, () => {
          const separate = validate({ ...change, chainId: 206 }, undefined, address);
          expect(separate.count, separate.output).to.equal(2);
          expect(separate.errors).to.deep.equal([]);

          const approved = validate(change, { [field]: [original, variant] }, address);
          expect(approved.count, approved.output).to.equal(2);
          expect(approved.errors).to.deep.equal([]);

          const partial = validate(change, { [field]: [second] }, address);
          expect(partial.count, partial.output).to.equal(1);
          expect(partial.errors).to.have.length(1);
          for (const message of [partial.output, partial.errors[0]]) {
            expect(message).to.include(`"${first}"`).and.not.include(`"${second}"`);
          }
        });
      }
    }

    it('the package rejects a copied local symbol or name without an allowlist', () => {
      for (const change of [{ symbol: 'V1NU', name: 'Other' }, { symbol: 'OTHER', name: 'VitaInu' }]) {
        const tokens = [...model.tokens, { ...change, chainId: 207, address: COPY }];
        expect(pv.checkDuplicates({ ...model, tokens })).to.have.length(1);
      }
    });

    it('stops the package build when only one spelling in a pair is approved', () => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vinu-look-alike-build-'));
      try {
        for (const dir of ['schemas', 'registry', 'labels', 'contracts', 'assets', 'tokens']) {
          fs.cpSync(path.join(ROOT, dir), path.join(root, dir), { recursive: true });
        }
        const { address } = model.tokens.find(t => t.chainId === 207 && t.address !== VINU);
        const file = path.join(root, 'tokens', address, `${address}.json`);
        const token = JSON.parse(fs.readFileSync(file, 'utf8'));
        fs.writeFileSync(file, JSON.stringify({ ...token, symbol: 'V1NU' }));
        const allowlist = path.join(root, 'tokens', 'symbol-collisions.allowlist.json');
        fs.writeFileSync(allowlist, JSON.stringify({ symbols: ['207:VINU'] }));
        expect(() => buildPackage({ root })).to.throw(/Duplicate token symbol .*"207:V1NU"/);

        fs.writeFileSync(allowlist, JSON.stringify({ symbols: ['207:VINU', '207:V1NU'] }));
        expect(pv.checkRegistry(loadRegistry(root), root)).to.deep.equal([]);
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    });

    it('one key allows a repeated name, but even an allowlisted symbol must be unique', () => {
      const name = validate({ symbol: 'OTHER' }, { names: ['207:vita inu'] });
      expect(name.count, name.output).to.equal(2);
      expect(name.errors).to.deep.equal([]);
      const symbol = validate({ name: 'Other' }, { symbols: ['207:VINU'] });
      expect(symbol.count, symbol.output).to.equal(1);
      expect(symbol.errors).to.have.length(1);
      for (const message of [symbol.output, symbol.errors[0]]) {
        expect(message).to.include('VINU').and.not.include('allowlist');
      }
    });
  });

  describe('registry/external-tokens.json', () => {
    const withCopy = change => {
      const m = structuredClone(model);
      const token = m.external.tokens.find(t => t.symbol === 'USDT');
      m.external.tokens.push({ ...token, address: '0x0000000000000000000000000000000000000001', ...change });
      return pv.checkDuplicates(m);
    };

    it('accepts an additional token with a different symbol and name', () => {
      expect(withCopy({ symbol: 'OTHER', name: 'Other' })).to.deep.equal([]);
    });

    it('rejects a listed name, a look-alike name and a symbol in another case', () => {
      for (const name of ['Tether USD', 'tether usd', 'TetherUSD']) {
        expect(withCopy({ symbol: 'OTHER', name }), name)
          .to.deep.equal([`external token name ${name} on 56 duplicates external token name Tether USD on 56`]);
      }
      expect(withCopy({ symbol: 'usdt', name: 'Other' })).to.deep.equal(['external token symbol usdt on 56 duplicates external token symbol USDT on 56']);
    });

    it('limits a symbol to printable ASCII without spaces', () => {
      const Ajv = require('ajv');
      const read = file => JSON.parse(fs.readFileSync(path.join(ROOT, file), 'utf8'));
      const check = new Ajv({ allErrors: true, strict: false }).compile(read('schemas/external-tokens.schema.json'));
      const list = read('registry/external-tokens.json');
      expect(check(list), JSON.stringify(check.errors)).to.equal(true);
      for (const symbol of ['US\u0414T', 'US DT', ' USDT', 'USDT\n', 'USDT\u200b']) {
        expect(check({ ...list, tokens: [{ ...list.tokens[0], symbol }] }), JSON.stringify(symbol)).to.equal(false);
        expect(check.errors.map(e => `${e.instancePath} ${e.keyword}`)).to.deep.equal(['/tokens/0/symbol pattern']);
      }
      expect(check({ ...list, tokens: [{ ...list.tokens[0], symbol: 'USDC.e' }] })).to.equal(true);
    });
  });
});
