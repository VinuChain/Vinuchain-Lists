// Runs all 28 steps of scripts/bootstrap-vns.js, as mainnet, against a local EVM: one
// transaction never reaches the chain, one is sent just before the script is killed, and the reply
// to one is lost.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'chai';
import { ethers } from 'ethers';
import { network } from 'hardhat';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '../..');
const GATEWAYS = ['--gateway-url', 'https://g.example/{sender}/{data}', '--gateway-url', 'x-batch-gateway:true'];

describe('bootstrap-vns.js on a local chain', function () {
  this.timeout(180_000);
  let server, dir, state, rpc;

  before(async () => {
    server = await network.createServer({ override: { chainId: 207 } }, '127.0.0.1', 0);
    const { address, port } = await server.listen();
    rpc = new ethers.JsonRpcProvider(`http://${address}:${port}`, 207, { staticNetwork: true });
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vns-bootstrap-'));
    state = path.join(dir, 'state.json');
  });
  after(async () => {
    rpc.destroy();
    await server.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // Not spawnSync: the chain runs in this process.
  const run = (env, ...args) => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-r', './tests/helpers/local-chain.js', 'scripts/bootstrap-vns.js', '--network', 'mainnet', ...GATEWAYS, ...args], {
      cwd: ROOT, env: { ...process.env, LOCAL_RPC: rpc._getConnection().url, LOCAL_STATE: state, ...env },
    });
    let output = '';
    child.stdout.on('data', d => { output += d; });
    child.stderr.on('data', d => { output += d; });
    child.on('error', reject);
    child.on('close', status => resolve({ status, output }));
  });
  const saved = () => JSON.parse(fs.readFileSync(state, 'utf8'));

  it('finishes an interrupted run without sending anything twice, and refuses changed flags', async () => {
    const admin = new ethers.Wallet(`0x${'3'.repeat(64)}`).address;
    const updater = new ethers.Wallet(`0x${'4'.repeat(64)}`).address;
    for (const a of [admin, updater]) await rpc.send('hardhat_setBalance', [a, '0x56bc75e2d63100000']);
    const uri = ['--metadata-uri', 'https://m.example/{id}'];

    const never = await run({ LOCAL_FAIL: 'before:3' }, '--send', ...uri);
    expect(never.status, never.output).to.equal(1);
    expect(never.output).to.include('step 03-registry.setOwner(root): no result for');
    expect(await rpc.getTransactionCount(admin)).to.equal(2);

    // Sends steps 3 to 16, and dies on step 16.
    const killed = await run({ LOCAL_FAIL: 'kill:14' }, '--send', ...uri);
    expect(killed.status, killed.output).to.equal(9);
    const { hash } = saved().submitted['16-StaticMetadataService'];
    expect((await rpc.getTransactionReceipt(hash)).status).to.equal(1);

    const changed = await run({}, '--send', '--metadata-uri', 'https://other.example/{id}');
    expect(changed.status, changed.output).to.equal(1);
    expect(changed.output).to.include(`step 16-StaticMetadataService was already sent as ${hash}, with other arguments`);

    const dry = await run({}, ...uri);
    expect(dry.status, dry.output).to.equal(0);
    expect(dry.output).to.match(new RegExp(`\\[16-StaticMetadataService\\] StaticMetadataService +signed as ${hash} and may have been sent`));
    expect(await rpc.getTransactionCount(admin)).to.equal(15);

    const finished = await run({ LOCAL_FAIL: 'after:1' }, '--send', ...uri);
    expect(finished.status, finished.output).to.equal(0);
    expect(finished.output).to.include('gateways()                : ["https://g.example/{sender}/{data}","x-batch-gateway:true"] OK');
    expect(Object.keys(saved().steps)).to.have.length(28);
    expect(saved()).to.not.have.property('submitted');
    expect(await rpc.getTransactionCount(admin)).to.equal(27);
    expect(await rpc.getTransactionCount(updater)).to.equal(1);
  });
});
