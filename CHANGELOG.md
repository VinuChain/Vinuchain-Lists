# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `@vinu/registry` package: typed, tree-shakeable ESM (`lib/*.mjs` + `.d.mts`) generated
  from the JSON sources by `npm run build`. Exports chain metadata, verified tokens with
  status, the token blacklist, contract addresses per product and generation, `as const`
  ABIs, and VinuSwap fee tiers, tick spacings, role-keyed deployments, pool blacklist and
  pool init code hash.
- `registry/chains.json`, `registry/token-blacklist.json`, `registry/vinuswap.json` and
  their schemas. The token blacklist holds the VinuSwap frontend's three hidden tokens and the
  VIR look-alike `0x6BC30Ebb…4d00` (`symbol()` VIR, `name()` VinuRepublic) that the
  blacklisted pool pairs with WVC.
- Optional `generation` on contract entries (`current` when omitted, `legacy-YYYY-MM`
  for superseded deployments). The legacy-2024-09 and legacy-2024-06 VinuSwap factory,
  router, position manager and quoter are now listed, with code hashes, and the legacy-2024-06
  position descriptor (legacy-2024-09 has none).
- `npm run validate:package` (schemas, EIP-55 checksums, duplicate symbol and address pairs,
  an address verified and blacklisted on the same chain, named with both files, and strict ABI
  parsing) and `npm run validate:package:live` (read-only: every chain's RPCs probed for its own
  `eth_chainId`, then a comparison with VinuChain mainnet and testnet: `eth_getCode`/codeHash of
  every contract row on either chain, Controller `defaultTickSpacing`, and the function selectors
  of each contract row's ABI against the deployed code; when no testnet RPC answers, the testnet
  rows are skipped with a warning, and ABIs with no contract row, such as `VinuSwapPool`,
  `TieredDiscount` and `WETH9`, are not compared). The validation, release and npm publish
  workflows run both live checks with a 3000 ms retry backoff (`ONCHAIN_RPC_RETRY_BASE_MS`), and
  the package live check also with 3000 ms between requests (`PACKAGE_LIVE_PACE_MS`), because the
  public RPC answers HTTP 429 at the 250 ms defaults. The selector check is a linear scan: it
  walks the whole code one instruction at a time (push data is never read as code) and collects
  every PUSH0 to PUSH4 value as a 4-byte constant (shorter pushes
  left-padded, so selectors with leading zero bytes are found). Fewer than half of an ABI's
  selectors present is an error (wrong ABI or wrong address); any missing one is a warning. It
  finds a constant that appears in the code, not a function that is dispatched: a selector the
  code only uses as data reads present (one it passes to another contract, and every selector of
  a child whose creation code it embeds: a VinuSwap factory carries all 26 pool selectors), so a
  wrong ABI that shares most of its constants with the code passes, with a warning or with none.
  The pinned `codeHash` ties a row's address to its exact bytecode but says nothing about the ABI
  attached to it, so a wrong ABI on a row whose address and code are right is caught only by
  this check or by review. The Solidity metadata at the end of the code is scanned too, so a
  constant in it can read as present; it cannot shift the instructions before it. A proxy is checked against its shell and EIP-1967
  implementation together, using the bytes whose code hashes were just checked, read once, so an
  upgrade between two reads cannot make the two checks cover different code.
- `getTokenStatus` returns `'blacklisted'` before `'verified'`, so a token in both lists fails
  safe.
- `requireContract(project, name, filter)`: like `getContract`, but throws when the row is
  absent, for consumers that must not run with a missing address.
- `contracts/vinuearn`: the four VinuEarn staking pools, with the `VinuEarnInitializable`
  source and ABI from VinuChain/VinuEarn.
- `contracts/vns/ETHRegistrarControllerPrePause`: the registrar controller source and ABI
  from before the F3 pause change, now the artifact of the three superseded testnet
  controllers (Legacy, Previous, Retired), whose deployed dispatchers match it exactly.
