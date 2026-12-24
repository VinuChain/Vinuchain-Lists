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
| Verified tokens (address, symbol, name, decimals, coingeckoId, logo) | `tokens/*/*.json` | `tokens`, `tokensBySymbol`, `getToken` from `@vinu/registry/tokens` |
| Token blacklist and token status | `registry/token-blacklist.json` | `blacklistedTokens`, `isBlacklistedToken`, `getTokenStatus` |
| Contract addresses per product and generation | `contracts/*/info.json` (`generation`, default `current`) | `vinuswapContracts`, `vinufinanceContracts`, …, `getContracts`, `getContract` (returns `undefined` for a missing row), `requireContract` (throws instead) from `@vinu/registry/contracts` |
| VinuSwap addresses by role, current and legacy | `contracts/vinuswap/info.json` + `registry/vinuswap.json` `contractRoles` | `vinuswapAddresses`, `vinuswapDeployments` from `@vinu/registry/vinuswap` |
| VinuSwap fee tiers and tick spacings per generation | `registry/vinuswap.json` `feeTiers` | `feeTiers`, `getFeeTiers`, `getTickSpacing`: the recorded `Controller.defaultTickSpacing`, the spacing `createStandardPool` uses for a new pool. A positive number is that default (standard creation also needs the Controller's default fee manager set); `0` means no default, so `createStandardPool` reverts at that fee (the owner-only `createPool` takes an explicit spacing); `undefined` means not recorded, which is the case for every legacy generation |
| VinuSwap pool blacklist | `registry/vinuswap.json` `poolBlacklist` | `poolBlacklist`, `isBlacklistedPool` |
| VinuSwap pool init code hash (CREATE2) | `registry/vinuswap.json` | `poolInitCodeHash` |
| ABIs, as `const` (viem/wagmi infer function names and argument types) | `contracts/*/*_abi.json` | `@vinu/registry/abis/<project>`, e.g. `vinuSwapPoolAbi` from `@vinu/registry/abis/vinuswap` |

Addresses are EIP-55 checksummed. Apps that key maps by lowercase address must
lowercase at the call site (`getToken`, `getTokenStatus` and `isBlacklistedPool`
already compare case-insensitively).

`getTokenStatus` checks the blacklist first: a token in both lists reads
`'blacklisted'`, so it fails safe. `npm run validate:package` rejects an address
that is both verified and blacklisted on the same chain, so the registry never
ships that state.

Generations: `current` is what new activity uses. `legacy-2024-09` and
`legacy-2024-06` are superseded VinuSwap deployments that still hold pools and
positions, so they need their own router, position manager and quoter. A legacy
generation lists only the roles it deployed: neither has a `controller` entry (the
2024-06 Controller uses an older ABI that this repo does not have), and
`legacy-2024-09` has no position descriptor.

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
`moduleResolution: "bundler"`, `"node16"` or `"nodenext"`. VinuSwap-Frontend uses
`bundler`.

## VinuSwap-Frontend migration

The tables below list every file and constant in VinuSwap-Frontend that duplicates a
fact the package now owns. In this PR nothing in the frontend is edited. In
`src/config.ts`, replace the definitions and keep the existing exports, so the
files that import from `@/config` do not change in the same PR.

### `src/config.ts`

| Constant | Replace with | Notes |
|---|---|---|
| `feeOptions` | `feeTiers.map(t => ({ value: t.fee, label: t.label }))` | Same four tiers and labels. |
| `WVC_ADDRESS`, `VINU_ADDRESS`, `USDT_ADDRESS` | `tokensBySymbol[207].WVC.address.toLowerCase()` (and `VINU`, `USDT`) | The frontend keeps these lowercased. |
| `humanReadableCoins` | `Object.fromEntries(Object.entries(tokensBySymbol[207]).map(([s, t]) => [s.toLowerCase(), t.address.toLowerCase()]))` | Keeps the lowercase-symbol → lowercase-address shape; covers wvc, vinu, usdt, eth, btc (plus the other registry tokens). |
| `definedCoins` `address`/`decimals`/`symbol`/`coinGeckoId` | `tokens` (`coingeckoId`) | Keep frontend-only fields local: `icon`, `fallbackPriceUsd`, the native `VC` pseudo-token, and display names that differ from the registry (`'USD Tether'` vs `'USDT@VinuChain'`, `'Ethereum'`, `'Bitcoin'`, `'VINU'`). |
| `tokenBlacklist`, `tokenBlacklistSet` | `blacklistedTokens.map(t => t.address.toLowerCase())` (callers in `coinInfo.ts`, `dynamicPools.ts` and `tokenList.tsx` expect lowercase strings), or `isBlacklistedToken(207, address)` | The frontend's three addresses, now with symbol, name and reason, plus the VIR look-alike `0x6BC30Ebb0A095A590D6d351C4065A922e0214d00` that the blacklisted pool pairs with WVC (the frontend's list does not hide it, so migrating hides one more token). |
| `oldContractOverrides` | `vinuswapDeployments['legacy-2024-06']` | Its `controller` (`0x4bC4…4E76`) has no registry entry. `PoolInfo` does not read it anyway. |
| `poolOverrides[1]` inline `factory`/`router`/`positionManager`/`quoter` | `vinuswapDeployments['legacy-2024-09']` | The pool addresses and `minLiquidity` stay in the frontend: pools are not registry facts yet. |
| `poolBlacklist` | `poolBlacklist.map(p => p.address.toLowerCase())` or `isBlacklistedPool` | |
| `earnPoolAddresses` | `getContracts('vinuearn', { chainId: 207 }).map(c => c.address)` | Same four VinuEarn staking pools, same order. These were listed as VinuFinance `BasePool` rows before this package; the bytecode carries every `VinuEarnInitializable` selector and no `BasePool` selector, so they now live in `contracts/vinuearn`. |
| `EXPLORER_BASE`, `explorerTxBase` | `vinuchain.blockExplorers.default.url` (+ `/tx/`) | |
| `contractAddresses` (re-exported from `src/common/registry.ts`) | `vinuswapAddresses` | Same keys: `controller`, `factory`, `router`, `positionDescriptor`, `positionManager`, `quoter`. |

