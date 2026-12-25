/**
 * labels/labels.json: names for VinuChain addresses that are not tokens, contract rows or VinuSwap
 * pools, such as a project's wallet (issue #139). Validated by `npm run validate` and
 * validate:package, never built into the package.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { expect } = require('chai');

const { loadRegistry, ROOT } = require('../../scripts/package/load-registry');
const pv = require('../../scripts/validators/package-validator');

const clone = value => JSON.parse(JSON.stringify(value));
const WALLET = '0x4A1Bd7925cEc0A091457E8D6772d614E10069ffd';

describe('labels/labels.json (#139)', function () {
  this.timeout(60_000); // these copy folders, which is slow on a busy machine
  const model = loadRegistry(ROOT);

  it('loads with its schema, and names the VinuRepublic wallet as an account', () => {
    const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'schemas', 'labels.schema.json'), 'utf8'));
    expect(schema.title).to.equal('Address labels');
    expect(pv.SOURCES).to.deep.include(['labels/labels.json', 'schemas/labels.schema.json']);
    expect(model.labels.map(({ chainId, address, name, kind }) => ({ chainId, address, name, kind })))
      .to.deep.equal([{ chainId: 207, address: WALLET, name: 'VIR Ecosystem Wallet', kind: 'account' }]);
    expect(pv.checkSchemas(ROOT, { sourcesOnly: true })).to.deep.equal([]);
    expect(pv.checkLabels(model)).to.deep.equal([]);
  });

  // The registry sources only (registry/*.json and labels), in a temp copy with one file changed.
  const withLabels = (change) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vinu-labels-'));
    try {
      for (const dir of ['schemas', 'registry', 'labels']) fs.cpSync(path.join(ROOT, dir), path.join(tmp, dir), { recursive: true });
      const file = path.join(tmp, 'labels', 'labels.json');
      const data = JSON.parse(fs.readFileSync(file, 'utf8'));
      change(data);
      fs.writeFileSync(file, JSON.stringify(data));
      return pv.checkSchemas(tmp, { sourcesOnly: true }).join('\n');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  };

  it('schema: rejects another chain, another kind, a missing or http source, and an extra field', () => {
    expect(withLabels(() => {})).to.equal('');
    expect(withLabels(d => { d.labels[0].chainId = 1; })).to.match(/labels\.json\/labels\/0\/chainId/);
    expect(withLabels(d => { d.labels[0].kind = 'contract'; })).to.match(/labels\.json\/labels\/0\/kind/);
    expect(withLabels(d => { delete d.labels[0].source; })).to.match(/labels\.json\/labels\/0.*source/);
    expect(withLabels(d => { d.labels[0].source = 'http://x.example'; })).to.match(/labels\.json\/labels\/0\/source/);
    expect(withLabels(d => { d.labels[0].verified = true; })).to.match(/labels\.json\/labels\/0.*additional/i);
    expect(withLabels(d => { d.labels[0].address = '0x1234'; })).to.match(/labels\.json\/labels\/0\/address/);
  });

  it('rejects an unchecksummed or repeated label, and one for an address the registry already lists', () => {
    const m = clone(model);
    const token = m.tokens[0];
    m.labels.push({ ...m.labels[0] });
    m.labels.push({ ...m.labels[0], chainId: 207, address: WALLET.toLowerCase(), name: 'lower' });
    m.labels.push({ ...m.labels[0], address: token.address, name: 'a token' });
    const pool = m.vinuswap.pools[0];
    m.labels.push({ ...m.labels[0], chainId: 207, address: pool.address, name: 'a pool' });
    const errors = pv.checkLabels(m).join('\n');
    expect(errors).to.include(`label VIR Ecosystem Wallet ${WALLET} (chain 207): labelled twice on chain 207`);
    expect(errors).to.include(`label lower ${WALLET.toLowerCase()} (chain 207): not EIP-55 checksummed (expected ${WALLET})`);
    expect(errors).to.include(`label a token ${token.address} (chain 207): already in the registry on that chain as token ${token.symbol}`);
    expect(errors).to.include(`label a pool ${pool.address} (chain 207): already in the registry on that chain as vinuswap pool ${pool.address} (${pool.generation})`);
    // checkRegistry runs the same check, so the build refuses the same labels.
    expect(pv.checkRegistry(m, ROOT)).to.include.members(pv.checkLabels(m));
  });

  it('names the verified token, not the blacklisted one that impersonates it', () => {
    const m = clone(model);
    const real = m.blacklistedTokens.filter(t => t.impersonates);
    expect(real).to.not.have.length(0);
    for (const { chainId, impersonates } of real) {
      const token = m.tokens.find(t => t.chainId === chainId && t.address === impersonates);
      m.labels = [{ ...model.labels[0], chainId, address: impersonates }];
      const errors = pv.checkLabels(m);
      expect(errors, token.symbol).to.have.length(1);
      expect(errors[0], token.symbol).to.not.include('blacklisted');
    }
  });

  it('rejects a source or website that the schema accepts but no app should open', () => {
    const at = `label VIR Ecosystem Wallet ${WALLET} (chain 207)`;
    for (const field of ['source', 'website']) {
      for (const [url, why] of [
        ['https://[', 'is not a valid URL: Invalid URL'],
        ['https://x.example:99999', 'is not a valid URL: Invalid URL'],
        ['https://127.0.0.1/', 'hostname is blocked (potential SSRF): 127.0.0.1. IP addresses and local names are not allowed'],
        ['https://vinurepublic.com@evil.example/', 'must not contain a username or password'],
      ]) {
        expect(withLabels(d => { d.labels[0][field] = url; }), `${field} ${url}`).to.equal('');
        const m = clone(model);
        m.labels[0][field] = url;
        expect(pv.checkLabels(m)).to.deep.equal([`${at}: ${field} ${why}`]);
      }
    }
  });

  it('accepts the same address labelled once on each chain', () => {
    const m = clone(model);
    m.labels.push({ ...m.labels[0], chainId: 206 });
    // A mainnet token's address can be labelled on testnet, where the registry does not list it.
    m.labels.push({ ...m.labels[0], chainId: 206, address: m.tokens.find(t => t.chainId === 207).address });
    expect(pv.checkLabels(m)).to.deep.equal([]);
    // A testnet contract row's address can't be labelled on testnet.
    const row = m.projects.vns.contracts.find(c => c.chainId === 206);
    m.labels.push({ ...m.labels[0], chainId: 206, address: row.address, name: 'a testnet row' });
    expect(pv.checkLabels(m).join('\n')).to.match(/^label a testnet row 0x\w+ \(chain 206\): already in the registry on that chain as vns\//);
  });

  it('treats one address in two letter cases as a repeat, and rejects what is not an address', () => {
    const m = clone(model);
    m.labels.push({ ...m.labels[0], address: WALLET.toLowerCase(), name: 'lower' });
    m.labels.push({ ...m.labels[0], address: '0x1234', name: 'short' });
    expect(pv.checkLabels(m)).to.deep.equal([
      `label lower ${WALLET.toLowerCase()} (chain 207): not EIP-55 checksummed (expected ${WALLET})`,
      `label lower ${WALLET.toLowerCase()} (chain 207): labelled twice on chain 207`,
      'label short 0x1234 (chain 207): not an address',
    ]);
  });

  it('checkRegistry reports a label row that breaks the schema instead of throwing', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vinu-labels-'));
    try {
      for (const dir of ['schemas', 'registry', 'labels']) fs.cpSync(path.join(ROOT, dir), path.join(tmp, dir), { recursive: true });
      // The real model: checkRegistry reads token and contract entries from disk only for their schemas.
      fs.writeFileSync(path.join(tmp, 'labels', 'labels.json'), JSON.stringify({ labels: [null] }));
      expect(pv.checkRegistry({ ...model, labels: [null] }, tmp)).to.deep.equal(['labels/labels.json/labels/0: must be object']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('npm run validate counts an error for each broken registry file: invalid, not JSON or missing', () => {
    const logger = require('../../scripts/utils/logger');
    const { validateRegistrySources } = require('../../scripts/validate');
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vinu-labels-'));
    const seen = [];
    const { error, success, section } = logger;
    try {
      for (const dir of ['schemas', 'registry', 'labels']) fs.cpSync(path.join(ROOT, dir), path.join(tmp, dir), { recursive: true });
      fs.writeFileSync(path.join(tmp, 'labels', 'labels.json'), '{"labels": [{}]}');
      fs.writeFileSync(path.join(tmp, 'registry', 'apps.json'), '{');
      fs.rmSync(path.join(tmp, 'registry', 'chains.json'));
      Object.assign(logger, { error: m => seen.push(m), success: () => {}, section: () => {} });
      validateRegistrySources(tmp);
    } finally {
      Object.assign(logger, { error, success, section });
      fs.rmSync(tmp, { recursive: true, force: true });
    }
    for (const source of ['labels/labels.json', 'registry/apps.json', 'registry/chains.json']) {
      expect(seen.some(m => m.startsWith(source)), source).to.equal(true);
    }
    expect(seen.join('\n')).to.not.include('registry/vinuswap.json');
  });

  it('npm run validate checks the registry files against their schemas', () => {
    const result = spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'validate.js')], { cwd: ROOT, encoding: 'utf8' });
    const out = result.stdout + result.stderr;
    expect(result.status, out).to.equal(0);
    expect(out).to.include('Validating Registry Files');
    for (const [source] of pv.SOURCES) expect(out).to.include(source);
  });

  describe('validate:package:live', () => {
    const run = (code) => {
      const fetchImpl = async (url, init) => {
        const { method, params } = JSON.parse(init.body);
        let result;
        if (method === 'eth_chainId') result = '0xcf';
        else if (method === 'eth_blockNumber') result = '0x1';
        else if (method === 'eth_getCode') result = params[0].toLowerCase() === WALLET.toLowerCase() ? code : '0x';
        else result = '0x' + '0'.repeat(64);
        return { ok: true, status: 200, text: async () => JSON.stringify({ jsonrpc: '2.0', id: 1, result }) };
      };
      const m = {
        chains: [{ id: 207, rpcUrls: ['https://fake.invalid'], contracts: {} }],
        projects: {}, abis: {}, blacklistedTokens: [], vinuswap: { chainId: 0, poolBlacklist: [] },
        // The testnet label is left alone: only mainnet accounts are read.
        labels: [...clone(model.labels), { ...clone(model.labels[0]), chainId: 206, name: 'testnet' }],
      };
      const logs = [];
      return pv.checkRegistryLive(m, { fetchImpl, paceMs: 0, log: l => logs.push(l), warn: () => {} }).then(errors => ({ errors, logs }));
    };

    it('passes a labelled account with no code, and fails one that has code', async () => {
      const none = await run('0x');
      expect(none.errors).to.deep.equal([]);
      expect(none.logs).to.include(`ok   label VIR Ecosystem Wallet ${WALLET} (no code)`);
      const some = await run('0x6000');
      expect(some.errors).to.deep.equal([`label VIR Ecosystem Wallet ${WALLET}: has code on chain 207, but its kind is account`]);
      expect([...none.logs, ...some.logs].join('\n')).to.not.include('testnet');
    });

    it('fails on an answer that is not code, rather than reading it as no code', async () => {
      for (const answer of [null, '', '0xzz', '0x600', 7]) {
        const { errors, logs } = await run(answer);
        expect(errors, String(answer)).to.deep.equal([`label VIR Ecosystem Wallet ${WALLET}: unexpected eth_getCode answer on chain 207: ${JSON.stringify(answer)}`]);
        expect(logs.join('\n')).to.not.include('(no code)');
      }
    });
  });
});