- `contracts/vns/VinuUsdOraclePreCeiling` and `contracts/vns/ExponentialPremiumPriceOraclePreOwnable`:
  the sources and ABIs the testnet oracles were deployed with, now the artifacts of their rows.
  `VinuUsdOracle` and `PreviousVinuUsdOracle` run the oracle from before the setter ceilings
  (`VinuUsdOracle.sol`, with them, is the source for the next deploy); the Legacy and Previous
  `ExponentialPremiumPriceOracle` rows run the one whose rent prices are immutable and that has no
  owner. Compiled from the build-info committed at the time, each reproduces its rows' runtime
  code (the premium oracles apart from the immutables their constructors set).
- VinuSwap fee tiers record `tickSpacing.current` for every tier: a number is the
  Controller's default for new pools, `0` means it has none (`createStandardPool` reverts).
  An absent generation means the spacing was not recorded; `getTickSpacing` returns
  `undefined` for it rather than reporting the tier unavailable. The `FeeTier` type makes
  `tickSpacing.current` a required number. Generation tags must name a real month
  (`legacy-YYYY-01` to `-12`).
- `docs/consumers.md`: migration map for VinuSwap-Frontend.
- Manual `publish-npm.yml` workflow (dry run by default). A read-only check job validates, tests
  and packs; a separate publish job, the only one with an OIDC token, runs only for a real publish
  from main in the `npm` environment (restrict its deployment branches to main). It publishes with
  npm trusted publishing (OIDC, npm 11.5.1 or later, no secret) or, until that is set up, a
  granular access token in that environment's `NPM_TOKEN` secret.

### Changed

- `contracts/vinuchain/QuotaContract`: the source and ABI are now the implementation deployed at
  testnet `0x0c8735bD…ce82` (34 functions), taken from the hardhat-deploy solc input in
  VinuChain/vinu-quotacontract, which solc 0.8.19 compiles to its runtime code byte for byte. They
  had described a receiver upgrade (`stakeFor`, `unstakeFor`, `getFundedStake`,
  `getExternallyFundedStake`) that was never deployed behind the legacy proxy; those functions are
  in `QuotaContractV2`.
- `scripts/deploy-vns-controller-with-pause.js` calls `setController(address, bool)` on
  NameWrapper, ReverseRegistrar and DefaultReverseRegistrar (only BaseRegistrar has
  `addController`/`removeController`, so the swap used to revert after the first surface), and
  after the swap writes `deployment-testnet.json` and `info.json`, checking before the first
  transaction that those writes can land. It warns that `StaticBulkRenewal` must be redeployed
  against the new controller.

