# VinuChain Lists

**Registry of verified tokens and smart contracts on VinuChain**

[![License](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

---

## Quick Navigation

**Getting Started:**
[Quick Start](#quick-start) • [Installation](#installation) • [Validation Commands](#validation-commands)

**Submit:**
[Submit Token](#token-submission-guide) • [Submit Contract](#contract-project-submission) • [Submit dApp](#dapp-marketplace-directory) • [Submission Guidelines](#submission-guidelines)

**Documentation:**
[Validation Rules](#validation-rules) • [Architecture](#architecture)

**Usage:**
[Using the Registry](#using-the-registry) • [Advanced Usage](#advanced-usage) • [Development](#development)

---

## Overview

VinuChain Lists is a **community-maintained registry** providing:

- **Token Registry**: Verified ERC-20 tokens with metadata for wallet and DEX integration
- **Contract Registry**: Smart contract projects with source code, ABIs, and comprehensive validation
- **dApp Marketplace**: Source of truth for the [VinuExplorer](https://mainnet.vinuexplorer.org) marketplace directory — generated from `contracts/{slug}/info.json` entries that carry a `marketplace` block

---

## Network Information

This registry covers **two** VinuChain networks. Every token and contract entry
carries a required `chainId` field so consumers can tell them apart
programmatically — an address without a chainId is half an address.

| Property | Mainnet | Testnet |
|----------|---------|---------|
| **Chain Name** | VinuChain | VinuChain Testnet |
| **Chain ID** (`chainId`) | `207` | `206` |
| **RPC Endpoint** | https://rpc.vinuchain.org | https://testnet-rpc.vinuchain.org |
| **Block Explorer** | [VinuExplorer](https://mainnet.vinuexplorer.org) | [VinuExplorer Testnet](https://testnet.vinuexplorer.org) |
| **Explorer APIs** | `https://mainnet.vinuexplorer.org/api` (Etherscan-compatible), `/api/v2` (REST) | `https://testnet.vinuexplorer.org/api`, `/api/v2` |
| **Native Token** | VC (currency name `VinuChain`, as in ethereum-lists) | VC (currency name `VinuChain`) |

Most listed content is mainnet-207 (the bridged tokens, VinuSwap, VinuFinance,
VinuEarn, Vita Inu, and the core SFC, NodeDriver, StakerInfo and Quota/Payback
contracts). Testnet-206 entries are the VinuChain Name Service (VNS) deployment,
the legacy/active quota contracts, and the core SFC, StakerInfo and ERC-4337
EntryPoint v0.7 contracts; these are tagged `"chainId": 206` and the CI on-chain
check verifies them against the testnet RPC (tolerating its periodic reboots).

### Bytecode pinning with `codeHash` and `implCodeHash`

A correctly-checksummed address proves the address is *well-formed*, not that it
hosts the contract the entry claims. The `codeHash` and `implCodeHash` fields add
on-chain pinning to close that gap.

**`codeHash`** holds the keccak256 of the deployed runtime bytecode (`eth_getCode`)
for the entry's address on its declared `chainId`. It is **required** on every
token and contract entry (enforced by the schema, so off-chain `npm run validate`
rejects a missing pin in CI regardless of RPC reachability) — this closes the
delete-the-pin-and-swap-the-address bypass. `npm run validate:onchain` then
fetches the live code, hashes it, and hard-errors on any mismatch, detecting a
substituted address whose bytecode differs from the expected contract type. Run
`npm run capture:codehashes` to populate the pin for a new entry.

**Scope of `codeHash`:** it pins the contract's *type* (bytecode), not a unique
*instance*. Multiple contracts can legitimately share identical runtime bytecode —
for example BTC@VinuChain, USDT@VinuChain, and ETH@VinuChain are all deployed from
the same bridged-token factory and share one `codeHash`. A `codeHash` match therefore
proves "the expected contract bytecode is deployed here" but cannot by itself
distinguish which of several identically-bytecoded instances is present.

**ERC-20 tokens fail closed on per-instance identity:** because `codeHash` alone
cannot distinguish instances, token entries always require at least one cleanly-decoded
matching on-chain string. `symbol()` and `name()` must both match the declared values
(`symbol()` in any case). The only exception is VIN on mainnet, listed as `VINUHUB (Legacy)`
because its on-chain name, `VINUHUB`, collides with another listed token, VinuHub. If one of
them reverts or returns nothing, the other is enough, with a warning. If both do, that is a
hard error, regardless of whether `codeHash` matches. `decimals()` is always a hard check too.
A mismatching `symbol()` or `name()` is a hard error — that is the phishing-substitution
signal this validator exists to catch.

**`implCodeHash`** (on contract and token entries) adds depth for EIP-1967
transparent/UUPS proxies. It is **required** when the address is an EIP-1967 proxy (its
implementation slot is non-zero), and must be absent otherwise: `npm run validate:onchain`
hard-errors either way. When present, the validator reads the implementation slot
(`0x360894…`) via `eth_getStorageAt` and hard-errors if the implementation address's
bytecode keccak256 differs from the pinned value — catching an implementation upgrade
or replacement that leaves the proxy shell's `codeHash` unchanged.

Capture or refresh all pins with `npm run capture:codehashes`, which fetches
`eth_getCode` (and for proxy-shaped entries also `eth_getStorageAt`) for every
registry entry and writes the keccak256 values back. It never overwrites an existing
pin that disagrees with the live value without `--force` — a disagreement is surfaced
loudly because it may signal a substituted or upgraded contract. Testnet-206 entries
unreachable during a reboot are skipped and reported as left-unpinned. Anything else that leaves
an entry without a current pin, such as an RPC still rate-limited after the retries or a failed
mainnet read, makes the command exit 1.

---

## Quick Start

### Installation

```bash
# Clone the repository
git clone https://github.com/VinuChain/vinuchain-lists.git
cd vinuchain-lists

# Install dependencies
npm install

# Validate the repository
npm run validate

# Run test suite
npm test
```

### Validation Commands

```bash
npm run validate           # Validate tokens, contracts, registry files and labels (off-chain)
npm run validate:onchain   # Cross-check every entry against the live chain it declares
npm run capture:codehashes # Pin each entry's deployed-bytecode keccak256 as codeHash
npm run build              # Generate the @vinu/registry package into lib/
npm run validate:marketplace  # Check the marketplace blocks in contracts/*/info.json
npm run validate:package   # Check what the package exports (schemas, checksums, duplicates, ABIs, explorer API bases, native logo, apps, labels, VinuSwap pools, tokens on other chains)
npm run validate:package:live  # ...and probe every chain's RPCs, compare with VinuChain mainnet and testnet, fetch each explorer site and API, then check the tokens on other chains against those chains' RPCs (read-only)
npm run audit:vinuchain-quota  # Report live testnet Quota proxy/list alignment
npm test                   # Run all tests (mocha + hardhat)
npm run test:unit          # Run unit tests only
npm run test:security      # Run security tests only
npm run test:integration   # Run integration tests only
npm run test:all           # Run validation + all tests
```

---

## Repository Structure

```
vinuchain-lists/
├── tokens/                     # Token registry (9 tokens)
│   └── {address}/              # EIP-55 checksummed address
│       ├── {address}.json      # Token metadata
│       └── {address}.png       # Token logo (REQUIRED - .png/.jpg/.webp)
│
├── contracts/                  # Contract project registry (7 projects)
│   └── {project-slug}/         # Project directory
│       ├── info.json           # Project metadata
│       ├── {Contract}.sol      # Solidity source code
│       └── {Contract}_abi.json # Contract ABI
│
├── assets/                     # The VinuChain mark (vc.png, the native VC logo) and app logos (apps/)
├── registry/                   # Chains, apps, token blacklist and VinuSwap facts
│   └── external-tokens.json    # Tokens on other chains (VC, VINU, USDT, WBNB on BSC)
├── labels/labels.json          # Names for addresses that are not tokens or contracts
│
├── schemas/                    # JSON Schema definitions
│   ├── token.schema.json       # Token validation schema
│   └── contract.schema.json    # Contract validation schema
│
├── scripts/                    # Validation system
│   ├── validate.js             # Main validation script
│   ├── utils/                  # Utility modules
│   │   ├── constants.js        # Configuration
│   │   ├── safe-json.js        # Secure JSON parsing
│   │   ├── address-validator.js# EIP-55 validation
│   │   ├── url-validator.js    # SSRF protection
│   │   ├── file-utils.js       # Safe file operations
│   │   └── logger.js           # Structured logging
│   └── validators/             # Specialized validators
│       ├── email-validator.js  # Email domain validation
│       ├── abi-validator.js    # ABI structure validation
│       ├── solidity-validator.js# Solidity security patterns
│       └── logo-validator.js   # Logo file validation
│
└── tests/                      # Test suite (mocha + hardhat)
    ├── unit/                   # Unit tests
    ├── integration/            # Integration tests
    └── security/               # Security tests
```
---

## Contract Project Submission

### Project Structure

Each contract project requires:

```
contracts/{project-slug}/
├── info.json                    # Project metadata
├── {ContractName}.sol           # Solidity source (for each contract)
└── {ContractName}_abi.json      # ABI JSON (for each contract)
```

### Adding Contracts to Existing Projects

To add a new contract to an existing project (e.g., `vinuswap`):

1. **Update `info.json`** - Append the new contract to the `contracts` array, after the
   existing entries. A new entry looks like this (`chainId` and `codeHash` are required; the
   `codeHash` below is a placeholder that step 4 replaces):
   ```json
   {
     "name": "NewContract",
     "address": "0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe",
     "type": "helper",
     "chainId": 207,
     "codeHash": "0x1111111111111111111111111111111111111111111111111111111111111111",
     "description": "New contract description"
   }
   ```

2. **Add Solidity source:** `contracts/{project}/NewContract.sol`

3. **Add ABI:** `contracts/{project}/NewContract_abi.json`

4. **Pin the bytecode:** `npm run capture:codehashes` writes each new entry's `codeHash` (and
   `implCodeHash` for an EIP-1967 proxy) from the live chain. Delete both placeholder hashes
   first (`codeHash`, and `implCodeHash` if you copied it): the script leaves an existing pin as
   it is, and the on-chain check rejects an `implCodeHash` on an address that is not a proxy.

5. **Validate:** `npm run validate`

6. **Submit PR** with all three changes

**Requirements:**
- A name may repeat within the project only on another chain or generation (see the contract
  name rules below)
- Must follow PascalCase naming convention
- Address must not duplicate any existing address on the same chain
- All validation rules apply

---

## Token Submission Guide

### Required Files

Each token submission requires **two files** in `tokens/{address}/`:

1. **`{address}.json`** - Token metadata (see fields below)
2. **`{address}.png`** - Token logo image (required)

### Logo Requirements

| Attribute | Requirement |
|-----------|-------------|
| **Filename** | Must match token address: `{address}.png`, `{address}.jpg`, or `{address}.webp` |
| **Format** | PNG (preferred), JPG, or WebP |
| **Dimensions** | 200x200px recommended (square aspect ratio) |
| **File Size** | Max 100KB recommended, 500KB hard limit |
| **Background** | Transparent preferred (PNG) |

### Required JSON Fields

```json
{
  "symbol": "TOKEN",
  "name": "Token Name",
  "address": "0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe",
  "decimals": 18,
  "chainId": 207,
  "codeHash": "0x1111111111111111111111111111111111111111111111111111111111111111"
}
```

| Field | Rule |
|---|---|
| `symbol` | Uppercase, 1-20 characters |
| `name` | Exactly what the contract's `name()` returns: 1-100 printable ASCII characters, without leading, trailing or double spaces |
| `address` | EIP-55 checksummed |
| `decimals` | 0-77 (values above 18 give a warning) |
| `chainId` | 207 = mainnet, 206 = testnet |
| `codeHash` | keccak256 of the deployed bytecode (pins the type, not the instance: see above). The value shown is a placeholder: leave the field out, run `npm run capture:codehashes`, and it is filled in from the live chain |

### Optional Fields

```json
{
  "description": "Brief description of the token and its purpose",
  "implCodeHash": "0x2222222222222222222222222222222222222222222222222222222222222222",
  "project": "project-slug",
  "logoURI": "https://raw.githubusercontent.com/VinuChain/vinuchain-lists/main/tokens/0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe/0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe.png",
  "website": "https://project.io",
  "support": "support@project.io",
  "github": "https://github.com/org/repo",
  "twitter": "https://twitter.com/handle",
  "telegram": "https://t.me/channel",
  "discord": "https://discord.gg/invite",
  "medium": "https://medium.com/publication",
  "linkedin": "https://linkedin.com/company/name",
  "instagram": "https://instagram.com/username",
  "facebook": "https://facebook.com/pagename",
  "reddit": "https://reddit.com/r/community",
  "youtube": "https://www.youtube.com/c/channelname",
  "coingecko": "https://www.coingecko.com/en/coins/token-name",
  "coinmarketcap": "https://coinmarketcap.com/currencies/token-name/",
  "redFlags": [
    {
      "severity": "high",
      "description": "Clear description of concern",
      "evidence": "https://link-to-proof",
      "reportedDate": "2025-01-15"
    }
  ]
}
```

Notes: `description` is 10-500 characters. `implCodeHash` pins an EIP-1967 proxy token's
implementation: required for a proxy, absent otherwise (see above; `npm run capture:codehashes`
fills it in, and the value shown is a placeholder). `project` refers to
`contracts/{project-slug}/`. `logoURI` is an HTTPS URL; prefer this repository's own copy of
your logo (see "Logo hosting" below) over a third-party host. `support` must not use a
disposable email domain. `redFlags` are structured warnings with evidence.

### Submission Process

#### Option 1: GitHub Issue (Easiest)
1. Click **[New Issue](../../issues/new/choose)**
2. Select **"Token Submission"** template
3. Fill out the form with all required information
4. Submit for review. The automated checks run on the pull request that adds the token

#### Option 2: Pull Request (Advanced)
1. Fork this repository
2. Create directory: `tokens/{address}/`
3. Create file: `tokens/{address}/{address}.json`, and add the logo file
4. Pin the bytecode: `npm run capture:codehashes` (remove both placeholder hashes, `codeHash`
   and `implCodeHash`, first; the script keeps an existing pin, and fills `implCodeHash` in only
   for an EIP-1967 proxy)
5. Run validation: `npm run validate`
6. Create pull request with your changes

**Important:** Address must be EIP-55 checksummed. Use [EIP-55 Converter](https://ethsum.netlify.app/) if needed.

---

## Contract Project Submission

### Project Structure

Each contract project requires:

```
contracts/{project-slug}/
├── info.json                    # Project metadata
├── {ContractName}.sol           # Solidity source (for each contract)
└── {ContractName}_abi.json      # ABI JSON (for each contract)
```

### info.json Format

```json
{
  "name": "Project Name",
  "website": "https://project.io",
  "description": "Brief project description",
  "contact": "team@project.io",
  "security": "security@project.io",
  "contracts": [
    {
      "name": "Factory",
      "address": "0xd74dEe1C78D5C58FbdDe619b707fcFbAE50c3EEe",
      "type": "factory",
      "chainId": 207,
      "codeHash": "0x1111111111111111111111111111111111111111111111111111111111111111",
      "implCodeHash": "0x2222222222222222222222222222222222222222222222222222222222222222",
      "generation": "legacy-2024-05",
      "artifact": "FactoryV2",
      "description": "Factory contract description"
    }
  ],
  "social": {
    "github": "https://github.com/project",
    "twitter": "https://twitter.com/project",
    "telegram": "https://t.me/project"
  }
}
```

| Contract field | Rule |
|---|---|
| `name` | PascalCase only |
| `address` | EIP-55 checksummed |
| `type` | One of the contract types below |
| `chainId` | Required: 207 = mainnet, 206 = testnet |
| `codeHash` | Required bytecode-type pin (see above); `npm run capture:codehashes` fills it in, so the value shown is a placeholder |
| `implCodeHash` | EIP-1967 implementation pin: required when the address is an EIP-1967 proxy, absent otherwise; `npm run capture:codehashes` fills it in, so the value shown is a placeholder |
| `generation` | Optional: omit it for the current deployment; `legacy-YYYY-MM` for a superseded one |
| `artifact` | Optional: the name of the `.sol` and `_abi.json` files when they differ from `name` |
| `deployBlock` | Optional: the block of the contract's creation transaction, where a log scan can start; absent (`undefined` in the package) when not recorded. `validate:package:live` rejects a value after the chain head |

### Contract Types

- `token`, `factory`, `router`, `controller`, `manager`, `quoter`, `helper`
- `oracle`, `vault`, `staking`, `governance`, `bridge`, `nft`, `pair`, `pool`, `lending`
- `core`, `periphery`, `utility`, `system`, `other`

### Solidity Requirements

- Must include `pragma solidity` directive
- Should include `// SPDX-License-Identifier:`
- Must contain contract/interface/library declaration matching the contract name
- **Security Notice:** The validator detects dangerous patterns (`selfdestruct`, `delegatecall`, `tx.origin`)

---

### Output Formats

**Human-Readable (Default):**
```bash
npm run validate

✅ VINU (Vita Inu) - 0x00c1E515EA9579856304198EFb15f525A0bb50f6
Total tokens validated: 7
All validations passed!
```

**Machine-Parseable JSON:**
```bash
LOG_FORMAT=json npm run validate

{"timestamp":"2025-11-23T...","level":"success","message":"VINU (Vita Inu)..."}
```

---

## Using the Registry

### `@vinu/registry` npm package (recommended for apps)

The registry is also an ESM package with TypeScript declarations, generated from
the JSON in this repo by `npm run build` (output in `lib/`, never committed):

```ts
import { vinuchain, tokensBySymbol, getTokenStatus } from '@vinu/registry';
import { vinuswapAddresses, vinuswapDeployments, getTickSpacing } from '@vinu/registry/vinuswap';
import { vinuSwapPoolAbi } from '@vinu/registry/abis/vinuswap';
```

ABIs and addresses are exported `as const`, so viem and wagmi infer function names,
argument types and address literals. The package owns chain metadata, verified
tokens and the token blacklist (`registry/token-blacklist.json`), contract
addresses per product and generation (`generation` in `info.json`), ABIs, the VinuSwap
fee tiers, tick spacings, pool init code hashes and pool blacklist (`registry/vinuswap.json`),
the VinuSwap pools whose two tokens are both registry tokens (`registry/vinuswap-pools.json`),
and tokens on other chains (`registry/external-tokens.json`).
It also ships the VinuChain apps list (`registry/apps.json`: id, name, address, logo path
and chains) as raw JSON, at `@vinu/registry/registry/apps.json`;
the logos themselves are not in the package.
[docs/consumers.md](docs/consumers.md) lists what each app should replace with
an import. Publishing is manual (`.github/workflows/publish-npm.yml`).

### Pin a release, don't track `main` (recommended)

`main` is a moving target: every merged PR is instantly live with no rollback
point. For production use, **pin a tagged release** instead. A
[GitHub Release](https://github.com/VinuChain/Vinuchain-Lists/releases) is
published with:

- `vinuchain.tokenlist.json` — a [Uniswap-tokenlist](https://tokenlists.org/)
  format file (one entry per token, with `chainId`, `address`, `symbol`,
  `name`, `decimals`, `logoURI`) suitable for direct consumption by wallets and
  DEX frontends;
- `vinuchain-lists-registry-<tag>.tar.gz` — the committed `tokens/`, `contracts/`,
  `schemas/` and `registry/` trees with `LICENSE`, `THIRD_PARTY_NOTICES.md` and `LICENSES/`,
  leaving out the sources whose upstream licence is not stated clearly (the list is
  `scripts/release/archive-files.js`; see `THIRD_PARTY_NOTICES.md`).
  The logos in `assets/`, which `registry/apps.json` points to, are not in it: load them from
  this repository at the release tag;
- `SHA256SUMS` — checksums for both artifacts.

Releases are cut **automatically**: each push to `main` compares `main` with the commit of
the latest published release, and when `tokens/`, `contracts/`, `schemas/`, `registry/`,
the images in `assets/`, `LICENSES/`, `scripts/release/`, `LICENSE`, `THIRD_PARTY_NOTICES.md`,
`scripts/build-tokenlist.js` or `scripts/utils/safe-json.js` differ, publishes a new patch
version, gated on `npm run validate`, the on-chain cross-check and the package live check
(`npm run validate:package:live`). A release therefore lags `main` by one CI run when those
checks pass. When one fails, nothing is released, and the unreleased changes go out with the next
push to `main` whose checks pass, a docs-only push included, since the comparison is with the last
release rather than the previous push. Besides a mismatch, that happens on a mainnet RPC or explorer
outage, and when a VinuChain RPC or explorer, on either chain, still rate-limits the checks after
their pacing and retries, or refuses them (a JSON-RPC error or an HTTP 4xx). A testnet outage does
not hold a release back, even partway through a check: it is a warning. When the
latest release or its recorded commit cannot be read (no release yet, or an API error), the workflow
releases without the comparison.
A push run releases the tip of `main`: re-running an older run after `main` has moved on releases
the tip rather than older data under a newer version, and a run that sees, just before publishing,
that its commit is no longer the tip deletes its draft and leaves the release to the newer push's run.
`main` can still move in the moment between that check and publication; the newer push's run, queued
behind it, then compares the new tip with that release and publishes the next version if the registry
changed. Re-running a run retries. Re-running a run from before this workflow (before #116) uses that
run's own older workflow file and its rules, which build its original commit, so do not re-run those
once `main` has moved on; it no longer shares the queue with newer push runs. For the same reason,
the merge that brings this workflow in waits until no release run from the older workflow is active:
one still publishing after the first run of this workflow would become the latest release with older
data. Ask for active runs by status, which GitHub filters on its side, so an old run re-run long after
it was created is listed too, however far back it is. The statuses are asked in the order a run
moves through them, so a run that moves on between two queries is listed by the later one. A query
that fails leaves its status unknown, so the check fails as a whole and the cutover waits:

```bash
(
  for s in requested waiting action_required pending queued in_progress; do
    gh run list --workflow release.yml --status "$s" --limit 1000 --json databaseId,status,createdAt,headSha || exit 1
  done
) || { echo "A status query failed: the active runs are unknown. Do not cut over; run the check again." >&2; false; }
```

A push to `main` between that check and the merge would start one more such run, so after the merge,
repeat the same check until every query succeeds and lists nothing at all (the merge's own run
included). A push run that fails because `main` moved on before it published is superseded by
design (the newer push's run releases the new tip), so what must be green is the newest push run.
Only then read the latest release's `Registry commit`. It must contain the merge, be a commit
`main` itself pointed at, and carry the registry `main` carries now: after `git fetch origin main`,
`git merge-base --is-ancestor <merge> <registry commit>`, `git rev-list --first-parent origin/main |
grep -qx <registry commit>` and `git diff --quiet --no-renames <registry commit> origin/main -- :/tokens :/contracts
:/schemas :/registry ':/assets/*.png' ':/assets/*.jpg' ':/assets/*.jpeg' ':/assets/*.webp' :/LICENSES :/scripts/release :/LICENSE :/THIRD_PARTY_NOTICES.md
:/scripts/build-tokenlist.js :/scripts/utils/safe-json.js` all succeed (those
paths are the ones the workflow's change check reads; `:/` makes them start at the repository root
from any folder). A push run releases the tip of `main`, so its commit is on that first-parent line. A push
after the merge, before its run read `main`, is released instead and already contains the merge. A
commit on a side branch that forked after the merge passes the first test but not the second, even
once that branch is merged into `main` (it is then an ancestor of `main`, but never its tip). If
the first or second test fails, an older or unrelated run published last. If only the third fails,
the published registry differs from `main`'s: either a registry change reached `main` after the active-run check, and its run has not released
yet, or a release was published after a newer registry change was released: a manual run has its
own queue and no check that its commit is still the tip, so a recovery started before a push can
publish after that push's release, and its older commit passes the first two tests (Codex WH-AI R44
2). Repeat the active-run check first: if a run is listed, wait for it and test again. Otherwise,
and whenever the first or second test fails, run the workflow manually from `main` in the Actions tab: a manual run always releases,
whatever changed (a re-run of a push run does not, when nothing release-relevant differs from that
release). Then repeat the active-run check and all three tests, and run it again until they pass. All of this matters, because a pinned artifact that silently
rots is worse than no artifact at all: it keeps serving data (a logo URL, an
address) long after `main` has corrected it. Pushing a `v*` tag by hand still
cuts that exact version, and the workflow can also be run manually from the
Actions tab with an explicit version.

Note that `logoURI` values pointing at this repository are rewritten to the
released tag inside the artifact, so a pinned release keeps rendering the logos
it shipped with. Entries whose `logoURI` points at a third-party host cannot be
pinned this way and remain subject to that host's uptime — prefer committing the
logo to the token's directory and pointing `logoURI` at this repo.

```javascript
// Pin the tokenlist at a specific release tag (immutable — replace the tag
// with the release you have vetted; see the Releases page for the latest):
const TAG = 'v1.2.0';
const url =
  `https://github.com/VinuChain/Vinuchain-Lists/releases/download/${TAG}/vinuchain.tokenlist.json`;
// Or track the newest release (mutable, convenient for dev):
//   https://github.com/VinuChain/Vinuchain-Lists/releases/latest/download/vinuchain.tokenlist.json
const list = await (await fetch(url)).json();
const mainnetTokens = list.tokens.filter(t => t.chainId === 207);
```

The examples below read a local clone for convenience, but should be treated as
illustrative — prefer the pinned release artifact for anything user-facing.

### Load Token Data

```javascript
// Load specific token
const token = require('./tokens/0x00c1E515EA9579856304198EFb15f525A0bb50f6/0x00c1E515EA9579856304198EFb15f525A0bb50f6.json');

console.log(token.symbol);    // "VINU"
console.log(token.name);      // "Vita Inu"
console.log(token.decimals);  // 18
console.log(token.website);   // "https://www.vitainu.org"
```

### Load Contract Data

```javascript
// Load project information
const vinuswap = require('./contracts/vinuswap/info.json');

console.log(vinuswap.name);       // "VinuSwap"
console.log(vinuswap.website);    // "https://vinuchain.vinuswap.org"
// Every deployment, current and legacy (`generation`, default "current")
const current = vinuswap.contracts.filter(c => (c.generation || 'current') === 'current');

// Load contract ABI
const factoryABI = require('./contracts/vinuswap/VinuSwapFactory_abi.json');

// Use with ethers.js
const { ethers } = require('ethers');
const factory = new ethers.Contract(
  current.find(c => c.name === 'VinuSwapFactory').address,
  factoryABI,
  provider
);
// Apps: prefer `vinuswapAddresses.factory` from @vinu/registry/vinuswap and
// `vinuSwapFactoryAbi` from @vinu/registry/abis/vinuswap.
```

### Iterate All Tokens

```javascript
const fs = require('fs');
const path = require('path');

const tokensDir = './tokens';
const addresses = fs.readdirSync(tokensDir)
  .filter(f => fs.statSync(path.join(tokensDir, f)).isDirectory());

const allTokens = addresses.map(address => {
  const tokenPath = path.join(tokensDir, address, `${address}.json`);
  return require(tokenPath);
});

console.log(`Total tokens: ${allTokens.length}`);
allTokens.forEach(token => {
  console.log(`${token.symbol}: ${token.name}`);
});
```

---

## Validation Rules

### Token Requirements

**Required Files:**
- **Logo file** - `{address}.png`, `{address}.jpg`, or `{address}.webp` (max 500KB, 200x200px recommended)

**Required JSON Fields:**
- `symbol` - Uppercase alphanumeric (1-20 characters)
- `name` - Exactly what the contract's `name()` returns (1-100 printable ASCII characters, without leading, trailing or double spaces)
- `address` - EIP-55 checksummed Ethereum address (NOT zero address)
- `decimals` - Integer (0-77, values > 18 show warning)
- `chainId` - 207 (mainnet) or 206 (testnet)
- `codeHash` - keccak256 of the deployed bytecode (`npm run capture:codehashes`)

**Conditional JSON Fields:**
- `implCodeHash` - EIP-1967 implementation pin: required for a proxy token, rejected otherwise

**Optional JSON Fields:**
- `project` - Reference to contracts/{project-slug} if token has contracts
- `logoURI` - Optional external HTTPS URL to logo (physical file is REQUIRED)
- `website` - Official website (HTTPS only)
- `support` - Support email (blocks disposable email domains)
- `github`, `twitter`, `telegram`, `discord` - Social links (HTTPS only)
- `coingecko`, `coinmarketcap` - Listing URLs
- `redFlags` - Structured security warnings with evidence

#### Logo hosting

A physical logo file in the token's directory is always required. `logoURI` is
optional and may point anywhere, but **point it at this repository's copy**:

```
https://raw.githubusercontent.com/VinuChain/vinuchain-lists/main/tokens/{ADDRESS}/{ADDRESS}.png
```

A third-party host is a dependency the registry cannot repair. When one goes
away, every wallet and explorer reading this list renders a broken image, and
fixing it needs a PR per consumer rather than a one-line change here. Self-hosted
logos also get rewritten to the release tag inside release artifacts, so pinned
consumers keep rendering the logo that shipped with the version they vetted.

To change a logo, replace the PNG in the token's directory (and update `logoURI`
if it points elsewhere). Consumers that read `main` pick it up automatically.

### Contract Requirements

**Required Files:**
- `info.json` - Project metadata and contract list
- `{ContractName}.sol` - Solidity source for each contract
- `{ContractName}_abi.json` - ABI for each contract

Each file is named after the row's `artifact` when it has one, otherwise after its `name`
(several rows, such as the generations of one contract, can share an artifact's files).

**Contract Name Rules:**
- `name` and `artifact` must be PascalCase (e.g., `Factory`, `TokenRouter`), alphanumeric only
- The `.sol` file must declare a contract, abstract contract, interface or library named after
  the artifact (or `name`); the declared contract may differ from the row's `name` when `artifact` names its files
- A name may repeat within a project only on another chain or generation: superseded deployments
  keep the current deployment's name with `generation: "legacy-YYYY-MM"`. A repeat on the same
  chain and generation is reported as a warning

---

## Security

### Report Security Issues

**For Repository Security:**
- Email: hello@vinuchain.org
- Include: Detailed description, reproduction steps, impact assessment

**For Token Contract Security:**
- Check individual token `support` email in their JSON file
- Use project `security` email if specified

**For Smart Contract Security:**
- Check project `security` email in `contracts/{project}/info.json`
- Contact project team directly

**Please do NOT open public issues for security vulnerabilities.**

---

## Submission Guidelines

### Before Submitting

1. **Validate your submission locally:**
   ```bash
   npm install
   npm run validate
   ```

2. **Ensure all checks pass:**
   - ✅ Logo file exists (`{address}.png/jpg/webp`, max 500KB)
   - ✅ EIP-55 checksum is correct
   - ✅ All URLs use HTTPS
   - ✅ Email domains are legitimate (no temp mail)
   - ✅ Contract names are PascalCase
   - ✅ Solidity source includes pragma
   - ✅ ABIs are valid JSON arrays

3. **Run tests to verify:**
   ```bash
   npm test
   ```

### Submission Methods

**GitHub Issue (Recommended for beginners):**
- Guided form with the required fields marked
- A maintainer opens the pull request, where the automatic checks run
- [Submit Token](../../issues/new?template=token-submission.yml) or [Submit Contract](../../issues/new?template=contract-submission.yml)

**Pull Request (For developers):**
- Direct repository modification
- Requires local validation
- Faster review for correct submissions
- [Create PR](../../compare)

### Review Process

1. **Automated Validation** - GitHub Actions runs validation script
2. **Security Checks** - the security test suite verifies submission safety
3. **Manual Review** - Maintainers verify legitimacy
4. **Approval** - Merged if all checks pass

**Typical Review Time:** 1-3 days for valid submissions

---

## Development

### Local Development

```bash
# Fork and clone
git clone https://github.com/YOUR_USERNAME/vinuchain-lists.git
cd vinuchain-lists

# Install dependencies
npm install

# Make your changes
# Add token or contract files following the structure

# Validate
npm run validate

# Run tests
npm test

# Check for security issues: every dependency, dev ones included (the oracle
# update workflows run dev dependencies with a signing key). Fails on any advisory not
# accepted in scripts/accepted-advisories.json, and on an accepted one whose affected
# range changed or that the audit no longer reports;
# `npm audit` lists them all. CI runs it on every pull request and push to main; see
# "Security audit failures" below.
npm run audit:check
```

**Security audit failures.** The "Audit dependencies" step fails `validate.yml`'s validate
job when there is a new advisory against any dependency, dev ones included, on every pull
request and push to `main` until it is handled, even a data-only change. It is not a required
check (`release.yml` does not run it), so maintainers must not merge while it is red. It runs last, so the data checks
still report. `audit.yml` runs the same audit on `main` every day. While it fails, it keeps one
issue open, "The dependency audit fails on main", and closes it after the next audit of `main` that
passes, whether scheduled or started by hand. If the audit fails on your pull request:

- **Exit 2** (`npm audit` gave no usable report, such as a registry outage): re-run the job.
  `audit.yml` tries up to 3 times before it opens the issue.
- **Exit 1** (an advisory not accepted, or an accepted one whose affected range
  changed or that is no longer reported): don't fix it
  in an unrelated pull request. A maintainer fixes the dependency, or reviews the advisory and
  records it in `scripts/accepted-advisories.json`, in a separate pull request; rebase onto it
  once it merges.

### Test-Driven Development

```bash
# Watch mode - tests rerun on file changes
npm run test:watch

# Run specific test suites
npm run test:unit       # Unit tests
npm run test:security   # Security tests
npm run test:integration # Integration tests

# Verbose output
npm run test:verbose
```

### Module Documentation

All modules are fully documented with JSDoc:

```javascript
/**
 * Validate EIP-55 checksum for VinuChain address
 * @param {string} address - Address to validate
 * @param {string} context - Context for error messages
 * @returns {{valid: boolean, checksummed?: string, error?: string}} Validation result
 */
function validateEIP55Checksum(address, context = 'address') {
  // Implementation with comprehensive error handling
}
```

---

## Advanced Usage

### JSON Output for Automation

```bash
# Get JSON output for programmatic parsing
LOG_FORMAT=json npm run validate > validation-results.json

# Parse results
cat validation-results.json | jq '.level == "error"'
```

### Custom Validation

```javascript
const { validateTokens, validateContracts } = require('./scripts/validate');

// Validate tokens programmatically
const tokenCount = validateTokens('./tokens');
console.log(`Validated ${tokenCount} tokens`);

// Validate contracts programmatically
const { projectCount, contractCount } = validateContracts('./contracts');
console.log(`Validated ${projectCount} projects with ${contractCount} contracts`);
```

### Integration with CI/CD

```yaml
# GitHub Actions example
- name: Validate VinuChain Lists
  run: |
    npm ci
    npm run test:all  # Validation + all tests

- name: Security Audit
  run: npm run audit:check  # any advisory not in scripts/accepted-advisories.json fails
```

---

## Architecture

### Modular Design

VinuChain Lists uses a **modular architecture** for maintainability and testability:

**Utility Modules** (`scripts/utils/`):
- `constants.js` - Configuration management
- `safe-json.js` - Secure JSON parsing with prototype pollution protection
- `address-validator.js` - EIP-55 validation and path safety
- `url-validator.js` - URL validation with SSRF protection
- `file-utils.js` - Safe file operations with path traversal protection
- `logger.js` - Structured logging (JSON + human-readable)

**Validator Modules** (`scripts/validators/`):
- `email-validator.js` - Email domain validation
- `abi-validator.js` - Comprehensive ABI structure validation
- `solidity-validator.js` - Solidity security pattern detection
- `logo-validator.js` - Logo file existence and format validation

**Core:**
- `validate.js` - Orchestrator that coordinates all validation

---

## dApp Marketplace Directory

This repository is the **source of truth** for the [VinuExplorer](https://mainnet.vinuexplorer.org) dApp marketplace.  The marketplace JSON consumed by VinuExplorer-Backend is generated from `contracts/{slug}/info.json` entries that carry an optional `marketplace` block.

### How it works

1. Each project's `info.json` may include a top-level `"marketplace"` object.
2. Running `npm run build:marketplace` reads every `contracts/{slug}/info.json`, selects entries with a `marketplace` block, and writes two output files:
   - `dist/mainnet-marketplace.json` — entries where `marketplace.networks` includes `207`
   - `dist/testnet-marketplace.json` — entries where `marketplace.networks` includes `206`
3. VinuExplorer-Backend copies these files into its assets at deploy time.

### `marketplace` schema

| Field | Type | Required | Description |
|-------|------|----------|-------------|
| `id` | string | yes | Lowercase slug, unique per network (e.g. `"vinuswap"`) |
| `title` | string | yes | Display name shown in the marketplace |
| `url` | string (https) | yes | Primary dApp URL |
| `logo` | string (https) | yes | Logo image URL (SVG or PNG) |
| `shortDescription` | string | yes | One-line summary (max 160 chars) |
| `description` | string | yes | Full description shown on the detail page |
| `categories` | array | yes | One or more of the values below |
| `author` | string | yes | Team or organisation name |
| `external` | boolean | yes | `true` when the dApp is hosted outside the explorer |
| `networks` | integer[] | yes | Chain IDs to appear on: `207` = mainnet, `206` = testnet |
| `site` | string (https) | no | Optional secondary site URL (some Blockscout builds) |
| `twitter` | string | no | Twitter/X profile URL |
| `telegram` | string | no | Telegram group or channel URL |
| `discord` | string | no | Discord server invite URL |
| `github` | string | no | GitHub organisation or repository URL |

### Category whitelist

`DEX` · `Lending` · `NFT` · `Bridge` · `Governance` · `Staking` · `Tools` · `Other`

### Submit a dApp

To list your dApp in the VinuExplorer marketplace, open an issue using the submission form:

**[Submit your dApp](https://github.com/VinuChain/Vinuchain-Lists/issues/new?template=dapp-submission.yml)**

Approved submissions are added to this repository and automatically appear in the next VinuExplorer deploy.

### Build commands

```bash
# Generate dist/mainnet-marketplace.json and dist/testnet-marketplace.json
npm run build:marketplace

# Validate all marketplace blocks in contracts/{slug}/info.json
npm run validate:marketplace
```

---

## Community

### Get Involved

- **Report Issues:** [GitHub Issues](../../issues)
- **Submit Tokens:** [Token Submission Form](../../issues/new?template=token-submission.yml)
- **Submit Contracts:** [Contract Submission Form](../../issues/new?template=contract-submission.yml)
- **Submit dApp:** [dApp Submission Form](../../issues/new?template=dapp-submission.yml)

### Code of Conduct

We are committed to providing a welcoming and inclusive environment. Please read our [Code of Conduct](CODE_OF_CONDUCT.md).

---

## Resources

### Documentation

- **[tokens/EXAMPLE.md](tokens/EXAMPLE.md)** - Detailed token submission guide
- **[CHANGELOG.md](CHANGELOG.md)** - Version history

### Links

- **VinuChain Website:** [vinuchain.org](https://www.vinuchain.org)
- **Block Explorer:** [VinuExplorer](https://mainnet.vinuexplorer.org)
- **RPC Endpoint:** https://rpc.vinuchain.org/
- **GitHub:** [VinuChain/vinuchain-lists](https://github.com/VinuChain/vinuchain-lists)

---

## Requirements

- **Node.js:** >= 22.13.0 — the floor hardhat 3 enforces at startup
- **npm:** >= 9.0.0

## Dependencies

**Production Dependencies:** None (data repository)

**Development Dependencies:** see `devDependencies` in `package.json`, which is
the only copy worth trusting — schema validation (`ajv`, `ajv-formats`),
checksum/RPC work (`ethers`), the test runner (`mocha`, `chai`), and the
hardhat 3 stack behind the behavioural oracle tests (`hardhat` plus its
ethers, chai-matchers, mocha and network-helpers plugins). Pinned versions are
deliberately not repeated here: the previous list duplicated package.json,
fell silently behind it, and ended up naming a `chai` major the repo no longer
used.

**Dependency Status:** as of 2026-12-25, `npm audit` reports 7 high-severity findings from one advisory,
accepted for dev-only tooling ([#123](https://github.com/VinuChain/Vinuchain-Lists/issues/123),
`scripts/accepted-advisories.json`): zod below 4.6.6 (GHSA-mrhx-c7xc-m3w5), reached only
through the hardhat 3 stack that runs the behavioural oracle tests. `npm run audit:check`
fails on any other advisory, dev dependencies included, and when this one's affected range
changes, since a fix may then be out. In CI the risk is a crafted input
exhausting memory while zod validates it; here zod only validates hardhat's own config,
which is the committed `tests/hardhat/hardhat.config.js` and the network override in
`tests/hardhat/bootstrap-vns.hh.test.js`, and the oracle scripts load
`ethers`, not hardhat or zod. None of it reaches the published `@vinu/registry` package,
which ships the registry data (`registry/`, `tokens/`, `contracts/`, `schemas/`), the
generated ES modules and type declarations in `lib/`, `docs/consumers.md`,
`THIRD_PARTY_NOTICES.md` and the licence texts (`LICENSE`, `LICENSES/`), with no runtime
dependencies and no `scripts/` (`npm audit --omit=dev` reports none).

There is no fix to take yet (as of 2026-12-25): hardhat 3.25.0, its latest release, needs zod 3, and the
newest zod 3 (3.25.76) is in the affected range. Forcing zod 4 with an npm `overrides`
entry keeps the tests passing but breaks hardhat's config validation: a bad
`hardhat.config` crashes with a `TypeError` instead of naming the bad fields.
`tests/unit/dev-advisories.test.js` fails when `package-lock.json` no longer has the
toolchain the advisory was accepted for (hardhat 3.25.0, zod 3.25.76, every copy
dev-only), as a Dependabot bump would, or when a package outside the record's
`reachedOnlyThrough` list depends on zod, so the advisory is checked again each time. The
hardhat 2 line (`hardhat@2.30.0`) has no zod, but a clean install of it with its matching
plugins reports 23 other vulnerable packages (18 low, 3 moderate, 2 high), and dropping hardhat
would lose the 35 hardhat tests: 34 of the oracle's behaviour and one full
`bootstrap-vns.js` run.

---

## License

MIT License - see [LICENSE](LICENSE) for full text. It is not offered for the files that
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) lists as coming from other projects, whatever
their SPDX line says, nor for any source file whose SPDX header names another licence. That page
gives each file's origin and licence, with the texts in [LICENSES/](LICENSES/).

Copyright © 2025 VinuChain Community

---

## Acknowledgments

**Created by:** [@ElemontCapital](https://github.com/ElemontCapital)

**Standards Compliance:**
- [EIP-55](https://eips.ethereum.org/EIPS/eip-55) - Ethereum address checksums
- [Uniswap Token Lists](https://tokenlists.org/) - Token metadata standard
- [JSON Schema Draft-07](https://json-schema.org/) - Validation schemas

---

**Maintained with ❤️ by the VinuChain Community**

For questions or support, please [open an issue](../../issues/new/choose).
