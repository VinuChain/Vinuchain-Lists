# VinuChain Name Service provenance

This directory records the VinuChain testnet VNS deployment and the patched ENS
source tree used to build it.

VNS is based on `@ensdomains/ens-contracts` `1.7.0` and keeps the native
registry, `.vinu` base registrar, commit/reveal registrar controller, public
resolver, reverse registrar, default reverse registrar, name wrapper, bulk
renewal, gateway provider, and universal resolver contracts.

The full patched source snapshot is under `source/contracts/` in the repository. The release
archive leaves out `source/contracts/utils/UniversalSigValidator.sol` (UNLICENSED, as upstream),
its artifacts and the build-info file that embeds it, so `artifacts-manifest.json` names two
artifacts that only the repository has. The npm package leaves out `source/` and
`abis/`; see `THIRD_PARTY_NOTICES.md`. Compiled
Hardhat artifacts for every contract in that snapshot are under
`source/artifacts/contracts/`, with ABI-only copies mirrored under
`abis/contracts/`. `artifacts-manifest.json` records the artifact path, ABI
path, and SHA-256 hashes for each compiled output. `build-provenance.json`
also pins the bytecode and deployed-bytecode hashes for the compiled artifact
set used by the deploy scripts and their build-info files, and lists the direct
dependencies that built them. The build's `package.json` and `package-lock.json`
are kept only in Git history, because their old toolchain has known
vulnerabilities. `git show 687e26a:contracts/vns/source/package-lock.json`
prints the original lockfile. A unit test checks `build-provenance.json` and
`artifacts-manifest.json` against the committed artifacts. The contracts
deployed on 17 May 2026 came from earlier builds of them (commit 1a36daa);
`codeHash` in `info.json` pins the code on chain. `deployment-testnet.json`
remains the source of truth for active live addresses and parameters, and is
updated only after an authorized on-chain deployment. All 17 deployable contracts (16
ENS-derived plus the VinuChain-specific `VinuUsdOracle`) are pinned together
under `deployedArtifactHashes` in `build-provenance.json`. The
`localExtensions` block retains the `VinuUsdOracle` purpose string so the
VinuChain-specific contract is still discoverable as a local extension and
not mistaken for an upstream ENS contract.

The flat `*.sol` and `*_abi.json` files in this directory are compatibility
copies used by the existing `vinuchain-lists` validator and contract registry
schema for the deployed VNS contracts.

Where a deployed contract runs older code than the snapshot, its `info.json` row
names an `artifact` holding the source and ABI it was deployed with, renamed
only so the file declares that name: `ETHRegistrarControllerPrePause` (the
controllers before the pause change), `VinuUsdOraclePreCeiling` (the Previous and
Retired testnet VC/USD oracles, deployed before the setter ceilings) and
`ExponentialPremiumPriceOraclePreOwnable` (the Legacy and Retired premium
oracles, whose rent prices are immutable; the file inlines its parent
`StablePriceOracle` too). The header of each file names the addresses it
describes. For the two oracle files it also says how they were checked: the
original source, compiled from the build-info committed at the time,
reproduces the deployed code, and the renamed file compiles to the same code
apart from the trailing metadata hash, which covers the source text. The
controller file was checked by selectors only: all 21 functions in its ABI are
in the three controllers' code (`npm run validate:package:live`).
`npm run validate:package:live` compares every row's ABI with its deployed code
on both chains. The active testnet oracle runs `VinuUsdOracle.sol`, with the
setter ceilings; `deployment-testnet.json` records its deployment.

