/**
 * Token names in both schemas: printable ASCII with single spaces, so a name cannot copy a listed one
 * with a look-alike letter from another alphabet or an extra space and pass the duplicate-name check
 * (issue #197).
 */

const { expect } = require('chai');
const fs = require('fs');
const path = require('path');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');

const read = file => JSON.parse(fs.readFileSync(path.join(__dirname, '../..', file), 'utf8'));
const ajv = new Ajv({ allErrors: true, strict: false });
addFormats(ajv);

const tokenFiles = fs.readdirSync(path.join(__dirname, '../../tokens'), { withFileTypes: true })
  .filter(d => d.isDirectory()).map(d => read(`tokens/${d.name}/${d.name}.json`));
const external = read('registry/external-tokens.json');
const validateToken = ajv.compile(read('schemas/token.schema.json'));
const validateExternal = ajv.compile(read('schemas/external-tokens.schema.json'));

const SCHEMAS = {
  'token.schema.json': name => validateToken({ ...tokenFiles[0], name }) || validateToken.errors,
  'external-tokens.schema.json': name => validateExternal({ ...external, tokens: [{ ...external.tokens[0], name }] }) || validateExternal.errors,
};

describe('token names in the schemas (issue #197)', () => {
  it('accept every listed name', () => {
    expect(tokenFiles).to.have.length.of.at.least(9);
    expect(external.tokens).to.have.length.of.at.least(4);
    for (const token of tokenFiles) expect(SCHEMAS['token.schema.json'](token.name), token.name).to.equal(true);
    for (const token of external.tokens) expect(SCHEMAS['external-tokens.schema.json'](token.name), token.name).to.equal(true);
  });

  for (const [file, check] of Object.entries(SCHEMAS)) {
    for (const [what, name] of [
      ['a look-alike letter', 'Vit\u0430 Inu'],
      ['a double space', 'Vita  Inu'],
      ['a leading space', ' Vita Inu'],
      ['a trailing space', 'Vita Inu '],
      ['a no-break space', 'Vita\u00a0Inu'],
      ['a zero-width space', 'Vita\u200b Inu'],
      ['a tab', 'Vita\tInu'],
      ['a trailing line break', 'Vita Inu\n'],
    ]) {
      it(`${file} rejects ${what}`, () => {
        const errors = check(name);
        expect(errors).to.be.an('array').with.lengthOf(1);
        expect(errors[0]).to.include({ keyword: 'pattern' });
        expect(errors[0].instancePath).to.match(/\/name$/);
      });
    }
  }
});
