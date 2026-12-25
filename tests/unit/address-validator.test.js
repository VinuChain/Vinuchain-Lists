const { expect } = require('chai');
const {
  isValidAddressFormat,
  validateEIP55Checksum,
  validateAddressDirectory,
  validateAddressMatchesDirectory,
  validateTokenAddress,
} = require('../../scripts/utils/address-validator');

describe('Address Validator', () => {
  describe('isValidAddressFormat', () => {
    it('should accept valid address format', () => {
      expect(isValidAddressFormat('0x00c1E515EA9579856304198EFb15f525A0bb50f6')).to.be.true;
      expect(isValidAddressFormat('0x0000000000000000000000000000000000000000')).to.be.true;
    });

    it('should reject invalid length', () => {
      expect(isValidAddressFormat('0x123')).to.be.false;
      expect(isValidAddressFormat('0x' + 'a'.repeat(41))).to.be.false;
    });

    it('should reject missing 0x prefix', () => {
      expect(isValidAddressFormat('00c1E515EA9579856304198EFb15f525A0bb50f6')).to.be.false;
    });

    it('should reject non-hex characters', () => {
      expect(isValidAddressFormat('0xGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGGG')).to.be.false;
    });

    it('should reject non-string input', () => {
      expect(isValidAddressFormat(123)).to.be.false;
      expect(isValidAddressFormat(null)).to.be.false;
      expect(isValidAddressFormat(undefined)).to.be.false;
    });
  });

  describe('validateEIP55Checksum', () => {
    it('should accept valid checksummed address', () => {
      const result = validateEIP55Checksum('0x00c1E515EA9579856304198EFb15f525A0bb50f6');
      expect(result.valid).to.be.true;
      expect(result.checksummed).to.equal('0x00c1E515EA9579856304198EFb15f525A0bb50f6');
    });

    it('should reject invalid checksum', () => {
      const result = validateEIP55Checksum('0x5aAeb6053f3E94C9b9A09f33669435E7Ef1BeAed');
      expect(result.valid).to.be.false;
      expect(result.error).to.include('bad address checksum');
    });

    it('should suggest the checksummed form of a lowercase address', () => {
      const checksummed = '0x00c1E515EA9579856304198EFb15f525A0bb50f6';
      const result = validateEIP55Checksum(checksummed.toLowerCase());
      expect(result.valid).to.be.false;
      expect(result.checksummed).to.equal(checksummed);
      expect(result.error).to.include(`should be ${checksummed}`);
    });

    it('should reject zero address', () => {
      const result = validateEIP55Checksum('0x0000000000000000000000000000000000000000');
      expect(result.valid).to.be.false;
      expect(result.error).to.include('Zero address not allowed');
    });

    it('should reject invalid format', () => {
      const result = validateEIP55Checksum('0x123');
      expect(result.valid).to.be.false;
      expect(result.error).to.include('Invalid address format');
    });

    it('should include context in error messages', () => {
      const result = validateEIP55Checksum('0x123', 'TestToken');
      expect(result.error).to.include('TestToken');
    });
  });

  describe('validateAddressDirectory', () => {
    it('should accept valid address directory', () => {
      const result = validateAddressDirectory(
        '0x00c1E515EA9579856304198EFb15f525A0bb50f6',
        process.cwd()
      );
      expect(result.valid).to.be.true;
    });

    it('should reject anything that is not an address', () => {
      for (const name of ['../../../etc/passwd', '0x123/test', '0x123\\test', 'not-an-address']) {
        const result = validateAddressDirectory(name, process.cwd());
        expect(result.valid, name).to.be.false;
        expect(result.error).to.include('Invalid address format');
      }
    });
  });

  describe('validateAddressMatchesDirectory', () => {
    it('should accept matching address and directory', () => {
      const addr = '0x00c1E515EA9579856304198EFb15f525A0bb50f6';
      const result = validateAddressMatchesDirectory(addr, addr);
      expect(result.valid).to.be.true;
    });

    it('should reject mismatched address and directory', () => {
      const result = validateAddressMatchesDirectory(
        '0x00c1E515EA9579856304198EFb15f525A0bb50f6',
        '0x6109835364EdA2c43CaA8981681e75782C13566C'
      );
      expect(result.valid).to.be.false;
      expect(result.error).to.include('Address mismatch');
    });
  });

  describe('validateTokenAddress', () => {
    const addr = '0x00c1E515EA9579856304198EFb15f525A0bb50f6';
    const other = '0x6109835364EdA2c43CaA8981681e75782C13566C';

    it('should accept a checksummed address in its own directory', () => {
      expect(validateTokenAddress(addr, addr, 'T')).to.deep.equal({ valid: true, checksummed: addr });
    });

    it('should reject a bad directory, a bad checksum and a mismatch', () => {
      expect(validateTokenAddress(addr, 'nope', 'T').error).to.include('Invalid address format in directory name');
      expect(validateTokenAddress(addr.toLowerCase(), addr, 'T').error).to.include('Invalid EIP-55 checksum for T');
      expect(validateTokenAddress(other, addr, 'T').error).to.include('Address mismatch');
    });
  });
});
