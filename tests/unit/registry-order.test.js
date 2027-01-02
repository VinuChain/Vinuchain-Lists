'use strict';

const { expect } = require('chai');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadRegistry, ROOT } = require('../../scripts/package/load-registry');
const { checkDuplicates, checkSchemas } = require('../../scripts/validators/package-validator');
const { loadTokens, loadContracts } = require('../../scripts/utils/registry-rows');

const VINU = '0x00c1E515EA9579856304198EFb15f525A0bb50f6';

describe('registry input order', function () {
  this.timeout(15_000);
  let root, tokens, contracts;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'vinu-registry-order-'));
    tokens = path.join(root, 'tokens');
    contracts = path.join(root, 'contracts');
    fs.mkdirSync(contracts);
    for (const dir of ['tokens', 'schemas', 'labels', 'registry']) {
      fs.cpSync(path.join(ROOT, dir), path.join(root, dir), { recursive: true });
    }
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  // Supply both valid filesystem listings, and restore the reader even when validation throws.
  function inBothOrders(check) {
    const read = fs.readdirSync;
    function run(reverse) {
      fs.readdirSync = (dir, ...args) => {
        const entries = read(dir, ...args);
        if (typeof dir !== 'string' || !dir.startsWith(root + path.sep)) return entries;
        entries.sort();
        return reverse ? entries.reverse() : entries;
      };
      try { return check(); } finally { fs.readdirSync = read; }
    }
    const forward = run(false);
    expect(run(true)).to.deep.equal(forward);
    return forward;
  }

  it('reports the same package error for identical symbols in either directory order', () => {
    // These checksummed addresses sort the opposite way if case is preserved.
    const first = '0xa2Bb7D3ccc2E0C8827cf5f5225FB5474d99ADa2A';
    const second = '0xB7d2D6C6c897cEfe6D4a92164DCBdAA9a6294FD7';
    const source = JSON.parse(fs.readFileSync(path.join(tokens, VINU, VINU + '.json'), 'utf8'));
    for (const [address, name] of [[first, 'Alpha'], [second, 'Beta']]) {
      fs.mkdirSync(path.join(tokens, address));
      const token = { ...source, address, name, symbol: 'TIE' };
      fs.writeFileSync(path.join(tokens, address, address + '.json'), JSON.stringify(token));
    }
    const errors = inBothOrders(() => checkDuplicates(loadRegistry(root), root));
    expect(errors).to.have.length(1);
    expect(errors[0]).to.include('Duplicate token symbol "TIE" on chain 207').and.include(second + ' duplicates ' + first);
  });

  it('packages the same preferred logo when two extensions match', () => {
    fs.writeFileSync(path.join(tokens, VINU, VINU + '.jpg'), '');
    const logo = inBothOrders(() => loadRegistry(root).tokens.find(t => t.address === VINU).logoPath);
    expect(logo).to.equal('tokens/' + VINU + '/' + VINU + '.png');
  });

  it('keeps address-prefixed logos and their actual extension case in the package', () => {
    const dir = path.join(tokens, VINU);
    const logo = () => loadRegistry(root).tokens.find(t => t.address === VINU).logoPath;
    const prefix = 'tokens/' + VINU + '/' + VINU;
    fs.renameSync(path.join(dir, VINU + '.png'), path.join(dir, VINU + '-dark.PnG'));
    fs.writeFileSync(path.join(dir, VINU + '-light.WeBp'), '');
    expect(inBothOrders(logo)).to.equal(prefix + '-dark.PnG');
    fs.writeFileSync(path.join(dir, VINU + '.jpg'), '');
    expect(inBothOrders(logo)).to.equal(prefix + '.jpg');
    fs.unlinkSync(path.join(dir, VINU + '.jpg'));
    fs.unlinkSync(path.join(dir, VINU + '-dark.PnG'));
    fs.renameSync(path.join(dir, VINU + '-light.WeBp'), path.join(dir, VINU + '.JpEg'));
    expect(inBothOrders(logo)).to.equal(prefix + '.JpEg');
  });

  it('uses code-unit order for mixed-case external symbols', () => {
    const file = path.join(root, 'registry', 'external-tokens.json');
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    data.tokens = [{ ...data.tokens[0], symbol: 'aToken' }, { ...data.tokens[1], symbol: 'ZED' }];
    fs.writeFileSync(file, JSON.stringify(data));
    const symbols = loadRegistry(root).external.tokens.map(t => t.symbol);
    expect(symbols).to.deep.equal(['ZED', 'aToken']);
  });

  it('reports the same first unreadable token from the package loader', () => {
    for (const name of ['0xA', '0xB']) fs.mkdirSync(path.join(tokens, name));
    const message = inBothOrders(() => {
      try { loadRegistry(root); } catch (error) { return error.message; }
    });
    expect(message).to.include(path.join('0xA', '0xA.json'));
  });

  it('reports token and project schema errors in filename order', () => {
    for (const name of ['a', 'b']) {
      fs.mkdirSync(path.join(tokens, '0x' + name));
      fs.mkdirSync(path.join(contracts, name));
      fs.writeFileSync(path.join(contracts, name, 'info.json'), '{');
    }
    const files = inBothOrders(() => checkSchemas(root).map(e => e.split(':')[0]));
    expect(files).to.deep.equal(['tokens/0xa/0xa.json', 'tokens/0xb/0xb.json', 'contracts/a/info.json', 'contracts/b/info.json']);
  });

  it('prints invalid directory errors before the token safety ceiling stops validation', () => {
    for (const name of ['beta', 'alpha']) fs.mkdirSync(path.join(tokens, name));
    const script = `
      require('./scripts/utils/constants').MAX_TOKENS = 0;
      const { validateTokens } = require('./scripts/validate');
      try { validateTokens(process.argv[1]); } catch (error) {
        if (error.constructor.name !== 'CeilingError') throw error;
        console.log(error.message);
      }
    `;
    const run = spawnSync(process.execPath, ['-e', script, tokens], {
      cwd: ROOT, encoding: 'utf8', env: { ...process.env, LOG_FORMAT: 'human' },
    });
    expect(run.status, run.stderr).to.equal(0);
    expect(run.stdout).to.match(/directory name: alpha.*directory name: beta.*exceeds the validation safety ceiling/s);
  });

  for (const method of ['validateTokens', 'validateContracts']) {
    it(method + ' orders invalid directory diagnostics', () => {
      for (const name of ['alpha', 'beta']) fs.mkdirSync(path.join(contracts, name));
      // The directory validators retain counters and addresses between calls.
      const script = `
        const validate = require('./scripts/validate')[process.argv[1]];
        const [dir, ...entries] = process.argv.slice(2);
        const fs = require('fs');
        const read = fs.readdirSync;
        fs.readdirSync = (p, ...args) => p === dir ? entries : read(p, ...args);
        validate(dir);
      `;
      const output = inBothOrders(() => {
        const run = spawnSync(process.execPath, ['-e', script, method, contracts, ...fs.readdirSync(contracts)], {
          cwd: ROOT, encoding: 'utf8', env: { ...process.env, LOG_FORMAT: 'human' },
        });
        expect(run.status, run.stderr).to.equal(0);
        return run.stdout;
      });
      expect(output).to.include('alpha').and.include('beta');
    });
  }

  describe('registered token contracts', () => {
    let oneToken, project, tokenContract;
    const claim = slug => slug + '/' + tokenContract.name;
    beforeEach(() => {
      oneToken = path.join(root, 'one-token');
      fs.cpSync(path.join(tokens, VINU), path.join(oneToken, VINU), { recursive: true });
      project = path.join(contracts, 'vitainu');
      fs.cpSync(path.join(ROOT, 'contracts', 'vitainu'), project, { recursive: true });
      // The project can gain other deployments. Only the registered VINU row belongs in these cases.
      const file = path.join(project, 'info.json');
      const info = JSON.parse(fs.readFileSync(file, 'utf8'));
      tokenContract = info.contracts.find(c => c.chainId === 207 && c.address === VINU);
      expect(tokenContract, 'VINU contract on chain 207').to.exist;
      fs.writeFileSync(file, JSON.stringify({ ...info, contracts: [tokenContract] }));
    });

    // Each run starts with empty address maps and exercises the cross-reference check as well.
    function validateProjects() {
      const script = `
        const { validateTokens, validateContracts, validateCrossReferences } = require('./scripts/validate');
        const [tokens, contracts, ...projects] = process.argv.slice(1);
        const fs = require('fs');
        const read = fs.readdirSync;
        fs.readdirSync = (p, ...args) => p === contracts ? projects : read(p, ...args);
        const tokenCount = validateTokens(tokens);
        const counts = validateContracts(contracts);
        validateCrossReferences(contracts);
        const { errors } = require('./scripts/utils/logger').getCounters();
        console.log(JSON.stringify({ tokenCount, ...counts, errors }));
      `;
      const run = spawnSync(process.execPath, ['-e', script, oneToken, contracts, ...fs.readdirSync(contracts)], {
        cwd: ROOT, encoding: 'utf8', env: { ...process.env, LOG_FORMAT: 'human' },
      });
      expect(run.status, run.stderr).to.equal(0);
      return { counts: JSON.parse(run.stdout.trimEnd().split('\n').at(-1)), output: run.stdout };
    }

    it('allows a token to share its address with one matching contract', () => {
      const { counts, output } = validateProjects();
      expect(counts, output).to.deep.equal({ tokenCount: 1, projectCount: 1, contractCount: 1, errors: 0 });
    });

    for (const other of ['alpha', 'zulu']) {
      it('rejects a duplicate in ' + other + ' in both project directory orders', () => {
        fs.cpSync(project, path.join(contracts, other), { recursive: true });
        const { counts, output } = inBothOrders(validateProjects);
        const [first, second] = [other, 'vitainu'].sort();
        expect(output).to.include('Duplicate address found on chain 207: ' + VINU)
          .and.include(claim(second) + ' duplicates ' + claim(first));
        expect(counts.contractCount).to.equal(1);
        expect(counts.projectCount).to.equal(1);
        if (first === 'alpha') expect(output).to.include('but contract is in "alpha"');
      });
    }

    for (const chainId of [207, 206]) {
      it('checks a second contract row in the same project on chain ' + chainId, () => {
        const file = path.join(project, 'info.json');
        const info = JSON.parse(fs.readFileSync(file, 'utf8'));
        info.contracts.push({ ...tokenContract, chainId });
        fs.writeFileSync(file, JSON.stringify(info));
        const { counts, output } = validateProjects();
        if (chainId === 207) {
          expect(output).to.include(claim('vitainu') + ' duplicates ' + claim('vitainu'));
          expect(counts).to.deep.equal({ tokenCount: 1, projectCount: 0, contractCount: 1, errors: 1 });
        } else {
          expect(counts, output).to.deep.equal({ tokenCount: 1, projectCount: 1, contractCount: 2, errors: 0 });
        }
      });
    }
  });

  it('loads the same live token rows in address directory order', () => {
    const addresses = inBothOrders(() => loadTokens(tokens).map(t => t.address));
    expect(addresses).to.deep.equal(fs.readdirSync(tokens).filter(d => d.startsWith('0x')).sort());
  });

  it('loads live contracts by project and keeps project JSON order', () => {
    for (const slug of ['a', 'b']) {
      fs.mkdirSync(path.join(contracts, slug));
      fs.writeFileSync(path.join(contracts, slug, 'info.json'), '{"contracts":[{"name":"Z"},{"name":"A"}]}');
    }
    const rows = inBothOrders(() => loadContracts(contracts).map(r => r.projectSlug + '/' + r.contract.name));
    expect(rows).to.deep.equal(['a/Z', 'a/A', 'b/Z', 'b/A']);
  });
});
