# Third-party notices

This repository's own content is under the MIT licence in [`LICENSE`](LICENSE). That licence
does not cover a source file whose SPDX header names another licence: each such file stays
under the licence it names. The files below come from other projects. Their licence texts are
in [`LICENSES/`](LICENSES/); the copies used only by the tests, which are not in the npm package
or the release archive, keep theirs beside them.

| File | Origin | Licence |
|---|---|---|
| `contracts/vinuchain/StakerInfo.sol` | [block42-blockchain-company/fantom-staker-info](https://github.com/block42-blockchain-company/fantom-staker-info) at commit `1b1484130ed3a54752cefeccf1b26623047787eb` (`smart-contract/contracts/StakerInfo.sol` and `Ownable.sol`). Copyright (c) 2020 block42 Blockchain Company GmbH. Its `Ownable` is `contracts/ownership/Ownable.sol` from [OpenZeppelin/openzeppelin-contracts](https://github.com/OpenZeppelin/openzeppelin-contracts) v2.5.1 with `Context` removed (three lines differ). Copyright (c) 2016-2019 zOS Global Limited. | MIT, [`LICENSES/MIT-block42.txt`](LICENSES/MIT-block42.txt) and [`LICENSES/MIT-openzeppelin-2.5.txt`](LICENSES/MIT-openzeppelin-2.5.txt) |
| `contracts/vinuchain/OptimizedTransparentUpgradeableProxy.sol` | `solc_0.7/proxy/OptimizedTransparentUpgradeableProxy.sol` from [wighawag/hardhat-deploy](https://github.com/wighawag/hardhat-deploy) at commit `ef1abc1e8bd909f7bc2381365bbe060de0b80e06`, unchanged. Copyright (c) 2020 Ronan Sandford. That file is modified from `contracts/proxy/TransparentUpgradeableProxy.sol` in [OpenZeppelin/openzeppelin-contracts](https://github.com/OpenZeppelin/openzeppelin-contracts) v3.2.1-solc-0.7, the closest release. Copyright (c) 2016-2020 zOS Global Limited. | MIT, [`LICENSES/MIT-hardhat-deploy.txt`](LICENSES/MIT-hardhat-deploy.txt) and [`LICENSES/MIT-openzeppelin-3.2.txt`](LICENSES/MIT-openzeppelin-3.2.txt) |
| `contracts/vinuchain/EntryPoint.sol` | `contracts/core/EntryPoint.sol` from [eth-infinitism/account-abstraction](https://github.com/eth-infinitism/account-abstraction) v0.7.0. Modified on 2026-12-25 by adding a header comment; the code is unchanged. | GPL-3.0 (the file's SPDX header and the upstream repository's `LICENSE`), [`LICENSES/GPL-3.0.txt`](LICENSES/GPL-3.0.txt) |
| `tests/data/ethereum-lists/eip155-206.json`, `eip155-207.json` (tests only) | `_data/chains/` in [ethereum-lists/chains](https://github.com/ethereum-lists/chains) at commit `9208aeeacc41ec990b8f156434000c4f1ddd95e6`, unchanged. Copyright (c) 2026 (upstream names no holder). | MIT, `tests/data/ethereum-lists/LICENSE` |

Other sources in the package whose SPDX header names a licence other than MIT, or that have no
SPDX line, are listed in https://github.com/VinuChain/Vinuchain-Lists/issues/146. That issue also
tracks notices for the remaining third-party MIT sources, including the ENS-derived files in
`contracts/vns/` (from `@ensdomains/ens-contracts` 1.7.0).
