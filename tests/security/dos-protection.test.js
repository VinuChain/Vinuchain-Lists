const { expect } = require('chai');
const { MAX_TOKENS, MAX_PROJECTS, MAX_CONTRACTS_PER_PROJECT } = require('../../scripts/utils/constants');

describe('Registry validation limits', () => {
  const limits = { MAX_TOKENS, MAX_PROJECTS, MAX_CONTRACTS_PER_PROJECT };
  for (const [name, limit] of Object.entries(limits)) {
    it(name + ' is a positive number', () => {
      expect(limit).to.be.a('number').and.greaterThan(0);
    });
  }
});
