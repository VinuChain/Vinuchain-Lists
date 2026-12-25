const { expect } = require('chai');
const { validateURL } = require('../../scripts/utils/url-validator');

describe('Injection Attack Protection', () => {
  describe('URL Injection Protection', () => {
    it('should block URLs with newline injection', () => {
      const malicious = 'https://example.com\nmalicious-code';
      const result = validateURL(malicious);
      expect(result.valid).to.be.false;
    });

    it('should block URLs with carriage return', () => {
      const malicious = 'https://example.com\rSet-Cookie: admin=true';
      const result = validateURL(malicious);
      expect(result.valid).to.be.false;
    });
  });

  describe('ABI Injection Protection', () => {
    const { validateABI } = require('../../scripts/validators/abi-validator');

    it('should block __proto__ in parameter names', () => {
      const malicious = [
        {
          type: 'function',
          name: 'test',
          inputs: [{ name: '__proto__', type: 'uint256' }],
        },
      ];
      const result = validateABI(malicious, 'Test');
      expect(result.valid).to.be.false;
      expect(result.error).to.include('not allowed');
    });

    it('should block constructor in parameter names', () => {
      const malicious = [
        {
          type: 'function',
          name: 'test',
          inputs: [{ name: 'constructor', type: 'uint256' }],
        },
      ];
      const result = validateABI(malicious, 'Test');
      expect(result.valid).to.be.false;
    });

    it('should block invalid function names', () => {
      const malicious = [
        {
          type: 'function',
          name: '../../malicious',
          inputs: [],
        },
      ];
      const result = validateABI(malicious, 'Test');
      expect(result.valid).to.be.false;
    });
  });
});
