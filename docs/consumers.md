# Consuming `@vinu/registry`

`@vinu/registry` is this repository packaged for apps. The JSON files here are the
single source; `npm run build` generates TypeScript sources from them and compiles those to
the ES modules (`.mjs`) and type declarations (`.d.mts`) in `lib/` that the package ships,
which are never committed. Every VinuChain app (VinuSwap, VinuScan, VinuEarn, VinuFinance,
VinuNFT) should import these facts instead of keeping its own copy.

## What the package owns

| Fact | JSON source | Import |
|---|---|---|
| Chain metadata (207, 206), viem-shaped, incl. multicall3 on mainnet (207) | `registry/chains.json` | `vinuchain`, `vinuchainTestnet`, `chains`, `getChain` from `@vinu/registry/chains` |
| Explorer site and API bases per chain | `registry/chains.json` `blockExplorers` | `blockExplorers.default.url`, `.apiUrl`, `.restApiUrl` on each chain (see "Explorer bases" below) |
| Native VC logo | `registry/chains.json` `nativeCurrency.logoURI` (`assets/vc.png`) | `nativeCurrencyLogos[chainId]` from `@vinu/registry/chains`. It is not in `nativeCurrency`, because viem sends that object unchanged to `wallet_addEthereumChain`. The URL follows `main`, so it is not pinned to a package version or release, and the image is in neither; to pin it or serve it offline, copy `assets/vc.png` from a commit of this repository |
| Verified tokens (address, symbol, name, decimals, coingeckoId, logo) | `tokens/*/*.json` | `tokens`, `tokensBySymbol`, `getToken` from `@vinu/registry/tokens` |
| Token blacklist and token status | `registry/token-blacklist.json` | `blacklistedTokens`, `isBlacklistedToken`, `getTokenStatus` |
| Tokens on other chains: VC, VINU, USDT and WBNB on BNB Smart Chain (56), with their chain's RPCs and explorer | `registry/external-tokens.json` | `externalChains`, `externalTokens`, `externalTokensBySymbol`, `getExternalToken` from `@vinu/registry/tokens`. `getToken` and `getTokenStatus` cover VinuChain only, so a BSC address reads `'unknown'` there. Pools on BSC (for example PancakeSwap pairs) stay with the app that reads them |
| Contract addresses per product and generation | `contracts/*/info.json` (`generation`, default `current`) | `vinuswapContracts`, `vinufinanceContracts`, …, `getContracts`, `getContract` (returns `undefined` for a missing row), `requireContract` (throws instead) from `@vinu/registry/contracts`. A row's optional `deployBlock` is its creation block, where a log scan can start; it is `undefined` when not recorded, so fall back to your own start block |
| VinuSwap addresses by role, current and legacy | `contracts/vinuswap/info.json` + `registry/vinuswap.json` `contractRoles` | `vinuswapAddresses`, `vinuswapDeployments` from `@vinu/registry/vinuswap` |
| VinuSwap fee tiers and tick spacings per generation | `registry/vinuswap.json` `feeTiers` | `feeTiers`, `getFeeTiers`, `getTickSpacing`: the recorded `Controller.defaultTickSpacing`, the spacing `createStandardPool` uses for a new pool. A positive number is that default (standard creation also needs the Controller's default fee manager set); `0` means no default, so `createStandardPool` reverts at that fee (the owner-only `createPool` takes an explicit spacing); `undefined` means not recorded, which is the case for every legacy generation |
| VinuSwap pool blacklist | `registry/vinuswap.json` `poolBlacklist` | `poolBlacklist`, `isBlacklistedPool` |
| VinuSwap pool init code hash (CREATE2), current and per generation | `registry/vinuswap.json` | `poolInitCodeHash` (current factory), `poolInitCodeHashes[generation]`: a pool's CREATE2 address needs the hash of the factory that created it |
| VinuSwap pools whose two tokens are both registry tokens, every generation | `registry/vinuswap-pools.json` | `vinuswapPools`, `getPool(tokenA, tokenB, fee, generation = 'current')` (either token order; `undefined` when not listed). Each pool carries its `generation`, so use that generation's router and position manager. `generation` is a `VinuswapGeneration`, so `poolInitCodeHashes[pool.generation]` and `vinuswapDeployments[pool.generation]` type-check under `strict` |
| VinuChain apps (id, name, url, logo, chainIds; VNS is testnet only) | `registry/apps.json` | raw JSON, `@vinu/registry/registry/apps.json`. A `logo` is a path in this repository (`assets/…`); it is not in the package or the release archive, so load it from `https://raw.githubusercontent.com/VinuChain/vinuchain-lists/<ref>/<logo>`, where `<ref>` is the commit your package was built from, or a release tag that has `registry/apps.json`. Show logos on a light background: VinuNFT's is transparent |
| ABIs, as `const` (viem/wagmi infer function names and argument types) | `contracts/*/*_abi.json` | `@vinu/registry/abis/<project>`, e.g. `vinuSwapPoolAbi` from `@vinu/registry/abis/vinuswap` |

Addresses are EIP-55 checksummed. Apps that key maps by lowercase address must
lowercase at the call site (`getToken`, `getTokenStatus`, `getExternalToken`, `isBlacklistedToken` and
`isBlacklistedPool` already compare case-insensitively).

`getTokenStatus` checks the blacklist first: a token in both lists reads
`'blacklisted'`, so it fails safe. `npm run validate:package` rejects an address
that is both verified and blacklisted on the same chain, so the registry never
ships that state.

Generations: `current` is what new activity uses. `legacy-2024-09` and
`legacy-2024-06` are superseded VinuSwap deployments that still hold pools and
positions, so they need their own router, position manager and quoter. A legacy
generation lists only the roles it deployed: `legacy-2024-09` has no `controller` of
its own (its factory is owned by the 2024-06 Controller) and no position descriptor.
The 2024-06 Controller has an older ABI than the current one, so its row uses its own
artifact: `controllerLegacy202406Abi` from `@vinu/registry/abis/vinuswap`, address
`vinuswapDeployments['legacy-2024-06'].controller`. Use that ABI for it, not
`controllerAbi`:

- `createPool` takes no `sqrtPriceX96`: `createPool(address,address,address,uint24,int24,address)`,
  selector `0xf43fb1f7` (the current one is `0x8005178b`).
- `PoolCreated` has no `sqrtPriceX96` field, so its topic is `0x9a613383…3842` (the current
  one is `0x260d4c88…52a9`); filtering with the current ABI finds none of this Controller's
  `PoolCreated` events. Its other five events are the same in both ABIs.
- There is no default tick spacing, default fee manager, `createStandardPool` or factory
  ownership transfer.

Its other 11 functions have the same signatures in both ABIs.

## Explorer bases

Each chain has one explorer site, `https://mainnet.vinuexplorer.org` (207) and
`https://testnet.vinuexplorer.org` (206). The apex `vinuexplorer.org` only redirects to
the mainnet site, so links use the site directly. No URL has a trailing slash.

| Field | Value (207) | Who uses it |
|---|---|---|
| `blockExplorers.default.url` | `https://mainnet.vinuexplorer.org` | Links to transaction (`/tx/<hash>`), address (`/address/<address>`), token (`/token/<address>`) and block pages in apps. viem also sends it to wallets as `blockExplorerUrls` when it adds the chain. |
| `blockExplorers.default.apiUrl` | `https://mainnet.vinuexplorer.org/api` | Clients of the Etherscan-compatible API (`?module=...&action=...`), such as the contract verification settings (`hardhat.config.ts`) of [VinuNFT-Backend](https://github.com/VinuChain/VinuNFT-Backend) and [VinuFinance-Backend](https://github.com/VinuChain/VinuFinance-Backend). It is viem's own `apiUrl` field. `npm run validate:package:live` reads `?module=stats&action=coinsupply` from it. |
| `blockExplorers.default.restApiUrl` | `https://mainnet.vinuexplorer.org/api/v2` | Clients of the explorer's REST API: the VinuSwap interface's token statistics and swap tabs, and `scripts/audit-vinuchain-quota.js`, which reads verified contract data on testnet. `npm run validate:package:live` reads `/stats` from it. |

## Installing

Until the first npm release, depend on a pinned commit:

```jsonc
// package.json
"@vinu/registry": "github:VinuChain/Vinuchain-Lists#<commit-sha>"
```

npm runs `prepare`, which builds the package, for git dependencies, so `lib/` is
built on install. npm 12 refuses git dependencies by default (`EALLOWGIT`, "Fetching
packages of type "git" have been disabled"); allow them for your own dependencies with
`allow-git=root` in the project's `.npmrc`, or `npm install --allow-git=root`. npm 12
then warns that `@vinu/registry`'s `prepare` script is not approved; `lib/` is still
built, because npm runs `prepare` when it packs the git dependency. npm 11 needs no
setting. After the first publish, use a semver range instead. The package
is ESM only (`.mjs` with `.d.mts`), `sideEffects: false`, and works with
`moduleResolution: "bundler"`, `"node16"` or `"nodenext"`.

## Versions: the package and the token list

The repository publishes two artifacts with two separate version lines, and neither
follows the other:

- **The token list** (`vinuchain.tokenlist.json`, attached to each GitHub Release). Its
  `version` is the release tag. `release.yml` cuts a new patch release (`vX.Y.Z`) from
  `main` once its checks pass, if registry files, logos or the list builder changed since
  the last one. Logos hosted in this repository are pinned to that tag.
- **`@vinu/registry` on npm.** Its version is whatever a maintainer enters when running
  `publish-npm.yml` by hand. Nothing publishes it on a merge or a release, so it is not
  bumped with the tags.

When the two differ, **the version of the artifact you consume wins, for that artifact**.
An app that imports `@vinu/registry` follows the package version (or the commit it pins
before the first npm release); the token-list version tells it nothing. A wallet or
other token-list consumer follows the list's `version`, which only orders token-list
releases. Never compare one to the other to decide which is newer. To find out whether
both carry the same data, compare the commits they were built from: for the list, the
`Registry commit:` line in the release notes (a tag can be moved), and for the package the
pinned commit (the npm publish's provenance records it).

## Migrating an app

Replace each hand-kept copy with the export in the table above, and keep the app's
own exports while it switches, so its callers do not change in the same PR. Notes
by kind of data:

- **Tokens.** `tokens` and `tokensBySymbol` replace hard-coded token addresses,
  symbol maps and CoinGecko id maps (`coingeckoId`). Keep app-only fields local
  (icons, fallback prices, a native pseudo-token, display names that differ from the
  registry). Logos: `logoURI`, or copy the `logoPath` files from the package at build
  time. A static import replaces a runtime fetch of the token list; the trade-off is
  that a newly listed token reaches the app through a package bump.
- **Token and pool blacklists.** `blacklistedTokens` and `poolBlacklist` are
  checksummed; lowercase them if the app keys by lowercase address, or call
  `isBlacklistedToken(chainId, address)` and `isBlacklistedPool(address, chainId?)`
  (note the opposite argument order; the pool's chain defaults to 207).
- **VinuSwap addresses.** `vinuswapAddresses` has the keys `controller`, `factory`,
  `router`, `positionDescriptor`, `positionManager` and `quoter`. Use
  `vinuswapDeployments[generation]` for the legacy routers, position managers and
  quoters that existing pools and positions still need.
- **VinuSwap pools.** `vinuswapPools` and `getPool(tokenA, tokenB, fee, generation)` replace
  hand-kept pool addresses for pools whose two tokens are both registry tokens. Each pool
  carries its `generation`, so use that generation's router and position manager. Keep
  interface settings such as a minimum-liquidity warning threshold in the app, and keep
  on-chain discovery for pools that pair an unlisted token.
- **Fee tiers and tick spacing.** `getFeeTiers()` is the default list for a new pool.
  An app that reads `defaultTickSpacing` and the default fee manager live should keep
  doing so: those track Controller changes before the next package release. Existing
  pools must keep reading `tickSpacing()` on chain: the legacy factories set it per
  pool (the 2024-06 0.25% pools use 200, except
  `0x3AefC7Ff49ad0CB62A71BFF3DA8444BA1eA7b9EA` at 60), so there is no legacy default.
- **Chain metadata and explorer links.** `vinuchain` has the id, name, native
  currency, RPC URL, explorer site and API bases (see "Explorer bases" above) and
  multicall3 address. They replace a hard-coded explorer host, including its
  `/api/v2`.
- **VinuFinance.** `requireContract('vinufinance', 'Controller')` (likewise
  `'MultiClaim'` and `'EmergencyWithdrawal'`) throws at import time if a row is ever
  missing, so it needs no non-null assertion under `strict`. `getContracts('vinufinance').filter(c => c.name
  === 'BasePool')` lists the pools whitelisted at the time of the release; governance
  can whitelist more, so keep on-chain pool discovery. The registry records what is
  deployed, not whether to fund it.
- **VinuEarn.** The staking pools are in `contracts/vinuearn`
  (`getContracts('vinuearn', { chainId: 207 })`), with `vinuEarnInitializableAbi`.

### ABIs

Each ABI that a contract row uses matches the deployed bytecode's function selectors
(`npm run validate:package:live` checks every contract row; events are not checked).
Four shipped ABIs belong to no row, so nothing compares them with deployed code:
vinuswap `vinuSwapPoolAbi` (pools are not rows), `tieredDiscountAbi` and `weth9Abi`, and
vns `vinuUsdOracleAbi` (the source for the next oracle deploy; deployed oracles use
`vinuUsdOraclePreCeilingAbi`). Points to know when replacing a hand-made copy:

- `controllerAbi` from `@vinu/registry/abis/vinufinance` matches all 40 selectors of
  the deployed VinuFinance Controller. `requestTokenDistributionExact` is not
  deployed (selector `0xcf532244` is absent), and `requestTokenDistribution` has no
  output.
- `basePoolAbi` matches all 22 selectors of the deployed lending pools. Functions
  from a newer, undeployed BasePool (`claimedLpShares`, `flushPendingRevenue`,
  `getCurrentLpShares`, `pendingRevenue`, `pendingRewardDebt`, `retryPendingReward`)
  are in no deployed pool's bytecode: keep them as a local extension
  (`[...basePoolAbi, ...extras] as const`) until such a pool is deployed and listed.
- `vinuEarnInitializableAbi`'s `userInfo` returns two named outputs rather than one
  `tuple(amount, rewardDebt)`; the encoding is identical and `result.amount` still
  works in ethers.
- Standard interfaces (ERC-20, Multicall3) are not registry facts: take them from
  `viem` (`erc20Abi`, `multicall3Abi`).

### Readers of `info.json`

A reader that loads `contracts/vinuswap/info.json` directly and keys rows by name with
a last-wins map, with no `generation` filter, still gets the current addresses: the
legacy rows are placed before the current ones, and a test in this repo enforces that
order. Any other reader that keys rows by name must filter on `generation`, or switch
to the package.

Once an app imports a pinned `@vinu/registry`, it has no vendored snapshot left to
drift, so scripts that synced or checked one can go: bumping the package version
replaces the sync, and `npm run validate:onchain` and `npm run validate:package:live`
in this repo check every contract row's code hash on chain.