The previous `ExponentialPremiumPriceOracle` (`0xf165…`) matches a build of
`ExponentialPremiumPriceOracle.sol` from the committed build-info apart from
the immutables its constructor sets and the trailing metadata hash, so no
committed build reproduces it byte for byte. The code and ABI are right, but
the exact deployment inputs (source text, paths or settings, which the
metadata hash covers) are unconfirmed (VinuChain/Vinuchain-Lists#130).

The testnet `PublicResolver` sets its trusted controller in its constructor, so
it still trusts only the legacy controller it was deployed with, not the active
`ETHRegistrarController` (VinuChain/Vinuchain-Lists#132). A `setAddr` call made
through the active controller reverts in `eth_call`, so a registration that
passes resolver data through it is expected to revert. Until that is fixed,
register with empty resolver data and have the owner set records in a second
transaction. Deploying a new controller, as `scripts/deploy-vns-oracle-stack.js`
does, does not change this; the script warns about it.

Both testnet `GatewayProvider` contracts hold one gateway,
`https://offchain-resolver.vinuchain.org/`, and that host has no DNS record, so
offchain (CCIP-read) lookups through them cannot reach a gateway. Read on chain
206 at block 1,766,079 (2026-12-24), `gateways()` returned
`["https://offchain-resolver.vinuchain.org/"]` on both the active provider
`0xbd3D532604cDC469aF0C69e7D8fbC11420eB7BaC` (the `batchGatewayProvider()` of the
active `UniversalResolver` `0x79165046bac745Aad2649b2278EEb1389AA577AA`) and the
bootstrap run's `0x60492a1DF04AD0fA091A1fCA01e09458eAEb54FB` (that of its
`UniversalResolver` `0x5ad5610Ca4f731cb7B246E4e3340b3CE2197C8cc`); their owner,
`0x9214C638e240eda8D47AAc4A01C57b08C10fcdCd`, can replace the list with
`setGateways`. No VinuChain gateway is known to run.

The `UniversalResolver` sends offchain lookups through its `batchGatewayProvider`
as ENSIP-21 batch requests (`IBatchGateway.query`), so the list must name an
ENSIP-21 batch gateway, not an ordinary CCIP-read gateway. ENS's own deployments
list `["https://ccip-v3.ens.xyz", "x-batch-gateway:true"]`, where
`x-batch-gateway:true` tells the client to batch locally (only some clients, such
as viem, support it). `scripts/bootstrap-vns.js` therefore has no default: it
refuses to start without `--gateway-url`, before any RPC call, key read or
transaction. Each value is an https batch gateway URL or `x-batch-gateway:true`;
repeat the flag for more than one entry, in order (`--gateway-url
https://ccip-v3.ens.xyz --gateway-url x-batch-gateway:true` would reproduce ENS's
list). Values are deployed as written, so they are checked as written: printable
ASCII with no spaces, backslashes, double quotes, commas, `#` or credentials, the
scheme written once, no empty host label, no host name too long for DNS, only
letters, digits, `-` and `_` in a host name's labels (so a `{sender}` template
goes in the path or query, not the host), no port 0, the host written the way a
client reads it (only case and an explicit `:443` may differ), and no entry
repeated (two values a client reads as the same URL count as one). Local, private
and single-label hosts, such as `https://localhost/`, are not refused: check that
clients can reach the host. `--metadata-uri` must be an https URL that passes the
same checks (`{id}` is kept as written), and `--initial-answer` a whole number
within the oracle's bounds. Unknown flags, stray arguments and a single-value
flag given twice are refused too. A resumed run whose state file already has the
`GatewayProvider` (step 27), as the committed testnet one does, stops unless that
provider has code and already holds exactly the given list, in order, because the
run would not redeploy it. A resumed run also refuses `--initial-answer` or
`--metadata-uri` when the step it feeds (14 or 16) is already done, since the
flag would be ignored. Drop each flag only once its step is done: if the run
failed before that step, pass it again, or the default is deployed
(`StaticMetadataService` has no setter) (VinuChain/Vinuchain-Lists#141).

`VinuUsdOracle.sol` is the source of the VinuChain-specific VC/USD conversion
oracle. The two earlier testnet oracles run its version from before the setter
ceilings, `VinuUsdOraclePreCeiling.sol`; what follows holds for both versions. It
exposes the `latestAnswer()` interface expected by `StablePriceOracle`, stores VC/USD with 8 decimals, enforces
configured answer bounds and max-change limits, and reverts when the answer is
stale. The registrar controller does not update this feed; it reads the active
price oracle at quote, registration, and renewal time. That quote is the
enforced VC amount: `ETHRegistrarController.register(...)` rejects underpayment
against the current `rentPrice(...)`, so VNS costs automatically move with the
latest accepted VC/USD answer.

`StablePriceOracle.sol` keeps the USD-denominated rent curve separately from the
live VC conversion. The price-oracle owner can call `setRentPrices(...)` to
change the USD policy for 1-, 2-, 3-, 4-, and 5+ character names. After that
policy change, `ETHRegistrarController.rentPrice(...)` automatically converts
the new USD curve into the enforced VC amount using the current
`VinuUsdOracle` price.

The companion operator script `scripts/update-vns-oracle.js` prices VC from
CoinGecko and compares that with the three VinuSwap V3 pools. A CoinGecko price
older than 15 minutes counts as no price. The pools are advisory while any of
them reports only a spot price; on 2026-12-25 all three did
(`observationCardinality` 1 on chain 207). While that is so, a large difference
is only logged and CoinGecko's price is used, and if CoinGecko gives no price,
the pools' price is used, in a send by hand too, with no extra setting.

A send by hand stops in these cases, unless it allows a single source
(`allow_single_source` in the testnet workflow,
`VNS_ORACLE_ALLOW_SINGLE_SOURCE=1` in a local run):

* any of the three pools can't be read or has too little liquidity, or their
  prices differ from each other by more than the cap
* all three pools report a real average, and CoinGecko gives no price or differs
  from them by more than the cap

The cap is 5%, unless `VNS_ORACLE_MAX_DEVIATION_BPS` changes it (a repository
variable for the testnet workflow; the mainnet workflow reads
`VNS_MAINNET_ORACLE_MAX_DEVIATION_BPS`). Scheduled testnet runs, and all runs of
the mainnet workflow, always allow a single source. A dry run stops in these
cases only with `VNS_ORACLE_REQUIRE_POOL_GUARD=1`, so without it a send can stop
after its dry run has passed. Without any price, every run stops.

A move of more than 20% also stops a send by hand, unless it sets
`step_recovery` in the testnet workflow or `VNS_ORACLE_STEP_RECOVERY=1` in a
local run. It then moves in steps of at most 20%, and stops if it would need more
than five (`VNS_ORACLE_MAX_RECOVERY_STEPS` changes that in a local run). On
testnet, all this works only with CoinGecko's price.

Before any send, the script checks the target oracle's chain ID and identity,
that the signer owns it, that the new price is within its bounds, and that its
max age is the expected one. If the pricing RPC is on the wrong chain, the pools
count as unreadable.

For read-only health checks, run `npm run vns:oracle:check`
(`scripts/check-vns-oracle.js`) from the root of a Vinuchain-Lists checkout
after `npm ci`. The script is not part of the published `@vinu/registry`
package. `VinuUsdOracle` does **not** implement
Chainlink AggregatorV3's `latestRoundData()` (`0xfeaf968c`) or
`latestTimestamp()` (`0x8205bf6a`); freshness checks must use the contract's
own getters:

* `latestAnswer()` (`0x50d25bcd`) — reverts with `StaleAnswer(updatedAt, maxAge)` if stale
* `latestStoredAnswer()` (`0x98920d46`)
* `updatedAt()` (`0x7519ab50`) — Unix timestamp of the last accepted update
* `maxAge()` (`0x687043c5`) — staleness window in seconds
* `decimals()` (`0x313ce567`)
* `source()` (`0x67e828bf`)

The check defaults to the testnet oracle on chain 206. For mainnet, set
`VNS_ORACLE_CHAIN_ID=207` and `VNS_USD_ORACLE_ADDRESS` (there is no default
mainnet address); the RPC defaults to `https://rpc.vinuchain.org` unless
`VNS_ORACLE_RPC_URLS` is set. The check fails if the address has no contract
code, and when `latestAnswer()` reverts it still reports `updatedAt()` /
`maxAge()` and the decoded revert (for example `StaleAnswer(updatedAt, maxAge)`).

The active testnet registrar controller now points at `VinuUsdOracle` through a
fresh `ExponentialPremiumPriceOracle`; the legacy `DummyOracle` stack is kept
only as provenance. Public registration should remain disabled on
vinuchain.org until the full stack is reviewed and approved for public launch.

`.github/workflows/vns-oracle-update.yml` runs the VC/USD updater automatically
every hour at 17 minutes past the hour. The scheduled run resolves the price as
described above, with a single source allowed, and then submits
`VinuUsdOracle.setLatestAnswer(...)` using the `VNS_ORACLE_PRIVATE_KEY`
secret of the `vns-oracle-prod` environment. Manual workflow dispatch defaults
to dry-run mode, with an explicit send mode and `allow_single_source`, for the
cases listed above.

If the market is more than 20% away from the stored price, a scheduled testnet
run takes one step of at most 20% towards CoinGecko's price, and the next run
continues. Scheduled updates can at most double or halve the price in 24 hours,
counted from the oracle's `AnswerUpdated` events. Past that, the run fails and
its summary says what a person has to check. On testnet, a move over 20% that
isn't priced by CoinGecko also fails, by hand too, until CoinGecko is back.
On testnet, an update sent by hand is stored with `+manual` in `source`, and the
limit starts again from it. In the mainnet workflow, any move over 20% stops the
update.

#### When an update fails

**Who is told.** The first failed testnet run opens a GitHub issue in this
repository and assigns it to the account in the repository variable
`VNS_ORACLE_ALERT_ASSIGNEE`, which GitHub then notifies. If the variable is
empty or the account can't be assigned, the issue still opens. Each failure
retries assignment on a verified open issue with no assignee, even if posting
a comment failed. If the summary says **Assignment unconfirmed**, check the
issue. GitHub may have assigned the person before the reply was lost. The
assignee's name is public. Choose an account with write access or a member of
the organization. An ordinary manual dry run opens no issue.

**When the issue changes.** A failure adds a comment for a new reason, the first
failure after a recovery comment, or a reminder after 12 quiet hours. If several
alerts are open, the workflow checks each one. It leaves issues you closed alone
and opens a new one on failure if none is open.

After a successful update, the alert job repeats the watch's price check. A
watch may have found a problem while the alert job was waiting. If the check
cannot run or fails, the issues stay open until a later update passes the check.
If it passes, the job posts "Updates work again" and closes each issue. If the
close fails or you reopen the issue, the job retries the close on the next
confirmed recovery. It repeats the comment only if a person has commented or
another failure was reported since.

**When an alert is delayed.** The watch and the updater's `Update the alert` job
share the `vns-oracle-alert` concurrency group. Only one runs at a time. The
watch job has a 25-minute timeout and the alert job has a 30-minute timeout.
Time in the queue adds to these limits. While the updater waits to report, it
holds the separate `vns-oracle-update` group. Only one update can wait behind
it. A newer run can cancel a waiting manual send or scheduled update. Check
whether **Submit oracle update** ran before considering another send.

Check the step logs and summary even if the update succeeded. An alert error
does not change the update result. A timeout can prevent the summary from
being written. If two reads cannot account for the highest comment count
seen during this run, the script leaves that issue for the next run. If this
persists, check the issue history and price, record any outstanding problem
and close the affected issue by hand. The next failure opens a replacement
if no other alert is open.

Re-running just the alert job skips it to avoid replaying an old result. A
full re-run also skips the alert if the update job fails before it can report
its attempt number. Inspect the update log and wait for the next scheduled
update. Re-running the update itself can send a transaction, so follow the
checks below before doing that.

**When no update runs at all.** GitHub can skip scheduled runs, and then nothing
fails. `.github/workflows/vns-oracle-watch.yml` is scheduled every hour and
raises the same alert once half of the price's lifetime has passed without an
update. If the issue says so, check that the updater's workflow is enabled, then
run it by hand with `mode: send` (the default sends nothing), after the checks
at the end of this section. If the watch can't read the oracle, it tries 4 times
over 3 minutes, on each configured RPC in turn. Only then does it raise the
alert, and the issue says that the price may or may not be up to date.

**Known limits.** GitHub skips many of the watch's own runs too
([#158](https://github.com/VinuChain/Vinuchain-Lists/issues/158)), so the alert
can come hours late, even after the price has expired. And neither workflow can
tell anyone about:

* a GitHub outage that holds up both;
* the 60-day shutdown: GitHub turns off all scheduled workflows of a public
  repository after 60 days without activity in it. To turn them on again, open
  each workflow in the Actions tab and choose **Enable workflow**, or run
  `gh workflow enable vns-oracle-update.yml` and
  `gh workflow enable vns-oracle-watch.yml`. Then run the updater by hand once
  with `mode: send`, after the checks below.

A check from outside GitHub would catch all of these; see
[#166](https://github.com/VinuChain/Vinuchain-Lists/issues/166).

To test the alert, run `vns-oracle-update.yml` by hand with `test_alert`. It
fails before sending a transaction and can open a real issue and notify its
assignee. Check the failure step in `Update the alert` and confirm the next
successful update passes the price check and closes the issue.

**What to check before sending an update by hand:**

1. Read the error in the failed run's summary or log. If CoinGecko or an RPC is down,
   wait: the next scheduled run tries again.
2. If the run stopped at the 24-hour limit, compare CoinGecko's VC price with at
   least one other source, such as an exchange. A large move should have an
   explanation.
3. If the price is wrong, send nothing. The oracle's price expires at
   `updatedAt() + maxAge()`, and registrations and renewals then stop until a
   good update. That is safer than registering names at a wrong price.
4. If the price is right, run the workflow with `mode: send` and
   `step_recovery: true`. The 24-hour limit then starts again from that update,
   so check the price first. If the run then stops because of the pools, or for a
   very large move, see the [Oracle refresh runbook](https://github.com/VinuChain/VinuChain-Docs/blob/Main/technical-docs/smart-contracts/vinuchain-name-service.md#oracle-refresh-runbook)
   for `allow_single_source` and the limit of five steps per run.

The VNS port patch is recorded in `vns-port.patch`. It changes the ENS `.eth`
constants, DNS wire-name helpers, and price-oracle USD-curve labels in:

* `contracts/ethregistrar/ETHRegistrarController.sol`
* `contracts/ethregistrar/StablePriceOracle.sol`
* `contracts/utils/NameCoder.sol`
* `contracts/wrapper/NameWrapper.sol`

The current testnet deployment intentionally excludes ENS DNSSEC, DNS registrar,
offchain DNS, P-256 verification, L2 reverse registrar, migration flows, and
the upstream `contracts/ethregistrar/BulkRenewal.sol` (which uses the ENS
`ETH_NODE` constant directly). The deployed bulk-renewal helper is the
namehash-agnostic `StaticBulkRenewal.sol`, whose namehash flows through
`ETHRegistrarController.prices` instead of being hardcoded. Those pieces were
not needed for native `.vinu` registration and address resolution on VinuChain
testnet, and the upstream `.eth` references that remain in
`source/contracts/` exist only in non-deployed files (the unported
`BulkRenewal.sol` and the `UpgradedNameWrapperMock.sol` and `TestUnwrap.sol`
test mocks).
