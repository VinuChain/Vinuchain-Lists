const { Wallet } = require('ethers');

/**
 * A wallet for `privateKey`. ethers quotes a malformed key in full in its error, so that
 * error is dropped here and never reaches a log, a stack trace or a run summary.
 */
function walletFromKey(name, privateKey, provider) {
  try {
    return new Wallet(privateKey, provider);
  } catch {
    throw new Error(`${name} is not a valid private key: expected 32 bytes of hex, without spaces`);
  }
}

module.exports = { walletFromKey };
