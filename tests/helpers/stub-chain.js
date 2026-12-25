// Preloaded with `node -r` (after no-network.js) to run scripts/bootstrap-vns.js or
// transfer-vns-ownership.js against a fake chain with no connection: JSON-RPC answers come from the table
// below, and `.env` reads return throwaway keys (never real ones), two per
// network. The chain is STUB_CHAIN_ID (default 206, testnet; 207 is mainnet).
// STUB_HIDE_STATE names a state file (e.g. deployment-mainnet.json) to treat as
// absent, for a fresh run whether or not the real one exists; writing it throws.
// gateways() answers STUB_GATEWAYS (JSON), default: the dead URL both testnet
// providers hold, but only at the GatewayProvider recorded in the testnet state
// file; asking any other address throws. STUB_NO_CODE=<address> answers
// eth_getCode for that address with 0x, as if nothing were deployed there.
// STUB_CALLS (JSON) maps a 4-byte selector to the hex result of any eth_call with it, or
// to { "error": … }, a JSON-RPC error reply, or to { "httpError": … }, which fails the request as
// ethers does, with the RPC URL in the error. STUB_CHAIN_HTTP_ERROR fails eth_chainId that way. STUB_CALLS_AT (JSON) maps an address to the result of
// every eth_call to it, ahead of STUB_CALLS. eth_estimateGas needs a sender.
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { AbiCoder, JsonRpcProvider, makeError } = require('ethers');

const throwaway = n => n.repeat(64);
const readFileSync = fs.readFileSync;
fs.readFileSync = function (file, ...rest) {
  if (String(file).endsWith('.env')) {
    return [
      `VNS_NAMESPACE_ADMIN_KEY=0x${throwaway('1')}`,
      `VNS_ORACLE_UPDATER_KEY=0x${throwaway('2')}`,
      `VNS_MAINNET_NAMESPACE_ADMIN_KEY=0x${throwaway('3')}`,
      `VNS_MAINNET_ORACLE_UPDATER_KEY=0x${throwaway('4')}`,
    ].join('\n') + '\n';
  }
  return readFileSync.call(this, file, ...rest);
};

const hidden = process.env.STUB_HIDE_STATE;
const isHidden = file => Boolean(hidden) && String(file).replace(/\\/g, '/').replace(/\.tmp$/, '').endsWith(`/contracts/vns/${hidden}`);
const existsSync = fs.existsSync;
fs.existsSync = function (file) {
  return isHidden(file) ? false : existsSync.call(this, file);
};
const writeFileSync = fs.writeFileSync;
fs.writeFileSync = function (file, ...rest) {
  if (isHidden(file)) throw new Error(`STUB: write to hidden state file ${hidden}`);
  return writeFileSync.call(this, file, ...rest);
};

const chainId = '0x' + Number(process.env.STUB_CHAIN_ID || 206).toString(16);
const gateways = JSON.parse(process.env.STUB_GATEWAYS || '["https://offchain-resolver.vinuchain.org/"]');
const calls = JSON.parse(process.env.STUB_CALLS || '{}');
const callsAt = JSON.parse(process.env.STUB_CALLS_AT || '{}');
const GATEWAYS_SELECTOR = '0x093a86d3'; // gateways()
const TESTNET_STATE = path.join(__dirname, '..', '..', 'contracts', 'vns', 'deployment-testnet-bootstrap.json');
const provider = JSON.parse(readFileSync(TESTNET_STATE, 'utf8')).contracts.GatewayProvider.address;
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
function answer(method, params) {
  switch (method) {
    case 'eth_chainId': return process.env.STUB_CHAIN_HTTP_ERROR ? { httpError: process.env.STUB_CHAIN_HTTP_ERROR } : chainId;
    case 'eth_getBalance': return '0x0';
    case 'eth_blockNumber': return '0x1';
    case 'eth_getCode': return same(params[0], process.env.STUB_NO_CODE) ? '0x' : '0x6000';
    case 'eth_call':
      for (const [at, result] of Object.entries(callsAt)) if (same(params[0].to, at)) return result;
      if (params[0].data.startsWith(GATEWAYS_SELECTOR) && same(params[0].to, provider)) return AbiCoder.defaultAbiCoder().encode(['string[]'], [gateways]);
      if (calls[params[0].data.slice(0, 10)]) return calls[params[0].data.slice(0, 10)];
      throw new Error(`STUB: unexpected eth_call ${params[0].data.slice(0, 10)} to ${params[0].to}`);
    case 'eth_estimateGas':
      if (!params[0].from) throw new Error('STUB: eth_estimateGas without a sender');
      return '0x7530';
    default:
      throw new Error(`STUB: unexpected ${method}`);
  }
}
// ethers v6 sends every request through _send (single or batched payloads).
JsonRpcProvider.prototype._send = async function (payload) {
  const list = Array.isArray(payload) ? payload : [payload];
  return list.map(p => {
    const result = answer(p.method, p.params);
    if (result?.httpError) throw makeError(result.httpError, 'SERVER_ERROR', { info: { requestUrl: this._getConnection().url } });
    return result?.error ? { id: p.id, error: result.error } : { id: p.id, result };
  });
};
