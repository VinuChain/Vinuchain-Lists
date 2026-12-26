const { expect } = require('chai');
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const ROOT = path.join(__dirname, '../..');
const at = file => JSON.stringify(path.join(ROOT, 'scripts', file));
// Far more than a pipe and the reader's own buffer hold together.
const LONG = "'x'.repeat(2e6) + ' the end'";

describe('what a script printed before it exits (#204)', function () {
  this.timeout(30_000);
  let dir;
  before(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'exit-')); });
  after(() => fs.rmSync(dir, { recursive: true, force: true }));

  // A script that a failed test left running would keep mocha alive too.
  let child;
  let closed;
  const start = (...args) => {
    // Only what Node itself needs: any other setting (a chain, an RPC, a key, a GitHub file) could change the result.
    const needed = /^(PATH|SYSTEMROOT|TEMP|TMP|TMPDIR|HOME|USERPROFILE)$/i;
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => needed.test(name)));
    child = spawn(process.execPath, args, { cwd: ROOT, env });
    closed = new Promise(resolve => { child.once('close', resolve); });
    return child;
  };
  afterEach(async () => {
    child.kill('SIGKILL');
    // It closes only once nothing is left to read.
    child.stdout.destroy();
    child.stderr.destroy();
    await closed;
  });

  // Runs `args` after the code in `preload`, and starts to read only when the script has printed
  // everything: when it has ended, or waits for its reader (exit.js's empty write, which `done`
  // marks). If neither comes, the reader was not late, and the test fails. On Windows a write to a
  // pipe waits for its reader, so nothing was ever lost there, and the reader starts at once.
  let files = 0;
  const readLate = (preload, ...args) => new Promise((resolve, reject) => {
    const file = path.join(dir, `${files++}.js`);
    const done = `${file}.done`;
    fs.writeFileSync(file, `const { write } = process.stdout;
process.stdout.write = function (text, ...rest) {
  if (text === '') require('fs').writeFileSync(${JSON.stringify(done)}, '');
  return write.call(this, text, ...rest);
};
${preload}`);
    const script = start('-r', file, ...args);
    const out = { stdout: '', stderr: '' };
    let reading = false;
    const read = () => {
      clearInterval(waiting);
      if (reading) return;
      reading = true;
      for (const name of ['stdout', 'stderr']) script[name].setEncoding('utf8').on('data', text => { out[name] += text; });
    };
    const waiting = setInterval(() => { if (process.platform === 'win32' || fs.existsSync(done)) read(); }, 20);
    setTimeout(() => {
      clearInterval(waiting);
      if (!reading) reject(new Error('the script neither ended nor waited for its reader'));
      reading = true;
    }, 20_000).unref();
    script.once('exit', read).once('error', reject).once('close', code => resolve({ code, ...out }));
  });

  const stub = (file, name, body) => `require(${at(file)}).${name} = ${body};`;
  const PV = 'validators/package-validator.js';
  const live = external => [
    stub(PV, 'checkRegistryLive', 'async () => []'), stub(PV, 'checkExplorersLive', 'async () => []'),
    stub(PV, 'checkExternalTokensLive', external),
  ].join('\n');
  const onchain = body => stub('validators/onchain-validator.js', 'runOnchainChecks', `async () => { ${body} }`);
  // On both outputs, so the script's last line is behind it whichever one it goes to.
  const print = `console.log(${LONG}); console.error(${LONG});`;
  const counts = (errors, warnings) => onchain(`${print} return { errors: ${errors}, warnings: ${warnings}, skippedChains: [] };`);
  // A chain that refuses every call, and no network.
  const chain = `process.env.STUB_CALLS = '{}';
process.env.VNS_ORACLE_CHAIN_ID = '206';
process.env.EXPECTED_CURRENT_OWNER = '0x${'aa'.repeat(20)}';
for (const file of ['no-network', 'stub-chain']) require(${JSON.stringify(path.join(ROOT, 'tests/helpers/'))} + file);`;
  // An RPC that answers its chain ID with far too much text.
  const rpc = `process.env.VNS_ORACLE_RPC_URL = 'http://rpc.test';
globalThis.fetch = async () => new Response(JSON.stringify({ result: ${LONG} }));`;
  // The last thing each script prints, at the very end of the output it goes to.
  const STACK = /\n\s+at .+\n$/;
  for (const [name, script, code, stream, last, preload, ...args] of [
    ['validate-package, failed', 'validate-package.js', 1, 'stderr', /\n1 off-chain package check\(s\) failed\.\n$/, stub(PV, 'checkRegistry', `() => [${LONG}]`)],
    ['validate-package, passed', 'validate-package.js', 0, 'stdout', /Off-chain package checks passed .*\n$/, print],
    ['validate-package --live, failed', 'validate-package.js', 1, 'stderr', /\n1 live package check\(s\) failed\.\n$/, live(`async () => [${LONG}]`), '--live'],
    ['validate-package --live, passed', 'validate-package.js', 0, 'stdout', /\nLive package checks passed\.\n$/, live(`async () => { ${print} return []; }`), '--live'],
    ['validate-package --live, stopped by an exception', 'validate-package.js', 2, 'stderr', /\nThe external-chain token check did not finish\.\n$/, live(`async () => { throw new Error(${LONG}); }`), '--live'],
    ['validate-onchain, failed', 'validate-onchain.js', 1, 'stderr', /failed with 1 error\(s\)\n\n$/, counts(1, 0)],
    ['validate-onchain, warnings only', 'validate-onchain.js', 0, 'stderr', /passed with 1 warning\(s\)\n\n$/, counts(0, 1)],
    ['validate-onchain, passed', 'validate-onchain.js', 0, 'stdout', /All on-chain checks passed!\n\n$/, counts(0, 0)],
    ['validate-onchain, stopped by an exception', 'validate-onchain.js', 2, 'stderr', STACK, onchain(`throw new Error(${LONG});`)],
    ['validate, failed', 'validate.js', 1, 'stdout', /Validation failed with \d+ error\(s\)\x1b\[0m\n$/, `${stub(PV, 'checkSchemas', "() => ['bad']")} ${print}`],
    ['validate, passed', 'validate.js', 0, 'stdout', /(Validation passed with \d+ warning\(s\)|All validations passed!)\x1b\[0m\n$/, print],
    ['validate, too many tokens', 'validate.js', 1, 'stdout', /Token count \d+ exceeds the validation safety ceiling .*\n$/, `${stub('utils/constants.js', 'MAX_TOKENS', '0')} ${print}`],
    ['validate, too many projects', 'validate.js', 1, 'stdout', /Project count \d+ exceeds the validation safety ceiling .*\n$/, `${stub('utils/constants.js', 'MAX_PROJECTS', '0')} ${print}`],
    ['validate, stopped by an exception that names an exit code', 'validate.js', 2, 'stdout', /FATAL ERROR: boom\x1b\[0m\n$/, `${stub(PV, 'checkSchemas', "() => { throw Object.assign(new Error('boom'), { exitCode: 0 }); }")} ${print}`],
    ['validate-marketplace, failed', 'validate-marketplace.js', 1, 'stderr', /\nFAILED: \d+ error\(s\), 0 warning\(s\)\n$/, stub('utils/safe-json.js', 'safeReadJSON', `() => { throw new Error('x'.repeat(2e5) + ' the end'); }`)],
    ['validate-marketplace, passed', 'validate-marketplace.js', 0, 'stdout', /\nAll marketplace validations passed\.\n$|\nPASSED with \d+ warning\(s\)\n$/, print],
    ['validate-marketplace, no contracts folder', 'validate-marketplace.js', 1, 'stderr', /FATAL: contracts directory not found: no-such-folder\n$/, print, 'no-such-folder'],
    ['check-audit', 'check-audit.js', 2, 'stderr', / the end[^\n]*\n$/, `require('child_process').spawnSync = () => ({ error: new Error(${LONG}) });`],
    ['capture-codehashes, an RPC that refuses', 'capture-codehashes.js', 1, 'stderr', / the end\n$/, stub('validators/onchain-validator.js', 'resolveCheckedRpc', `async () => { throw Object.assign(new Error(${LONG}), { refused: true }); }`)],
    ['capture-codehashes, stopped by an exception', 'capture-codehashes.js', 2, 'stderr', STACK, stub('utils/safe-json.js', 'safeReadJSON', `() => { throw new Error(${LONG}); }`)],
    ['build-package', 'package/build-package.js', 1, 'stderr', / the end\n$/, stub(PV, 'checkRegistry', `() => ['first', ${LONG}]`)],
    ['build-tokenlist', 'build-tokenlist.js', 1, 'stderr', / the end\n$/, stub('utils/safe-json.js', 'safeReadJSON', `() => { throw new Error(${LONG}); }`)],
    ['transfer-vns-ownership, an unreadable owner', 'transfer-vns-ownership.js', 2, 'stderr', /1 contract\(s\) failed or were skipped .*\n$/, `${chain} ${print}`, `--new-owner=0x${'11'.repeat(20)}`, '--targets=Root'],
    ['transfer-vns-ownership, refused', 'transfer-vns-ownership.js', 1, 'stdout', /"\}\n$/, print, '--nope'],
    ['deploy-vns-oracle-stack', 'deploy-vns-oracle-stack.js', 1, 'stderr', / the end[^\n]*\n$/, `${chain} process.env.STUB_CHAIN_HTTP_ERROR = ${LONG};`],
    ['lock-vinu-root', 'lock-vinu-root.js', 1, 'stdout', /"\}\n$/, `${chain} ${print}`],
    ['update-vns-oracle, an RPC that answers nonsense', 'update-vns-oracle.js', 1, 'stderr', / the end[^\n]*"\}\n$/, rpc],
    ['check-vns-oracle, an RPC that answers nonsense', 'check-vns-oracle.js', 1, 'stderr', / the end[^\n]*"\}\n$/, rpc],
    // A folder can't be written to, so the run summary fails as well.
    ['update-vns-oracle, no run summary either', 'update-vns-oracle.js', 1, 'stderr', /could not write the run summary[^\n]+\n$/, `${rpc} process.env.GITHUB_STEP_SUMMARY = ${JSON.stringify(ROOT)};`],
    ['check-vns-oracle, no run summary either', 'check-vns-oracle.js', 1, 'stderr', /could not write the run summary[^\n]+\n$/, `${rpc} process.env.GITHUB_STEP_SUMMARY = ${JSON.stringify(ROOT)};`],
    ['audit-vinuchain-quota, an RPC that never works', 'audit-vinuchain-quota.js', 1, 'stderr', STACK, `require(${JSON.stringify(require.resolve('ethers'))}).JsonRpcProvider.prototype._send = async () => { throw new Error(${LONG}); };`],
    ['bootstrap-vns', 'bootstrap-vns.js', 1, 'stderr', /\nFAILED: .+\n$/, print],
    ['build-marketplace', 'build-marketplace.js', 1, 'stderr', / the end\n$/, stub('utils/safe-json.js', 'safeReadJSON', `() => { throw new Error(${LONG}); }`)],
  ]) {
    it(`${name}: a late reader gets all of it, and exit code ${code}`, async () => {
      const result = await readLate(preload, path.join(ROOT, 'scripts', script), ...args);
      const text = result[stream];
      expect(result.code, text.slice(-500)).to.equal(code);
      expect(text.slice(-1000)).to.match(last);
      const failed = /\nFAILED: (\d+) error/.exec(result.stderr);
      expect(result.stderr.split(' the end').length - 1).to.be.at.least(failed ? Number(failed[1]) : 1);
    });

    it(`${name}: exit code ${code} also when nobody reads either output from the start`, async () => {
      const file = path.join(dir, `${files++}.js`);
      fs.writeFileSync(file, preload);
      start('-r', file, path.join(ROOT, 'scripts', script), ...args);
      child.stdout.destroy();
      child.stderr.destroy();
      expect(await new Promise(resolve => { child.once('close', resolve); })).to.equal(code);
    });
  }

  it('ends a script that an open server or timer would keep alive, with both outputs whole', async () => {
    const script = path.join(dir, 'busy.js');
    fs.writeFileSync(script, `require('net').createServer().listen(0, '127.0.0.1');
setInterval(() => {}, 1000);
console.log(${LONG}); console.error(${LONG});
require(${at('utils/exit.js')}).exitWhenPrinted(3);`);
    const { code, stdout, stderr } = await readLate('', script);
    expect([code, stdout.length, stderr.length]).to.deep.equal([3, 2_000_009, 2_000_009]);
  });

  // Prints on both outputs after 200 ms, when the reader below has had time to close one.
  const printer = giveUpMs => start('-e', `setTimeout(() => {
  process.stdout.write(${LONG}); process.stderr.write(${LONG});
  require(${at('utils/exit.js')}).exitWhenPrinted(2, ${giveUpMs});
}, 200);`);

  for (const [gone, other] of [['stdout', 'stderr'], ['stderr', 'stdout']]) {
    it(`keeps the exit code and the whole ${other} when the reader of ${gone} has gone away`, async () => {
      const script = printer(20_000);
      script[gone].destroy();
      let length = 0;
      const late = setTimeout(() => script[other].on('data', chunk => { length += chunk.length; }), 700);
      const code = await new Promise(resolve => {
        // Read by now, unless the script ended too early: then the test fails here, not in the next one.
        script.once('exit', () => { clearTimeout(late); script[other].resume(); });
        script.once('close', resolve);
      });
      expect([code, length]).to.deep.equal([2, 2_000_008]);
    });
  }

  it('fails build-tokenlist when nobody reads the list it prints, and only then', async () => {
    for (const [args, code] of [[[], 1], [['--out', path.join(dir, 'list.json')], 0]]) {
      const script = start(path.join(ROOT, 'scripts', 'build-tokenlist.js'), ...args);
      script.stdout.destroy();
      script.stderr.destroy();
      expect(await new Promise(resolve => { script.once('close', resolve); }), args.join(' ')).to.equal(code);
    }
  });

  it('gives up on a reader that never reads, with the same exit code', async function () {
    if (process.platform === 'win32') this.skip(); // the write itself waits there
    printer(300);
    const code = await new Promise(resolve => { child.once('exit', resolve); });
    child.stdout.destroy();
    child.stderr.destroy();
    expect(code).to.equal(2);
  });
});
