// Preloaded with `node -r` by tests that must prove a script stops before it
// opens any connection or reads a key: every TCP/TLS connect and fetch throws
// NETWORK_ATTEMPTED, and reading any `.env` file with fs.readFileSync, which is
// how the scripts read keys, throws KEY_READ_ATTEMPTED, so the test can assert
// neither marker appears. Other ways to read a file are not caught. (Not under tests/fixtures: some
// tests create and delete that folder.)
'use strict';
const fs = require('node:fs');
const net = require('node:net');
const tls = require('node:tls');
const block = () => {
  throw new Error('NETWORK_ATTEMPTED');
};
net.Socket.prototype.connect = block;
net.connect = block;
net.createConnection = block;
tls.connect = block;
if (typeof globalThis.fetch === 'function') globalThis.fetch = async () => block();

const readFileSync = fs.readFileSync;
fs.readFileSync = function (file, ...rest) {
  if (String(file).endsWith('.env')) throw new Error('KEY_READ_ATTEMPTED');
  return readFileSync.call(this, file, ...rest);
};