- `contracts/vinufinance`: the four `BasePool` rows were VinuEarn staking pools (their
  bytecode has every `VinuEarnInitializable` selector and none of `BasePool`'s). They moved
  to `contracts/vinuearn`, and the ten pools the VinuFinance Controller has whitelisted
  (`getProposal` action 2, executed, `poolWhitelisted`) replace them, each with its code hash.
- `contracts/vinuchain/NodeDriverAuth`: the ABI and source described an undeployed
  time-locked version (17 of 34 functions absent on chain). The ABI is replaced with the
  deployed one, and `NodeDriverAuth.sol` and `NodeDriver.sol` are now the complete flattened
  upstream source they were compiled from, which compiles on its own (solc 0.5.17, optimizer
  200 runs, istanbul) to runtime bytecode equal to the code at `0xD100ae…0000` and
  `0xd100A01E…0000` apart from the metadata hash.
- `scripts/deploy-vns-oracle-stack.js` writes `generation` on every Legacy and Previous
  row, dated from the archived contract's deployment block or transaction, and pins each
  row's `codeHash` to its own address. All archived rows are dated and hashed before the
  first transaction; a row that moves to a new address never keeps the old contract's
  hash, a curated `artifact` survives a rerun for the same deployment, and every row it
  writes carries the verified target `chainId`. Newly inserted rows pass the schema once
  their `codeHash` is pinned: if the just-deployed code cannot be read after three tries,
  the row is written without one (the transactions are already on chain), the schema
  rejects it, and `npm run capture:codehashes` pins it from the live code. Rows
  are found by chain and name, so a same-name row on another chain is never overwritten or
  read.
- Testnet `VNSRegistrarController` is the pause-enabled `0x67f98d…1695` (the F3 swap);
  `0x313b4C…Db14` is archived as `RetiredVNSRegistrarController`. The superseded testnet
  Quota proxy and `QuotaContract` are tagged `legacy-2024-04`.
- Package renamed from `vinuchain-lists` to `@vinu/registry`; the published files no
  longer include `scripts/` or the VNS hardhat project (`contracts/vns/source`,
  `contracts/vns/abis`).
- Duplicate contract-name warnings are scoped per chain and generation.
- CI and publishing set `package-manager-cache: false` on `actions/setup-node`: the
  `devEngines.packageManager` field would otherwise turn npm caching on, including in the
  publish job. The VNS oracle workflows keep their explicit `cache: 'npm'`.

## [1.1.0] - 2026-01-03

### Added

#### Logo File Requirement
- **BREAKING:** Token submissions now require a logo file (`{address}.png/jpg/webp`)
- New `logo-validator.js` module validates:
  - Logo file existence (required)
  - File size limits (warning >100KB, error >500KB)
  - Magic byte validation (file content matches extension)
- 23 new unit tests for logo validation
- Downloaded logos for all 7 existing tokens from their `logoURI` URLs

#### Documentation Updates
- Updated README.md with logo requirements and specifications
- Updated token submission issue template (logo now required)
- Updated `tokens/EXAMPLE.md` with logo file documentation
- Updated token schema description to note logo requirement

### Changed
- Token validation now checks for logo file before validating other fields
- `logoURI` field is now optional (physical logo file is required instead)

## [1.0.0] - 2025-11-23

### Added

#### Tokens Registry
- 7 initial tokens migrated from tokens-list
  - VINU (Vita Inu)
  - WVC (Wrapped VC)
  - USDT@VinuChain
  - ETH@VinuChain
  - VIN (VINUHUB)
  - BTC@VinuChain
  - VIR (VinuRepublic)
- Token schema with optional "project" field for cross-referencing
- Address-based folder structure: `tokens/{address}/{address}.json`

#### Contracts Registry
- VinuSwap example project with 6 contracts
  - Controller, Factory, Router, PositionDescriptor, PositionManager, Quoter
- Project-based folder structure: `contracts/{project-slug}/`
- Contract metadata in `info.json`
- Source code files (`.sol`)
- ABI files (`_abi.json`)
- Contract schema for project validation

#### Validation
- Unified validation script for both tokens and contracts
- EIP-55 checksum validation
- Schema validation with AJV
- Cross-reference validation (tokens ↔ projects)
- Duplicate address detection
- Contract file existence verification
- ABI format validation

#### Automation
- GitHub Actions workflow for automated validation
- PR comment automation
- JSON format checking

#### Documentation
- Comprehensive README.md
- Issue templates:
  - Token submission form
  - Contract project submission form
  - Bug report template
- CODE_OF_CONDUCT.md
- LICENSE (MIT)
- CHANGELOG.md

### Changed
- Merged tokens-list and contracts-list into unified vinuchain-lists repository
- Removed chain ID prefix from contract structure (VinuChain only)
- Simplified directory structure for better organization

### Security
- EIP-55 checksum validation for all addresses
- HTTPS-only URL validation
- Input validation through JSON schemas
- Maximum string length constraints to prevent DoS
- Symbol format validation (uppercase alphanumeric)

[1.0.0]: https://github.com/VinuChain/vinuchain-lists/releases/tag/v1.0.0
