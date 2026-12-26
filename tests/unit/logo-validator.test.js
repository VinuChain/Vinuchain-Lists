const { expect } = require('chai');
const fs = require('fs');
const path = require('path');
const os = require('os');
const {
  validateLogo,
  findLogoFile,
  validateMagicBytes,
} = require('../../scripts/validators/logo-validator');
const { loadRegistry, ROOT } = require('../../scripts/package/load-registry');

describe('Logo Validator', () => {
  let tempDir;
  const testAddress = '0x00c1E515EA9579856304198EFb15f525A0bb50f6';

  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'logo-test-'));
  });

  afterEach(() => {
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  const PNG = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, // PNG signature
    0x00, 0x00, 0x00, 0x0d, // IHDR length
    0x49, 0x48, 0x44, 0x52, // IHDR
  ]);
  const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0]);
  const WEBP = Buffer.from([
    0x52, 0x49, 0x46, 0x46, // RIFF
    0x00, 0x00, 0x00, 0x00, // Size placeholder
    0x57, 0x45, 0x42, 0x50, // WEBP
  ]);

  function writeImage(filePath, header, sizeKB = 1) {
    fs.writeFileSync(filePath, Buffer.concat([header, Buffer.alloc(sizeKB * 1024 - header.length)]));
  }

  describe('findLogoFile', () => {
    it('should find PNG logo file', () => {
      const logoPath = path.join(tempDir, `${testAddress}.png`);
      writeImage(logoPath, PNG);

      const result = findLogoFile(tempDir, testAddress);
      expect(result.found).to.be.true;
      expect(result.extension).to.equal('.png');
      expect(result.path).to.equal(logoPath);
    });

    it('should find JPG logo file', () => {
      const logoPath = path.join(tempDir, `${testAddress}.jpg`);
      writeImage(logoPath, JPEG);

      const result = findLogoFile(tempDir, testAddress);
      expect(result.found).to.be.true;
      expect(result.extension).to.equal('.jpg');
    });

    it('should find JPEG logo file', () => {
      const logoPath = path.join(tempDir, `${testAddress}.jpeg`);
      writeImage(logoPath, JPEG);

      const result = findLogoFile(tempDir, testAddress);
      expect(result.found).to.be.true;
      expect(result.extension).to.equal('.jpeg');
    });

    it('should find WebP logo file', () => {
      const logoPath = path.join(tempDir, `${testAddress}.webp`);
      writeImage(logoPath, WEBP);

      const result = findLogoFile(tempDir, testAddress);
      expect(result.found).to.be.true;
      expect(result.extension).to.equal('.webp');
    });

    it('should return found=false when no logo exists', () => {
      const result = findLogoFile(tempDir, testAddress);
      expect(result.found).to.be.false;
    });

    it('should ignore an image whose name only starts with the address', () => {
      writeImage(path.join(tempDir, `${testAddress}-dark.png`), PNG);
      expect(findLogoFile(tempDir, testAddress).found).to.be.false;
    });

    it('should prefer PNG over other formats when multiple exist', () => {
      // PNG is first in ALLOWED_EXTENSIONS, so it should be found first
      writeImage(path.join(tempDir, `${testAddress}.png`), PNG);
      writeImage(path.join(tempDir, `${testAddress}.jpg`), JPEG);

      const result = findLogoFile(tempDir, testAddress);
      expect(result.found).to.be.true;
      expect(result.extension).to.equal('.png');
    });
  });

  it('is the lookup the package uses, so it exports only a logo that was checked', () => {
    for (const dir of ['tokens', 'registry', 'labels']) {
      fs.cpSync(path.join(ROOT, dir), path.join(tempDir, dir), { recursive: true });
    }
    fs.mkdirSync(path.join(tempDir, 'contracts'));
    const { address, logoPath } = loadRegistry(ROOT).tokens.find(token => token.logoPath);
    writeImage(path.join(tempDir, 'tokens', address, `${address}-dark.png`), PNG);
    expect(loadRegistry(tempDir).tokens.find(token => token.address === address).logoPath).to.equal(logoPath);
  });

  describe('validateMagicBytes', () => {
    it('should validate PNG magic bytes with .png extension', () => {
      const result = validateMagicBytes(PNG, '.png');
      expect(result.valid).to.be.true;
      expect(result.detectedFormat).to.equal('png');
    });

    it('should reject PNG content with wrong extension', () => {
      const result = validateMagicBytes(PNG, '.jpg');
      expect(result.valid).to.be.false;
      expect(result.detectedFormat).to.equal('png');
      expect(result.error).to.include('PNG');
    });

    it('should validate JPEG magic bytes with .jpg extension', () => {
      const result = validateMagicBytes(JPEG, '.jpg');
      expect(result.valid).to.be.true;
      expect(result.detectedFormat).to.equal('jpg');
    });

    it('should validate JPEG magic bytes with .jpeg extension', () => {
      const result = validateMagicBytes(JPEG, '.jpeg');
      expect(result.valid).to.be.true;
      expect(result.detectedFormat).to.equal('jpg');
    });

    it('should validate WebP magic bytes', () => {
      const result = validateMagicBytes(WEBP, '.webp');
      expect(result.valid).to.be.true;
      expect(result.detectedFormat).to.equal('webp');
    });

    it('should reject a RIFF file that is not WebP, and WebP with a wrong extension', () => {
      const wav = Buffer.from('RIFF\0\0\0\0WAVE', 'latin1');
      expect(validateMagicBytes(wav, '.webp').error).to.include('Unrecognized');
      expect(validateMagicBytes(WEBP, '.png').error).to.include('File is WebP');
    });

    it('should reject unrecognized format', () => {
      const randomBuffer = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
      const result = validateMagicBytes(randomBuffer, '.png');
      expect(result.valid).to.be.false;
      expect(result.error).to.include('Unrecognized');
    });
  });

  describe('validateLogo', () => {
    it('should pass for valid PNG logo', () => {
      const logoPath = path.join(tempDir, `${testAddress}.png`);
      writeImage(logoPath, PNG, 50); // 50KB

      const result = validateLogo(tempDir, testAddress, 'TEST');
      expect(result.valid).to.be.true;
    });

    it('should fail when logo file is missing', () => {
      const result = validateLogo(tempDir, testAddress, 'TEST');
      expect(result.valid).to.be.false;
      expect(result.error).to.include('Missing required logo file');
      expect(result.error).to.include('TEST');
    });

    it('should accept a 500KB logo and fail a larger one', () => {
      const logoPath = path.join(tempDir, `${testAddress}.png`);
      writeImage(logoPath, PNG, 500);
      expect(validateLogo(tempDir, testAddress, 'TEST').valid).to.be.true;

      writeImage(logoPath, PNG, 501);
      const result = validateLogo(tempDir, testAddress, 'TEST');
      expect(result.valid).to.be.false;
      expect(result.error).to.include('too large');
    });

    it('should warn when a logo is over 100KB, but not at 100KB', () => {
      const logoPath = path.join(tempDir, `${testAddress}.png`);
      writeImage(logoPath, PNG, 100);
      expect(validateLogo(tempDir, testAddress, 'TEST').warnings || []).to.be.empty;

      writeImage(logoPath, PNG, 101);
      const result = validateLogo(tempDir, testAddress, 'TEST');
      expect(result.valid).to.be.true;
      expect(result.warnings).to.exist;
      expect(result.warnings[0]).to.include('large');
    });

    it('should fail when file content does not match extension', () => {
      const logoPath = path.join(tempDir, `${testAddress}.png`);
      // Write JPEG content but with .png extension
      writeImage(logoPath, JPEG, 10);

      const result = validateLogo(tempDir, testAddress, 'TEST');
      expect(result.valid).to.be.false;
      expect(result.error).to.include('JPEG');
    });

    it('should pass for valid JPEG logo', () => {
      const logoPath = path.join(tempDir, `${testAddress}.jpg`);
      writeImage(logoPath, JPEG, 50);

      const result = validateLogo(tempDir, testAddress, 'TEST');
      expect(result.valid).to.be.true;
    });

    it('should pass for valid WebP logo', () => {
      const logoPath = path.join(tempDir, `${testAddress}.webp`);
      writeImage(logoPath, WEBP, 50);

      const result = validateLogo(tempDir, testAddress, 'TEST');
      expect(result.valid).to.be.true;
    });
  });
});
