const { expect } = require('chai');

describe('DoS Protection Security Tests', () => {
  describe('Rate Limiting', () => {
    const { MAX_TOKENS, MAX_PROJECTS, MAX_CONTRACTS_PER_PROJECT } = require('../../scripts/utils/constants');

    it('should have token rate limit defined', () => {
      expect(MAX_TOKENS).to.be.a('number');
      expect(MAX_TOKENS).to.be.greaterThan(0);
    });

    it('should have project rate limit defined', () => {
      expect(MAX_PROJECTS).to.be.a('number');
      expect(MAX_PROJECTS).to.be.greaterThan(0);
    });

    it('should have contracts per project limit defined', () => {
      expect(MAX_CONTRACTS_PER_PROJECT).to.be.a('number');
      expect(MAX_CONTRACTS_PER_PROJECT).to.be.greaterThan(0);
    });
  });
});
