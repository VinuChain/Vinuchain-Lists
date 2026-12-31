# VinuChain Lists

VinuChain Lists supplies token metadata, contract addresses, Solidity sources and ABIs
for mainnet and testnet. VinuExplorer uses the `marketplace` entries in project files
to build its dApp directory.

## Quick Navigation

- [Quick Start](#quick-start) · [Installation](#installation) · [Validation Commands](#validation-commands)
- [Submit a token](#token-submission-guide) · [Submit a contract](#contract-project-submission) · [Submit a dApp](#dapp-marketplace-directory)
- [Submission Guidelines](#submission-guidelines) · [Validation Rules](#validation-rules) · [Security](#security)
- [Using the Registry](#using-the-registry) · [Advanced Usage](#advanced-usage) · [Development](#development)
- [Repository Structure](#repository-structure) · [Architecture](#architecture) · [License](#license)

## Network Information

Identify a deployment by its `chainId` and `address`. An address can occur on both chains.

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

Install the [required tools](#requirements), then clone the repository and run its checks.

```bash
git clone https://github.com/VinuChain/Vinuchain-Lists.git
cd Vinuchain-Lists
npm ci
npm run validate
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
npm run test:unit          # Run unit and Hardhat tests
npm run test:security      # Run security tests only
npm run test:integration   # Run integration tests only
npm run test:all           # Run validation + all tests
```

---

## Repository Structure

| Directory | Contents |
|---|---|
| [`tokens/`](tokens/) | One folder per checksummed address, with the token JSON and logo |
| [`contracts/`](contracts/) | Project metadata, deployments, source files and ABIs |
| [`registry/`](registry/) | Chains, apps, token blacklist, external tokens and VinuSwap data |
| [`labels/`](labels/) | Names for addresses outside the token and contract registries |
| [`assets/`](assets/) | Native VC and application logos |
| [`schemas/`](schemas/) | JSON Schemas for registry entries |
| [`scripts/`](scripts/) | Validators, package builders and release tools |
| [`tests/`](tests/) | Unit, integration, security, package and Hardhat tests |

## Contract Project Submission

### Project Structure

Name the source and ABI files after the row’s `artifact` when present. Otherwise use `name`.

```
contracts/{project-slug}/
├── info.json                    # Project metadata
├── {Artifact}.sol               # Solidity source
└── {Artifact}_abi.json          # ABI JSON
```

### Adding Contracts to Existing Projects

1. Append the new contract to the `contracts` array in `info.json`. The example includes
   a placeholder for the required `codeHash`. Replace it in step 4.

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

2. Add the source at `contracts/{project-slug}/NewContract.sol`.
3. Add the ABI at `contracts/{project-slug}/NewContract_abi.json`.
4. Remove any placeholder `codeHash` and `implCodeHash` values, then run
   `npm run capture:codehashes`. It keeps existing pins and fills in the implementation
   hash only for an EIP-1967 proxy.
5. Read the [contract name and deployment rules](#contract-requirements), run
   `npm run validate` and submit all three files together.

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
- Declare the contract, interface or library under its artifact name
- Review warnings about patterns such as `selfdestruct`, `delegatecall` and `tx.origin`

---

## Token Submission Guide

### Required Files

Each token submission requires **two files** in `tokens/{address}/`:

1. `{address}.json` with the token metadata.
2. A logo named after the address, using one of the extensions below.

### Logo Requirements

| Attribute | Requirement |
|-----------|-------------|
| **Filename** | Use the address with a `.png`, `.jpg`, `.jpeg` or `.webp` extension |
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
| `symbol` | Uppercase letters and digits, 1–20 characters |
| `name` | Exactly what the contract's `name()` returns: 1-100 printable ASCII characters, without leading, trailing or double spaces |
| `address` | Nonzero, EIP-55 checksummed |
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

Use the same EIP-55 address in the directory name, filenames and JSON.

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
changed. Avoid retrying runs from before #116 after `main` advances. They use the old workflow, publish the
original commit and run outside the current queue.

To verify a registry merge, check all active release runs. If a status query fails, repeat the
check before proceeding.

```bash
(
  for s in requested waiting action_required pending queued in_progress; do
    gh run list --workflow release.yml --status "$s" --limit 1000 --json databaseId,status,createdAt,headSha || exit 1
  done
) || { echo "A status query failed: the active runs are unknown. Repeat the check." >&2; false; }
```

Wait for all six queries to succeed and return no runs. A newer push can supersede an earlier run,
so check that the newest push run passed.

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
release). Then repeat the active-run check and all three tests, and run it again until they pass.

Pushing a `v*` tag publishes that version. A manual run can specify a version in the Actions tab.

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

Run the following CommonJS examples from the root of a local clone. Use a pinned release in production.

### Load Token Data

```javascript
const token = require('./tokens/0x00c1E515EA9579856304198EFb15f525A0bb50f6/0x00c1E515EA9579856304198EFb15f525A0bb50f6.json');

console.log(token.symbol);    // "VINU"
console.log(token.name);      // "Vita Inu"
console.log(token.decimals);  // 18
console.log(token.website);   // "https://www.vitainu.org"
```

### Load Contract Data

```javascript
const vinuswap = require('./contracts/vinuswap/info.json');

console.log(vinuswap.name);       // "VinuSwap"
console.log(vinuswap.website);    // "https://vinuchain.vinuswap.org"
// Missing `generation` means the deployment is current.
const current = vinuswap.contracts.filter(c => (c.generation || 'current') === 'current');

const factoryABI = require('./contracts/vinuswap/VinuSwapFactory_abi.json');

const { ethers } = require('ethers');
const factory = new ethers.Contract(
  current.find(c => c.name === 'VinuSwapFactory').address,
  factoryABI
);
console.log(factory.target);
// For on-chain reads, call factory.connect(provider) with your ethers provider.
// Apps: prefer `vinuswapAddresses.factory` from @vinu/registry/vinuswap and
// `vinuSwapFactoryAbi` from @vinu/registry/abis/vinuswap.
```

### Iterate All Tokens

```javascript
const fs = require('fs');
const path = require('path');

const tokensDir = path.resolve('tokens');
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

See the [token submission guide](#token-submission-guide) for file names, logo limits, required
fields and optional links. An EIP-1967 proxy must include `implCodeHash`. Other tokens must omit it.

#### Logo hosting

Keep a logo in the token’s directory even when `logoURI` is set. For a PNG in this
repository, use a URL of the following form.

```text
https://raw.githubusercontent.com/VinuChain/vinuchain-lists/main/tokens/{ADDRESS}/{ADDRESS}.png
```

The release token list pins raw GitHub URLs for this repository to its tag. External URLs depend on
the image host. The npm package keeps the original `logoURI`. To pin an image with the
package, copy its `logoPath` file at build time as described in the
[consumer guide](docs/consumers.md).

### Contract Requirements

See the [project structure](#project-structure) for source and ABI filenames.
Multiple deployments can share the same files.

An address can appear only once per chain, except that a `token` contract can use the address of
its registered token.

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

Run `npm run test:all` from the repository root before opening a pull request.

1. For tokens, check the [logo requirements](#logo-requirements).
2. Check the fields that apply to your submission.
   - ✅ EIP-55 checksum is correct
   - ✅ All URLs use HTTPS
   - ✅ Email domains are legitimate (no temp mail)
   - ✅ Contract names are PascalCase
   - ✅ Solidity source includes pragma
   - ✅ ABIs are valid JSON arrays

### Submission Methods

Use the [token form](../../issues/new?template=token-submission.yml) or
[contract form](../../issues/new?template=contract-submission.yml) for a guided submission.
A maintainer can turn an issue into a pull request. If you have prepared the files,
[open a pull request](../../compare) from your fork.

### Review Process

GitHub Actions checks pull requests. Maintainers review the submission and the check results before merging.

---

## Development

### Local Development

Follow [Quick Start](#quick-start) in your fork. Run `npm run audit:check` before submitting.
The audit includes the development dependencies used by the oracle update workflows.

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

See [Validation Commands](#validation-commands) for individual suites. Run `npm run test:watch`
to rerun the Mocha tests on each edit.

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

To get one JSON object per line and skip npm’s script banner, run the validator
directly from the repository root.

```bash
LOG_FORMAT=json node scripts/validate.js > validation-results.jsonl
```

Each record has a `timestamp`, `level` and `message`. Filter for `level` equal to `"error"` to
extract errors. Use the exit status to determine whether validation passed.

### Custom Validation

Run this example once in a fresh Node process. The validator remembers the addresses it has
seen and the logger accumulates errors. Check the error count as well as the totals.
For cross-references and registry files, run `npm run validate`.

```javascript
const { validateTokens, validateContracts } = require('./scripts/validate');
const { getCounters } = require('./scripts/utils/logger');

const tokenCount = validateTokens('./tokens');
const { projectCount, contractCount } = validateContracts('./contracts');
console.log({ tokenCount, projectCount, contractCount });
if (getCounters().errors) process.exitCode = 1;
```

### Integration with CI/CD

```yaml
- name: Validate VinuChain Lists
  run: |
    npm ci
    npm run test:all  # Validation + all tests

- name: Security Audit
  run: npm run audit:check  # any advisory not in scripts/accepted-advisories.json fails
```

---

## Architecture

[`scripts/validate.js`](scripts/validate.js) checks tokens, contracts, cross-references and registry files.
[`scripts/validate-onchain.js`](scripts/validate-onchain.js) compares entries with live chain data.
[`scripts/validate-package.js`](scripts/validate-package.js) checks the registry package.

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

For development, use Node.js 24 with npm to match the [validation workflow](.github/workflows/validate.yml).
The [manifest](package.json) lists Node.js 22.13.0 and npm 9.0.0 as the minimum development versions.
The published package declares Node.js 20 or later for consumers.

## Dependencies

**Production Dependencies:** None (data repository)

**Development Dependencies:** see `devDependencies` in `package.json`, which is
versioned with the root [lockfile](package-lock.json).

Run `npm run audit:check` for the current result. The [advisory record](scripts/accepted-advisories.json)
lists each accepted range, the reason it was accepted, the tools that use the package and the
conditions for removing the exception.
[The dependency tests](tests/unit/dev-advisories.test.js) check those assumptions against the lockfile.

---

## License

MIT License - see [LICENSE](LICENSE) for full text. It is not offered for the files that
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) lists as coming from other projects, whatever
their SPDX line says, nor for any source file whose SPDX header names another licence. That page
gives each file's origin and licence, with the texts in [LICENSES/](LICENSES/).

## Acknowledgments

Created by [@ElemontCapital](https://github.com/ElemontCapital).

For questions or support, please [open an issue](../../issues/new/choose).
