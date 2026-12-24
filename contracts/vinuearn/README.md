# VinuEarn

Single-token staking pools (stake one token, earn another). The four pools in
`info.json` were created by the VinuEarn factory `0xd6b0fAc41dA0298e1804ea4AF56AE986a37b4cb9`
(their `SMART_CHEF_FACTORY()`).

## Source

`VinuEarnInitializable.sol`, `VinuEarnCommon.sol` and `interfaces/IERC20WithDecimals.sol`
are copied from [VinuChain/VinuEarn](https://github.com/VinuChain/VinuEarn) at commit
`19d50b6` (`contracts/`), unchanged apart from whitespace: line endings are normalised and
trailing whitespace is trimmed (in `VinuEarnCommon.sol`). They import `@openzeppelin/contracts` 4.9.5, the
version locked in that repo's `yarn.lock`.

Compiled with solc 0.8.1 (optimizer on, 200 runs, as in that repo's `hardhat.config.ts`),
this tree reproduces the deployed runtime bytecode of the pools byte for byte, apart from
the trailing metadata hash (6844 bytes, code hash
`0x838f8f4d0795b201d0a8c8b3fc28c86dce0f456343a94c996afeb96fae381265`). The compiled ABI
equals `VinuEarnInitializable_abi.json`.

The factory is not listed yet: its deployed bytecode does not match `VinuEarnFactory.sol`
at that commit (see #111).