### Other source files

| File | Constant | Replace with |
|---|---|---|
| `src/common/registry.ts` | `CONTRACT_NAME_BY_KEY`, `resolveContractAddresses`, `contractAddresses` | `vinuswapContractRoles`, `vinuswapAddresses`. Delete the file. |
| `src/common/registryContracts.json` | vendored copy of `contracts/vinuswap/info.json` | Delete, but only after `scripts/sync-pool-snapshot.mjs` stops reading it (below). |
| `scripts/sync-pool-snapshot.mjs` (`pools:sync`) | reads `registryContracts.json` and `src/abi/controller.json` from disk (`REGISTRY_PATH`, `ABI_PATH`) | `vinuswapAddresses.controller` from `@vinu/registry/vinuswap` and `controllerAbi` from `@vinu/registry/abis/vinuswap`. Migrate it before deleting either file. |
| `src/common/tokenList.tsx` | `TOKENS_RELEASE_URL`, `TOKENS_RAW_BASE` and the runtime GitHub fetch, TTL and backoff cache behind `/api/tokens` | `tokens` (static import). Logos: `logoURI`, or copy `logoPath` files from the package into `public/` at build time. Trade-off: a newly listed token then reaches the app through a package bump rather than within 5 minutes. |
| `src/common/createPairFees.ts` | `CREATE_PAIR_FEE_VALUES = [500, 3000, 10000]` | `getFeeTiers().map(t => t.fee)` |
| `src/pages/createpair.tsx` | live `defaultTickSpacing` and fee-manager checks | Keep them. `getFeeTiers()` is only the default list: the live checks track Controller changes the package sees at its next release. |
| `src/common/liquidityAmounts.ts` | `pool.tickSpacing()` reads and the `TICK_SPACINGS` override | Keep both. Existing pools must keep reading `tickSpacing()` on chain: legacy factories set it per pool (the 2024-06 0.25% pools use 200, except `0x3AefC7Ff49ad0CB62A71BFF3DA8444BA1eA7b9EA` at 60), so the registry has no legacy default to offer. |
| `src/common/wanbridge.ts` | `VINUCHAIN_EVM_CHAIN` `chainId`/`name`/`currency`/`explorerUrl`/`rpcUrl` | `vinuchain.id`, `.name`, `.nativeCurrency.symbol`, `.blockExplorers.default.url`, `.rpcUrls.default.http[0]` |
| `src/features/lend/constants.ts` | `LEND_CHAIN_INFO[207]` `CONTROLLER`, `MULTICLAIM`, `EMERGENCY_WITHDRAWAL` | `requireContract('vinufinance', 'Controller').address`, `requireContract('vinufinance', 'MultiClaim').address`, `requireContract('vinufinance', 'EmergencyWithdrawal').address`. Use `requireContract` rather than `getContract(...)!` under `strict`: it throws at import time if a row is ever missing. |
| `src/features/lend/constants.ts` | `WVC`, `MULTICALL3` | `tokensBySymbol[207].WVC.address`, `vinuchain.contracts.multicall3.address`. `DEPLOYMENT_BLOCK` stays. |
| `src/features/lend/services/backendInfo.ts` | `COINGECKO_IDS_BY_TOKEN` | `getToken(207, address)?.coingeckoId` |
| `src/components/earnInfo/earnInfo.tsx` | `https://vinuexplorer.org/address/` | `` `${vinuchain.blockExplorers.default.url}/address/` `` (the URL has no trailing slash) |
| `src/features/lend` pool discovery (`getPools`) | whitelisted pools from Controller `getProposal` | Keep the on-chain discovery. `getContracts('vinufinance').filter(c => c.name === 'BasePool')` lists the 10 pools whitelisted at the time of this release; governance can whitelist more at any time. All 10 run code hash `0xac6c…7601`, which `src/features/lend/services/poolSafety.ts` flags as `LEGACY_UNSAFE_POOL_CODEHASH` (exit-only in the UI). That safety call stays in the frontend: the registry records what is deployed, not whether to fund it. |

