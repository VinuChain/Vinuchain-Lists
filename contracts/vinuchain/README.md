# VinuChain core contracts: sources and evidence

`info.json` lists the core protocol contracts on mainnet (207) and testnet (206). This note
says where each source file comes from and how each row was checked. For the SFC compiler
settings and build files, see
[`verification/README.md`](https://github.com/VinuChain/Vinuchain-Lists/blob/main/contracts/vinuchain/verification/README.md). Licences
of third-party sources are in [`THIRD_PARTY_NOTICES.md`](../../THIRD_PARTY_NOTICES.md).

`SFC.sol`, `NodeDriver.sol`, `NodeDriverAuth.sol` and `verification/` are in the
[repository](https://github.com/VinuChain/Vinuchain-Lists/tree/main/contracts/vinuchain) but not
in the `@vinu/registry` npm package or the release archive; their ABIs are in all three.

Every row's `codeHash` is the keccak256 of `eth_getCode` at its address, and
`npm run validate:package:live` checks it against both chains. That command also checks that
every function selector in each row's ABI is in the deployed code.

## Sources

| File | Rows | Where it comes from | Match |
|---|---|---|---|
| `SFC.sol` | SFC 207 and 206 | VinuChain's changes (cycle 165, see `verification/`) to the Solidity 0.5 SFC of [Fantom-foundation/opera-sfc](https://github.com/Fantom-foundation/opera-sfc) | `verification/` has the build settings, the runtime digest and how to rebuild it; same code hash on both chains |
| `NodeDriver.sol`, `NodeDriverAuth.sol` | NodeDriver and NodeDriverAuth 207 | The flattened SFC source they were compiled from, based on the same Fantom SFC | Each file's header records its rebuild (solc 0.5.17, 200 runs, istanbul): the deployed code apart from the trailing metadata hash. Pinned by `codeHash` and checked live |
| `StakerInfo.sol` | StakerInfo 207 `0xb914…877C`, 206 `0x6b39…112A` | [block42-blockchain-company/fantom-staker-info](https://github.com/block42-blockchain-company/fantom-staker-info) at commit `1b1484130ed3a54752cefeccf1b26623047787eb`, `smart-contract/contracts/StakerInfo.sol` and `Ownable.sol`. MIT License, Copyright (c) 2020 block42 Blockchain Company GmbH; the full notice is in the file. Ownable is inlined here; it comes from OpenZeppelin 2.5.1, MIT License, Copyright (c) 2016-2019 zOS Global Limited. | solc 0.5.17, optimizer off: the deployed code apart from the trailing metadata hash. The original build's file paths are not known, so no byte-for-byte match is claimed. |
| `EntryPoint.sol` | EntryPoint 206 | `contracts/core/EntryPoint.sol` from eth-infinitism/account-abstraction v0.7.0 (also npm `@account-abstraction/contracts` 0.7.0), with OpenZeppelin 5.0.0. GPL-3.0, per the file's SPDX line and the upstream repository's `LICENSE`. | solc 0.8.23, 1,000,000 runs, viaIR, paris: byte for byte, metadata hash included, once the SenderCreator immutable is masked. The code hash is the same as the canonical EntryPoint v0.7 on Ethereum mainnet. There is no code at this address on VinuChain mainnet (207). |
| `OptimizedTransparentUpgradeableProxy.sol` | Quota/Payback V1 proxies 206 `0x824B…9C5D` and 207 `0x1c42…cda6` | [wighawag/hardhat-deploy](https://github.com/wighawag/hardhat-deploy) `solc_0.7/proxy/OptimizedTransparentUpgradeableProxy.sol` at commit `ef1abc1e8bd909f7bc2381365bbe060de0b80e06`, byte for byte. MIT, Copyright (c) 2020 Ronan Sandford. Modified there from OpenZeppelin 3.2.1's `TransparentUpgradeableProxy.sol`, MIT, Copyright (c) 2016-2020 zOS Global Limited. | The two proxies have the same code hash; pinned and checked live |
| `QuotaContract.sol` | QuotaContract 206 and 207 (legacy) | This repo | The two implementations have the same code hash; pinned and checked live |
| `QuotaContractV2.sol` | QuotaContractV2 206 `0x89D1…29e4`, 207 `0x5D98…44AB` | This repo | Pinned by `codeHash` and checked live |
| `QuotaContractV2Legacy202605.sol` | Superseded QuotaContractV2 206 `0xdEA4…c850` | The explorer's verified source for [that address](https://testnet.vinuexplorer.org/address/0xdEA4687FDBA2528d1b30222e199c90b63AF8c850) (verified 2026-05-14, read 2026-12-25), taken from the explorer API | solc 0.8.19, 200 runs, literal metadata: byte for byte, metadata hash included. The file here renames the contract so it declares its artifact, so only the metadata hash differs. |

## Superseded testnet QuotaContractV2 (legacy-2026-05)

`0xdEA4…c850` was replaced by `0x89D1…29e4` two days after it was deployed. Its
`stakeFor(address)` makes the receiver the owner of the stake, so the wallet that funded it
cannot withdraw it, and it has no `unstakeFor` or `getFundedStake`. Do not fund it. It has no
stake left (`totalStake()` is 0 at testnet block 1,766,154), but it still holds 1,010 VC: one
unlocked withdrawal request (id 1, unlocked 2026-05-22) that its delegator can take with
`withdrawStake(1)`. It is listed for that balance and for its history on chain.

## Mainnet Quota/Payback V1 (legacy-2024-05)

- Proxy `0x1c4269fBBD4a8254F69383eeF6aF720bCD0aCda6` was created at block 763,003 on 2024-05-24.
  Its implementation `0x9D6Aa03a8D4AcF7b43c562f349Ee45b3214c3bbF` was created at block 763,001.
- The EIP-1967 implementation slot of the proxy holds `0x9d6a…3bbf`.
- It is replaced by QuotaContractV2 `0x5D98…44AB`. A node takes the payback contract from the
  network rules, and `eth_getRules` at `latest` (2026-12-25) names `0x5D98…44AB` as
  `Economy.QuotaCacheAddress`, with the `PaybackV2` upgrade on. Stake in V1 therefore no longer
  earns fee refunds: only withdraw from it.
- The V1 contract itself still takes deposits. Read with `eth_call` at block 15,724,588, from
  `0xFC00FACE00000000000000000000000000000000` (which holds a balance), `stake()`
  (`0x3a4b66f1`) with value 0 reverts with "zero amount", and with 1 wei it returns `0x`.
  The public RPC keeps only recent state, so repeat it at `latest`.

## `deployBlock`

`deployBlock` is the block of the creation transaction, taken from the explorer's
`creation_transaction_hash` and its receipt (whose `contractAddress` is the row's address).
Consumers that scan logs can start there. `validate:package:live` checks that it is not
after the chain head.

| Row | Block | Date (UTC) |
|---|---|---|
| StakerInfo 207 `0xb914…877C` | 18 | 2023-09-19 |
| StakerInfo 206 `0x6b39…112A` | 14 | 2023-09-19 |
| Quota V1 proxy 206 `0x824B…9C5D` | 320,230 | 2024-04-29 |
| QuotaContract 206 `0x0c87…ce82` | 320,229 | 2024-04-29 |
| Quota V1 proxy 207 `0x1c42…cda6` | 763,003 | 2024-05-24 |
| QuotaContract 207 `0x9D6A…3bbF` | 763,001 | 2024-05-24 |
| Superseded QuotaContractV2 206 `0xdEA4…c850` | 1,457,620 | 2026-05-14 |
| QuotaContractV2 206 `0x89D1…29e4` | 1,459,977 | 2026-05-16 |
| QuotaContractV2 207 `0x5D98…44AB` | 14,616,227 | 2026-08-20 |

SFC, NodeDriver and NodeDriverAuth have no creation transaction: the node writes them into
state. The explorer has no creation transaction for EntryPoint either, so those rows carry no
`deployBlock`.
