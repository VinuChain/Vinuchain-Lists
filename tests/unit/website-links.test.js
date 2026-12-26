/**
 * Contact and website fields use the current vinuchain.org addresses: hello@vinuchain.org (the
 * address www.vinuchain.org publishes) and the addresses the sites answer on without a redirect,
 * https://www.vinuchain.org, https://www.vinunft.org, https://www.vitainu.org and
 * https://vinuchain.vinuswap.org.
 */
const { execFileSync } = require('child_process');
const { expect } = require('chai');

const { ROOT } = require('../../scripts/package/load-registry');

// git grep over tracked files, '' when nothing matches. The default scope is every tracked file
// except this one, which holds the patterns, the changelog, which may record past addresses, and the
// ethereum-lists entries, which are unchanged upstream copies.
const DEFAULT_PATHS = ['.', ':!CHANGELOG.md', ':!tests/unit/website-links.test.js', ':!tests/data/ethereum-lists/*.json'];
const grep = (pattern, { ignoreCase = true, paths = DEFAULT_PATHS } = {}) => {
  try {
    const flags = ignoreCase ? ['-n', '-i', '-E'] : ['-n', '-E'];
    return execFileSync('git', ['grep', ...flags, pattern, '--', ...paths], { cwd: ROOT, encoding: 'utf8' }).trim();
  } catch (e) {
    if (e.status === 1) return '';
    throw e;
  }
};

// Each pattern ends at a character that is not a letter, digit or hyphen, so vinuchain.community
// or vinunft.organic don't match, while an address followed by a full stop or a path still does
// (as would vinuchain.com.example, a false alarm in the safe direction).
describe('contact and website addresses', function () {
  this.timeout(30000); // git grep reads every tracked file, which can take seconds on a busy disk

  it('use vinuchain.org, not vinuchain.com', () => {
    expect(grep('vinuchain\\.com([^a-z0-9-]|$)')).to.equal('');
  });

  it('use the www or app address, not the bare domain or www.vinuswap.org', () => {
    // VinuSwap answers on vinuchain.vinuswap.org; www.vinuswap.org is not its address.
    expect(grep('https?://((vinuchain|vinunft|vitainu|vinuswap)|www\\.vinuswap)\\.org([^a-z0-9-]|$)')).to.equal('');
  });

  it('write host names in lower case in the published data', () => {
    const published = ['tokens/*.json', 'tokens/**/*.json', 'contracts/*/info.json', 'registry/*.json', 'labels/*.json'];
    expect(grep('https?://[^/" ]*[A-Z]', { ignoreCase: false, paths: published })).to.equal('');
  });
});
