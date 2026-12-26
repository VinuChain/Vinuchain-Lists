/**
 * registry/external-tokens.json: tokens on other chains (VC, VINU, USDT, WBNB on BNB Smart
 * Chain) that VinuChain apps show or price (issue #136).
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { pathToFileURL } = require('url');
const { expect } = require('chai');
const { AbiCoder, keccak256 } = require('ethers');

const { loadRegistry, ROOT } = require('../../scripts/package/load-registry');
const { buildPackage } = require('../../scripts/package/build-package');
const pv = require('../../scripts/validators/package-validator');

const clone = value => JSON.parse(JSON.stringify(value));
const BSC = 56;
const EXPECTED = [
  // Read on BNB Smart Chain (56) at block 141,323,445 on 2026-12-25: symbol(), name(), decimals(), keccak256(eth_getCode).
  { symbol: 'USDT', address: '0x55d398326f99059fF775485246999027B3197955', name: 'Tether USD', codeHash: '0x97a48aa4c129657440dafdacd4c836389734d28cc4a0ca7403e68da660a74a59' },
  { symbol: 'VC', address: '0x2Bf83D080d8Bc4715984e75E5b3D149805d11751', name: 'VinuChain', codeHash: '0x2a8a4557be3b826e3b25987782a963d613531c7370552a2542299814f16500a2' },
  { symbol: 'VINU', address: '0xfEbe8C1eD424DbF688551D4E2267e7A53698F0aa', name: 'Vita Inu', codeHash: '0x70881fc3d1069341c5da1e3e84650285f8b61c4b95b50e9bd78e7c486cfa97d6' },
  { symbol: 'WBNB', address: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c', name: 'Wrapped BNB', codeHash: '0xb7d84205eaaf83ce7b3940c6beaad6d22790255e34a9a2b486aa8cdfff118fe6' },
];

describe('registry/external-tokens.json (#136)', function () {
  this.timeout(60_000); // these copy folders, build the package and start processes, which is slow on a busy machine
  const model = loadRegistry(ROOT);

  it('lists VC, USDT, VINU and WBNB on BNB Smart Chain, sorted by symbol', () => {
    expect(model.external.chains).to.deep.equal([{
      id: BSC,
      name: 'BNB Smart Chain',
      rpcUrls: ['https://bsc-dataseed.bnbchain.org', 'https://bsc-dataseed1.binance.org'],
      explorer: 'https://bscscan.com',
    }]);
    expect(model.external.tokens.map(({ symbol, address, name, codeHash, chainId, decimals }) => ({ symbol, address, name, codeHash, chainId, decimals })))
      .to.deep.equal(EXPECTED.map(t => ({ ...t, chainId: BSC, decimals: 18 })));
    expect(pv.checkRegistry(model, ROOT)).to.deep.equal([]);
  });

  describe('offline checks', () => {
    const withSchemaChange = (change) => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vinu-external-'));
      try {
        for (const dir of ['schemas', 'registry', 'labels']) fs.cpSync(path.join(ROOT, dir), path.join(tmp, dir), { recursive: true });
        const file = path.join(tmp, 'registry', 'external-tokens.json');
        const data = JSON.parse(fs.readFileSync(file, 'utf8'));
        change(data);
        fs.writeFileSync(file, JSON.stringify(data));
        return pv.checkSchemas(tmp).join('\n');
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
    };

    it('schema: rejects a VinuChain chain ID, a bad code hash, a missing field and an explorer with a path', () => {
      expect(withSchemaChange(d => { d.tokens[0].chainId = 207; })).to.match(/external-tokens\.json\/tokens\/0\/chainId/);
      expect(withSchemaChange(d => { d.chains[0].id = 206; })).to.match(/external-tokens\.json\/chains\/0\/id/);
      expect(withSchemaChange(d => { d.tokens[1].codeHash = '0x1234'; })).to.match(/external-tokens\.json\/tokens\/1\/codeHash/);
      expect(withSchemaChange(d => { delete d.tokens[2].decimals; })).to.match(/external-tokens\.json\/tokens\/2.*decimals/);
      expect(withSchemaChange(d => { d.chains[0].explorer = 'https://bscscan.com/'; })).to.match(/external-tokens\.json\/chains\/0\/explorer/);
      for (const bad of ['https://127.0.0.1', 'https://localhost', 'https://..', 'https://x.example:9999999']) {
        expect(withSchemaChange(d => { d.chains[0].explorer = bad; }), bad).to.match(/external-tokens\.json\/chains\/0\/explorer/);
        expect(withSchemaChange(d => { d.chains[0].rpcUrls = [`${bad}/rpc`]; }), bad).to.match(/external-tokens\.json\/chains\/0\/rpcUrls\/0/);
      }
      expect(withSchemaChange(d => { d.chains[0].rpcUrls = ['http://bsc.example']; })).to.match(/external-tokens\.json\/chains\/0\/rpcUrls\/0/);
      expect(withSchemaChange(d => { d.tokens[0].website = 'https://x.example'; })).to.match(/external-tokens\.json\/tokens\/0.*additional/i);
      expect(withSchemaChange(d => { d.tokens[0].codeHash = d.tokens[0].codeHash.toUpperCase().replace('0X', '0x'); })).to.match(/external-tokens\.json\/tokens\/0\/codeHash/);
      expect(withSchemaChange(d => { d.tokens[0].implCodeHash = '0x1234'; })).to.match(/external-tokens\.json\/tokens\/0\/implCodeHash/);
      expect(withSchemaChange(d => { d.tokens[0].implCodeHash = '0x' + 'AB'.repeat(32); })).to.match(/external-tokens\.json\/tokens\/0\/implCodeHash/);
      expect(withSchemaChange(d => { d.tokens[0].implCodeHash = '0x' + 'ab'.repeat(32); })).to.equal('');
      expect(withSchemaChange(() => {})).to.equal('');
    });

    it('rejects an RPC or explorer link that the schema lets through but apps should not open', () => {
      const m = clone(model);
      m.external.chains[0].rpcUrls[1] = 'https://metadata.google.internal';
      m.external.chains[0].explorer = 'https://bscscan.com:8443';
      const errors = pv.checkRegistry(m, ROOT);
      expect(errors).to.have.length(2);
      expect(errors[0]).to.match(/^external chain 56 rpcUrl https:\/\/metadata\.google\.internal hostname is blocked/);
      expect(errors[1]).to.match(/^external chain 56 explorer https:\/\/bscscan\.com:8443 /);
    });

    it('rejects a repeated address or symbol, a chain the file does not describe, and a VinuChain network', () => {
      const m = clone(model);
      m.external.tokens.push({ ...m.external.tokens[0] });
      m.external.tokens.push({ ...m.external.tokens[1], address: '0x0000000000000000000000000000000000000001' });
      m.external.tokens.push({ ...m.external.tokens[2], chainId: 1 });
      m.external.chains.push({ id: 207, name: 'x', rpcUrls: ['https://x.example'], explorer: 'https://x.example' });
      const errors = pv.checkDuplicates(m).join('\n');
      expect(errors).to.include('external token USDT 0x55d398326f99059fF775485246999027B3197955 on 56 duplicates');
      expect(errors).to.include('external token symbol VC on 56 duplicates');
      expect(errors).to.include('external token VINU 0xfEbe8C1eD424DbF688551D4E2267e7A53698F0aa is on chain 1, which registry/external-tokens.json does not describe');
      expect(errors).to.include('external chain 207 is a VinuChain network; its tokens belong in tokens/');
      expect(errors).to.include('external chain 207 has no tokens in registry/external-tokens.json');
    });

    it('rejects a repeated chain, and a repeated address in another case', () => {
      const m = clone(model);
      m.external.chains.push({ ...m.external.chains[0] });
      m.external.tokens.push({ ...m.external.tokens[0], symbol: 'USDT2', address: m.external.tokens[0].address.toLowerCase() });
      const errors = pv.checkDuplicates(m).join('\n');
      expect(errors).to.include('external chain 56 duplicates');
      expect(errors).to.include('external token USDT2 0x55d398326f99059ff775485246999027b3197955 on 56 duplicates');
      expect(pv.checkDuplicates(model)).to.deep.equal([]);
    });

    it('requires EIP-55 checksummed addresses', () => {
      const m = clone(model);
      m.external.tokens[0].address = m.external.tokens[0].address.toLowerCase();
      expect(pv.checkChecksums(m).join('\n')).to.include('external token USDT (chain 56): 0x55d398326f99059ff775485246999027b3197955 is not EIP-55 checksummed');
    });
  });

  describe('built package', () => {
    let lib;
    before(async () => {
      buildPackage();
      lib = await import(pathToFileURL(path.join(ROOT, 'lib', 'tokens.mjs')).href);
    });

    it('exports the external chains and tokens, looked up case-insensitively, apart from VinuChain token status', () => {
      expect(lib.externalChains.map(c => c.id)).to.deep.equal([BSC]);
      expect(lib.externalTokens.map(t => t.symbol)).to.deep.equal(['USDT', 'VC', 'VINU', 'WBNB']);
      expect(lib.externalTokensBySymbol[BSC].VC.address).to.equal('0x2Bf83D080d8Bc4715984e75E5b3D149805d11751');
      expect(lib.getExternalToken(BSC, '0x2bf83d080d8bc4715984e75e5b3d149805d11751').symbol).to.equal('VC');
      expect(lib.getExternalToken(207, '0x2Bf83D080d8Bc4715984e75E5b3D149805d11751')).to.equal(undefined);
      // getToken and getTokenStatus stay VinuChain-only.
      expect(lib.getToken(BSC, '0x2Bf83D080d8Bc4715984e75E5b3D149805d11751')).to.equal(undefined);
      expect(lib.getTokenStatus(BSC, '0x2Bf83D080d8Bc4715984e75E5b3D149805d11751')).to.equal('unknown');
    });
  });

  // The CLI half: the real registry against a fake network. VinuChain RPCs answer code no row
  // pins (errors, exit 1); BSC answers the registry's symbols, names and
  // decimals except VC's symbol, and one placeholder code, so every token's code hash is wrong too.
  describe('validate-package --live', () => {
    const { spawnSync } = require('child_process');
    const preloadSource = (extra = '') => `const { AbiCoder, id } = require(${JSON.stringify(require.resolve('ethers'))});
const coder = AbiCoder.defaultAbiCoder();
const tokens = ${JSON.stringify(model.external.tokens)};
const zero = '0x' + '0'.repeat(64);
const aggregate3 = id('aggregate3((address,bool,bytes)[])').slice(0, 10);
globalThis.fetch = async (url, init) => {
  url = String(url);
  // The explorer checks: every site and API answers.
  if (init.method === 'GET') {
    const body = url.endsWith('coinsupply') ? '1' : url.endsWith('/stats') ? '{}' : '<html></html>';
    return { status: 200, headers: new Map(), text: async () => body };
  }
  const { method, params } = JSON.parse(init.body);
  let result;
  if (url.includes('bsc-dataseed')) {
    if (method === 'eth_chainId') result = '0x38';
    else if (method === 'eth_getStorageAt') result = '0x' + '0'.repeat(64);
    else if (method === 'eth_getCode') result = '0x6000';
    else {
      const t = tokens.find(x => x.address.toLowerCase() === params[0].to.toLowerCase());
      const d = params[0].data;
      result = d === '0x95d89b41' ? coder.encode(['string'], [t.symbol === 'VC' ? 'VC2' : t.symbol])
        : d === '0x06fdde03' ? coder.encode(['string'], [t.name]) : coder.encode(['uint8'], [t.decimals]);
    }
  } else if (method === 'eth_call' && params[0].data.startsWith(aggregate3)) {
    // Multicall3 (the VinuSwap pool reads): one zero word for each inner call.
    const calls = coder.decode(['(address,bool,bytes)[]'], '0x' + params[0].data.slice(10))[0];
    result = coder.encode(['(bool,bytes)[]'], [calls.map(() => [true, zero])]);
  } else {
    result = method === 'eth_chainId' ? (url.includes('testnet') ? '0xce' : '0xcf')
      : method === 'eth_getCode' ? '0x6000' : '0x' + '0'.repeat(64);
  }
  return { ok: true, status: 200, headers: new Map(), text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result }) };
};
${extra}`;
    const cli = (extra, extraEnv = {}) => {
      const preload = path.join(os.tmpdir(), `vinu-fake-bsc-${process.pid}-${Date.now()}.js`);
      fs.writeFileSync(preload, preloadSource(extra));
      try {
        const env = { ...process.env, PACKAGE_LIVE_PACE_MS: '0', ONCHAIN_RPC_MAX_RETRIES: '0', ONCHAIN_RPC_RETRY_BASE_MS: '1', ...extraEnv };
        delete env.VINUCHAIN_MAINNET_RPC_URL;
        delete env.VINUCHAIN_TESTNET_RPC_URL;
        delete env.ONCHAIN_STRICT_TESTNET;
        return spawnSync(process.execPath, ['-r', preload, path.join(ROOT, 'scripts', 'validate-package.js'), '--live'], { cwd: ROOT, encoding: 'utf8', env });
      } finally {
        fs.rmSync(preload, { force: true });
      }
    };

    it('reports the external-token errors with the others and exits 1', () => {
      const result = cli();
      expect(result.status, result.stderr).to.equal(1);
      expect(result.stderr).to.include(`FAIL external token VC ${EXPECTED[1].address} (chain 56): symbol() is "VC2", registry says "VC"`);
      expect(result.stderr).to.match(/FAIL .*pinned codeHash/);
    });

    it('compares the rows with REGISTRY_BASE, and annotates what was not checked (review finding E)', () => {
      const down = `const up = globalThis.fetch;
globalThis.fetch = async (url, init) => { if (String(url).includes('bsc-dataseed')) throw new Error('ECONNREFUSED'); return up(url, init); };`;
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-base-'));
      try {
        const output = path.join(dir, 'output');
        for (const name of ['tokens', 'contracts', 'registry']) fs.cpSync(path.join(ROOT, name), path.join(dir, name), { recursive: true });
        const same = cli(down, { REGISTRY_BASE: dir });
        expect(same.stderr).to.match(/^WARN external chain 56 .*4 token\(s\) not checked/m).and.not.include('this change adds');
        const file = path.join(dir, 'registry', 'external-tokens.json');
        const contents = JSON.parse(fs.readFileSync(file, 'utf8'));
        contents.tokens = contents.tokens.filter(t => t.symbol !== 'VC');
        fs.writeFileSync(file, JSON.stringify(contents));
        const adds = cli(down, { REGISTRY_BASE: dir, GITHUB_ACTIONS: 'true', GITHUB_OUTPUT: output });
        expect(adds.stderr).to.match(/^FAIL external chain 56 .*this change adds or edits VC, which could not be read/m);
        expect(adds.stderr).to.match(/^WARN external chain 56 .*4 token\(s\) not checked/m);
        expect(adds.stdout).to.match(/^::warning title=Not checked::external chain 56 .*4 token\(s\) not checked/m);
        expect(JSON.parse(fs.readFileSync(output, 'utf8').slice('unchecked='.length)).pop()).to.include('4 token(s) not checked');
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });

    it('prints the VinuChain and explorer errors found before a failure in the external check, then the failure', () => {
      const pvPath = JSON.stringify(require.resolve('../../scripts/validators/package-validator'));
      // The mainnet explorer redirects, so its error must be found first and survive the failure.
      const result = cli(`require(${pvPath}).checkExternalTokensLive = async () => { throw new Error('boom'); };
const answer = globalThis.fetch;
globalThis.fetch = async (url, init) => (String(url) === 'https://mainnet.vinuexplorer.org/'
  ? { status: 301, headers: new Map([['location', 'https://example.org/']]), text: async () => '' } : answer(url, init));`);
      const lines = result.stderr.split(/\r?\n/);
      const fatal = lines.findIndex(l => l.startsWith('FATAL'));
      expect(result.status, result.stderr).to.equal(2);
      const found = lines.slice(0, fatal).join('\n');
      expect(found).to.match(/FAIL .*pinned codeHash/);
      expect(found).to.include('FAIL chain 207 explorer https://mainnet.vinuexplorer.org/: answered 301');
      expect(lines[fatal]).to.equal('FATAL while checking the external-chain tokens: boom');
      expect(lines[fatal + 1]).to.equal('The external-chain token check did not finish.');
    });
  });

  describe('checkExternalTokensLive', () => {
    const coder = AbiCoder.defaultAbiCoder();
    const [RPC1, RPC2] = model.external.chains[0].rpcUrls;
    const ZERO = '0x' + '0'.repeat(64);
    const IMPL = '0x1111111111111111111111111111111111111111';
    const CODE = { [EXPECTED[0].address.toLowerCase()]: '0x6001', [IMPL]: '0x6009' };
    // A fake BSC RPC that serves the registry's own values unless told otherwise, and records
    // each call. `fail(url, method, params, n)` may return a response ([status, body]) or throw
    // to replace the answer; n counts that URL's calls.
    const fakeFetch = ({ chainIds = {}, overrides = {}, slots = {}, fail } = {}) => {
      const calls = [];
      const fetchImpl = async (url, init) => {
        const { method, params } = JSON.parse(init.body);
        calls.push({ url, method, params, init });
        const custom = fail && fail(url, method, params, calls.filter(c => c.url === url).length);
        // Retry-After 0 keeps the retries of a rate limit instant.
        if (custom) return { status: custom[0], headers: { get: () => '0' }, text: async () => custom[1] };
        let result;
        if (method === 'eth_chainId') result = chainIds[url] || '0x38';
        else if (method === 'eth_getCode') result = overrides.code?.[params[0].toLowerCase()] ?? CODE[params[0].toLowerCase()] ?? '0x6000';
        else if (method === 'eth_getStorageAt') result = slots[params[0].toLowerCase()] ?? ZERO;
        else if (method === 'eth_call') {
          const t = model.external.tokens.find(x => x.address.toLowerCase() === params[0].to.toLowerCase());
          const o = overrides[t.symbol] || {};
          const data = params[0].data;
          if (data === '0x95d89b41') result = coder.encode(['string'], [o.symbol ?? t.symbol]);
          else if (data === '0x06fdde03') result = coder.encode(['string'], [o.name ?? t.name]);
          else result = coder.encode(['uint8'], [o.decimals ?? t.decimals]);
        }
        return { status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result }) };
      };
      return { fetchImpl, calls };
    };
    // Code hashes that match the fake code, so only the overridden fields differ.
    const fakeModel = () => {
      const m = clone(model);
      for (const t of m.external.tokens) t.codeHash = keccak256(CODE[t.address.toLowerCase()] || '0x6000');
      return m;
    };
    // `retries` is the RETRY lines, which go to stderr through console.warn.
    const run = async (m, fetchImpl, options = {}) => {
      const warnings = [];
      const logs = [];
      const stderr = [];
      const saved = console.warn;
      console.warn = line => stderr.push(String(line));
      try {
        const errors = await pv.checkExternalTokensLive(m, { fetchImpl, warn: w => warnings.push(w), log: l => logs.push(l), ...options });
        return { errors, warnings, oks: logs.filter(l => l.startsWith('ok   external token')), retries: stderr.filter(l => l.startsWith('RETRY ')) };
      } finally {
        console.warn = saved;
      }
    };
    const okLines = EXPECTED.map(t => `ok   external token ${t.symbol} ${t.address} (chain 56)`);
    const tokenReadsTo = (calls, url) => calls.filter(c => c.url === url && c.method !== 'eth_chainId');

    it('probes every RPC, reads each token and logs it ok when it reads as the registry says', async () => {
      const { fetchImpl, calls } = fakeFetch();
      const r = await run(fakeModel(), fetchImpl);
      expect(r.errors).to.deep.equal([]);
      expect(r.warnings).to.deep.equal([]);
      expect(r.oks).to.deep.equal(okLines);
      expect(calls.filter(c => c.method === 'eth_chainId').map(c => c.url)).to.deep.equal([RPC1, RPC2]);
      // Code, symbol, name, decimals and the EIP-1967 slot, all from the first RPC.
      expect(tokenReadsTo(calls, RPC1)).to.have.length(4 * 5);
      expect(tokenReadsTo(calls, RPC2)).to.have.length(0);
      for (const c of calls) expect(c.init.signal).to.be.an.instanceOf(AbortSignal);
    });

    it('reports a code hash, symbol, name or decimals mismatch, and an address with no code', async () => {
      const r = await run(fakeModel(), fakeFetch({ overrides: {
        VC: { symbol: 'VC2', name: 'Other' },
        VINU: { decimals: 9 },
        code: { [EXPECTED[3].address.toLowerCase()]: '0x', [EXPECTED[0].address.toLowerCase()]: '0x6002' },
      } }).fetchImpl);
      expect(r.errors).to.deep.equal([
        `external token USDT ${EXPECTED[0].address} (chain 56): code hash ${keccak256('0x6002')}, registry says ${keccak256('0x6001')}`,
        `external token VC ${EXPECTED[1].address} (chain 56): symbol() is "VC2", registry says "VC"`,
        `external token VC ${EXPECTED[1].address} (chain 56): name() is "Other", registry says "VinuChain"`,
        `external token VINU ${EXPECTED[2].address} (chain 56): decimals() is 9, registry says 18`,
        `external token WBNB ${EXPECTED[3].address} (chain 56): no code at the address`,
      ]);
      expect(r.oks).to.deep.equal([]);
    });

    it('rejects an RPC on the wrong chain, wherever it is listed, and reads the tokens from the others', async () => {
      const first = fakeFetch({ chainIds: { [RPC1]: '0x1' } });
      const r1 = await run(fakeModel(), first.fetchImpl);
      expect(r1.errors).to.deep.equal([`external chain 56 rpcUrl ${RPC1}: answers chain 1`]);
      expect(r1.warnings).to.deep.equal([]);
      expect(r1.oks).to.deep.equal(okLines);
      expect(tokenReadsTo(first.calls, RPC1)).to.have.length(0);
      expect(tokenReadsTo(first.calls, RPC2)).to.have.length(4 * 5);

      const second = fakeFetch({ chainIds: { [RPC2]: '0x1' } });
      const r2 = await run(fakeModel(), second.fetchImpl);
      expect(r2.errors).to.deep.equal([`external chain 56 rpcUrl ${RPC2}: answers chain 1`]);
      expect(r2.oks).to.deep.equal(okLines);
    });

    it('warns about an unreachable RPC and reads from the other', async () => {
      const { fetchImpl, calls } = fakeFetch({ fail: (url) => { if (url === RPC1) throw new Error('ECONNREFUSED'); } });
      const r = await run(fakeModel(), fetchImpl);
      expect(r.errors).to.deep.equal([]);
      expect(r.warnings).to.deep.equal([`external chain 56 rpcUrl ${RPC1} unreachable: ECONNREFUSED`]);
      expect(r.oks).to.deep.equal(okLines);
      expect(tokenReadsTo(calls, RPC2)).to.have.length(4 * 5);
    });

    const noUsable = why => `external chain 56 (BNB Smart Chain): no usable RPC (${why}), 4 token(s) not checked (USDT, VC, VINU, WBNB)`;
    const LIMITED = 'rate-limited after 3 retries';

    it('warns, without errors, when no RPC of the chain answers', async () => {
      const r = await run(fakeModel(), fakeFetch({ fail: () => { throw new Error('ECONNREFUSED'); } }).fetchImpl);
      expect(r.errors).to.deep.equal([]);
      expect(r.warnings).to.have.length(3);
      expect(r.warnings[2]).to.equal(noUsable('unreachable'));
    });

    it('names the unchecked tokens when no RPC is usable, whether down or on the wrong chain', async () => {
      const mixed = await run(fakeModel(), fakeFetch({ chainIds: { [RPC1]: '0x1' }, fail: (url) => { if (url === RPC2) throw new Error('ECONNREFUSED'); } }).fetchImpl);
      expect(mixed.errors).to.deep.equal([`external chain 56 rpcUrl ${RPC1}: answers chain 1`]);
      expect(mixed.warnings).to.deep.equal([`external chain 56 rpcUrl ${RPC2} unreachable: ECONNREFUSED`, noUsable('on another chain, unreachable')]);
      const wrong = await run(fakeModel(), fakeFetch({ chainIds: { [RPC1]: '0x1', [RPC2]: '0x2' } }).fetchImpl);
      expect(wrong.errors).to.deep.equal([`external chain 56 rpcUrl ${RPC1}: answers chain 1`, `external chain 56 rpcUrl ${RPC2}: answers chain 2`]);
      expect(wrong.warnings).to.deep.equal([noUsable('on another chain')]);
    });

    it('logs a rate-limited probe as rate-limited, and reads the tokens from the other RPC', async () => {
      const limited = await run(fakeModel(), fakeFetch({ fail: (url, method) => (url === RPC1 && method === 'eth_chainId'
        ? [200, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'backoff' } })] : undefined) }).fetchImpl);
      expect(limited.errors).to.deep.equal([]);
      expect(limited.warnings).to.deep.equal([`external chain 56 rpcUrl ${RPC1} ${LIMITED}: eth_chainId: RPC error -32005: backoff`]);
      expect(limited.oks).to.deep.equal(okLines);
      const http = await run(fakeModel(), fakeFetch({ fail: (url, method) => (url === RPC1 && method === 'eth_chainId' ? [429, 'slow down'] : undefined) }).fetchImpl);
      expect(http.warnings).to.deep.equal([`external chain 56 rpcUrl ${RPC1} ${LIMITED}: eth_chainId: HTTP 429`]);
    });

    it('says when a request timed out, with the default 10 s timeout', async () => {
      const timeout = () => { throw new DOMException('The operation was aborted due to timeout', 'TimeoutError'); };
      const r = await run(fakeModel(), fakeFetch({ fail: timeout }).fetchImpl);
      expect(r.warnings[0]).to.equal(`external chain 56 rpcUrl ${RPC1} unreachable: eth_chainId timed out after 10000ms`);
    });

    // After the chain ID probe, the first RPC fails on its 6th call (USDT's slot read) and from
    // then on: with a 429 status whose body would otherwise read as "no code", a JSON-RPC error
    // that is not a revert, a body that is not a usable JSON-RPC answer, a malformed slot, or a
    // dropped connection. A failure that asking again can clear is retried three times first. The
    // token is read again, and the rest too, from the second, which stays in use (the first is not
    // asked again), and the handover is a warning.
    for (const [kind, answer] of [
      ['an HTTP 429', () => [429, JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x' })]],
      ['a JSON-RPC error with code 429', () => [200, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: 429, message: 'slow down' } })]],
      ['a node-side JSON-RPC error (-32603)', () => [200, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'Internal error' } })]],
      ['a JSON-RPC "header not found" error', () => [200, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'header not found' } })]],
      ['a node-side error whose data is not about execution', () => [200, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'header not found', data: '0x1234' } })]],
      ['a JSON object with no result', () => [200, '{}']],
      ['a null result', () => [200, JSON.stringify({ jsonrpc: '2.0', id: 1, result: null })]],
      ['a JSON null body', () => [200, 'null']],
      ['a slot that is not 32 bytes', () => [200, JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x' })]],
      ['a JSON-RPC rate-limit error (code -32005)', () => [200, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'backoff' } })]],
      ['a JSON-RPC error saying "Too Many Requests"', () => [200, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'Too Many Requests' } })]],
      ['a body that is not JSON', () => [200, '<html>busy</html>']],
      ['an HTTP 500', () => [500, '']],
      ['a dropped connection', () => { throw new Error('ECONNRESET'); }],
    ]) {
      it(`moves to the next RPC when one fails partway with ${kind}`, async () => {
        const { fetchImpl, calls } = fakeFetch({ fail: (url, method, params, n) => (url === RPC1 && n >= 6 ? answer() : undefined) });
        const r = await run(fakeModel(), fetchImpl);
        expect(r.errors).to.deep.equal([]);
        expect(r.warnings).to.have.length(1);
        expect(r.warnings[0].startsWith(`external chain 56 rpcUrl ${RPC1} failed reading USDT (`), r.warnings[0]).to.equal(true);
        expect(r.warnings[0].endsWith(`); continuing with ${RPC2}`), r.warnings[0]).to.equal(true);
        expect(r.oks).to.deep.equal(okLines);
        const retried = /HTTP [45]|code 429|-32005|Too Many Requests|-32603|header not found|about execution|not JSON|dropped/.test(kind) ? 3 : 0;
        expect(r.retries).to.have.length(retried);
        expect(tokenReadsTo(calls, RPC1)).to.have.length(5 + retried);
        expect(tokenReadsTo(calls, RPC2)).to.have.length(4 * 5);
      });
    }

    it('moves to the next RPC when one answers code that is not well-formed hex', async () => {
      const { fetchImpl, calls } = fakeFetch({ fail: (url, method) => (url === RPC1 && method === 'eth_getCode' ? [200, JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x600' })] : undefined) });
      const r = await run(fakeModel(), fetchImpl);
      expect(r.errors).to.deep.equal([]);
      expect(r.warnings).to.deep.equal([`external chain 56 rpcUrl ${RPC1} failed reading USDT (eth_getCode: malformed result "0x600"); continuing with ${RPC2}`]);
      expect(r.oks).to.deep.equal(okLines);
      expect(tokenReadsTo(calls, RPC2)).to.have.length(4 * 5);
    });

    // Every RPC failing on a token's reads: an outage, or a rate limit that outlasts the retries, is
    // a warning that says which; a JSON-RPC error that is not a rate limit, on every RPC, is an error.
    const everyRpc = answer => fakeFetch({ fail: (url, method) => (method !== 'eth_chainId' ? answer() : undefined) }).fetchImpl;
    for (const [kind, answer] of [
      ['HTTP 429', () => [429, '']],
      ['code -32005', () => [200, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'backoff' } })]],
      ['code 429', () => [200, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: 429, message: 'slow' } })]],
      ['"rate limited"', () => [200, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'rate limited' } })]],
      ['"rate-limit reached"', () => [200, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'rate-limit reached' } })]],
      ['"daily limit exceeded"', () => [200, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'daily limit exceeded' } })]],
      ['"capacity exceeded"', () => [200, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'capacity exceeded' } })]],
      ['"Rate limit exceeded, please try again later"', () => [200, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'Rate limit exceeded, please try again later' } })]],
      ['a rate limit in the body of a 403', () => [403, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32029, message: 'Too many requests, please slow down' } })]],
      ['"Too Many Requests"', () => [200, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'Too Many Requests' } })]],
    ]) {
      it(`warns that the tokens were not checked when every RPC is still rate-limited after the retries (${kind})`, async () => {
        const r = await run(fakeModel(), everyRpc(answer));
        expect(r.retries).to.have.length(6);
        expect(r.errors).to.deep.equal([]);
        expect(r.warnings).to.have.length(2);
        expect(r.warnings[1]).to.match(/^external chain 56 \(BNB Smart Chain\): every RPC failed partway \(rate-limited after 3 retries\), 4 token\(s\) not checked \(USDT, VC, VINU, WBNB\)/);
      });
    }

    it('still reports wrong data as an error when it is read after a rate limit', async () => {
      const { fetchImpl } = fakeFetch({ overrides: { VC: { symbol: 'VC2' } }, fail: url => (url === RPC1 ? [429, ''] : undefined) });
      const r = await run(fakeModel(), fetchImpl);
      expect(r.errors).to.deep.equal([`external token VC ${EXPECTED[1].address} (chain 56): symbol() is "VC2", registry says "VC"`]);
      expect(r.warnings).to.deep.equal([`external chain 56 rpcUrl ${RPC1} ${LIMITED}: eth_chainId: HTTP 429`]);
    });

    it('names both reasons when one RPC is rate-limited and the other is down', async () => {
      const down = () => { throw new Error('ECONNREFUSED'); };
      for (const [first, second, why] of [[() => [429, ''], down, `${LIMITED}, unreachable`], [down, () => [429, ''], `unreachable, ${LIMITED}`]]) {
        const answer = url => (url === RPC1 ? first() : second());
        const probe = await run(fakeModel(), fakeFetch({ fail: answer }).fetchImpl);
        expect(probe.errors).to.deep.equal([]);
        expect(probe.warnings[2]).to.equal(noUsable(why));
        const partway = await run(fakeModel(), fakeFetch({ fail: (url, method) => (method === 'eth_chainId' ? undefined : answer(url)) }).fetchImpl);
        expect(partway.errors).to.deep.equal([]);
        expect(partway.warnings[1]).to.include(`every RPC failed partway (${why}), 4 token(s) not checked`);
      }
    });

    it('passes without a handover after one rate limit, and logs the retry', async () => {
      for (const [reason, answer] of [
        ['HTTP 429', [429, '']],
        ['JSON-RPC error -32005', [200, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32005, message: 'backoff' } })]],
      ]) {
        let limited = 0;
        const { fetchImpl, calls } = fakeFetch({ fail: (url, method) => (method === 'eth_getCode' && ++limited === 1 ? answer : undefined) });
        const r = await run(fakeModel(), fetchImpl);
        expect([r.errors, r.warnings], reason).to.deep.equal([[], []]);
        expect(r.oks, reason).to.deep.equal(okLines);
        expect(r.retries, reason).to.deep.equal([`RETRY 1/3 eth_getCode at ${RPC1}: ${reason}, waiting 0 ms`]);
        expect(tokenReadsTo(calls, RPC2), reason).to.deep.equal([]);
      }
    });

    it('does not take another limit, or a 429 inside a number, for a rate limit', async () => {
      for (const message of ['block gas limit exceeded', 'header 14290 not found', 'timestamp 1766429429 is in the future']) {
        const r = await run(fakeModel(), fakeFetch({ fail: url => (url === RPC1 ? [200, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message } })] : undefined) }).fetchImpl);
        expect(r.warnings, message).to.deep.equal([`external chain 56 rpcUrl ${RPC1} refused: eth_chainId: RPC error -32000: ${message}`]);
      }
    });

    for (const [kind, answer] of [
      ['-32603 Internal error', () => [200, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'Internal error' } })]],
      ['-32000 header not found', () => [200, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'header not found' } })]],
    ]) {
      it(`reports an error when every RPC refuses with ${kind}`, async () => {
        const r = await run(fakeModel(), everyRpc(answer));
        expect(r.errors).to.have.length(1);
        expect(r.errors[0]).to.match(/^external chain 56 \(BNB Smart Chain\): every RPC failed partway \(refused\), 4 token\(s\) not checked \(USDT, VC, VINU, WBNB\)/);
        expect(r.warnings).to.have.length(1);
      });
    }

    // A firewall in front of another chain's public RPCs must not block every pull request.
    it('warns when every RPC answers HTTP 403 without a JSON-RPC error, at the probe or partway (review finding M)', async () => {
      const probe = await run(fakeModel(), fakeFetch({ fail: () => [403, '<html></html>'] }).fetchImpl);
      expect(probe.errors).to.deep.equal([]);
      expect(probe.warnings[2]).to.equal(noUsable('unreachable'));
      expect(probe.retries).to.deep.equal([]);
      const partway = await run(fakeModel(), everyRpc(() => [403, '<html></html>']));
      expect(partway.errors).to.deep.equal([]);
      expect(partway.warnings[1]).to.include('every RPC failed partway (unreachable), 4 token(s) not checked');
    });

    it('reads every token from the same RPC after one dropped connection (review finding L)', async () => {
      let drops = 0;
      const r = await run(fakeModel(), fakeFetch({ fail: (url, method) => { if (method === 'eth_getCode' && drops++ === 0) throw new Error('ECONNRESET'); } }).fetchImpl);
      expect([r.errors, r.warnings]).to.deep.equal([[], []]);
      expect(r.oks).to.deep.equal(okLines);
      expect(r.retries).to.have.length(1);
    });

    // Mixed failures: any outage on the chain (an HTTP error, a dropped probe) keeps it a warning.
    const REFUSE = [200, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32603, message: 'Internal error' } })];
    for (const [kind, fail] of [
      // RPC1 reads USDT, then 503 at VC's code read (call 7); RPC2 refuses at once.
      ['503 on one token, then a refusal on the next', (url, method, params, n) => (method === 'eth_chainId' ? undefined : url === RPC1 ? (n >= 7 ? [503, 'down'] : undefined) : REFUSE)],
      ['a refusal on RPC1, then 503 on RPC2, for the same token', (url, method) => (method === 'eth_chainId' ? undefined : url === RPC1 ? REFUSE : [503, 'down'])],
      ['RPC1 down at the probe, RPC2 refusing', (url, method) => { if (url === RPC1) throw new Error('ECONNREFUSED'); return method === 'eth_chainId' ? undefined : REFUSE; }],
    ]) {
      it(`warns, without errors, when every RPC fails but not every failure is a refusal: ${kind}`, async () => {
        const r = await run(fakeModel(), fakeFetch({ fail }).fetchImpl);
        expect(r.errors).to.deep.equal([]);
        expect(r.warnings[r.warnings.length - 1]).to.match(/^external chain 56 \(BNB Smart Chain\): every RPC failed partway \([^)]+\), \d token\(s\) not checked/);
      });
    }

    it('reports an error when every RPC refuses the chain ID probe, and a warning when one is down', async () => {
      const refused = await run(fakeModel(), fakeFetch({ fail: () => [200, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'method not found' } })] }).fetchImpl);
      expect(refused.errors).to.deep.equal([`${noUsable('refused')}. If the URL is right, this is not an error in the registry: re-run the check.`]);
      expect(refused.warnings).to.deep.equal([RPC1, RPC2].map(u => `external chain 56 rpcUrl ${u} refused: eth_chainId: RPC error -32601: method not found`));
      const mixed = await run(fakeModel(), fakeFetch({ fail: (url) => { if (url === RPC1) throw new Error('ECONNREFUSED'); return [200, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: -32601, message: 'method not found' } })]; } }).fetchImpl);
      expect(mixed.errors).to.deep.equal([]);
      expect(mixed.warnings[2]).to.equal(noUsable('unreachable, refused'));
    });

    // Review finding E: an unread row is a warning, unless the change being checked adds or edits it.
    it('fails when a row or RPC URL that the change adds or edits could not be read, and only then', async () => {
      const m = fakeModel();
      const down = [() => { throw new Error('ECONNREFUSED'); }, () => [429, ''], () => [503, ''], () => [403, '']];
      const VC = key => key === `56 VC ${EXPECTED[1].address.toLowerCase()}`;
      for (const fail of down) expect((await run(m, fakeFetch({ fail }).fetchImpl)).errors).to.deep.equal([]);
      const unread = 'external chain 56 (BNB Smart Chain): this change adds or edits VC, which could not be read, and nothing else checks such a row on chain: re-run the check';
      for (const fail of down) {
        const r = await run(m, fakeFetch({ fail }).fetchImpl, { isNew: VC });
        expect(r.errors).to.deep.equal([unread]);
        expect(r.warnings[2]).to.include('4 token(s) not checked (USDT, VC, VINU, WBNB)');
      }
      const partway = await run(m, fakeFetch({ fail: (url, method) => (method === 'eth_chainId' ? undefined : [503, '']) }).fetchImpl, { isNew: VC });
      expect(partway.errors).to.deep.equal([unread]);
      // Read from the second RPC, it is checked after all.
      expect((await run(m, fakeFetch({ fail: url => (url === RPC1 ? [503, ''] : undefined) }).fetchImpl, { isNew: VC })).errors).to.deep.equal([]);
      // VC is read before the RPCs fail: only the later rows are unread, and the change does not touch those.
      const later = await run(m, fakeFetch({ fail: (url, method, params, n) => (method !== 'eth_chainId' && (url === RPC2 || n >= 12) ? [503, ''] : undefined) }).fetchImpl, { isNew: VC });
      expect(later.errors).to.deep.equal([]);
      expect(later.warnings[1]).to.include('2 token(s) not checked (VINU, WBNB)');

      const newUrl = await run(m, fakeFetch({ fail: url => (url === RPC2 ? [503, ''] : undefined) }).fetchImpl, { isNew: key => key === `56 ${RPC2} ` });
      expect(newUrl.errors).to.have.length(1);
      expect(newUrl.errors[0]).to.include(`rpcUrl ${RPC2} unreachable: eth_chainId: HTTP 503. This change adds this URL`);
      expect(newUrl.oks).to.deep.equal(okLines);
    });

    // A failed execution is the token's, whatever the code or wording: an error on that token,
    // no handover, and the other tokens still read.
    for (const [kind, error] of [
      ['code -32000 "execution reverted"', { code: -32000, message: 'execution reverted' }],
      ['"VM Exception: REVERT", in capitals', { code: -32000, message: 'VM Exception: REVERT' }],
      ['code -32015 "VM execution error."', { code: -32015, message: 'VM execution error.' }],
      ['code 3 without the word revert', { code: 3, message: 'execution failed' }],
      ['"invalid opcode: INVALID"', { code: -32000, message: 'invalid opcode: INVALID' }],
      ['"invalid jump destination"', { code: -32000, message: 'invalid jump destination' }],
      ['"out of gas"', { code: -32000, message: 'out of gas' }],
      ['"stack underflow"', { code: -32000, message: 'stack underflow (0 <=> 1)' }],
      ['"stack overflow"', { code: -32000, message: 'stack overflow (1024 <=> 1024)' }],
      ['"stack limit reached"', { code: -32000, message: 'stack limit reached 1024 (1023)' }],
      ['"return data out of bounds"', { code: -32000, message: 'return data out of bounds' }],
      ['"gas uint64 overflow"', { code: -32000, message: 'gas uint64 overflow' }],
      ['a revert named only in data', { code: -32000, message: 'VM execution error.', data: 'Reverted 0x' }],
    ]) {
      it(`reports a failed execution (${kind}) as an error on that token, without a handover`, async () => {
        const { fetchImpl, calls } = fakeFetch({ fail: (url, method, params) => (method === 'eth_call' && params[0].to === EXPECTED[1].address && params[0].data === '0x95d89b41'
          ? [200, JSON.stringify({ jsonrpc: '2.0', id: 1, error })] : undefined) });
        const r = await run(fakeModel(), fetchImpl);
        expect(r.errors).to.deep.equal([`external token VC ${EXPECTED[1].address} (chain 56): eth_call: RPC error ${error.code}: ${error.message}${error.data ? ` (${error.data})` : ''}`]);
        expect(r.warnings).to.deep.equal([]);
        expect(r.oks).to.deep.equal([okLines[0], okLines[2], okLines[3]]);
        expect(tokenReadsTo(calls, RPC2)).to.have.length(0);
      });
    }

    it('reads an error that is not an object: its text is kept, and it is never a refusal', async () => {
      const every = error => fakeFetch({ fail: () => [200, JSON.stringify({ error })] }).fetchImpl;
      const limited = await run(fakeModel(), every('rate limit exceeded'));
      expect(limited.errors).to.deep.equal([]);
      expect(limited.warnings).to.deep.equal([...[RPC1, RPC2].map(u => `external chain 56 rpcUrl ${u} ${LIMITED}: eth_chainId: RPC error rate limit exceeded`), noUsable(LIMITED)]);
      const down = await run(fakeModel(), every(['backend', 'down']));
      expect(down.errors).to.deep.equal([]);
      expect(down.warnings[0]).to.equal(`external chain 56 rpcUrl ${RPC1} unreachable: eth_chainId: RPC error ["backend","down"]`);
      const reverted = await run(fakeModel(), fakeFetch({ fail: (url, method, params) => (method === 'eth_call' && params[0].to === EXPECTED[1].address
        ? [200, JSON.stringify({ error: 'execution reverted' })] : undefined) }).fetchImpl);
      expect(reverted.errors).to.deep.equal([`external token VC ${EXPECTED[1].address} (chain 56): eth_call: RPC error execution reverted`]);
    });

    it('reports a revert as an error even when its message mentions a limit', async () => {
      const r = await run(fakeModel(), fakeFetch({ fail: (url, method, params) => (method === 'eth_call' && params[0].to === EXPECTED[1].address
        ? [200, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted: daily limit exceeded' } })] : undefined) }).fetchImpl);
      expect(r.errors).to.deep.equal([`external token VC ${EXPECTED[1].address} (chain 56): eth_call: RPC error 3: execution reverted: daily limit exceeded`]);
      expect(r.warnings).to.deep.equal([]);
      expect(r.oks).to.deep.equal([okLines[0], okLines[2], okLines[3]]);
    });

    it('reports an undecodable answer as an error on that token', async () => {
      const r = await run(fakeModel(), fakeFetch({ fail: (url, method, params) => (method === 'eth_call' && params[0].to === EXPECTED[2].address && params[0].data === '0x313ce567'
        ? [200, JSON.stringify({ jsonrpc: '2.0', id: 1, result: '0x' })] : undefined) }).fetchImpl);
      expect(r.errors).to.have.length(1);
      expect(r.errors[0]).to.match(new RegExp(`^external token VINU ${EXPECTED[2].address} \\(chain 56\\): undecodable answer: `));
      expect(r.oks).to.deep.equal([okLines[0], okLines[1], okLines[3]]);
    });

    it('reports a 32-byte slot that is not an address as an error, without a handover', async () => {
      const r = await run(fakeModel(), fakeFetch({ slots: { [EXPECTED[3].address.toLowerCase()]: '0x' + 'ff'.repeat(32) } }).fetchImpl);
      expect(r.errors).to.have.length(1);
      expect(r.errors[0]).to.match(new RegExp(`^external token WBNB ${EXPECTED[3].address} \\(chain 56\\): malformed EIP-1967 implementation slot value`));
      expect(r.warnings).to.deep.equal([]);
    });

    it('warns and names the tokens not checked when every RPC fails partway', async () => {
      const { fetchImpl } = fakeFetch({ fail: (url, method, params, n) => {
        // RPC1 fails at VC's code read (after USDT), RPC2 at once.
        if (method !== 'eth_chainId' && (url === RPC2 || n >= 7)) return [503, 'down'];
        return undefined;
      } });
      const r = await run(fakeModel(), fetchImpl);
      expect(r.errors).to.deep.equal([]);
      expect(r.oks).to.deep.equal([okLines[0]]);
      expect(r.warnings).to.have.length(2);
      expect(r.warnings[0]).to.equal(`external chain 56 rpcUrl ${RPC1} failed reading VC (eth_getCode: HTTP 503); continuing with ${RPC2}`);
      expect(r.warnings[1]).to.match(/^external chain 56 \(BNB Smart Chain\): every RPC failed partway \(unreachable\), 3 token\(s\) not checked \(VC, VINU, WBNB\): .*eth_getCode: HTTP 503.*eth_getCode: HTTP 503$/);
    });

    it('reports a revert as an error on that token, without moving to another RPC', async () => {
      const { fetchImpl, calls } = fakeFetch({ fail: (url, method, params) => (method === 'eth_call' && params[0].to === EXPECTED[2].address && params[0].data === '0x06fdde03'
        ? [200, JSON.stringify({ jsonrpc: '2.0', id: 1, error: { code: 3, message: 'execution reverted' } })] : undefined) });
      const r = await run(fakeModel(), fetchImpl);
      expect(r.errors).to.deep.equal([`external token VINU ${EXPECTED[2].address} (chain 56): eth_call: RPC error 3: execution reverted`]);
      expect(r.warnings).to.deep.equal([]);
      expect(r.oks).to.deep.equal([okLines[0], okLines[1], okLines[3]]);
      expect(tokenReadsTo(calls, RPC2)).to.have.length(0);
    });

    it('fails a proxy token unless it pins its implementation, and an implCodeHash on a non-proxy', async () => {
      const slot = '0x' + IMPL.slice(2).padStart(64, '0');
      const fake = () => fakeFetch({ slots: { [EXPECTED[1].address.toLowerCase()]: slot } }).fetchImpl;
      const unpinned = await run(fakeModel(), fake());
      expect(unpinned.errors).to.deep.equal([`external token VC ${EXPECTED[1].address} (chain 56): is an EIP-1967 proxy (implementation ${IMPL}); pin its code as implCodeHash`]);

      const pinned = fakeModel();
      pinned.external.tokens[1].implCodeHash = keccak256('0x6009');
      expect((await run(pinned, fake())).errors).to.deep.equal([]);

      pinned.external.tokens[1].implCodeHash = keccak256('0x6008');
      expect((await run(pinned, fake())).errors).to.deep.equal([`external token VC ${EXPECTED[1].address} (chain 56): implementation ${IMPL} code hash ${keccak256('0x6009')}, registry says ${keccak256('0x6008')}`]);

      const stray = fakeModel();
      stray.external.tokens[2].implCodeHash = keccak256('0x6009');
      expect((await run(stray, fakeFetch().fetchImpl)).errors).to.deep.equal([`external token VINU ${EXPECTED[2].address} (chain 56): has implCodeHash, but its EIP-1967 implementation slot is zero`]);
    });
  });
});
