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
  const start = (...args) => { child = spawn(process.execPath, args, { cwd: ROOT }); return child; };
  afterEach(() => child.kill('SIGKILL'));

  // Runs `args` after the code in `preload`, and starts to read only when the script has printed
  // everything: when it has ended, or waits for its reader (exit.js's empty write, which `done`
  // marks), or after 3 seconds. On Windows a write to a pipe waits for its reader, so nothing was
  // ever lost there, and the reader starts at once.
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
    start('-r', file, ...args);
    const out = { stdout: '', stderr: '' };
    let reading = false;
    const read = () => {
      clearInterval(waiting);
      if (reading) return;
      reading = true;
      for (const name of ['stdout', 'stderr']) child[name].setEncoding('utf8').on('data', text => { out[name] += text; });
    };
    const latest = Date.now() + (process.platform === 'win32' ? 0 : 3000);
    const waiting = setInterval(() => { if (fs.existsSync(done) || Date.now() >= latest) read(); }, 20);
    child.once('exit', read).once('error', reject).once('close', code => resolve({ code, ...out }));
  });

  const stub = (file, name, body) => `require(${at(file)}).${name} = ${body};`;
  const PV = 'validators/package-validator.js';
  const live = external => [
    stub(PV, 'checkRegistryLive', 'async () => []'), stub(PV, 'checkExplorersLive', 'async () => []'),
    stub(PV, 'checkExternalTokensLive', external),
  ].join('\n');
  for (const [name, script, code, preload, ...args] of [
    ['validate-package', 'validate-package.js', 1, stub(PV, 'checkRegistry', `() => [${LONG}]`)],
    ['validate-package --live', 'validate-package.js', 1, live(`async () => [${LONG}]`), '--live'],
    ['validate-package --live, stopped by an exception', 'validate-package.js', 2, live(`async () => { throw new Error(${LONG}); }`), '--live'],
    ['validate-onchain', 'validate-onchain.js', 1, stub('validators/onchain-validator.js', 'runOnchainChecks', `async () => { console.error(${LONG}); return { errors: 1, warnings: 0, skippedChains: [] }; }`)],
    ['validate-onchain, warnings only', 'validate-onchain.js', 0, stub('validators/onchain-validator.js', 'runOnchainChecks', `async () => { console.error(${LONG}); return { errors: 0, warnings: 1, skippedChains: [] }; }`)],
    ['validate-onchain, all good', 'validate-onchain.js', 0, stub('validators/onchain-validator.js', 'runOnchainChecks', `async () => { console.error(${LONG}); return { errors: 0, warnings: 0, skippedChains: [] }; }`)],
    ['validate-onchain, stopped by an exception', 'validate-onchain.js', 2, stub('validators/onchain-validator.js', 'runOnchainChecks', `async () => { throw new Error(${LONG}); }`)],
    ['validate', 'validate.js', 1, `${stub(PV, 'checkSchemas', "() => ['bad']")} console.error(${LONG});`],
    ['validate, no errors', 'validate.js', 0, `console.error(${LONG});`],
    ['validate, too many tokens', 'validate.js', 1, `${stub('utils/constants.js', 'MAX_TOKENS', '0')} console.error(${LONG});`],
    ['validate, too many projects', 'validate.js', 1, `${stub('utils/constants.js', 'MAX_PROJECTS', '0')} console.error(${LONG});`],
    ['validate, stopped by an exception', 'validate.js', 2, `${stub(PV, 'checkSchemas', "() => { throw new Error('boom'); }")} console.error(${LONG});`],
    ['validate-marketplace', 'validate-marketplace.js', 1, stub('utils/safe-json.js', 'safeReadJSON', `() => { throw new Error(${LONG.replace('2e6', '2e5')}); }`)],
    ['validate-marketplace, no contracts folder', 'validate-marketplace.js', 1, `process.stderr.write(${LONG});`, 'no-such-folder'],
    ['check-audit', 'check-audit.js', 2, `require('child_process').spawnSync = () => ({ error: new Error(${LONG}) });`],
    ['capture-codehashes, an RPC that refuses', 'capture-codehashes.js', 1, stub('validators/onchain-validator.js', 'resolveCheckedRpc', `async () => { throw Object.assign(new Error(${LONG}), { refused: true }); }`)],
    ['capture-codehashes, stopped by an exception', 'capture-codehashes.js', 2, stub('utils/safe-json.js', 'safeReadJSON', `() => { throw new Error(${LONG}); }`)],
  ]) {
    it(`${name}: a late reader gets all of it, and exit code ${code}`, async () => {
      const result = await readLate(preload, path.join(ROOT, 'scripts', script), ...args);
      expect(result.code, result.stderr.slice(-500)).to.equal(code);
      expect(result.stderr.includes(' the end'), 'the end of the long line').to.equal(true);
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
      printer(20_000);
      child[gone].destroy();
      let length = 0;
      setTimeout(() => child[other].on('data', chunk => { length += chunk.length; }), 700);
      const code = await new Promise(resolve => { child.once('close', resolve); });
      expect([code, length]).to.deep.equal([2, 2_000_008]);
    });
  }

  it('gives up on a reader that never reads, with the same exit code', async function () {
    if (process.platform === 'win32') this.skip(); // the write itself waits there
    printer(300);
    const code = await new Promise(resolve => { child.once('exit', resolve); });
    child.stdout.destroy();
    child.stderr.destroy();
    expect(code).to.equal(2);
  });
});
