/**
 * Hardhat project for tests that run the pre-compiled VNS artifacts in
 * contracts/vns/source/artifacts on a local EVM: VinuUsdOracle's behaviour and
 * the whole of scripts/bootstrap-vns.js.
 *
 * It lives in its own directory, with its own `package.json` declaring
 * `"type": "module"`, because hardhat 3 refuses to run in a CommonJS package.
 * The repository root is CommonJS (scripts, tests and validators use
 * `require()`), and converting the validator and the oracle
 * updater (which runs in CI against the production signing key) to ESM to
 * satisfy one test runner is a far larger blast radius than the test is worth.
 * Scoping the ESM requirement to this directory keeps hardhat current and
 * leaves the rest of the registry untouched.
 *
 * No `solidity:` block and a `sources` path that does not exist: we never
 * compile from here, the tests load the canonical artifact JSON directly.
 * `test:hardhat` passes `--no-compile` so no solc download happens in CI.
 */
import hardhatEthers from '@nomicfoundation/hardhat-ethers';
import hardhatEthersChaiMatchers from '@nomicfoundation/hardhat-ethers-chai-matchers';
import hardhatMocha from '@nomicfoundation/hardhat-mocha';
import hardhatNetworkHelpers from '@nomicfoundation/hardhat-network-helpers';

export default {
  plugins: [
    hardhatEthers,
    hardhatNetworkHelpers,
    hardhatEthersChaiMatchers,
    hardhatMocha,
  ],
  paths: {
    sources: './noop-sources',
    tests: { mocha: '.' },
  },
  test: {
    mocha: {
      timeout: 60_000,
    },
  },
};