### ABIs

| Frontend file | Replace with | Status |
|---|---|---|
| `src/abi/controller.json` | `controllerAbi` from `@vinu/registry/abis/vinuswap` | Ready. All 4 frontend entries are in the registry ABI. |
| `src/abi/vinuswap.json` | `vinuSwapPoolAbi` from `@vinu/registry/abis/vinuswap` | Ready. All 8 entries are in the registry ABI. |
| `src/features/lend/abis.json` `IMultiClaimAbi`, `IEmergencyWithdrawalAbi` | `multiClaimAbi`, `emergencyWithdrawalAbi` from `@vinu/registry/abis/vinufinance` | Ready. Same function and event set. |
| `src/features/lend/abis.json` `IControllerAbi` | `controllerAbi` from `@vinu/registry/abis/vinufinance` | Ready. The registry ABI matches all 40 selectors of the deployed Controller `0x17bA…216f`. The frontend's extra `requestTokenDistributionExact` is not deployed (selector `0xcf532244` absent) and nothing in `src` calls it. Its `requestTokenDistribution` returning `uint256` differs from the deployed source (no output), but only pools call that function. |
| `src/features/lend/abis.json` `IPoolAbi` | `basePoolAbi` from `@vinu/registry/abis/vinufinance`, plus a local extension | **Extend, don't replace.** The registry ABI matches all 22 selectors of the 10 deployed pools. The frontend adds six functions from the next BasePool in VinuFinance-Backend (`claimedLpShares`, `flushPendingRevenue`, `getCurrentLpShares`, `pendingRevenue`, `pendingRewardDebt`, `retryPendingReward`). None is in any deployed pool's bytecode, and the frontend only calls `claimedLpShares` when `claimGenerationForSafety` detects a `cumulative` pool. Use `[...basePoolAbi, ...cumulativePoolExtras] as const` with those six kept locally, and drop the extension once that BasePool is deployed and listed here. |
| `src/abi/erc20.json`, lend `IErc20Abi`, `IMulticall3Abi` | Keep them for now | Not registry facts: these are standard interfaces. VinuSwap-Frontend has no `viem` dependency yet (it uses ethers 6). Once the wagmi/viem swap lands (VinuSwap-Frontend#125), use `erc20Abi` and `multicall3Abi` from `viem` and delete these files. |
| `src/abi/earn.json` | `vinuEarnInitializableAbi` from `@vinu/registry/abis/vinuearn` | Ready. All 10 frontend functions are in the registry ABI with the same signatures. `userInfo` returns two named outputs instead of one `tuple(amount, rewardDebt)`; the encoding is identical and `result.amount` still works in ethers. |

Until the frontend migrates, `npm run registry:sync` keeps working: it reads
`contracts/vinuswap/info.json` by name with a last-wins map and no `generation`
filter, so the legacy rows are placed before the current ones (a test in this repo
enforces that order). Any other reader of `info.json` that keys rows by name must
filter on `generation`, or switch to the package.

### Scripts and tests the frontend can delete

These exist only to keep the vendored snapshot from drifting. Once the frontend
imports a pinned `@vinu/registry`, there is no snapshot left to drift.

| Path | What it did | Now covered by |
|---|---|---|
| `scripts/sync-registry-snapshot.mjs` and the `registry:sync` npm script | Fetched `contracts/vinuswap/info.json` from GitHub raw into `registryContracts.json` | Bumping the `@vinu/registry` version |
| `scripts/verify-registry-codehash.mjs` and the `registry:verify` npm script | Compared the snapshot's `codeHash` values with `eth_getCode` | `npm run validate:onchain` and `npm run validate:package:live` in this repo, gating every registry PR |
| `src/common/registry.test.ts` | Pinned the snapshot's addresses and tested the chain filter | `tests/unit/package.test.js` here. A frontend test that pins `vinuswapAddresses` remains a reasonable tripwire for version bumps. |

### Stays in the frontend

- `poolOverrides` pool addresses and `minLiquidity`, `src/common/poolScanSnapshot.json`
  (a log-scan cache, not a registry fact), `boostedTokens`, `web3ModalProjectId`,
  `CANONICAL_HOST` and wallet metadata.
- `mainnet.vinuexplorer.org/api/v2` URLs (`src/common/swapTokenStatsData.ts`,
  `src/components/swapTabs/index.tsx`): an explorer API host, not the chain's
  `blockExplorers` entry.
- `src/common/seedAliases.ts` and other per-app curation.
