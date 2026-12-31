const { expect } = require('chai');
const { validateURL } = require('../../scripts/utils/url-validator');

describe('SSRF Protection Security Tests', () => {
  describe('AWS Metadata Endpoint Protection', () => {
    const awsEndpoints = [
      'https://169.254.169.254/latest/meta-data/',
      'https://169.254.169.254/latest/user-data/',
      'https://169.254.169.254/latest/dynamic/',
    ];

    awsEndpoints.forEach(endpoint => {
      it(`should block: ${endpoint}`, () => {
        const result = validateURL(endpoint);
        expect(result.valid).to.be.false;
        expect(result.error).to.include('blocked');
      });
    });
  });

  describe('GCP Metadata Endpoint Protection', () => {
    const gcpEndpoints = [
      'https://metadata.google.internal/',
      'https://metadata.google.internal/computeMetadata/v1/',
    ];

    gcpEndpoints.forEach(endpoint => {
      it(`should block: ${endpoint}`, () => {
        const result = validateURL(endpoint);
        expect(result.valid).to.be.false;
        expect(result.error).to.include('blocked');
      });
    });
  });

  describe('IP addresses and local names', () => {
    const blockedHosts = [
      'localhost', 'localhost.', 'localhost..', 'app.localhost', 'metadata', 'metadata.google.internal.',
      '127.0.0.1', '127.0.0.1.', '127.0.0.1..', '0x7f.1', '2130706433', '0.0.0.0', '10.0.0.1', '172.16.0.1',
      '192.168.0.1', '192.168.1.1', '100.100.100.200', '8.8.8.8',
      '[::]', '[::1]', '[::ffff:169.254.169.254]', '[fe80::1]', '[fd00::1]', '[64:ff9b::a9fe:a9fe]', '[2606:4700::1111]',
    ];

    blockedHosts.forEach(host => {
      it(`should block ${host}`, () => {
        const result = validateURL(`https://${host}/`);
        expect(result.valid).to.be.false;
        expect(result.error).to.include('blocked').and.include('SSRF');
      });
    });

    ['10.example.com', 'notlocalhost', 'localhost.example.com'].forEach(host => {
      it(`should allow ${host}`, () => {
        expect(validateURL(`https://${host}/`).valid).to.be.true;
      });
    });
  });

  describe('Legitimate URLs', () => {
    const legitimateURLs = [
      'https://example.com/',
      'https://github.com/user/repo',
      'https://www.google.com/',
      'https://twitter.com/handle',
      'https://t.me/channel',
    ];

    legitimateURLs.forEach(url => {
      it(`should allow: ${url}`, () => {
        const result = validateURL(url);
        expect(result.valid, `${url} should be valid`).to.be.true;
      });
    });
  });

  describe('Non-standard Ports', () => {
    it('should reject HTTPS on non-standard port', () => {
      const result = validateURL('https://example.com:8080/');
      expect(result.valid).to.be.false;
      expect(result.error).to.include('non-standard');
    });

    it('should allow standard HTTPS port (443)', () => {
      const result = validateURL('https://example.com:443/');
      expect(result.valid).to.be.true;
    });
  });
});
