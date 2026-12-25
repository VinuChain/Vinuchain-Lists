// Preloaded into the real update script: it signs through the fork's impersonation, so no key exists.
const ethers = require('ethers');

// The script builds its wallet first and connects it to the RPC later.
const Wallet = function Wallet() {
  return { connect: (provider) => new ethers.JsonRpcSigner(provider, process.env.REHEARSAL_UPDATER) };
};
require.cache[require.resolve('ethers')].exports = Object.create(ethers, { Wallet: { value: Wallet } });
