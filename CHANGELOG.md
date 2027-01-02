# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Explorer API bases in `registry/chains.json`: each `blockExplorers` entry has `apiUrl`
  (`<site>/api`, Etherscan-compatible, viem's field) and `restApiUrl` (`<site>/api/v2`), and the
  package passes both through on `blockExplorers.default`. `validate:package` checks both are
  exactly those paths under the site; `validate:package:live` fetches each site,
  `<apiUrl>?module=stats&action=coinsupply` (a bare number) and `<restApiUrl>/stats` (a JSON
  object), each with no redirect, retrying a 429, 5xx or dropped connection first (a testnet
  outage or 5xx is a warning). `docs/consumers.md` says which consumer uses which
  base.
- A native VC logo, `assets/vc.png` (the VinuChain icon listed in ethereum-lists, resized), as
  `nativeCurrency.logoURI` in `registry/chains.json` and `nativeCurrencyLogos` (by chain ID) in
  `@vinu/registry/chains`. `validate:package` checks it is a small PNG, JPEG or WebP in this repository.
- `tests/unit/chains.test.js` compares each chain's name, currency name, symbol, decimals and
  first RPC with ethereum-lists `eip155-207` and `eip155-206`: with the live files when they can
  be fetched (also their explorers, where the registry's own site is accepted too; a missing
  upstream entry fails), and always with the copies in `tests/data/ethereum-lists`.
- `registry/apps.json` (schema `schemas/apps.schema.json`): the VinuChain apps a user can open
  (the site, staking, VinuSwap, VinuEarn, VinuExplorer, VinuNFT and the testnet-only VNS), each
  with its address, a logo in this repository and its chains. `npm run validate` checks
  its schema; `validate:package` also checks for unique ids, valid and unique addresses, and that each logo is a
  square PNG or WebP of at most 100 KB whose bytes match its type. Logos in `assets/apps/` (VinuSwap's app icon and
  the VinuNFT mark); the others use the VinuChain mark, `assets/vc.png`.
- `labels/labels.json` (schema `schemas/labels.schema.json`): names for addresses that are not
  tokens, contract rows or VinuSwap pools, starting with the VinuRepublic project wallet on
  mainnet. Each must be checksummed, listed once per chain and not already in the registry on that
  chain, with valid links; `validate:package:live` checks that a mainnet account label has no code.
  Not in the package.
- `npm run validate` also checks `registry/*.json` and `labels/labels.json` against their schemas.
- `docs/consumers.md` says which version line wins when the package and the token list differ.
- `scripts/accepted-advisories.json` records GHSA-mrhx-c7xc-m3w5 (zod below 4.6.6, reached only
  through the hardhat test stack) as accepted for dev-only tooling. `npm run audit:check`
  (`scripts/check-audit.js`) fails on any other advisory, dev dependencies included whatever the
  npm config omits, on an accepted advisory whose affected range changed (a fix may be out), and
  on one the audit no longer reports; it is fatal when npm gives no usable report. CI runs it as
  the last step of `validate.yml`'s validate job (even when a data check failed), and the README
  says what to do when it fails.
  `tests/unit/dev-advisories.test.js` fails when `package-lock.json` no longer has the toolchain
  the record was checked with (or a copy is not dev-only, or a package outside the record's
  `reachedOnlyThrough` list depends on zod), so it is checked again on each bump,
  and checks that the package has no runtime dependencies. The README's Dependency Status gives
  the evidence (#123).
- `registry/external-tokens.json` and its schema: tokens on other chains that VinuChain apps show
  or price, starting with VC `0x2Bf8…1751`, VINU `0xfEbe…F0aa`, USDT `0x55d3…7955` and WBNB
  `0xbb4C…095c` on BNB Smart Chain (56), each with the symbol, name and decimals the contract
  reports and its code hash, plus the chain's RPCs and explorer. The package exports
  `externalChains`, `externalTokens`, `externalTokensBySymbol` and `getExternalToken` from
  `@vinu/registry/tokens`. `validate:package` checks checksums, links, repeats, that each token's
  chain is described and not a VinuChain network, and that each chain has tokens;
  `validate:package:live` checks that every listed RPC answers its chain's ID, then reads each
  token's code hash, `symbol()`, `name()`, `decimals()` and EIP-1967 slot (a proxy needs
  `implCodeHash`), moving to the next RPC when one fails partway (every RPC of a chain failing
  is a warning, or an error when every failure is a JSON-RPC error that is not a rate limit, or
  when the pull request adds or edits the unread row; a failed execution such as a revert, an
  invalid opcode or out of gas is an error on that token).
- A new workflow, `audit.yml`, runs `npm run audit:check` on `main` every day. While it fails, it keeps
  one issue open with the result, and closes it after the next scheduled or manual run that passes (#151).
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
- `npm run validate:package` (schemas, EIP-55 checksums, duplicate symbol and address pairs, an
  address verified and blacklisted on the same chain, named with both files, and strict ABI
  parsing) and `npm run validate:package:live` (read-only: every chain's RPCs probed for its own
  `eth_chainId`, then a comparison with VinuChain mainnet and testnet: `eth_getCode`/codeHash of
  every contract row on either chain, Controller `defaultTickSpacing`, and the function selectors
  of each contract row's ABI against the deployed code; the testnet rows run after every mainnet
  check, and when no testnet RPC answers, or one stops answering partway (an RPC failure reading
  any row's code, proxy slot or implementation code), the rows not yet checked are skipped with a
  warning naming where it stopped (an error with `ONCHAIN_STRICT_TESTNET=1`, or when the RPC is
  still rate-limited after the retries or refuses), keeping the errors already found; every live
  check adds to one error list, and malformed data inside a row's
  EIP-1967 proxy check (the slot or the implementation's code), in one read of a listed VinuSwap
  pool, in the code of a labelled account or a blacklisted address, or in an explorer's answer is
  an error on that item and the later ones are still checked (exit 1), as is a null answer for a
  row's own code, which counts as no code; an RPC listed for a chain that fails its probe is an
  error or warning like any other; an exception that stops the run (a failed mainnet read during
  the checks, or malformed data anywhere else: a code answer at a row's own address that is
  neither null nor valid, a chain head, an ABI that does not parse, an undecodable fee-tier answer,
  an undecodable Multicall3 answer or completeness `getPool` answer) makes the CLI print the error
  list, then the failure and what was being checked, say the remaining checks did not run, and exit
  2 (on mainnet, a failed proxy-slot or implementation read used to be reported as one more error,
  exit 1; other failed reads already exited 2, without the errors found before them); contract rows
  on chain 206 with no chain 206 in `registry/chains.json` are an error; and an RPC override list in
  which an endpoint tried before the healthy one answers another chain's ID, or a malformed chain ID
  or block number, is an error for both live checks and for `npm run capture:codehashes`, which used
  to skip the chain as an outage, not hidden by the healthy fallback; ABIs with no contract row,
  such as `VinuSwapPool`, `TieredDiscount` and `WETH9`, are not compared). The validation, release
  and npm publish workflows run both live checks with a 3000 ms retry backoff
  (`ONCHAIN_RPC_RETRY_BASE_MS`), because the public RPC seems to rate-limit bursts. The release
  and npm publish workflows also pace the package live check at 3000 ms (`PACKAGE_LIVE_PACE_MS`);
  the validation workflow paces it at the 250 ms default, which took that step from almost 5 min to
  under a minute on CI runners with the same checks. The
  selector check is a linear scan: it walks the whole code one instruction at a time (push data is
  never read as code) and collects every PUSH0 to PUSH4 value as a 4-byte constant (shorter pushes
  left-padded, so selectors with leading zero bytes are found). Fewer than half of an ABI's
  selectors present is an error (wrong ABI or wrong address), and so is any missing one (an ABI
  listing functions the code lacks), on both chains. It finds a constant that appears in the code,
  not a function that is dispatched: a selector the code only uses as data reads present (one it
  passes to another contract, and every selector of a child whose creation code it embeds: a
  VinuSwap factory carries all 26 pool selectors), so a wrong ABI whose every selector appears as a
  constant in the code passes. The pinned `codeHash` ties a row's address to its exact bytecode but
  says nothing about the ABI attached to it, so a wrong ABI on a row whose address and code are
  right is caught only by this check or by review. The Solidity metadata at the end of the code is
  scanned too, so a constant in it can read as present; it cannot shift the instructions before it.
  A proxy is checked against its shell and EIP-1967 implementation together, using the bytes whose
  code hashes were just checked, read once, so an upgrade between two reads cannot make the two
  checks cover different code.
- `getTokenStatus` returns `'blacklisted'` before `'verified'`, so a token in both lists fails
  safe.
- `requireContract(project, name, filter)`: like `getContract`, but throws when the row is
  absent, for consumers that must not run with a missing address.
- `contracts/vinuearn`: the four VinuEarn staking pools, with the `VinuEarnInitializable`
  source and ABI from VinuChain/VinuEarn.
- `contracts/vns/ETHRegistrarControllerPrePause`: the registrar controller source and ABI
  from before the pause change, now the artifact of the three superseded testnet
  controllers (Legacy, Previous, Retired), whose deployed dispatchers match it exactly.
- `contracts/vns/VinuUsdOraclePreCeiling` and `contracts/vns/ExponentialPremiumPriceOraclePreOwnable`:
  the sources and ABIs the testnet oracles were deployed with, now the artifacts of their rows.
  `VinuUsdOracle` and `PreviousVinuUsdOracle` run the oracle from before the setter ceilings
  (`VinuUsdOracle.sol`, with them, is the source for the next deploy); the Legacy and Previous
  `ExponentialPremiumPriceOracle` rows run the one whose rent prices are immutable and that has no
  owner. The original sources, compiled from the build-info committed at the time, reproduce the
  rows' runtime code (the premium oracles apart from the immutables their constructors set). The
  files are those sources with the contracts renamed (the premium oracle file also inlines its
  parent `StablePriceOracle`), and compile to the same code apart from the trailing metadata hash.
- VinuSwap fee tiers record `tickSpacing.current` for every tier: a number is the
  Controller's default for new pools, `0` means it has none (`createStandardPool` reverts).
  An absent generation means the spacing was not recorded; `getTickSpacing` returns
  `undefined` for it rather than reporting the tier unavailable. The `FeeTier` type makes
  `tickSpacing.current` a required number. Generation tags must name a real month
  (`legacy-YYYY-01` to `-12`).
- `docs/consumers.md`: which export to import for each kind of data, with notes for migrating an
  app and for readers of `info.json`.
- `registry/vinuswap-pools.json` and its schema: the 43 VinuSwap pools whose two tokens are both
  registry tokens (37 current, 5 legacy-2024-06, 1 legacy-2024-09), exported as `vinuswapPools` and
  `getPool(tokenA, tokenB, fee, generation)`, typed with `VinuswapGeneration` (the generations with
  a factory). `validate:package` derives each address with CREATE2 from its generation's factory;
  `validate:package:live` reads each pool's factory, tokens, fee and tick spacing and the factory's
  `getPool` (an address with no pool is an error on that row), and warns about any pool a factory
  reports for two registry tokens at a recorded fee tier that is neither listed nor on the pool
  blacklist. Both go through Multicall3 `aggregate3`, a few calls in all. Pools pairing a
  blacklisted or unlisted token are not listed.
- `poolInitCodeHashes` in `registry/vinuswap.json` and the package: the pool init code hash of each
  generation's factory (`poolInitCodeHash` is unchanged and equals `poolInitCodeHashes.current`).
  `validate:package` requires one for every generation with a factory, and a factory for every hash.
- Manual `publish-npm.yml` workflow (dry run by default). A read-only check job validates, tests
  and packs; a separate publish job, the only one with an OIDC token, runs only for a real publish
  from main in the `npm` environment (restrict its deployment branches to main). It publishes with
  npm trusted publishing (OIDC, npm 11.5.1 or later, no secret) or, until that is set up, a
  granular access token in that environment's `NPM_TOKEN` secret.
- The legacy-2024-06 VinuSwap Controller `0x4bC45A5d…4E76` (owner of the 2024-06 and
  2024-09 factories) as artifact `ControllerLegacy202406`, with its source, its older ABI
  (`controllerLegacy202406Abi`) and its code hash. The source is VinuSwap-Backend's
  `contracts/periphery/Controller.sol` as of 2023-08-23; compiled with solc 0.7.6
  (optimizer, 200 runs, Yul optimizer off), with VinuSwap-Backend's own source files in CRLF line
  endings and the npm dependencies (OpenZeppelin 3.4.2, v3-core 1.0.1) as published (the
  metadata hash depends on them), it reproduces the deployed runtime code byte for byte.
  `vinuswapDeployments['legacy-2024-06'].controller` is now set.
- VinuChain core rows the staking and payback pages read: SFC and StakerInfo on testnet,
  StakerInfo on mainnet, the mainnet Quota/Payback V1 proxy and implementation
  (`legacy-2024-05`), the superseded testnet QuotaContractV2 (`legacy-2026-05`, artifact
  `QuotaContractV2Legacy202605`) and the testnet ERC-4337 EntryPoint v0.7, with sources and
  evidence in `contracts/vinuchain/README.md`.
- Optional `deployBlock` on contract entries (the creation transaction's block), passed through
  to the package and checked against the chain head by `validate:package:live`; set on every
  VinuChain core row whose creation transaction is known (StakerInfo, both Quota V1 proxies and
  implementations, and all three QuotaContractV2 rows).
- `THIRD_PARTY_NOTICES.md` and `LICENSES/` (shipped in the package): the origin and licence of
  third-party sources, starting with `StakerInfo.sol` (MIT, block42),
  `OptimizedTransparentUpgradeableProxy.sol` (MIT, hardhat-deploy) and `EntryPoint.sol`
  (GPL-3.0), with the OpenZeppelin code in the first two credited. The repo's MIT licence is not
  offered for the files listed there, nor for a file whose SPDX header names another licence.
  The release archive carries both and `LICENSE`, and a change to them cuts a release.

### Changed

- The check scripts (`validate`, `validate:onchain`, `validate:package`, `validate:marketplace`,
  `audit:check`, `capture:codehashes`), the oracle update and health check, and the build and VNS
  admin scripts when they fail, wait up to 30 seconds for whatever reads their output before they
  exit, so a slow reader no longer loses the last errors. A reader that goes away no longer changes
  their exit code, except for a token list printed by `build-tokenlist.js`, which still fails.
  A failed quota audit now ends when its RPC does not answer, and a run summary that can't be
  written no longer changes how an oracle run ends (#204).
- The testnet oracle alert reads its previous reports before retrying a failed write. It posts each
  new reason as a comment, retries a failed close without repeating the recovery comment, and reports
  a renewed failure on each still-open issue (#202). The updater's alert job and the watch take
  turns. Before closing alerts the updater repeats the watch's price check. Re-running the alert
  job alone skips it so an old result cannot close a newer outage.
- A testnet RPC still rate-limited after the retries now fails `validate:onchain` and
  `validate:package:live`, which used to skip the testnet entries not yet checked and could pass
  (issue #167). A rate limit is HTTP 429, or a JSON-RPC error with code -32005 or 429 or a message
  that names a rate limit. A VinuChain RPC that refuses with an HTTP 4xx or any other JSON-RPC error
  fails both checks as well, unless the error is a failed execution such as a revert, and so does a
  testnet explorer that still answers 429. The release and npm publish workflows run the same
  checks, so it holds those back too. A testnet RPC that cannot be reached is still a warning,
  which now names the entries not checked.
- A testnet RPC that stops answering partway through `validate:onchain` is now that warning too. It
  used to be an error on each entry left, which failed a release or an npm publish; now they go ahead.
- The live checks also retry a timeout, a dropped connection, a JSON-RPC rate limit, any HTTP 5xx, a
  body that is not JSON and server-side JSON-RPC errors such as -32603, on every chain. They follow
  a server's `Retry-After` for up to 30 seconds instead of 5, and log each retry to stderr as a
  `RETRY` line with the method, the server's origin, the reason and the delay.
  `validate:onchain` stops a chain at its first RPC failure that outlasts them, and says how many
  entries were not checked. `ONCHAIN_RPC_MAX_RETRIES`, `ONCHAIN_RPC_RETRY_BASE_MS` and
  `ONCHAIN_RPC_TIMEOUT_MS` must be whole numbers.
- `validate:onchain` falls back from `symbol()` to `name()` only when `symbol()` fails on chain or
  returns nothing, always with a warning. A `symbol()` that could not be read used to fall back too,
  and an empty one did so silently.
- `validate:onchain` also compares `name()` when `symbol()` matches, and a mismatch is an error (issue
  #197). The only exception is VIN on mainnet, `VINUHUB` on chain and `VINUHUB (Legacy)` in the registry.
  A token whose `name()` fails on chain or returns nothing is accepted on `symbol()`, with a warning.
- Token names, in `tokens/` and `registry/external-tokens.json`, must be printable ASCII without leading,
  trailing or double spaces, so a look-alike letter from another alphabet, or an extra space, cannot
  get a copied name in `tokens/` past the duplicate check.
- Token validation and the package build reject look-alike symbols and names on the same chain.
  They ignore spaces and case and treat `l`, `I` and `1` as equal, as well as `O` and `0`. Local
  exceptions require both spellings in `tokens/symbol-collisions.allowlist.json`, in either order.
  A repeated name needs one key. Identical symbols are always invalid on the same chain.
  External tokens have no exceptions and their symbols must be printable ASCII without spaces (#199).
- The directory validator now rejects a second contract at the same address on one chain, even
  when both rows describe a registered token. One token and its own contract may still share an address.
- An outage that leaves a row, RPC URL or explorer URL unread is an error when the pull request adds
  or edits it, on every chain. Otherwise a token on another chain that could not be read is still a
  warning, which now says why. What was left unchecked is now a warning annotation on the run, and
  the pull request comment lists it instead of saying that everything passed.
- `capture:codehashes` retries like the live checks, and exits 1 when it leaves an entry without a
  current pin, unless a testnet outage left that entry as it was. It used to exit 0 after a failed
  read, on mainnet too (issue #167).
- Contact and website fields use the current vinuchain.org addresses: `hello@vinuchain.org`,
  and websites that answer without a redirect (`https://www.vinuchain.org`,
  `https://www.vinunft.org`, `https://www.vitainu.org`, `https://vinuchain.vinuswap.org`), and
  the VinuHub token website is lower-case (`https://vinuhub.org`). A test keeps the earlier
  addresses, `www.vinuswap.org` and upper-case host names out.
- `THIRD_PARTY_NOTICES.md` lists every source in the npm package whose SPDX line is not MIT or
  that has none, and every third-party source: the VinuSwap files from Uniswap v3 (BUSL-1.1
  parameters quoted unchanged, and GPL-2.0-or-later), WETH9 (from dapphub/ds-weth), BasePool
  (from MYSO v1) and the other VinuFinance GPL-3.0 files, the VinuEarn pool (from PancakeSwap's
  SmartChef), the VinuNFT files from Zang, the Base64 library, the OpenZeppelin code inlined in
  VitaInu, and the ENS-derived VNS files, each compared with `@ensdomains/ens-contracts` 1.6.2
  and 1.7.0. It also names the npm packages compiled into the VNS artifacts, which only the
  release archive carries. `LICENSES/` adds the GPL-2.0, Uniswap v3-core BUSL-1.1, ENS, Zang,
  OpenZeppelin (4.9 and 5.1), Base64, unruggable-gateways and two BSD-2-Clause (`@ensdomains/buffer`
  and `@ensdomains/solsha1`) texts. Tests fail when a source in the package or the archive has no
  row, is not on the list of VinuChain's own sources, and is not covered by the VNS build tree's
  rule (MIT, or a listed file with no SPDX line).
- `SFC.sol`, `NodeDriver.sol`, `NodeDriverAuth.sol`, `contracts/vinuchain/verification/` and
  `EmergencyWithdrawal.sol` are not in the npm package; their ABIs are, and the files stay in
  the repository.
- The release archive (`vinuchain-lists-registry-<tag>.tar.gz`) leaves out sources whose
  upstream licence isn't stated clearly: `contracts/vinuchain/SFC.sol`, `NodeDriver.sol`,
  `NodeDriverAuth.sol`, `contracts/vinuchain/verification/`,
  `contracts/vinufinance/EmergencyWithdrawal.sol`, and
  `contracts/vns/source/contracts/utils/UniversalSigValidator.sol` with its artifacts and the
  solc 0.8.26 build-info file that embeds it. It takes the files that
  `scripts/release/archive-files.js` lists from git's index (what is committed, unless changes
  are staged), has no folder entries, and gives every entry mode 0644, so the checksum no longer depends on the checkout's file modes or line endings.
  A change to `scripts/release/` now cuts a release.
- VinuSwap roles (`contractRoles`) resolve by contract name in each generation rather than by
  artifact, so a row with its own artifact still fills its role.
- The on-chain checks accept only a whole, exact hex number as a chain ID, block number or
  `decimals()` value: an empty (`0x`), malformed or oversized reply is an error naming it. An RPC
  endpoint that gives one as its chain ID or block number fails its probe as one on the wrong
  chain does: an error on testnet too, not a tolerated outage, even with a healthy fallback after
  it.
- The package's `license` field is now `SEE LICENSE IN THIRD_PARTY_NOTICES.md` (was `MIT`),
  because the package ships GPL-3.0 and third-party MIT sources next to the repo's own MIT
  content.
- `scripts/bootstrap-vns.js` requires `--gateway-url` on both networks, repeated for more than one
  entry: each the https URL of an ENSIP-21 batch gateway, checked as written (printable ASCII, no
  spaces, backslashes, double quotes, commas, `#` or credentials, with the host written the way a
  client reads it; two values a client reads as the same URL count as one, and a repeat is
  refused), or `x-batch-gateway:true`. Without a usable list it stops before any RPC call, key
  read or transaction. The old default, `https://offchain-resolver.vinuchain.org/`, has no DNS
  record; both testnet `GatewayProvider` contracts still hold it (`contracts/vns/README.md`). A
  resumed run whose `GatewayProvider` is already deployed stops unless that provider holds exactly
  the given list. A flag given without a value, or in `--flag=value` form, is an error rather than
  being misread or ignored, and so is an unknown flag, a stray argument, a single-value flag given
  twice or a value starting with `-`. `--initial-answer` must be a whole number within the
  oracle's bounds, and `--metadata-uri` an https URL checked the same way as a gateway URL, both
  before any connection. Each URL must write its scheme once, with no empty host label, no host
  name too long for DNS or with a character no host name can have, and no port 0. A resumed run
  checks there is code at the recorded `GatewayProvider` before reading it, and refuses
  `--initial-answer` once step 14 is done and `--metadata-uri` once step 16 is done, because it
  would ignore them. Dry-run lines print list arguments as JSON.
- The mainnet explorer is `https://mainnet.vinuexplorer.org` (was the apex
  `https://vinuexplorer.org`, which only redirects there), in `registry/chains.json`, the README
  and `tokens/EXAMPLE.md`. The native currency's name is `VinuChain` (was `VC`), as in
  ethereum-lists, which wallets read; the symbol stays `VC`.
- The release token list's top-level `logoURI` is the VinuChain mark (`assets/vc.png` at the
  release tag) instead of `tokens/EXAMPLE.md`. A change to an image in `assets/` now cuts a release.
- Plainer descriptions of the mainnet PaybackV2 row and the Name Service in
  `contracts/vinuchain/info.json`.
- The URL checks reject a username or password in a link (`https://real.example@evil.example/`),
  which can hide the real host.
- The EIP-1967 implementation slot is read strictly by `validate:onchain`,
  `validate:package:live` and `npm run capture:codehashes` (`parseEip1967Slot`): only an all-zero
  slot means "not a proxy", and any other answer must be 32 bytes with the upper 12 zero. A short,
  non-hex or dirty value used to be read from its low 20 bytes, and an empty (`0x`) or missing
  answer used to mean "not a proxy"; each is now an error on that row. The
  capture script skips capturing that entry's `implCodeHash` and reports it; the entry's
  `codeHash` is still captured, and an existing `implCodeHash` is left as it is.
- `contracts/vinuchain/QuotaContract`: the source and ABI are now the implementation deployed at
  testnet `0x0c8735bD…ce82` (34 functions): the source verified for it on the testnet explorer,
  which solc 0.8.19 compiles to its runtime code byte for byte. They
  had described a receiver upgrade that was never deployed behind the legacy proxy, with five
  functions the deployed code lacks. `QuotaContractV2` has four of them (`stakeFor`, `unstakeFor`,
  `getFundedStake`, `getWithdrawalRequestDelegator`); `getExternallyFundedStake` is in neither
  deployed generation.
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
  read. The row updates are one I/O-free function, `applyInfoUpdates`, which updates
  `info` in place and is tested on the real `info.json`. Each archived row keeps the `artifact` of the row it was copied from, so a contract
  running older code keeps the source it was deployed with. Before deploying a new controller it
  warns that the testnet `PublicResolver` trusts only the controller set in its constructor
  (#132).
- Testnet `VNSRegistrarController` is the pause-enabled `0x67f98d…1695` (the pause swap);
  `0x313b4C…Db14` is archived as `RetiredVNSRegistrarController`. The superseded testnet
  Quota proxy and `QuotaContract` are tagged `legacy-2024-04`.
- Package renamed from `vinuchain-lists` to `@vinu/registry`; the published files no
  longer include `scripts/` or the VNS hardhat project (`contracts/vns/source`,
  `contracts/vns/abis`).
- Duplicate contract-name warnings are scoped per chain and generation.
- CI and publishing set `package-manager-cache: false` on `actions/setup-node`: the
  `devEngines.packageManager` field would otherwise turn npm caching on, including in the
  publish job. The VNS oracle workflows keep their explicit `cache: 'npm'`.
- The VNS oracle updates are scheduled every hour (testnet was every four hours, mainnet every
  three). GitHub skips many scheduled runs: in 90 days, 14 gaps of over 12 hours between testnet
  updates had no failed run (#158).
- `scripts/deploy-vns-oracle-stack.js` maps the price source to its on-chain tag (at most 32
  bytes), as the updater does. The deploy used to revert with `SourceTooLong()` whenever the pool
  was advisory and its price deviated from CoinGecko's by more than the cap (#156).
- On testnet, a scheduled VNS oracle update no longer fails when the price has moved more than 20%:
  it takes one step of at most 20% towards the CoinGecko price, and the next run continues.
  Scheduled updates can at most double or halve the price in 24 hours; past that the run fails and
  waits for a person. Updates sent by hand carry `+manual` in the oracle's `source`, and
  can no longer move the price more than 20% on the pool price alone. Mainnet still
  stops at 20% (#161).
- When testnet VNS oracle updates fail, the workflow opens one issue per outage, assigns it to the
  account in the `VNS_ORACLE_ALERT_ASSIGNEE` repository variable, and closes it when an update
  succeeds and the price check passes. It used to add a comment to a single unassigned issue
  on every failure (#161).
- A new scheduled workflow, `vns-oracle-watch.yml`, raises the same alert when no testnet update has
  arrived for half of the price's lifetime, or when it can't read the oracle after 4 tries over 3
  minutes. The issue names the reason, and a new reason is added to it at once (#164).
- Testnet VNS oracle stack redeployed (#129): `VinuUsdOracle` now has the setter ceilings, with a new
  premium oracle, registrar controller and bulk renewal helper. The contracts they replace are the
  `Previous*` rows, and the rows those replace are kept as `Retired*`.
- On both networks, a VNS oracle update that has finished now exits even if an RPC has stopped
  answering, RPC URLs are hidden in its errors, and a failed update writes its error to the run
  summary (#161).
- `scripts/deploy-vns-oracle-stack.js` keeps the contracts and transactions that a further redeploy
  replaces: the `Previous*` rows move to `Retired*` names, and the old transactions to dated ones.
- The hashes in `contracts/vns/build-provenance.json` and `artifacts-manifest.json` match the
  committed artifacts again, and a test checks them. Most were those of the artifacts before the
  refresh of 21 May 2026. The ABI copy of `LinearPremiumPriceOracle`, which isn't deployed, was from
  before it too.
- The example in `scripts/transfer-vns-ownership.js` no longer gives `ExponentialPremiumPriceOracle` to
  the oracle updater, which never needs it.
- The VNS scripts that read a private key from the environment no longer repeat a malformed key in
  their error.
- The description of the active testnet `VinuUsdOracle` no longer says that the VinuSwap pools guard
  its price. They are advisory, and are used as the price only if CoinGecko gives none.
- The contract submission form can now be used. GitHub rejected the whole form because of an empty
  default value (#183).
- The submission forms state the rules the checks enforce: contract types and names, character
  limits, and the dApp's need for a contract and a network. The token logo has an upload field, and
  the forms no longer ask for labels that do not exist (#184).
- The README lists every contract type, says that the automatic checks run on the pull request and
  not on the issue, and no longer links to Discussions, which are off (#184).
- URL checks reject every IP address, and local names written with a trailing dot or as a subdomain.
  Marketplace `url`, `logo` and `site` get the same URL checks.
- Pull request CI runs `npm run validate:marketplace` as its own step.
- `npm run validate` no longer warns about a missing SPDX line when the file has `//SPDX`, or about
  `transfer()` when a file only declares a function of that name.
- `npm run validate:onchain` fails on a missing `info.json` or a `contracts` field that isn't a list,
  instead of skipping the project. The token list build refuses a version it can't parse, instead of
  using 0.0.0.
- Scripts keep RPC URLs out of their output.
- The Solidity check needs a pragma and a declaration of exactly the contract's name, both outside
  comments: `PoolFactory` no longer counts as `Pool`.
- `build:marketplace` fails on an unreadable `info.json` or missing, empty or unknown `networks`,
  instead of leaving the app out.
- `scripts/bootstrap-vns.js` exits 1 when a check after a `--send` run fails, and also checks
  `controller.paused()`, `root.controllers(admin)` and `gateways()`. Each transaction is saved before
  it is sent, so a run that stops while sending or waiting never sends a second one, and a re-run
  with other flags is refused. Its state file now holds the chain ID and constants that
  `lock-vinu-root.js` and `transfer-vns-ownership.js` need.
- `scripts/transfer-vns-ownership.js` requires `EXPECTED_CURRENT_OWNER`, and exits 2 when an
  `owner()` read, estimate or transfer fails, a contract named in `--targets` is skipped, or nothing
  was moved while some contract has another owner. It refuses unknown arguments and `--targets`, and
  `--send` without a key, and shows the contracts before it asks for confirmation. The dry-run
  estimate now works.

### Removed

- `contracts/vns/source/package.json` and `package-lock.json`, so the release archive no longer has
  them. Nothing installed from them, and their toolchain has known vulnerabilities.
  `contracts/vns/build-provenance.json` lists the direct dependencies of the original build and the
  commit that keeps both files.
- Generated VNS build files that nothing reads: 167 `artifacts.d.ts` files, two compiler output
  dumps and an unused `.sol.ignore` contract (34 MB). They are no longer in the release archive;
  the npm package already leaves them out. The artifacts and compiler inputs stay.
- `npm run finalize:vinuchain-quota` and its script: a one-off that rewrote
  `contracts/vinuchain/info.json` and would now delete or overwrite the mainnet and superseded
  testnet quota rows.
- `scripts/deploy-vns-controller-with-pause.js`, the one-off testnet controller swap. The swap is
  done, and `deployment-testnet.json` and `info.json` match the chain. As last shipped (main at
  01c4509), it called `addController` on NameWrapper, ReverseRegistrar and
  DefaultReverseRegistrar, which only have `setController(address, bool)` (only BaseRegistrar has
  `addController`/`removeController`), so a rerun would revert after the first surface.
- The strict mode of `npm run audit:vinuchain-quota` (`REQUIRE_QUOTA_LISTS_CURRENT=true`). It
  required the legacy Quota proxy to run the receiver upgrade, which was never deployed there:
  `QuotaContractV2` replaced it, and the proxy still points at the implementation the registry
  now describes. The audit is a plain report, and it compares the committed ABI with the
  explorer's whenever the explorer has one (it used to skip that unless the code had `stakeFor`).
- The VinuFinance marketplace listing (`contracts/vinufinance/info.json` `marketplace`), so
  `npm run build:marketplace` no longer emits a VinuFinance card on either chain. The VinuFinance
  contract rows stay, and the entry's `website` is now `https://vinuchain.vinuswap.org/lend`, the
  lending page that uses those contracts.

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
