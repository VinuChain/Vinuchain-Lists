# VinuChain core contracts: sources and evidence

`info.json` lists the core protocol contracts on mainnet (207) and testnet (206). This note
says where each source file comes from and how each row was checked. For the SFC compiler
settings and build files, see [`verification/README.md`](verification/README.md).

Every row's `codeHash` is the keccak256 of `eth_getCode` at its address, and
`npm run validate:package:live` checks it against both chains. That command also checks that
every function selector in each row's ABI is in the deployed code.

## Sources

| File | Rows | Where it comes from | Match |
|---|---|---|---|
| `SFC.sol` | SFC 207 and 206 | This repo (cycle 165, see `verification/`) | Same code hash on both chains |
| `StakerInfo.sol` | StakerInfo 207 `0xb914…877C`, 206 `0x6b39…112A` | [block42-blockchain-company/fantom-staker-info](https://github.com/block42-blockchain-company/fantom-staker-info) at commit `1b1484130ed3a54752cefeccf1b26623047787eb`, `smart-contract/contracts/StakerInfo.sol` and `Ownable.sol`. MIT License, Copyright (c) 2020 block42 Blockchain Company GmbH. Ownable is inlined here. | solc 0.5.17, optimizer off: the deployed code apart from the trailing metadata hash. The original build's file paths are not known, so no byte-for-byte match is claimed. |
| `EntryPoint.sol` | EntryPoint 206 | `contracts/core/EntryPoint.sol` from eth-infinitism/account-abstraction v0.7.0 (npm `@account-abstraction/contracts` 0.7.0, GPL-3.0), with OpenZeppelin 5.0.0 | solc 0.8.23, 1,000,000 runs, viaIR, paris: byte for byte, metadata hash included, once the SenderCreator immutable is masked. The code hash is the same as the canonical EntryPoint v0.7 on Ethereum mainnet. There is no code at this address on mainnet. |
| `QuotaContract.sol` | QuotaContract 206 and 207 (legacy) | This repo | The two implementations have the same code hash |
| `QuotaContractV2.sol` | QuotaContractV2 206 `0x89D1…29e4`, 207 `0x5D98…44AB` | This repo | |
| `QuotaContractV2Legacy202605.sol` | Superseded QuotaContractV2 206 `0xdEA4…c850` | The explorer's verified source for [that address](https://testnet.vinuexplorer.org/address/0xdEA4687FDBA2528d1b30222e199c90b63AF8c850) (verified 2026-05-14, read 2026-12-25), taken from the explorer API | solc 0.8.19, 200 runs, literal metadata: byte for byte, metadata hash included. The file here renames the contract so it declares its artifact, so only the metadata hash differs. |

## Mainnet Quota/Payback V1 (legacy-2024-05)

- Proxy `0x1c4269fBBD4a8254F69383eeF6aF720bCD0aCda6` was created at block 763,003 on 2024-05-24.
  Its implementation `0x9D6Aa03a8D4AcF7b43c562f349Ee45b3214c3bbF` was created at block 763,001.
- The EIP-1967 implementation slot of the proxy holds `0x9d6a…3bbf`.
- The proxy is retired by site policy: since 2026-08-29 the site offers withdraw only. The
  contract itself still takes deposits. Read with `eth_call` at block 15,724,588 from a funded
  address, `stake()` (`0x3a4b66f1`) with value 0 reverts with "zero amount", and with 1 wei it
  returns `0x`.
- Mainnet QuotaContractV2 `0x5D98…44AB` replaces it.

## `deployBlock`

`deployBlock` is the block of the creation transaction, taken from the explorer's
`creation_transaction_hash` and its receipt. Consumers that scan logs can start there. It is
set only on the two active QuotaContractV2 rows:

| Row | Block | Date (UTC) |
|---|---|---|
| QuotaContractV2 207 `0x5D98…44AB` | 14,616,227 | 2026-08-20 |
| QuotaContractV2 206 `0x89D1…29e4` | 1,459,977 | 2026-05-16 |

The superseded testnet V2 `0xdEA4…c850` was created at block 1,457,620 (2026-05-14). Both
StakerInfo contracts date from 2023-09-19, at block 18 on mainnet and block 14 on testnet.
