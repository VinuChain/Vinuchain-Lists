const path = require('path');
const { spawnSync } = require('child_process');
const { expect } = require('chai');
const { id, zeroPadValue } = require('ethers');

const ROOT = path.join(__dirname, '../..');
const OWNER = `0x${'aa'.repeat(20)}`;
const NEW_OWNER = `0x${'11'.repeat(20)}`;
const NO_NETWORK = path.join(ROOT, 'tests/helpers/no-network.js');
const STUB = path.join(ROOT, 'tests/helpers/stub-chain.js');
const ownerReply = reply => ({ STUB_CALLS: JSON.stringify({ [id('owner()').slice(0, 10)]: reply }) });
const ROOT_CONTRACT = require('../../contracts/vns/deployment-testnet.json').contracts.Root.address;
const ownedBy = address => ownerReply(zeroPadValue(address, 32));

// With STUB, a fake chain answers and there is no connection.
function run(preloads, env, ...args) {
  const r = spawnSync(process.execPath, [
    ...preloads.flatMap(p => ['-r', p]), 'scripts/transfer-vns-ownership.js', `--new-owner=${NEW_OWNER}`, ...args,
  ], {
    cwd: ROOT,
    encoding: 'utf8',
    timeout: 60000,
    env: { ...process.env, VNS_ORACLE_CHAIN_ID: '206', VNS_ORACLE_PRIVATE_KEY: '', TARGETS: '', EXPECTED_CURRENT_OWNER: OWNER, ...env },
  });
  const line = r.stdout.trim().split('\n').find(l => l.includes('"results"'));
  return { exit: r.status, statuses: line && JSON.parse(line).results.map(x => x.status), output: r.stdout + r.stderr };
}
const dryRun = (env, ...args) => run([NO_NETWORK, STUB], env, ...args);

describe('transfer-vns-ownership.js', function () {
  this.timeout(120000);

  it('estimates the transfer from the current owner in a dry run', () => {
    const r = dryRun(ownedBy(OWNER), '--targets=Root');
    expect(r.statuses, r.output).to.deep.equal(['dry-run:ok']);
    expect(r.exit).to.equal(0);
  });

  it('fails when the node refuses the owner() read or answers nothing', () => {
    for (const reply of [{ error: { code: -32005, message: 'rate limit exceeded' } }, '0x']) {
      const r = dryRun(ownerReply(reply), '--targets=Root');
      expect(r.statuses, r.output).to.deep.equal(['fail:owner-read']);
      expect(r.exit).to.equal(2);
    }
  });

  it('warns about another owner, and fails when that leaves a named contract or everything unmoved', () => {
    const named = dryRun(ownedBy(NEW_OWNER.replace(/1/g, '2')), '--targets=Root');
    expect(named.statuses, named.output).to.deep.equal(['skip:owner-mismatch']);
    expect(named.output).to.include('skipping Root: it has another owner');
    expect(named.exit).to.equal(2);

    const all = dryRun(ownedBy(NEW_OWNER.replace(/1/g, '2')));
    expect(all.output).to.include('so nothing was moved');
    expect(all.exit).to.equal(2);
  });

  it('fails when it moves nothing but some contract has another owner', () => {
    // Every contract already belongs to NEW_OWNER except Root.
    const r = dryRun({ ...ownedBy(NEW_OWNER), STUB_CALLS_AT: JSON.stringify({ [ROOT_CONTRACT]: zeroPadValue(`0x${'22'.repeat(20)}`, 32) }) });
    expect(r.statuses.filter(s => s === 'skip:owner-mismatch'), r.output).to.have.length(1);
    expect(r.statuses).to.include('skip:already-owned');
    expect(r.exit).to.equal(2);
    expect(dryRun(ownedBy(NEW_OWNER), '--targets=VinuUsdOracle').exit).to.equal(0);
  });

  it('never logs the RPC URL, which can hold a key, and neither do lock-vinu-root.js and deploy-vns-oracle-stack.js', () => {
    const key = 'secret-key-0123456789';
    const refused = { httpError: `server response 401 Unauthorized: Cannot POST /v1/${key}` };
    const lock = (url, reply) => {
      const calls = { [id('owner()').slice(0, 10)]: reply, [id('locked(bytes32)').slice(0, 10)]: reply };
      const r = spawnSync(process.execPath, ['-r', NO_NETWORK, '-r', STUB, 'scripts/lock-vinu-root.js'], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 60000,
        env: { ...process.env, VNS_ORACLE_CHAIN_ID: '206', VNS_ORACLE_PRIVATE_KEY: '', VNS_ORACLE_RPC_URL: url, STUB_CALLS: JSON.stringify(calls) },
      });
      return r.stdout + r.stderr;
    };
    // A .env file with Windows line endings leaves a \r on the URL.
    for (const url of [`https://rpc.example/v1/${key}`, `https://rpc.example/v1/${key}\r`]) {
      const deploy = spawnSync(process.execPath, ['-r', NO_NETWORK, '-r', STUB, 'scripts/deploy-vns-oracle-stack.js'], {
        cwd: ROOT,
        encoding: 'utf8',
        timeout: 60000,
        env: { ...process.env, VNS_ORACLE_CHAIN_ID: '206', VNS_DEPLOYER_PRIVATE_KEY: '', VNS_ORACLE_PRIVATE_KEY: '', PRIVATE_TEST: '', VNS_ORACLE_RPC_URL: url, STUB_CHAIN_HTTP_ERROR: refused.httpError },
      });
      expect(deploy.status).to.equal(1);
      const failed = [
        deploy.stdout + deploy.stderr,
        dryRun({ ...ownerReply(refused), VNS_ORACLE_RPC_URL: url }, '--targets=Root').output,
        lock(url, refused),
      ];
      for (const output of failed) expect(output).to.include('401 Unauthorized');
      for (const output of [
        ...failed,
        dryRun({ ...ownedBy(OWNER), VNS_ORACLE_RPC_URL: url }, '--targets=Root').output,
        lock(url, zeroPadValue('0x00', 32)),
      ]) {
        expect(output).to.include('https://rpc.example');
        expect(output).to.not.include('secret-key');
      }
    }
    // Not a URL, but the log must still be JSON.
    const line = lock('206', zeroPadValue('0x00', 32)).split('\n').find(l => l.includes('"context"'));
    expect(JSON.parse(line)).to.include({ chainId: 206, rpc: '<invalid RPC URL>' });
  });

  it('refuses a missing key, a missing current owner and an unknown target before any connection', () => {
    for (const [env, args, message] of [
      [{}, ['--send'], '--send needs VNS_ORACLE_PRIVATE_KEY'],
      [{ EXPECTED_CURRENT_OWNER: '' }, [], 'EXPECTED_CURRENT_OWNER must be the address'],
      [{}, ['--targets=Root,VinuUsdOracel'], 'unknown --targets: VinuUsdOracel'],
      [{}, ['--targets='], '--targets names no contract'],
      [{}, ['--targets', 'Root'], 'unknown argument --targets: use'],
      [{}, ['--targets=Root', '--targets=VinuUsdOracle'], '--targets is given more than once'],
    ]) {
      const r = run([NO_NETWORK], env, ...args);
      expect(r.exit, r.output).to.equal(1);
      expect(r.output).to.include(message);
      expect(r.output).to.not.include('NETWORK_ATTEMPTED');
    }
  });
});
