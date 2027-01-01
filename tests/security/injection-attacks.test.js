const { expect } = require('chai');
const { validateURL } = require('../../scripts/utils/url-validator');

describe('Injection Attack Protection', () => {
  describe('URL Injection Protection', () => {
    for (const [character, url] of [
      ['newline', 'https://example.com\nmalicious-code'],
      ['carriage return', 'https://example.com\rSet-Cookie: admin=true'],
    ]) {
      it('rejects a ' + character + ' in a URL', () => {
        const result = validateURL(url);
        expect(result.valid).to.be.false;
        expect(result.error).to.include('newline');
      });
    }
  });

  describe('ABI Injection Protection', () => {
    const { validateABI } = require('../../scripts/validators/abi-validator');

    for (const name of ['__proto__', 'constructor']) {
      it('rejects ' + name + ' as a parameter name', () => {
        const abi = [{ type: 'function', name: 'test', inputs: [{ name, type: 'uint256' }] }];
        const result = validateABI(abi, 'Test');
        expect(result.valid).to.be.false;
        expect(result.error).to.include('not allowed');
      });
    }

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
