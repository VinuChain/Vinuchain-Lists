/**
 * Contact and website fields use the current vinuchain.org addresses: hello@vinuchain.org (the
 * address www.vinuchain.org publishes) and the addresses the sites answer on without a redirect,
 * https://www.vinuchain.org, https://www.vinunft.org, https://www.vitainu.org and
 * https://vinuchain.vinuswap.org.
 */
const { execFileSync } = require('child_process');
const { expect } = require('chai');

const { ROOT } = require('../../scripts/package/load-registry');

// Every tracked file except the changelog, which records past addresses as history. Each pattern
// ends at a character that cannot continue a host name, so vinuchain.community or vinunft.organic
// don't match, while an address followed by a full stop still does.
const grep = pattern => {
  try {
    return execFileSync('git', ['grep', '-n', '-i', '-E', pattern, '--', '.', ':!CHANGELOG.md', ':!tests/unit/website-links.test.js'], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch (e) {
    if (e.status === 1) return '';
    throw e;
  }
};

describe('contact and website addresses', () => {
  it('use vinuchain.org, not vinuchain.com', () => {
    expect(grep('vinuchain\\.com([^a-z0-9-]|$)')).to.equal('');
  });

  it('use the www or app address, not the bare domain', () => {
    expect(grep('https?://(vinuchain|vinunft|vitainu|vinuswap)\\.org([^a-z0-9-]|$)')).to.equal('');
  });
});
