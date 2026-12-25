// Preloaded into the real update script: it signs through the fork's impersonation, so no key exists.
const ethers = require('ethers');

const Wallet = function Wallet(_noKey, provider) {
  return new ethers.JsonRpcSigner(provider, process.env.REHEARSAL_UPDATER);
};
require.cache[require.resolve('ethers')].exports = Object.create(ethers, { Wallet: { value: Wallet } });
