# Third-party notices

This repository's own content is under the MIT licence in [`LICENSE`](LICENSE). That licence is
not offered for the files listed below that come from other projects, whatever their SPDX line
says, nor for any source file whose SPDX header names another licence. For each listed file this
page records where it comes from and what its own header and its upstream project state. The
licence texts are in [`LICENSES/`](LICENSES/); the copies used only by the tests keep theirs
beside them.

Where a row gives a line count, it counts the file's lines longer than three characters,
ignoring indentation, that also appear in the upstream file in the same order.

## Files in the npm package

### VinuChain

| File | Origin | Licence |
|---|---|---|
| `contracts/vinuchain/StakerInfo.sol` | [block42-blockchain-company/fantom-staker-info](https://github.com/block42-blockchain-company/fantom-staker-info) at commit `1b1484130ed3a54752cefeccf1b26623047787eb` (`smart-contract/contracts/StakerInfo.sol` and `Ownable.sol`). Copyright (c) 2020 block42 Blockchain Company GmbH. Its `Ownable` is `contracts/ownership/Ownable.sol` from [OpenZeppelin/openzeppelin-contracts](https://github.com/OpenZeppelin/openzeppelin-contracts) v2.5.1 with `Context` removed (three lines differ). Copyright (c) 2016-2019 zOS Global Limited. | MIT, [`LICENSES/MIT-block42.txt`](LICENSES/MIT-block42.txt) and [`LICENSES/MIT-openzeppelin-2.5.txt`](LICENSES/MIT-openzeppelin-2.5.txt) |
| `contracts/vinuchain/OptimizedTransparentUpgradeableProxy.sol` | `solc_0.7/proxy/OptimizedTransparentUpgradeableProxy.sol` from [wighawag/hardhat-deploy](https://github.com/wighawag/hardhat-deploy) at commit `ef1abc1e8bd909f7bc2381365bbe060de0b80e06`, unchanged. Copyright (c) 2020 Ronan Sandford. That file is modified from `contracts/proxy/TransparentUpgradeableProxy.sol` in [OpenZeppelin/openzeppelin-contracts](https://github.com/OpenZeppelin/openzeppelin-contracts) v3.2.1-solc-0.7, the closest release. Copyright (c) 2016-2020 zOS Global Limited. | MIT, [`LICENSES/MIT-hardhat-deploy.txt`](LICENSES/MIT-hardhat-deploy.txt) and [`LICENSES/MIT-openzeppelin-3.2.txt`](LICENSES/MIT-openzeppelin-3.2.txt) |
| `contracts/vinuchain/EntryPoint.sol` | `contracts/core/EntryPoint.sol` from [eth-infinitism/account-abstraction](https://github.com/eth-infinitism/account-abstraction) v0.7.0. Modified on 2026-12-25 by adding a header comment; the code is unchanged. | GPL-3.0 (the file's SPDX header and the upstream repository's `LICENSE`), [`LICENSES/GPL-3.0.txt`](LICENSES/GPL-3.0.txt) |

### VinuSwap

VinuSwap is a modified fork of Uniswap v3. The SPDX headers of `VinuSwapFactory.sol` and
`VinuSwapPool.sol` say BUSL-1.1, the licence of Uniswap v3-core. The parameters of that licence,
quoted unchanged from the v3-core v1.0.0 `LICENSE` (line breaks aside):

- Licensor: Uniswap Labs
- Licensed Work: Uniswap V3 Core. The Licensed Work is (c) 2021 Uniswap Labs
- Additional Use Grant: Any uses listed and defined at v3-core-license-grants.uniswap.eth
- Change Date: The earlier of 2023-04-01 or a date specified at v3-core-license-date.uniswap.eth
- Change License: GNU General Public License v2.0 or later

The SPDX identifier of that Change License is GPL-2.0-or-later.

| File | Origin | Licence |
|---|---|---|
| `contracts/vinuswap/VinuSwapFactory.sol` | Modified from `contracts/UniswapV3Factory.sol` in [Uniswap/v3-core](https://github.com/Uniswap/v3-core) v1.0.0 (23 of 44 lines). | SPDX header: BUSL-1.1, [`LICENSES/BUSL-1.1-Uniswap-v3-core.txt`](LICENSES/BUSL-1.1-Uniswap-v3-core.txt) |
| `contracts/vinuswap/VinuSwapPool.sol` | Modified from `contracts/UniswapV3Pool.sol` in [Uniswap/v3-core](https://github.com/Uniswap/v3-core) v1.0.0 (601 of 636 lines). | SPDX header: BUSL-1.1, [`LICENSES/BUSL-1.1-Uniswap-v3-core.txt`](LICENSES/BUSL-1.1-Uniswap-v3-core.txt) |
| `contracts/vinuswap/NonfungiblePositionManager.sol` | Modified from `contracts/NonfungiblePositionManager.sol` in [Uniswap/v3-periphery](https://github.com/Uniswap/v3-periphery) v1.0.0 (281 of 333 lines). | SPDX header: GPL-2.0-or-later, [`LICENSES/GPL-2.0.txt`](LICENSES/GPL-2.0.txt) |
| `contracts/vinuswap/NonfungibleTokenPositionDescriptor.sol` | Modified from `contracts/NonfungibleTokenPositionDescriptor.sol` in [Uniswap/v3-periphery](https://github.com/Uniswap/v3-periphery) v1.3.0 (74 of 92 lines). | SPDX header: GPL-2.0-or-later, [`LICENSES/GPL-2.0.txt`](LICENSES/GPL-2.0.txt) |
| `contracts/vinuswap/SwapRouter.sol` | Modified from `contracts/SwapRouter.sol` in [Uniswap/v3-periphery](https://github.com/Uniswap/v3-periphery) v1.0.0 (184 of 186 lines). | SPDX header: GPL-2.0-or-later, [`LICENSES/GPL-2.0.txt`](LICENSES/GPL-2.0.txt) |
| `contracts/vinuswap/libraries/PoolAddress.sol` | Modified from `contracts/libraries/PoolAddress.sol` in [Uniswap/v3-periphery](https://github.com/Uniswap/v3-periphery) v1.0.0 (35 of 36 lines). | SPDX header: GPL-2.0-or-later, [`LICENSES/GPL-2.0.txt`](LICENSES/GPL-2.0.txt) |
| `contracts/vinuswap/VinuSwapQuoter.sol` | Modified from `contracts/lens/QuoterV2.sol` in [Uniswap/v3-periphery](https://github.com/Uniswap/v3-periphery) v1.3.0 (189 of 204 lines). | SPDX header: GPL-2.0-or-later, [`LICENSES/GPL-2.0.txt`](LICENSES/GPL-2.0.txt) |
| `contracts/vinuswap/WETH9.sol` | `src/weth9.sol` from [dapphub/ds-weth](https://github.com/dapphub/ds-weth) at commit `abb410d7a927f5c9b42e3bca83fa5701ed9a36b4`, with the contract renamed from `WETH9_`; the code is otherwise unchanged. The upstream file starts with "Copyright (C) 2015, 2016, 2017 Dapphub" and a GNU General Public License version 3 or later notice, and ends with the GPL text; this copy has neither. | SPDX header here: MIT. Upstream notice: GPL-3.0-or-later, [`LICENSES/GPL-3.0.txt`](LICENSES/GPL-3.0.txt) |

### VinuFinance

| File | Origin | Licence |
|---|---|---|
| `contracts/vinufinance/BasePool.sol` | Modified from `contracts/BasePool.sol` in [mysofinance/v1-core-protocol](https://github.com/mysofinance/v1-core-protocol) at commit `08de1b5755c56fa2dc1dffd67bda20bc83aabfb1`, the file's last change there (583 of 920 lines). The upstream file's SPDX header says GPL-3.0; the upstream `package.json` says ISC; the repository has no `LICENSE` file. The explorer has no verified source for the listed BasePool addresses. | SPDX header: GPL-3.0, [`LICENSES/GPL-3.0.txt`](LICENSES/GPL-3.0.txt) |
| `contracts/vinufinance/Controller.sol` | VinuFinance. The same as the explorer's verified source for `0x17bA239f2815BA01152522521737275a2439216f`, apart from line endings. | SPDX header: GPL-3.0, [`LICENSES/GPL-3.0.txt`](LICENSES/GPL-3.0.txt) |
| `contracts/vinufinance/MultiClaim.sol` | VinuFinance. It differs from the explorer's verified source for `0xA260d19aEe266cC85F41f160271F9C72ea8E2837`, tracked in https://github.com/VinuChain/Vinuchain-Lists/issues/154. | SPDX header: GPL-3.0, [`LICENSES/GPL-3.0.txt`](LICENSES/GPL-3.0.txt) |

### VinuEarn

VinuEarn's staking pool is derived from PancakeSwap's `SmartChefInitializable`, in
`projects/farms-pools/contracts/SmartChefInitializable.sol` of PancakeSwap's
`pancake-smart-contracts` repository at commit `d8f55093a43a7e8913f7730cfff3589a46f5c014`. The
original repository is no longer available; [a public copy of the original](https://github.com/SuperBubble06/pancake-smart-contracts/blob/d8f55093a43a7e8913f7730cfff3589a46f5c014/projects/farms-pools/contracts/SmartChefInitializable.sol)
is pinned to that commit. VinuEarn splits the contract into an abstract base and the staking
contract, counts rewards per second instead of per block, adds recovery of NFTs sent to the
pool, and uses OpenZeppelin's 0.8 contracts in place of `bsc-library`. PancakeSwap's verified
`SmartChefFactory` on BNB Smart Chain,
[`0xFfF5812C35eC100dF51D5C9842e8cC3fe60f9ad7`](https://sourcify.dev/server/repo-ui/56/0xFfF5812C35eC100dF51D5C9842e8cC3fe60f9ad7),
contains a later version of the same contract. The upstream file's SPDX line and
`projects/farms-pools/package.json` say MIT; the copy has no `LICENSE` file and no copyright
line.

| File | Origin | Licence |
|---|---|---|
| `contracts/vinuearn/VinuEarnCommon.sol` | Derived from `SmartChefInitializable.sol` at commit `d8f55093a43a7e8913f7730cfff3589a46f5c014` (58 of 185 lines; 49 against the `SmartChefInitializable` contract alone in the verified BNB Smart Chain file). | SPDX header: MIT. Upstream: MIT (SPDX line and `package.json`), no licence text or copyright line. |
| `contracts/vinuearn/VinuEarnInitializable.sol` | Derived from `SmartChefInitializable.sol` at commit `d8f55093a43a7e8913f7730cfff3589a46f5c014` (36 of 92 lines; 32 against the `SmartChefInitializable` contract alone in the verified BNB Smart Chain file). | SPDX header: MIT. Upstream: MIT (SPDX line and `package.json`), no licence text or copyright line. |

### VinuNFT

VinuNFT is based on the Zang contracts, [zangGallery/contracts](https://github.com/zangGallery/contracts),
Copyright (c) 2021 zang, under the MIT licence in [`LICENSES/MIT-zang.txt`](LICENSES/MIT-zang.txt).

| File | Origin | Licence |
|---|---|---|
| `contracts/vinunft/TextNFT.sol` | Modified from `src/ZangNFT.sol` at commit `c629a4649a7453eaae1a0dc2a64d4397041ac61e` (116 of 146 lines). | MIT, [`LICENSES/MIT-zang.txt`](LICENSES/MIT-zang.txt) |
| `contracts/vinunft/ImageNFT.sol` | Shares 29 of its 53 lines with `src/ZangNFT.sol` at commit `24816915a636ab690ba1e003ad60d84008ae7f6e`. | MIT, [`LICENSES/MIT-zang.txt`](LICENSES/MIT-zang.txt) |
| `contracts/vinunft/Marketplace.sol` | Shares 39 of its 131 lines with `src/Marketplace.sol` at commit `131f4c15d519921b4e4f985aa045a1e5e96cb278`. | MIT, [`LICENSES/MIT-zang.txt`](LICENSES/MIT-zang.txt) |
| `contracts/vinunft/NFTCommissions.sol` | Shares 14 of its 26 lines with `src/ZangNFTCommissions.sol` at commit `89997920feb8bc748e29fa08cf281b8f8d94b872`. | MIT, [`LICENSES/MIT-zang.txt`](LICENSES/MIT-zang.txt) |
| `contracts/vinunft/StringUtils.sol` | Modified from `src/StringUtils.sol` at commit `df291066fa62dc234004ae8f5c666873c2414bbc` (48 of 49 lines). | MIT, [`LICENSES/MIT-zang.txt`](LICENSES/MIT-zang.txt) |
| `contracts/vinunft/MetadataUtils.sol` | `base64.sol` from [Brechtpd/base64](https://github.com/Brechtpd/base64) at commit `4d85607b18d981acff392d2e99ba654305552a97`, unchanged (Zang ships the same file as `src/MetadataUtils.sol`). Copyright (c) 2021 Brecht Devos. | MIT, [`LICENSES/MIT-base64.txt`](LICENSES/MIT-base64.txt) |

### Vita Inu

| File | Origin | Licence |
|---|---|---|
| `contracts/vitainu/VitaInu.sol` | Inlines `Context`, `IERC20`, `IERC20Metadata`, `ERC20` and `ERC20Burnable` from [OpenZeppelin/openzeppelin-contracts](https://github.com/OpenZeppelin/openzeppelin-contracts) 4.9, with comments removed (88 of its 116 lines are in `contracts/token/ERC20/ERC20.sol` at v4.9.0). Copyright (c) 2016-2023 zOS Global Limited and contributors. | MIT, [`LICENSES/MIT-openzeppelin.txt`](LICENSES/MIT-openzeppelin.txt) |

### VNS (ENS)

VNS is a fork of the Ethereum Name Service contracts, [ensdomains/ens-contracts](https://github.com/ensdomains/ens-contracts),
Copyright (c) 2018, True Names Limited, under the MIT licence in
[`LICENSES/MIT-ens.txt`](LICENSES/MIT-ens.txt) (the `LICENSE.txt` of the published
`@ensdomains/ens-contracts` 1.6.2 and 1.7.0, which are identical). Each file below was compared
with the file of the same name in both published versions, ignoring whitespace at line ends:
"differs" means the text is not the same as that version's.

| File | Upstream file | Against 1.6.2 | Against 1.7.0 |
|---|---|---|---|
| `contracts/vns/BaseRegistrarImplementation.sol` | `contracts/ethregistrar/BaseRegistrarImplementation.sol` | identical | identical |
| `contracts/vns/DefaultReverseRegistrar.sol` | `contracts/reverseRegistrar/DefaultReverseRegistrar.sol` | identical | identical |
| `contracts/vns/DefaultReverseResolver.sol` | `contracts/reverseResolver/DefaultReverseResolver.sol` | differs | identical |
| `contracts/vns/DummyOracle.sol` | `contracts/ethregistrar/DummyOracle.sol` | identical | identical |
| `contracts/vns/ENSRegistry.sol` | `contracts/registry/ENSRegistry.sol` | identical | identical |
| `contracts/vns/ETHRegistrarController.sol` | `contracts/ethregistrar/ETHRegistrarController.sol` | differs | differs |
| `contracts/vns/ETHRegistrarControllerPrePause.sol` | `contracts/ethregistrar/ETHRegistrarController.sol` (an earlier VNS version of it) | differs | differs |
| `contracts/vns/ExponentialPremiumPriceOracle.sol` | `contracts/ethregistrar/ExponentialPremiumPriceOracle.sol` | identical | identical |
| `contracts/vns/ExponentialPremiumPriceOraclePreOwnable.sol` | `contracts/ethregistrar/ExponentialPremiumPriceOracle.sol` and `StablePriceOracle.sol` (an earlier VNS version of them) | differs | differs |
| `contracts/vns/GatewayProvider.sol` | `contracts/ccipRead/GatewayProvider.sol` | identical | identical |
| `contracts/vns/NameWrapper.sol` | `contracts/wrapper/NameWrapper.sol` | differs | differs |
| `contracts/vns/OwnedResolver.sol` | `contracts/resolvers/OwnedResolver.sol` | identical | identical |
| `contracts/vns/PublicResolver.sol` | `contracts/resolvers/PublicResolver.sol` | differs | identical |
| `contracts/vns/ReverseRegistrar.sol` | `contracts/reverseRegistrar/ReverseRegistrar.sol` | identical | identical |
| `contracts/vns/Root.sol` | `contracts/root/Root.sol` | identical | identical |
| `contracts/vns/StaticBulkRenewal.sol` | `contracts/ethregistrar/StaticBulkRenewal.sol` | identical | identical |
| `contracts/vns/StaticMetadataService.sol` | `contracts/wrapper/StaticMetadataService.sol` | identical | identical |
| `contracts/vns/UniversalResolver.sol` | `contracts/universalResolver/UniversalResolver.sol` | identical | identical |
| `contracts/vns/vns-port.patch` | A diff of `contracts/ethregistrar/ETHRegistrarController.sol`, `contracts/ethregistrar/StablePriceOracle.sol`, `contracts/utils/NameCoder.sol` and `contracts/wrapper/NameWrapper.sol` from ENS to VNS, with excerpts of each | n/a | n/a |

`BaseRegistrarImplementation.sol`, `DummyOracle.sol`, `ENSRegistry.sol`, `ReverseRegistrar.sol`
and `Root.sol` have no SPDX line, upstream or here; ens-contracts' `LICENSE.txt` is the licence
of the repository they come from. `contracts/vns/VinuUsdOracle.sol` and
`VinuUsdOraclePreCeiling.sol` are VinuChain's own and have no ENS counterpart.

## Files not in the npm package

The npm package leaves these out (`files` in `package.json`). The release
archive, `vinuchain-lists-registry-<tag>.tar.gz`, leaves out the same files except
`contracts/vns/abis/` and `contracts/vns/source/`. It keeps the second apart from
`contracts/utils/UniversalSigValidator.sol`, that file's artifacts (its bytecode) and the solc
0.8.26 build-info file, which embeds it (`scripts/release/archive-files.js`).

| Path | Origin | Licence |
|---|---|---|
| `contracts/vinuchain/SFC.sol`, `NodeDriver.sol`, `NodeDriverAuth.sol` | Based on the Solidity 0.5 SFC of [Fantom-foundation/opera-sfc](https://github.com/Fantom-foundation/opera-sfc). | The files have no SPDX line. The upstream repository has no `LICENSE` file; its `package.json` says MIT. |
| `contracts/vinuchain/verification/` | The SFC rebuild inputs and outputs; the standard JSON input embeds `SFC.sol`. | As `SFC.sol`. |
| `contracts/vinufinance/EmergencyWithdrawal.sol` | VinuFinance. The same as the explorer's verified source for `0xeBC1C9Ae7FC761330929d682d97334513C1FcB4b`. | SPDX header: UNLICENSED. |
| `contracts/vns/abis/` | The ABIs of the contracts in `contracts/vns/source/`, copied from its artifacts. | As `contracts/vns/source/`. |
| `contracts/vns/source/` | The VNS build tree: [ensdomains/ens-contracts](https://github.com/ensdomains/ens-contracts) with VinuChain's changes. Of its 162 Solidity files, 157 are identical to `@ensdomains/ens-contracts` 1.7.0; `ethregistrar/ETHRegistrarController.sol`, `ethregistrar/StablePriceOracle.sol`, `utils/NameCoder.sol` and `wrapper/NameWrapper.sol` are modified; `ethregistrar/VinuUsdOracle.sol` is VinuChain's own. Its `package.json` version field says 1.6.2. | The ENS files say MIT in their SPDX line or have none (30 files); ens-contracts' `LICENSE.txt`, [`LICENSES/MIT-ens.txt`](LICENSES/MIT-ens.txt), is the licence of the repository they come from. `contracts/ccipRead/CCIPReader.sol` is modified from [unruggable-labs/CCIPReader.sol](https://github.com/unruggable-labs/CCIPReader.sol) and says "MIT License", "Portions Copyright (c) 2025 Unruggable" and "Portions Copyright (c) 2025 ENS Labs Ltd". `contracts/wrapper/mocks/ERC1155ReceiverMock.sol` says "Copyright (c) 2016-2020 zOS Global Limited". `contracts/utils/UniversalSigValidator.sol` says UNLICENSED, as it does upstream. `contracts/ethregistrar/VinuUsdOracle.sol` is VinuChain's own, under the repository's MIT licence. The files under `artifacts/` contain code from these npm packages, compiled into bytecode or, in the build-info files, as source: `@openzeppelin/contracts` 4.9.3 (MIT, Copyright (c) 2016-2023 zOS Global Limited and contributors, [`LICENSES/MIT-openzeppelin.txt`](LICENSES/MIT-openzeppelin.txt)); `@openzeppelin/contracts` 5.1.0 (MIT, Copyright (c) 2016-2024 Zeppelin Group Ltd, [`LICENSES/MIT-openzeppelin-5.1.txt`](LICENSES/MIT-openzeppelin-5.1.txt)); `@unruggable/gateways` 1.3.5 (MIT, Copyright (c) 2023 Nick Johnson, [`LICENSES/MIT-unruggable-gateways.txt`](LICENSES/MIT-unruggable-gateways.txt)); `@ensdomains/buffer` 0.1.3 (BSD-2-Clause, Copyright (c) 2018, Ethereum Name Service, [`LICENSES/BSD-2-Clause-ens-buffer.txt`](LICENSES/BSD-2-Clause-ens-buffer.txt)); and `@ensdomains/solsha1` 0.0.3 (BSD-2-Clause, Copyright (c) 2017, Nick Johnson, [`LICENSES/BSD-2-Clause-solsha1.txt`](LICENSES/BSD-2-Clause-solsha1.txt)). |
| `tests/data/ethereum-lists/eip155-206.json`, `eip155-207.json` | Used only by the tests. `_data/chains/` in [ethereum-lists/chains](https://github.com/ethereum-lists/chains) at commit `9208aeeacc41ec990b8f156434000c4f1ddd95e6`, unchanged. Copyright (c) 2026 (upstream names no holder). | MIT, `tests/data/ethereum-lists/LICENSE` |
