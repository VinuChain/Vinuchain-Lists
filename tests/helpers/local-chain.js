// Preloaded with `node -r` to run scripts/bootstrap-vns.js against a local chain (LOCAL_RPC,
// a hardhat server) with throwaway keys and its state file at LOCAL_STATE. Every request goes
// to LOCAL_RPC, and `.env` is never read. LOCAL_FAIL=<mode>:<n> breaks the n-th transaction this
// process sends. before: the connection is lost and the chain never gets it. after: the chain
// gets it but the reply is lost. kill: the chain gets it and this process ends at once.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { FetchRequest, JsonRpcProvider } = require('ethers');

const STATE = path.join(__dirname, '../../contracts/vns/deployment-mainnet.json');
const redirect = file => (String(file).startsWith(STATE) ? process.env.LOCAL_STATE + String(file).slice(STATE.length) : file);
const { existsSync, readFileSync, writeFileSync, renameSync } = fs;
fs.existsSync = file => existsSync(redirect(file));
fs.writeFileSync = (file, ...rest) => writeFileSync(redirect(file), ...rest);
fs.renameSync = (from, to) => renameSync(redirect(from), redirect(to));
fs.readFileSync = (file, ...rest) => (String(file).endsWith('.env')
  ? `VNS_MAINNET_NAMESPACE_ADMIN_KEY=0x${'3'.repeat(64)}\nVNS_MAINNET_ORACLE_UPDATER_KEY=0x${'4'.repeat(64)}\n`
  : readFileSync(redirect(file), ...rest));

const [mode, at] = (process.env.LOCAL_FAIL || '').split(':');
let sent = 0;
JsonRpcProvider.prototype._getConnection = () => new FetchRequest(process.env.LOCAL_RPC);
const { _send } = JsonRpcProvider.prototype;
JsonRpcProvider.prototype._send = async function (payload) {
  const sends = [payload].flat().some(request => request.method === 'eth_sendRawTransaction');
  const fail = sends && ++sent === Number(at) && mode;
  if (fail === 'before') throw new Error('connection lost');
  const replies = await _send.call(this, payload);
  if (fail === 'kill') process.exit(9);
  if (fail) throw new Error('connection lost');
  return replies;
};
