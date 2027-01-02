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
    // A new process each time because validate.js remembers addresses and the logger counts issues.
    const runTokens = (dir, entries = []) => {
      const script = `
        const { validateTokens } = require('./scripts/validate');
        const [dir, ...entries] = process.argv.slice(1);
        if (entries.length) {
          const fs = require('fs');
          const read = fs.readdirSync;
          fs.readdirSync = (p, ...args) => p === dir ? entries : read(p, ...args);
        }
        const count = validateTokens(dir);
        const counters = require('./scripts/utils/logger').getCounters();
        console.log(JSON.stringify({ count, counters }));
      `;
      const run = spawnSync(process.execPath, ['-e', script, dir, ...entries], {
        cwd: ROOT, encoding: 'utf8', env: { ...process.env, LOG_FORMAT: 'human' },
      });
      expect(run.status, run.stderr).to.equal(0);
      return { ...JSON.parse(run.stdout.trimEnd().split('\n').at(-1)), output: run.stdout + run.stderr };
    };

    // Validate VINU and a copy with the given changes.
    const validate = (change, allowlist, address = COPY, entries) => {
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
        // Only this pair uses the temporary permissions. The real blacklist refers to other tokens.
        const tokens = address === EARLIER ? [copy, token] : [token, copy];
        const errors = pv.checkDuplicates({ ...model, tokens, blacklistedTokens: [] }, root);
        return { ...runTokens(dir, entries), errors };
      } finally {
        fs.rmSync(root, { recursive: true, force: true });
      }
    };

    it('accepts a token whose symbol and name are different', () => {
      const { count, output } = validate({ symbol: 'OTHER', name: 'Other' });
      expect(count, output).to.equal(2);
    });

    it('reports the same duplicate in either directory order', () => {
      const change = { symbol: 'V1NU', name: 'Other' };
      const forward = validate(change, undefined, COPY, [VINU, COPY]);
      const reverse = validate(change, undefined, COPY, [COPY, VINU]);
      expect(forward.count).to.equal(1);
      expect(forward.counters.errors).to.equal(1);
      expect(reverse.output).to.equal(forward.output);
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
      for (const [order, address] of [['before', EARLIER], ['after', COPY]]) {
        it(`requires both ${field} only on the same chain, copy ${order} VINU`, () => {
          const separate = validate({ ...change, chainId: 206 }, undefined, address);
          expect(separate.count, separate.output).to.equal(2);
          expect(separate.errors).to.deep.equal([]);

          const approved = validate(change, { [field]: [original, variant] }, address);
          expect(approved.count, approved.output).to.equal(2);
          expect(approved.errors).to.deep.equal([]);

          for (const [allowed, missing] of [[original, variant], [variant, original]]) {
            const partial = validate(change, { [field]: [allowed] }, address);
            expect(partial.count, partial.output).to.equal(1);
            expect(partial.errors).to.have.length(1);
            for (const message of [partial.output, partial.errors[0]]) {
              expect(message).to.include(`"${missing}"`).and.not.include(`"${allowed}"`);
            }
          }
        });
      }
    }

    it('the package rejects a copied local symbol or name without an allowlist', () => {
      for (const change of [{ symbol: 'V1NU', name: 'Other' }, { symbol: 'OTHER', name: 'VitaInu' }]) {
        expect(validate(change).errors).to.have.length(1);
      }
    });

    describe('package build', () => {
      let root;
      function editToken(address, fields) {
        const file = path.join(root, 'tokens', address, address + '.json');
        const token = JSON.parse(fs.readFileSync(file, 'utf8'));
        fs.writeFileSync(file, JSON.stringify({ ...token, ...fields }));
      }

      beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'vinu-look-alike-build-'));
        for (const dir of ['schemas', 'registry', 'labels', 'contracts', 'assets', 'tokens']) {
          fs.cpSync(path.join(ROOT, dir), path.join(root, dir), { recursive: true });
        }
      });
      afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

      it('sends malformed allowlist warnings to package stderr and counts them only in directory validation', () => {
        const dir = path.join(root, 'tokens');
        // Keep the addresses used by pools and the blacklist, and make every name and symbol distinct.
        for (const [i, token] of model.tokens.entries()) {
          editToken(token.address, { symbol: 'TEST' + i, name: 'Test Token ' + i });
        }
        const clean = runTokens(dir);
        fs.writeFileSync(path.join(dir, 'symbol-collisions.allowlist.json'), '{"symbols":"207:VINU"}');
        const warning = 'Could not read symbol-collisions allowlist';
        const malformed = runTokens(dir);
        expect(malformed.output).to.include(warning);
        expect(malformed.count).to.equal(clean.count);
        expect(malformed.counters).to.deep.equal({ errors: 0, warnings: clean.counters.warnings + 1 });

        const script = `
          const { getCounters } = require('./scripts/utils/logger');
          require('./scripts/package/build-package').buildPackage({ root: process.argv[1] });
          require('node:assert/strict').deepEqual(getCounters(), { errors: 0, warnings: 0 });
        `;
        const run = spawnSync(process.execPath, ['-e', script, root], { cwd: ROOT, encoding: 'utf8' });
        expect(run.stdout).to.equal('');
        expect(run.stderr).to.include(warning);
        expect(run.status, run.stderr).to.equal(0);
      });

      it('stops the package build when only one spelling in a pair is approved', () => {
        // The build must retain permissions for an unrelated pair on the same chain.
        const approvalsFile = path.join(root, 'tokens', 'symbol-collisions.allowlist.json');
        const approvals = fs.existsSync(approvalsFile) ? JSON.parse(fs.readFileSync(approvalsFile, 'utf8')) : {};
        const others = model.tokens.filter(t => t.chainId === 207 && t.address !== VINU);
        const copy = others.find(t => t.symbol === 'V1NU') || others[0];
        const pair = others.filter(t => t !== copy).slice(-2);
        expect(pair).to.have.length(2);
        for (const other of pair) editToken(other.address, { name: 'Approved Pair' });
        approvals.names = [...(approvals.names || []), '207:approved pair'];
        fs.writeFileSync(approvalsFile, JSON.stringify(approvals));
        expect(pv.checkRegistry(loadRegistry(root), root)).to.deep.equal([]);

        editToken(copy.address, { symbol: 'V1NU' });
        const unrelated = (approvals.symbols || []).filter(key => key !== '207:VINU' && key !== '207:V1NU');
        approvals.symbols = [...unrelated, '207:VINU'];
        fs.writeFileSync(approvalsFile, JSON.stringify(approvals));
        expect(() => buildPackage({ root })).to.throw(/Duplicate token symbol .*"207:V1NU"/);

        approvals.symbols.push('207:V1NU');
        fs.writeFileSync(approvalsFile, JSON.stringify(approvals));
        expect(pv.checkRegistry(loadRegistry(root), root)).to.deep.equal([]);
      });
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
