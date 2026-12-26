const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { expect } = require('chai');
const { keccak256 } = require('ethers');
const { loadTokens, loadContracts } = require('../../scripts/validate-onchain');

describe('registry row loaders', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'onchain-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('fails on missing registry data instead of skipping it', () => {
    const missing = path.join(dir, 'missing');
    expect(() => loadTokens(missing)).to.throw('ENOENT');
    expect(() => loadContracts(missing)).to.throw('ENOENT');

    fs.writeFileSync(path.join(dir, '.DS_Store'), ''); // a stray file is not a project
    const project = path.join(dir, 'project');
    fs.mkdirSync(project);
    expect(() => loadContracts(dir)).to.throw('File not found');
    fs.writeFileSync(path.join(project, 'info.json'), '{"contracts":{}}');
    expect(() => loadContracts(dir)).to.throw('project: contracts must be an array');
    fs.writeFileSync(path.join(project, 'info.json'), '{"contracts":[{"name":"A"}]}');
    expect(loadContracts(dir)).to.deep.equal([{ projectSlug: 'project', contract: { name: 'A' } }]);
  });
});

// Runs the script itself on a throwaway registry of one token per chain, with fetch replaced
// (issue #167, review finding I): the exit code is what gates a merge or a release.
describe('validate-onchain exit code', function () {
  this.timeout(60_000);
  const repo = path.join(__dirname, '../..');
  const TOKENS = [[207, `0x${'11'.repeat(20)}`, 'MAIN'], [206, `0x${'22'.repeat(20)}`, 'TEST']];
  let root;
  before(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'onchain-cli-'));
    fs.cpSync(path.join(repo, 'scripts'), path.join(root, 'scripts'), { recursive: true });
    fs.mkdirSync(path.join(root, 'contracts'));
    fs.cpSync(path.join(repo, 'registry'), path.join(root, 'registry'), { recursive: true });
    for (const [chainId, address, symbol] of TOKENS) {
      fs.mkdirSync(path.join(root, 'tokens', address), { recursive: true });
      fs.writeFileSync(path.join(root, 'tokens', address, `${address}.json`), JSON.stringify({ symbol, name: symbol, address, chainId, decimals: 18, codeHash: keccak256('0x6001') }));
    }
    // FAKE_FAILURE is "<chain> <method> <status, or drop>".
    fs.writeFileSync(path.join(root, 'preload.js'), `
      const [failChain, failMethod, how] = (process.env.FAKE_FAILURE || '').split(' ');
      const text = s => '0x' + '20'.padStart(64, '0') + s.length.toString(16).padStart(64, '0') + Buffer.from(s).toString('hex').padEnd(64, '0');
      globalThis.fetch = async (url, init) => {
        const { method, params } = JSON.parse(init.body);
        const chain = url.includes('testnet') ? 206 : 207;
        const failing = String(chain) === failChain && method === failMethod;
        if (failing && how === 'drop') throw new Error('ECONNREFUSED 100%\\nsecond line');
        const status = failing ? Number(how) : 200;
        const result = {
          eth_chainId: '0x' + chain.toString(16), eth_blockNumber: '0x1', eth_getCode: '0x6001', eth_getStorageAt: '0x' + '0'.repeat(64),
          eth_call: params[0] && (params[0].data === '0x313ce567' ? '0x' + '12'.padStart(64, '0') : text(chain === 207 ? 'MAIN' : 'TEST')),
        }[method];
        return { ok: status === 200, status, statusText: '', headers: { get: () => '0' }, text: async () => (failing ? '' : JSON.stringify({ result })) };
      };`);
  });
  after(() => fs.rmSync(root, { recursive: true, force: true }));

  const run = (failure = '', extra = {}) => {
    const outputFile = path.join(root, 'github-output');
    fs.writeFileSync(outputFile, '');
    const env = { ...process.env, NODE_PATH: path.join(repo, 'node_modules'), FAKE_FAILURE: failure, GITHUB_OUTPUT: outputFile, ...extra };
    for (const name of ['VINUCHAIN_MAINNET_RPC_URL', 'VINUCHAIN_TESTNET_RPC_URL', 'ONCHAIN_STRICT_TESTNET', 'ONCHAIN_RPC_MAX_RETRIES', 'NODE_OPTIONS']) delete env[name];
    if (!extra.GITHUB_ACTIONS) delete env.GITHUB_ACTIONS;
    const r = spawnSync(process.execPath, ['-r', path.join(root, 'preload.js'), path.join(root, 'scripts/validate-onchain.js')], { env, encoding: 'utf8' });
    return { status: r.status, all: r.stdout + r.stderr, stdout: r.stdout, output: fs.readFileSync(outputFile, 'utf8') };
  };

  it('exits 0 when every entry checks out', () => {
    const r = run('', { GITHUB_ACTIONS: 'true' });
    expect(r.status, r.all).to.equal(0);
    expect(r.all).to.include('All on-chain checks passed');
    expect(r.stdout).to.not.include('::warning');
    expect(r.output).to.equal('');
  });

  it('exits 1 when an RPC is still rate-limited after the retries, on either chain, at the probe or partway', () => {
    for (const chain of [206, 207]) {
      for (const method of ['eth_chainId', 'eth_getCode']) {
        const r = run(`${chain} ${method} 429`);
        expect(r.status, r.all).to.equal(1);
        expect(r.all).to.include(`RETRY 3/3 ${method}`).and.include(`Chain ${chain} RPC still rate-limited after the retries`);
      }
    }
  });

  it('exits 0 on a testnet outage, and says in an annotation and a step output what was not checked (review finding E)', () => {
    for (const method of ['eth_chainId', 'eth_getCode']) {
      const plain = run(`206 ${method} drop`);
      expect(plain.status, plain.all).to.equal(0);
      expect(plain.all).to.include('On-chain validation passed with 1 warning(s)').and.include('1 of 1 entries not checked (TEST)');
      expect(plain.stdout).to.not.include('::warning');
      expect(plain.output).to.equal('');

      const actions = run(`206 ${method} drop`, { GITHUB_ACTIONS: 'true' });
      expect(actions.status, actions.all).to.equal(0);
      const annotations = actions.stdout.split(/\r?\n/).filter(l => l.startsWith('::warning'));
      expect(annotations).to.have.length(1);
      expect(annotations[0]).to.match(/^::warning title=Not checked::Testnet chain 206 RPC unavailable, 1 of 1 entries not checked \(TEST\): .*ECONNREFUSED 100%25%0Asecond line$/);
      expect(actions.output).to.match(/^unchecked=\[.*\]\n$/);
      const [line] = JSON.parse(actions.output.slice('unchecked='.length));
      expect(line).to.include('1 of 1 entries not checked (TEST)').and.include('100%\nsecond line');
    }
  });

  it('exits 1 on a testnet outage when REGISTRY_BASE lacks or differs in the unread token (review finding N)', () => {
    const base = path.join(root, 'base');
    for (const name of ['tokens', 'contracts', 'registry']) fs.cpSync(path.join(root, name), path.join(base, name), { recursive: true });
    const same = run('206 eth_chainId drop', { REGISTRY_BASE: base });
    expect(same.status, same.all).to.equal(0);
    const [, address] = TOKENS[1];
    const file = path.join(base, 'tokens', address, `${address}.json`);
    const token = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...token, decimals: 9 }));
    const edited = run('206 eth_chainId drop', { REGISTRY_BASE: base });
    fs.rmSync(path.dirname(file), { recursive: true });
    const added = run('206 eth_chainId drop', { REGISTRY_BASE: base });
    for (const r of [edited, added]) {
      expect(r.status, r.all).to.equal(1);
      expect(r.all).to.include('this change adds or edits TEST, which could not be read');
    }
    expect(run('', { REGISTRY_BASE: base }).status).to.equal(0);
  });

  it('exits 1 on a mainnet outage', () => {
    expect(run('207 eth_getCode drop').status).to.equal(1);
  });
});
