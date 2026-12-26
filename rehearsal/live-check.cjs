// Passes only if the live check finished and its only complaints are the four contracts that don't exist yet.
const text = require('fs').readFileSync(process.argv[2], 'utf8').replace(/\r/g, '');
const expected = [
  ['VinuUsdOracle', '0x9cBc3aFC0a2429b55355bb0902D8b51348f715B5'],
  ['ExponentialPremiumPriceOracle', '0x5fbF391bA9Cb5E856137a1A287CCFF4828FfB921'],
  ['VNSRegistrarController', '0x3Ab5bfC6486395Ee144b8014da6590DF5b760aC6'],
  ['VNSBulkRenewal', '0xD67cB7047542E0EC3ea8c33463E13894e7e82670'],
].map(([name, address]) => `FAIL vns/${name} (${address}): no contract code at address on chain 206`).sort();
const found = text.split('\n').filter((line) => /^(FAIL|WARN)/.test(line)).sort();
const finished = text.includes('4 live package check(s) failed');
const same = JSON.stringify(found) === JSON.stringify(expected);
console.log(`${found.length} complaints; exactly the four expected ones: ${same}; finished: ${finished}`);
if (!same || !finished) { console.log(found.join('\n')); process.exitCode = 1; }
