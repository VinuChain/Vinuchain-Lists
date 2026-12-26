/**
 * registry/chains.json: names aligned with ethereum-lists (what wallets read), the explorer
 * site and API bases, and the native currency's logo (issue #134).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { expect } = require('chai');

const { loadRegistry, ROOT } = require('../../scripts/package/load-registry');
const pv = require('../../scripts/validators/package-validator');

const clone = value => JSON.parse(JSON.stringify(value));
const FIXTURES = path.join(ROOT, 'tests', 'data', 'ethereum-lists');
const fixture = id => JSON.parse(fs.readFileSync(path.join(FIXTURES, `eip155-${id}.json`), 'utf8'));
const UPSTREAM = id => `https://raw.githubusercontent.com/ethereum-lists/chains/master/_data/chains/eip155-${id}.json`;
const LOGO = 'https://raw.githubusercontent.com/VinuChain/vinuchain-lists/main/assets/vc.png';

// The fields a wallet shows from ethereum-lists that the registry must match.
const names = entry => ({
  name: entry.name,
  currencyName: entry.nativeCurrency.name,
  symbol: entry.nativeCurrency.symbol,
  decimals: entry.nativeCurrency.decimals,
  rpc: entry.rpc ? entry.rpc[0] : entry.rpcUrls[0],
});

describe('registry/chains.json (#134)', function () {
  this.timeout(20_000); // some tests compile every schema, over 2 seconds on a busy machine
  const model = loadRegistry(ROOT);
  const chain = id => model.chains.find(c => c.id === id);
  // An ethereum-lists entry's explorer is the one in the cached copy or the registry's own site.
  // For 207 the copy still has the apex, which redirects to the registry's site, so correcting it
  // upstream does not fail this repository's CI.
  const explorerKnown = (id, entry) => {
    const known = [...fixture(id).explorers, ...chain(id).blockExplorers].map(e => e.url);
    return entry.explorers.length > 0 && entry.explorers.every(e => known.includes(e.url));
  };

  describe('names match ethereum-lists', () => {
    for (const id of [207, 206]) {
      it(`chain ${id} matches the cached ethereum-lists entry`, () => {
        expect(fixture(id).chainId).to.equal(id);
        expect(names(chain(id))).to.deep.equal(names(fixture(id)));
      });

      it(`chain ${id} matches the live ethereum-lists entry, or the cached one when it cannot be fetched`, async function () {
        this.timeout(30000);
        let res;
        let text;
        try {
          res = await fetch(UPSTREAM(id), { signal: AbortSignal.timeout(10000) });
          text = await res.text();
        } catch (e) {
          // Offline: the cached copy (above) still holds the registry to the last known names.
          console.warn(`    ethereum-lists eip155-${id} not fetched (${e.message}); compared with the cached copy only`);
          return;
        }
        if (res.status === 429 || res.status >= 500) {
          console.warn(`    ethereum-lists eip155-${id} answered ${res.status}; compared with the cached copy only`);
          return;
        }
        // Any other failure (a 404 above all) means the entry moved or was removed upstream.
        expect(res.status, `ethereum-lists eip155-${id} answered ${res.status}: the entry moved or was removed upstream`).to.equal(200);
        const live = JSON.parse(text);
        const refresh = 'ethereum-lists changed: refresh tests/data/ethereum-lists, then align the registry';
        expect(names(live), refresh).to.deep.equal(names(fixture(id)));
        expect(explorerKnown(id, live), `ethereum-lists eip155-${id} lists an unknown explorer: ${JSON.stringify(live.explorers)}`).to.equal(true);
        expect(names(chain(id))).to.deep.equal(names(live));
      });
    }

    it('differs from ethereum-lists only in the mainnet explorer host, which only redirects there', () => {
      // The copy has the apex for 207, or the registry's site once upstream has changed it.
      expect(fixture(207).explorers.map(e => e.url)).to.have.length(1);
      expect(fixture(207).explorers[0].url).to.be.oneOf(['https://vinuexplorer.org', 'https://mainnet.vinuexplorer.org']);
      expect(chain(207).blockExplorers.map(e => e.url)).to.deep.equal(['https://mainnet.vinuexplorer.org']);
      expect(fixture(206).explorers.map(e => e.url)).to.deep.equal(chain(206).blockExplorers.map(e => e.url));
    });
  });

  it('accepts the cached or the registry explorer upstream, and no other', () => {
    const entry = (...urls) => ({ explorers: urls.map(url => ({ url })) });
    expect(explorerKnown(207, fixture(207))).to.equal(true);
    expect(explorerKnown(207, entry('https://mainnet.vinuexplorer.org'))).to.equal(true);
    expect(explorerKnown(206, entry('https://testnet.vinuexplorer.org'))).to.equal(true);
    expect(explorerKnown(207, entry('https://testnet.vinuexplorer.org'))).to.equal(false);
    expect(explorerKnown(207, entry('https://mainnet.vinuexplorer.org', 'https://other.example'))).to.equal(false);
    expect(explorerKnown(207, entry())).to.equal(false);
  });

  describe('explorers and logo', () => {
    it('records the explorer site, Etherscan-compatible API and REST API for each chain', () => {
      expect(chain(207).blockExplorers).to.deep.equal([{
        name: 'VinuExplorer',
        url: 'https://mainnet.vinuexplorer.org',
        apiUrl: 'https://mainnet.vinuexplorer.org/api',
        restApiUrl: 'https://mainnet.vinuexplorer.org/api/v2',
      }]);
      expect(chain(206).blockExplorers).to.deep.equal([{
        name: 'VinuExplorer Testnet',
        url: 'https://testnet.vinuexplorer.org',
        apiUrl: 'https://testnet.vinuexplorer.org/api',
        restApiUrl: 'https://testnet.vinuexplorer.org/api/v2',
      }]);
    });

    it('gives both chains the native VC logo from this repository', () => {
      for (const id of [207, 206]) expect(chain(id).nativeCurrency.logoURI).to.equal(LOGO);
      expect(fs.existsSync(path.join(ROOT, 'assets', 'vc.png'))).to.equal(true);
      expect(pv.checkChains(model, ROOT)).to.deep.equal([]);
    });

    it('leaves no apex explorer URL in the registry, token entries, schemas, scripts, docs, workflows or README', () => {
      // Walks the files (no git needed, so it also runs in an exported copy).
      const apex = /\/\/(www\.)?vinuexplorer\.org/;
      const files = [];
      const walk = (dir) => {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) { if (entry.name !== 'node_modules') walk(full); } else if (/\.(json|js|mjs|ts|md|ya?ml)$/.test(entry.name)) files.push(full);
        }
      };
      for (const dir of ['registry', 'tokens', 'schemas', 'scripts', 'docs', '.github']) walk(path.join(ROOT, dir));
      for (const slug of fs.readdirSync(path.join(ROOT, 'contracts'))) {
        const info = path.join(ROOT, 'contracts', slug, 'info.json');
        if (fs.existsSync(info)) files.push(info);
      }
      files.push(path.join(ROOT, 'README.md'));
      expect(files.length).to.be.greaterThan(20);
      const hits = files.filter(f => apex.test(fs.readFileSync(f, 'utf8'))).map(f => path.relative(ROOT, f));
      expect(hits).to.deep.equal([]);
    });

    it('runs checkChains as part of checkRegistry', () => {
      const m = clone(model);
      m.chains[0].blockExplorers[0].apiUrl = 'https://mainnet.vinuexplorer.org/api/';
      expect(pv.checkRegistry(m, ROOT)).to.include('chain 207 explorer VinuExplorer: apiUrl https://mainnet.vinuexplorer.org/api/ must be https://mainnet.vinuexplorer.org/api');
    });

    it('rejects API bases that are not <url>/api and <url>/api/v2', () => {
      const m = clone(model);
      m.chains[0].blockExplorers[0].apiUrl = 'https://mainnet.vinuexplorer.org/api/';
      m.chains[1].blockExplorers[0].restApiUrl = 'https://mainnet.vinuexplorer.org/api/v2';
      const errors = pv.checkChains(m, ROOT).join('\n');
      expect(errors).to.include('chain 207 explorer VinuExplorer: apiUrl https://mainnet.vinuexplorer.org/api/ must be https://mainnet.vinuexplorer.org/api');
      expect(errors).to.include('chain 206 explorer VinuExplorer Testnet: restApiUrl https://mainnet.vinuexplorer.org/api/v2 must be https://testnet.vinuexplorer.org/api/v2');
    });

    it('rejects a logo outside this repository, missing, too large or not the image its name says', () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vinu-chains-'));
      try {
        fs.mkdirSync(path.join(tmp, 'assets'));
        fs.copyFileSync(path.join(ROOT, 'assets', 'vc.png'), path.join(tmp, 'assets', 'ok.png'));
        fs.writeFileSync(path.join(tmp, 'assets', 'big.png'), Buffer.concat([fs.readFileSync(path.join(ROOT, 'assets', 'vc.png')), Buffer.alloc(100 * 1024)]));
        fs.writeFileSync(path.join(tmp, 'assets', 'fake.png'), 'GIF89a not a png');
        const withLogo = logoURI => {
          const m = clone(model);
          m.chains = [m.chains[0]];
          m.chains[0].nativeCurrency.logoURI = logoURI;
          return pv.checkChains(m, tmp).join('\n');
        };
        const base = 'https://raw.githubusercontent.com/VinuChain/vinuchain-lists/main/';
        expect(withLogo(`${base}assets/ok.png`)).to.equal('');
        expect(withLogo('https://example.com/vc.png')).to.include('must be https://raw.githubusercontent.com/VinuChain/vinuchain-lists/main/<path');
        expect(withLogo(`${base}assets/../assets/ok.png`)).to.include('must be');
        // SVG has no magic bytes to check, so it is refused by name; .webp is accepted.
        expect(withLogo(`${base}assets/ok.svg`)).to.include('<path to a .png, .jpg or .webp in this repository>');
        expect(withLogo(`${base}assets/ok.webp`)).to.include('assets/ok.webp is not in this repository');
        expect(withLogo(`${base}assets/missing.png`)).to.include('assets/missing.png is not in this repository');
        expect(withLogo(`${base}assets/big.png`)).to.match(/assets\/big\.png is \d+ bytes, over 102400/);
        expect(withLogo(`${base}assets/fake.png`)).to.match(/chain 207 nativeCurrency\.logoURI .*fake\.png: /);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('rejects an explorer site with a path or trailing slash, and a missing API base, in the schema', () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vinu-chains-'));
      try {
        // Every source in SOURCES must exist, so copy each folder they live in.
        for (const dir of new Set(['schemas', ...pv.SOURCES.map(([source]) => source.split('/')[0])])) {
          fs.cpSync(path.join(ROOT, dir), path.join(tmp, dir), { recursive: true });
        }
        const file = path.join(tmp, 'registry', 'chains.json');
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        data.chains[0].blockExplorers[0].url = 'https://mainnet.vinuexplorer.org/';
        delete data.chains[1].blockExplorers[0].restApiUrl;
        fs.writeFileSync(file, JSON.stringify(data));
        const errors = pv.checkSchemas(tmp).join('\n');
        expect(errors).to.match(/registry\/chains\.json\/chains\/0\/blockExplorers\/0\/url/);
        expect(errors).to.match(/registry\/chains\.json\/chains\/1\/blockExplorers\/0.*restApiUrl/);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    });

    it('accepts only a real host name with an optional port as an explorer site', () => {
      const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'schemas', 'chains.schema.json'), 'utf8'));
      const site = schema.properties.chains.items.properties.blockExplorers.items.properties.url;
      expect(site.$ref).to.equal('#/definitions/origin');
      const pattern = new RegExp(schema.definitions.origin.pattern);
      for (const url of ['https://.', 'https://-', 'https://localhost', 'https://a..example', 'https://-a.example', 'https://a-.example', 'https://a.example.', 'https://a.example:', 'https://a.example/', 'http://a.example']) {
        expect(pattern.test(url), url).to.equal(false);
      }
      for (const url of ['https://mainnet.vinuexplorer.org', 'https://a-b.example:8443']) expect(pattern.test(url), url).to.equal(true);
    });
  });

  // The CLI half: the real registry against a fake network. The RPC answers code no row pins (so
  // the registry checks fail with exit 1, not a fatal stop) and the mainnet explorer site
  // redirects; the CLI must report that redirect too, which only checkExplorersLive does.
  it('validate-package --live runs the explorer checks and fails on their errors', function () {
    this.timeout(60_000);
    const { spawnSync } = require('child_process');
    const preload = path.join(os.tmpdir(), `vinu-fake-net-${process.pid}.js`);
    fs.writeFileSync(preload, `const { AbiCoder, id } = require(${JSON.stringify(require.resolve('ethers'))});
const zero = '0x' + '0'.repeat(64);
const aggregate3 = id('aggregate3((address,bool,bytes)[])').slice(0, 10);
globalThis.fetch = async (url, init) => {
  url = String(url);
  if (init.method === 'GET') {
    if (url === 'https://mainnet.vinuexplorer.org/') return { status: 301, headers: new Map([['location', 'https://example.org/']]), text: async () => '' };
    const body = url.endsWith('coinsupply') ? '1' : url.endsWith('/stats') ? '{}' : '<html></html>';
    return { status: 200, headers: new Map(), text: async () => body };
  }
  const { method, params } = JSON.parse(init.body);
  // Multicall3 (the VinuSwap pool reads): one zero word for each inner call.
  const multicall = method === 'eth_call' && params[0].data.startsWith(aggregate3) && AbiCoder.defaultAbiCoder().encode(['(bool,bytes)[]'],
    [AbiCoder.defaultAbiCoder().decode(['(address,bool,bytes)[]'], '0x' + params[0].data.slice(10))[0].map(() => [true, zero])]);
  const result = multicall || (method === 'eth_chainId' ? (url.includes('testnet') ? '0xce' : '0xcf')
    : method === 'eth_getCode' ? '0x6000' : zero);
  return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result }) };
};
`);
    try {
      const env = { ...process.env, PACKAGE_LIVE_PACE_MS: '0', ONCHAIN_RPC_MAX_RETRIES: '0', ONCHAIN_RPC_RETRY_BASE_MS: '1' };
      delete env.VINUCHAIN_MAINNET_RPC_URL;
      delete env.VINUCHAIN_TESTNET_RPC_URL;
      delete env.ONCHAIN_STRICT_TESTNET;
      const result = spawnSync(process.execPath, ['-r', preload, path.join(ROOT, 'scripts', 'validate-package.js'), '--live'], { cwd: ROOT, encoding: 'utf8', env });
      expect(result.status, result.stderr).to.equal(1);
      expect(result.stderr).to.include('FAIL chain 207 explorer https://mainnet.vinuexplorer.org/: answered 301 (redirect to https://example.org/), expected 200 with no redirect');
      expect(result.stderr).to.match(/FAIL vinuswap pool 0x\w+ \(current\): factory\(\) is 0x0{40}, not the current factory/);
      expect(result.stdout).to.include('ok   chain 206 explorer https://testnet.vinuexplorer.org/api/v2/stats (200, a JSON object)');
    } finally {
      fs.rmSync(preload, { force: true });
    }
  });

  describe('checkExplorersLive', () => {
    // A fake explorer: answers by URL, records what was asked.
    const fakeFetch = (overrides = {}) => {
      const seen = [];
      const fetchImpl = async (url, init) => {
        seen.push({ url, init });
        // A list answers one entry per call, then repeats its last (retries and recovery).
        let override = overrides[url];
        if (Array.isArray(override) && typeof override[0] !== 'number') {
          const n = seen.filter(s => s.url === url).length - 1;
          override = override[Math.min(n, override.length - 1)];
        }
        if (override instanceof Error) throw override;
        if (override && override.bodyError) return { status: 200, headers: new Map(), text: async () => { throw override.bodyError; } };
        const answer = override || (url.endsWith('coinsupply') ? [200, '978176112.34'] : url.endsWith('/stats') ? [200, '{"total_blocks":"1"}'] : [200, '<html></html>']);
        const [status, body, location, retryAfter] = answer;
        const headers = new Map(location ? [['location', location]] : []);
        if (retryAfter !== undefined) headers.set('retry-after', retryAfter);
        return { status, headers, text: async () => body };
      };
      return { fetchImpl, seen };
    };
    // `retries` is the RETRY lines, which go to stderr through console.warn.
    const run = async (fetchImpl, extra = {}) => {
      const warnings = [];
      const retries = [];
      const saved = console.warn;
      console.warn = line => retries.push(String(line));
      try {
        const errors = await pv.checkExplorersLive(model, { fetchImpl, warn: w => warnings.push(w), strictTestnet: false, maxRetries: 3, retryBaseMs: 0, ...extra });
        return { errors, warnings, retries };
      } finally {
        console.warn = saved;
      }
    };
    const M = 'https://mainnet.vinuexplorer.org';
    const T = 'https://testnet.vinuexplorer.org';

    it('fetches each site, coinsupply and REST stats without following redirects', async () => {
      const { fetchImpl, seen } = fakeFetch();
      const { errors, warnings } = await run(fetchImpl);
      expect(errors).to.deep.equal([]);
      expect(warnings).to.deep.equal([]);
      expect(seen.map(s => s.url)).to.deep.equal([
        `${M}/`, `${M}/api?module=stats&action=coinsupply`, `${M}/api/v2/stats`,
        `${T}/`, `${T}/api?module=stats&action=coinsupply`, `${T}/api/v2/stats`,
      ]);
      for (const s of seen) {
        expect(s.init).to.include({ method: 'GET', redirect: 'manual' });
        expect(s.init.signal, 'every request has a timeout').to.be.an.instanceOf(AbortSignal);
      }
    });

    it('gives up on a request that never answers, after timeoutMs (10 seconds by default)', async () => {
      const seen = [];
      const hang = (url, { signal }) => new Promise((resolve, reject) => {
        seen.push(url);
        // Keeps the process alive: an AbortSignal's own timer does not.
        const alive = setTimeout(() => reject(new Error('no timeout')), 5000);
        signal.addEventListener('abort', () => { clearTimeout(alive); reject(signal.reason); });
      });
      const { errors, warnings } = await run(hang, { timeoutMs: 5, maxRetries: 0 });
      expect(seen).to.have.length(6);
      expect(errors).to.have.length(3);
      expect(warnings).to.have.length(3);
      for (const line of [...errors, ...warnings]) expect(line).to.match(/: unreachable: .*timeout/i).and.not.include('no timeout');

      const original = AbortSignal.timeout;
      const limits = [];
      AbortSignal.timeout = (ms) => { limits.push(ms); return original.call(AbortSignal, ms); };
      try {
        await run(fakeFetch().fetchImpl);
      } finally {
        AbortSignal.timeout = original;
      }
      expect(limits).to.deep.equal(Array(6).fill(10_000));
    });

    it('rejects a 200 whose body is not JSON, or a quoted number, on either chain', async () => {
      const { errors, warnings } = await run(fakeFetch({
        [`${M}/api?module=stats&action=coinsupply`]: [200, '"123"'],
        [`${M}/api/v2/stats`]: [200, '<html></html>'],
        [`${T}/api?module=stats&action=coinsupply`]: [200, '<html></html>'],
      }).fetchImpl);
      expect(errors).to.deep.equal([
        `chain 207 explorer ${M}/api?module=stats&action=coinsupply: answered 200 but not a bare JSON number: "\\"123\\""`,
        `chain 207 explorer ${M}/api/v2/stats: answered 200 but not a JSON object: "<html></html>"`,
        `chain 206 explorer ${T}/api?module=stats&action=coinsupply: answered 200 but not a bare JSON number: "<html></html>"`,
      ]);
      expect(warnings).to.deep.equal([]);
    });

    it('rejects a REST stats body of null', async () => {
      const { errors } = await run(fakeFetch({ [`${M}/api/v2/stats`]: [200, 'null'] }).fetchImpl);
      expect(errors).to.deep.equal([`chain 207 explorer ${M}/api/v2/stats: answered 200 but not a JSON object: "null"`]);
    });

    it('retries a 429, a 5xx or a dropped connection, on both chains, and passes when it recovers', async () => {
      const { fetchImpl, seen } = fakeFetch({
        [`${M}/`]: [[429, 'slow down'], [200, '<html></html>']],
        [`${M}/api?module=stats&action=coinsupply`]: [new Error('ECONNRESET'), [502, ''], [200, '1']],
        [`${M}/api/v2/stats`]: [[500, ''], [522, ''], [200, '{}']],
        [`${T}/`]: [[503, ''], [504, ''], [200, '<html></html>']],
        [`${T}/api/v2/stats`]: [[429, ''], [429, ''], [429, ''], [200, '{}']],
      });
      const { errors, warnings } = await run(fetchImpl);
      expect(errors).to.deep.equal([]);
      expect(warnings).to.deep.equal([]);
      const count = url => seen.filter(s => s.url === url).length;
      expect([count(`${M}/`), count(`${M}/api?module=stats&action=coinsupply`), count(`${M}/api/v2/stats`), count(`${T}/`), count(`${T}/api/v2/stats`)]).to.deep.equal([2, 3, 3, 3, 4]);
      // Each attempt gets its own timeout, so a retry after a timeout is not already aborted.
      expect(new Set(seen.map(s => s.init.signal)).size).to.equal(seen.length);
    });

    it('logs each retry, as the RPC checks do (review finding J)', async () => {
      const { retries } = await run(fakeFetch({
        [`${T}/`]: [[429, '', undefined, '0'], [200, '<html></html>']],
        [`${T}/api/v2/stats`]: [new Error('ECONNRESET'), [502, ''], [200, '{}']],
      }).fetchImpl, { retryBaseMs: 1 });
      expect(retries).to.deep.equal([
        `RETRY 1/3 GET / at ${T}: HTTP 429, waiting 0 ms`,
        `RETRY 1/3 GET /api/v2/stats at ${T}: ECONNRESET, waiting 1 ms`,
        `RETRY 2/3 GET /api/v2/stats at ${T}: HTTP 502, waiting 2 ms`,
      ]);
    });

    it('fails when an outage leaves unread a testnet URL the change being checked adds (review finding N)', async () => {
      const { fetchImpl } = fakeFetch({ [`${T}/`]: [503, ''], [`${T}/api/v2/stats`]: new Error('ECONNREFUSED') });
      const { errors, warnings } = await run(fetchImpl, { isNew: key => key === `206 ${T}/api/v2 ` });
      expect(errors).to.deep.equal([`chain 206 explorer ${T}/api/v2/stats: unreachable: ECONNREFUSED. If the URL is right, this is not an error in the registry: re-run the check.`]);
      expect(warnings).to.deep.equal([`chain 206 explorer ${T}/: answered 503`]);
    });

    it('retries a connection dropped while the body is read', async () => {
      const { fetchImpl, seen } = fakeFetch({ [`${M}/api/v2/stats`]: [{ bodyError: new TypeError('terminated') }, [200, '{}']] });
      const { errors, warnings } = await run(fetchImpl);
      expect(errors).to.deep.equal([]);
      expect(warnings).to.deep.equal([]);
      expect(seen.filter(s => s.url === `${M}/api/v2/stats`)).to.have.length(2);
    });

    it('makes exactly maxRetries retries of a connection that never recovers, then errors', async () => {
      const { fetchImpl, seen } = fakeFetch({ [`${M}/`]: new Error('ECONNRESET') });
      const { errors } = await run(fetchImpl, { maxRetries: 2 });
      expect(errors).to.deep.equal([`chain 207 explorer ${M}/: unreachable: ECONNRESET. If the URL is right, this is not an error in the registry: re-run the check.`]);
      expect(seen.filter(s => s.url === `${M}/`)).to.have.length(3);
    });

    it('backs off exponentially up to the cap, and follows Retry-After', async () => {
      const delays = [];
      const sleep = async ms => { delays.push(ms); };
      const { fetchImpl } = fakeFetch({
        [`${M}/`]: [503, 'down'],
        [`${M}/api?module=stats&action=coinsupply`]: new Error('ECONNRESET'),
        [`${M}/api/v2/stats`]: [[429, '', undefined, '2'], [200, '{}']],
      });
      await run(fetchImpl, { maxRetries: 3, retryBaseMs: 1500, sleep });
      expect(delays).to.deep.equal([
        1500, 3000, 5000, // 503: 1.5 s, 3 s, then capped at 5 s
        1500, 3000, 5000, // dropped connection: the same
        2000, // Retry-After: 2
      ]);
    });

    it('reads ONCHAIN_STRICT_TESTNET=1 when strictTestnet is not given', async () => {
      const saved = process.env.ONCHAIN_STRICT_TESTNET;
      try {
        const { fetchImpl } = fakeFetch({ [`${T}/`]: [503, 'down'] });
        const warnings = [];
        process.env.ONCHAIN_STRICT_TESTNET = '1';
        const strict = await pv.checkExplorersLive(model, { fetchImpl, warn: w => warnings.push(w), maxRetries: 0 });
        expect(strict).to.deep.equal([`chain 206 explorer ${T}/: answered 503, expected 200 with no redirect. If the URL is right, this is not an error in the registry: re-run the check.`]);
        delete process.env.ONCHAIN_STRICT_TESTNET;
        const loose = await pv.checkExplorersLive(model, { fetchImpl, warn: w => warnings.push(w), maxRetries: 0 });
        expect(loose).to.deep.equal([]);
        expect(warnings).to.deep.equal([`chain 206 explorer ${T}/: answered 503`]);
      } finally {
        if (saved === undefined) delete process.env.ONCHAIN_STRICT_TESTNET; else process.env.ONCHAIN_STRICT_TESTNET = saved;
      }
    });

    it('does not retry other statuses (a 404 or a redirect)', async () => {
      const { fetchImpl, seen } = fakeFetch({
        [`${M}/`]: [[404, ''], [200, '<html></html>']],
        [`${M}/api/v2/stats`]: [[302, '', `${M}/x`], [200, '{}']],
      });
      const { errors } = await run(fetchImpl);
      expect(errors).to.deep.equal([
        `chain 207 explorer ${M}/: answered 404, expected 200 with no redirect`,
        `chain 207 explorer ${M}/api/v2/stats: answered 302 (redirect to ${M}/x), expected 200 with no redirect`,
      ]);
      expect(seen.filter(s => s.url === `${M}/`)).to.have.length(1);
      expect(seen.filter(s => s.url === `${M}/api/v2/stats`)).to.have.length(1);
    });

    it('after the retries, a 429 is an error on either chain, and a 503 an error on mainnet and a warning on testnet', async () => {
      const overrides = {
        [`${M}/`]: [429, ''],
        [`${M}/api/v2/stats`]: [503, ''],
        [`${T}/`]: [503, ''],
        [`${T}/api/v2/stats`]: [429, ''],
      };
      const { fetchImpl, seen } = fakeFetch(overrides);
      const { errors, warnings } = await run(fetchImpl, { maxRetries: 2 });
      expect(errors).to.deep.equal([
        `chain 207 explorer ${M}/: still answered 429 after 2 retries, so this URL was not checked. This is not an error in the registry: re-run the check.`,
        `chain 207 explorer ${M}/api/v2/stats: answered 503, expected 200 with no redirect. If the URL is right, this is not an error in the registry: re-run the check.`,
        `chain 206 explorer ${T}/api/v2/stats: still answered 429 after 2 retries, so this URL was not checked. This is not an error in the registry: re-run the check.`,
      ]);
      expect(warnings).to.deep.equal([`chain 206 explorer ${T}/: answered 503`]);
      expect(seen.filter(s => s.url === `${M}/`)).to.have.length(3);
      const strict = await run(fakeFetch(overrides).fetchImpl, { maxRetries: 0, strictTestnet: true });
      expect(strict.errors).to.have.length(4);
      expect(strict.warnings).to.deep.equal([]);
    });

    it('reports a redirect, a wrong status and a wrong body shape as errors', async () => {
      const { fetchImpl } = fakeFetch({
        [`${M}/`]: [301, '', `${M}/home`],
        [`${M}/api?module=stats&action=coinsupply`]: [200, '{"result":"1"}'],
        [`${M}/api/v2/stats`]: [200, '[]'],
        [`${T}/api/v2/stats`]: [404, 'not found'],
      });
      const { errors } = await run(fetchImpl);
      expect(errors).to.deep.equal([
        `chain 207 explorer ${M}/: answered 301 (redirect to ${M}/home), expected 200 with no redirect`,
        `chain 207 explorer ${M}/api?module=stats&action=coinsupply: answered 200 but not a bare JSON number: "{\\"result\\":\\"1\\"}"`,
        `chain 207 explorer ${M}/api/v2/stats: answered 200 but not a JSON object: "[]"`,
        `chain 206 explorer ${T}/api/v2/stats: answered 404, expected 200 with no redirect`,
      ]);
    });

    it('treats a testnet outage or 5xx as a warning, and as an error under strictTestnet; mainnet always errors', async () => {
      const overrides = {
        [`${T}/`]: new Error('ECONNREFUSED'),
        [`${T}/api?module=stats&action=coinsupply`]: [503, 'down'],
        [`${T}/api/v2/stats`]: [500, ''],
        [`${M}/api/v2/stats`]: new Error('ETIMEDOUT'),
      };
      const loose = await run(fakeFetch(overrides).fetchImpl);
      expect(loose.errors).to.deep.equal([`chain 207 explorer ${M}/api/v2/stats: unreachable: ETIMEDOUT. If the URL is right, this is not an error in the registry: re-run the check.`]);
      expect(loose.warnings).to.deep.equal([
        `chain 206 explorer ${T}/: unreachable: ECONNREFUSED`,
        `chain 206 explorer ${T}/api?module=stats&action=coinsupply: answered 503`,
        `chain 206 explorer ${T}/api/v2/stats: answered 500`,
      ]);
      const strict = await run(fakeFetch(overrides).fetchImpl, { strictTestnet: true });
      expect(strict.errors).to.have.length(4);
      expect(strict.warnings).to.deep.equal([]);
    });
  });
});
