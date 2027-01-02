/**
 * Logo file validation utilities
 * Validates that each token has a required logo file matching the token address
 */

const fs = require('fs');
const path = require('path');

const LOGO_SIZE_WARNING = 100 * 1024; // 100KB - warn
const LOGO_SIZE_ERROR = 500 * 1024;   // 500KB - error

const ALLOWED_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.webp'];

// Magic bytes for image format validation
const MAGIC_BYTES = {
  png: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  jpg: Buffer.from([0xff, 0xd8, 0xff]),
  webp: Buffer.from([0x52, 0x49, 0x46, 0x46]), // RIFF header (WebP starts with RIFF)
};

function findLogoFile(tokenDir, address) {
  for (const ext of ALLOWED_EXTENSIONS) {
    const logoPath = path.join(tokenDir, `${address}${ext}`);
    if (fs.existsSync(logoPath)) {
      return { found: true, path: logoPath, extension: ext };
    }
  }
  return { found: false };
}

// Prefer the exact names checked by validateLogo. The package also accepts address-prefixed
// filenames with suffixes or mixed-case extensions. Keep the spelling actually present on disk.
function findPackageLogoFile(tokenDir, address) {
  const names = fs.readdirSync(tokenDir);
  const exact = ALLOWED_EXTENSIONS.map(ext => address + ext).find(name => names.includes(name));
  if (exact) return exact;
  return names
    .filter(name => name.startsWith(address) && ALLOWED_EXTENSIONS.includes(path.extname(name).toLowerCase()))
    .sort()[0];
}

// buffer must hold at least the first 12 bytes of the file
function validateMagicBytes(buffer, extension) {
  const ext = extension.toLowerCase();

  if (buffer.subarray(0, 8).equals(MAGIC_BYTES.png)) {
    if (ext === '.png') {
      return { valid: true, detectedFormat: 'png' };
    }
    return {
      valid: false,
      detectedFormat: 'png',
      error: `File is PNG but has ${ext} extension`,
    };
  }

  if (buffer.subarray(0, 3).equals(MAGIC_BYTES.jpg)) {
    if (ext === '.jpg' || ext === '.jpeg') {
      return { valid: true, detectedFormat: 'jpg' };
    }
    return {
      valid: false,
      detectedFormat: 'jpg',
      error: `File is JPEG but has ${ext} extension`,
    };
  }

  // Check WebP (RIFF header + WEBP at offset 8)
  if (buffer.subarray(0, 4).equals(MAGIC_BYTES.webp)) {
    const webpSignature = buffer.subarray(8, 12).toString('ascii');
    if (webpSignature === 'WEBP') {
      if (ext === '.webp') {
        return { valid: true, detectedFormat: 'webp' };
      }
      return {
        valid: false,
        detectedFormat: 'webp',
        error: `File is WebP but has ${ext} extension`,
      };
    }
  }

  return {
    valid: false,
    error: `Unrecognized image format for ${ext} file`,
  };
}

function validateLogo(tokenDir, address, symbol) {
  const warnings = [];

  const logoSearch = findLogoFile(tokenDir, address);
  if (!logoSearch.found) {
    const expectedFiles = ALLOWED_EXTENSIONS.map(ext => `${address}${ext}`).join(', ');
    return {
      valid: false,
      error: `${symbol}: Missing required logo file. Expected one of: ${expectedFiles}`,
    };
  }

  const logoPath = logoSearch.path;
  const extension = logoSearch.extension;

  let stats;
  try {
    stats = fs.statSync(logoPath);
  } catch (e) {
    return {
      valid: false,
      error: `${symbol}: Cannot read logo file: ${e.message}`,
    };
  }

  if (stats.size > LOGO_SIZE_ERROR) {
    return {
      valid: false,
      error: `${symbol}: Logo file too large (${(stats.size / 1024).toFixed(1)}KB). Maximum: ${LOGO_SIZE_ERROR / 1024}KB`,
    };
  }

  if (stats.size > LOGO_SIZE_WARNING) {
    warnings.push(
      `${symbol}: Logo file is large (${(stats.size / 1024).toFixed(1)}KB). Recommended: <${LOGO_SIZE_WARNING / 1024}KB`
    );
  }

  // Read file header for magic byte validation
  let buffer;
  try {
    const fd = fs.openSync(logoPath, 'r');
    try {
      buffer = Buffer.alloc(12);
      fs.readSync(fd, buffer, 0, 12, 0);
    } finally {
      fs.closeSync(fd);
    }
  } catch (e) {
    return {
      valid: false,
      error: `${symbol}: Cannot read logo file header: ${e.message}`,
    };
  }

  const magicValidation = validateMagicBytes(buffer, extension);
  if (!magicValidation.valid) {
    return {
      valid: false,
      error: `${symbol}: ${magicValidation.error}`,
    };
  }

  return { valid: true, warnings };
}

module.exports = {
  validateLogo,
  findLogoFile,
  findPackageLogoFile,
  validateMagicBytes,
  LOGO_SIZE_WARNING,
};
