const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { expect } = require('chai');

const SCRIPT = path.join(__dirname, '../../scripts/validate-marketplace.js');
const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', timeout: 60000 });

describe('validate-marketplace.js', function () {
  this.timeout(120000);

  it('passes for the real entries', () => {
    const r = run();
    expect(r.status, r.stderr).to.equal(0);
    expect(r.stdout).to.include('Checking ');
  });

  it('reports every bad URL and networks value, and an id repeated on one chain but not across chains', () => {
    const good = {
      id: 'app', title: 'App', url: 'https://app.example/', logo: 'https://app.example/logo.png',
      shortDescription: 'An app', description: 'An app', categories: ['DEX'], author: 'App', external: true, networks: [207],
    };
    const cases = {
      'local-url': [{ url: 'https://localhost/' }, 'marketplace.url hostname is blocked'],
      'http-logo': [{ logo: 'http://app.example/logo.png' }, 'marketplace.logo: URL must start with https://'],
      'login-site': [{ site: 'https://app.example@evil.example/' }, 'marketplace.site must not contain a username or password'],
      'null-site': [{ site: null }, 'marketplace.site must be a URL when present'],
      'zero-networks': [{ networks: 0 }, 'marketplace.networks must be an array'],
      'empty-networks': [{ networks: [] }, 'marketplace.networks must have at least one entry'],
    };
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'marketplace-'));
    try {
      for (const [slug, [bad]] of [['good', [{}]], ['same-id', [{ id: 'good' }]], ['other-chain', [{ id: 'good', networks: [206] }]], ...Object.entries(cases)]) {
        fs.mkdirSync(path.join(dir, slug));
        fs.writeFileSync(path.join(dir, slug, 'info.json'), JSON.stringify({ marketplace: { ...good, id: slug, ...bad } }));
      }
      const r = run(dir);
      expect(r.status).to.equal(1);
      for (const [slug, [, message]] of Object.entries(cases)) expect(r.stderr).to.include(`${slug}: ${message}`);
      expect(r.stderr).to.include('Duplicate marketplace id "good" on chainId 207: "same-id" collides with "good"');
      expect(r.stderr).to.include(`FAILED: ${Object.keys(cases).length + 1} error(s)`);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
