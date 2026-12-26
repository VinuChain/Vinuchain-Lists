# Testnet VNS oracle redeploy (chain 206)

Run order for [#129](https://github.com/VinuChain/Vinuchain-Lists/issues/129). It replaces the testnet VC/USD oracle with the version that has setter ceilings, together with the three contracts that point at it.

The namespace admin `0x9214C638e240eda8D47AAc4A01C57b08C10fcdCd` signs **13 transactions** in their own wallet. A separate test account signs 2 more, to register one name on the new controller. Around that, agents merge the follow-up pull request (this one), the VNS app's address change, the docs change and a second small pull request for the deployment record, and one run of the update workflow is started by hand.

## Don't start until all of these are true

- [x] #157 is merged. Without it, the deploy can revert because the price source's label is too long.
- [x] #159 is merged, so the price update is scheduled every hour instead of every four.
- [x] #162 is merged, so a price move of more than 20% no longer stops scheduled updates (#161).
- [ ] The failure alert is proven end to end. The `VNS_ORACLE_ALERT_ASSIGNEE` repository variable is set. A run of `vns-oracle-update` on `main` with `test_alert` opens an issue assigned to that account, the owner confirms that the notification arrived, and the next successful update closes the issue.
- [x] The hourly watch (#165) is merged and has completed a [scheduled run](https://github.com/VinuChain/Vinuchain-Lists/actions/runs/51865189460), so that somebody is also told when no update runs at all.
- [ ] The VNS app no longer passes resolver data when it registers a name, and that version is live. Until then, every registration from the site reverts, on the new controller too, because the resolver trusts only the legacy controller (#132).
- [ ] The VNS app's address change is reviewed and ready. Its maintainers need at least 24 hours' notice of the date.
- [ ] The [test account](#prepare-the-test-account-owner-before-t) exists and holds at least 2,000 VC on chain 206.
- [ ] Something that doesn't skip runs starts the updates, and since then the current oracle's `AnswerUpdated` events show at least 3 days with no gap over 6 hours (#158). GitHub's own schedule isn't enough: in the 90 days to 25 December 2026 it started 255 of the 540 runs that the 4-hourly schedule asked for. **Don't set T before this is settled.**
- [ ] The updates that it starts count as scheduled: after one of them, the current oracle's `source()` doesn't end in `+manual`. A run started through "Run workflow" or its API (`workflow_dispatch`) counts as sent by hand. Its updates never open step 10, and it stops when the VinuSwap pools can't be read or don't agree. [How to see it](#was-an-update-really-started-by-nobody).

**Why:** the current oracle accepts a price for 24 hours, the new one for 12. In the 90 days to 25 December 2026, 17 gaps between updates were longer than 12 hours. On the new oracle, each would have stopped registrations and renewals until the next update. In 14 of them no run had failed: GitHub had skipped scheduled runs. The other 3, including the two longest (15 and 17 days), contained runs that failed on the 20% limit.

## What gets signed

| Step | Nonce | Transaction | Gas in rehearsal |
|---|---|---|---|
| 1 | 45 | Deploy `VinuUsdOracle` at `0x9cBc3aFC0a2429b55355bb0902D8b51348f715B5` | 1,083,869 |
| 2 | 46 | Deploy `ExponentialPremiumPriceOracle` at `0x5fbF391bA9Cb5E856137a1A287CCFF4828FfB921` | 1,153,082 |
| 3 | 47 | Deploy `ETHRegistrarController` at `0x3Ab5bfC6486395Ee144b8014da6590DF5b760aC6` | 2,299,915 |
| 4 | 48 | Deploy `StaticBulkRenewal` at `0xD67cB7047542E0EC3ea8c33463E13894e7e82670` | 462,160 |
| 5 | 49 | Give the new `VinuUsdOracle` to the updater `0xD77b037c1F6F8Eb0D21629C97F6E330a7816557e` | 28,555 |
| 6–9 | 50–53 | Allow the new controller on the base registrar, NameWrapper, ReverseRegistrar and DefaultReverseRegistrar | 190,777 |
| **Gate** | | The updater has written a price to the new oracle that nobody sent by hand and that stays valid for at least 6 more hours, a name has been registered on the new controller, and the VNS app uses it. **A person has to check two things: that the app has moved, and that [nobody started or restarted the update](#was-an-update-really-started-by-nobody).** The page checks the rest, and that the update isn't marked as sent by hand | |
| 10–13 | 54–57 | Revoke the old controller `0x67f98dD44B88bE9fAB06e3b94C77EB2444E81695` on the same four contracts | 103,178 |

The total is about 5.32 million gas. At the live gas price of 41 gwei (25 December 2026) that is about 0.22 VC. The page asks for 25% more gas than the estimate, and the chain charges 10% of the gas that isn't used, which adds less than 0.01 VC. The admin holds 98 VC.

**Addresses and nonces.** Each contract's address depends only on the admin's address and the nonce that deploys it. The addresses above hold only if step 1 is the admin's nonce 45. If the admin sends anything else on chain 206 before step 4, build the packet again and update this table and the pull request. Steps 5–13 don't depend on the nonce. Still, the admin should send nothing else until step 13, so that what happened stays easy to follow.

**The price.** Step 1's data contains the VC/USD price from when the packet was built, so build the packet on the day. A rebuild at the same nonce changes only step 1's data, not the addresses. `packet.js` stops if the price doesn't come from CoinGecko, if it is more than 20% away from the old oracle's, or if the oracle's limits differ from `contracts/vns/deployment-testnet.json`.

## How the owner signs

No script or agent needs the private key. `packet.js` builds unsigned transactions, and a local page passes them to the owner's browser wallet one at a time. Run both from a checkout of this pull request's branch, and keep that checkout and `packet.json` until the redeploy is finished: `main` doesn't have these files before the merge, and a rollback removes them again.

```sh
node scripts/vns-redeploy/packet.js <test account> packet.json
node scripts/vns-redeploy/packet.js --serve packet.json
```

| Page | For | Signed by |
|---|---|---|
| `http://127.0.0.1:8129/` | The 13 steps | Admin |
| `http://127.0.0.1:8129/#test-name` | [The test registration](#prepare-the-test-account-owner-before-t), after step 9 | Test account |
| `http://127.0.0.1:8129/#rollback` | [The rollback](#rollback) | Admin |

A page is needed because browser wallets usually have no form for sending raw data, and a person can't check raw data in one. For each step, the page shows the contract, the function and every argument, to compare with the wallet. It also shows the SHA-256 of `packet.json`, which must be the one that the agent gives. `packet.js` serves only a file that is exactly what it builds itself from the price, block, first nonce and test account in the file. The SHA-256 shows every other change.

The page stops if the account or the chain is wrong or a transaction is still pending. It reads its progress from the chain, so reloading is always safe:

- **Steps 1–4** also need the exact nonce, because the contracts' addresses depend on it. After any other transaction from the admin, or a deployment that reverted, the page stops and says so. Nothing uses the new contracts at that point. Build a new packet and update the addresses.
- **From step 5 on,** the page goes on from the first step that isn't done on the chain, also after a transaction that reverted or that has nothing to do with this.

When the redeploy is finished, disconnect `127.0.0.1:8129` in the wallet.

The admin account must be in a wallet that the browser can reach: a hardware wallet connected through the extension, or the account in the extension itself. If the account exists only as a raw key, the owner has to import it into a wallet once. That import is the only time the key is handled.

### Prepare the test account (owner, before T)

Step 10 stays closed until a name has been registered on the new controller. The admin must not do that: the registration would use two of its nonces and costs more VC than it holds. So a separate test account does it.

1. In the same wallet, create a new account that is used for nothing else, and give its **address** to the agent.
2. Send it **2,000 VC on chain 206**. Testnet VC has no value. Send it from another account of yours that has enough, but not from the admin account: it holds only 98 VC, and sending would change its nonce. If no other account has enough, ask in [Discord](https://discord.gg/vinu), which is where the [docs](https://docs.vinuchain.org/technical-docs/network-details) send people for testnet VC. How much it gives, and how often, isn't documented, so ask some days ahead.

**What it costs:** a name of 5 or more characters for 28 days is the cheapest registration that the contract accepts. That is 0.3836 USD: 158,548,959,919 × 2,419,200 seconds, in units of 10⁻¹⁸ USD. At the price of 25 December 2026, 0.00024898 USD, it is 1,540.53 VC. Gas adds less than 0.05 VC. The page sends 5% more, in case the price moves, and the controller sends back what is left over. 2,000 VC is enough as long as VC stays above 0.000202 USD.

The name is `redeploy-test-` followed by the block at which the packet was built. It has no resolver and no records, and nothing depends on it.

### Check the wallet first (owner, on a day before T)

This shows that the owner's wallet can handle the page. **Nothing is signed.**

1. The agent builds a packet, notes the commit it was built from (`git rev-parse HEAD`), starts the page as above and gives you its SHA-256.
2. Open the page and choose **Connect wallet**. The page stops unless the wallet is on chain 206 with the admin account `0x9214C638e240eda8D47AAc4A01C57b08C10fcdCd`.
3. Choose **Sign step 1 of 13**. The wallet opens a request.
4. In the wallet, check that the network is chain **206**, the account is the admin address above, and the request deploys a contract, so it names no recipient. Check that the data starts and ends like the data on the page. The address where the new contract is expected is on the page, not in the wallet.
5. **Press Reject.** The page says that it stopped. Nothing was sent, and the admin's nonce is still 45.
6. Open `http://127.0.0.1:8129/#test-name`, switch the wallet to the test account and choose **Connect wallet**. The right answer is "Stopped: Steps 1 to 9 of the redeploy come first". If the page says that the wallet is on the admin account, connect the test account to the page in the wallet as well, and check again. Then switch back to the admin account.
7. Tell the agent that you are done, and confirm that you pressed Reject. The agent stops the page (Ctrl+C in its terminal) and you close its tabs, so that nobody signs from this packet at T. A second page can't start while this one runs. The agent then checks that the admin's nonce is 45, also when pending transactions are counted, and deletes `packet.json`, so that only the new one can be served at T. If step 1 was confirmed by mistake, keep the file: see below.

**If you press Confirm by mistake:** sign nothing else, and tell the agent. Step 1 is then on the chain: it created the new oracle, which nothing uses yet, so registrations carry on as before and there is nothing to undo. The addresses stay right too. Keep that `packet.json`, because it can't be built again after step 1. Serve it only from a checkout of the commit it was built from: a later version of the code may refuse it. It then says "Build it again": don't, use the right commit instead. At T, use the same file instead of building a new one, and sign from step 2. T is then the time step 2 is mined. Until then, send nothing else from the admin account. By then the new oracle's starting price will have expired. That is harmless: the VNS app moves only after the first update, and an expired oracle still accepts one. If the price has moved by more than 20% by then, that first update needs `step_recovery`.

`scripts/deploy-vns-oracle-stack.js --send` does the same job but reads a raw private key from the environment. Don't use it for this run.

## Timed checklist

**T** is the time step 1 is mined. The new oracle's price expires at **T + 12 h** unless the updater has written to it. Start early in the day, and only when everyone involved is free for the next few hours. The other times are the earliest ones: start a row only when the one before it has passed its check.

| When | Who | Do | Check | If it fails |
|---|---|---|---|---|
| Before T | Agent | Confirm every condition at the top. Bring the follow-up pull request up to date with `main`. Have the VNS app's address change ready to merge | CI is green, except for the On-chain Cross-check, which stays red until the contracts exist | Don't start |
| Before T | Owner | [Prepare the test account](#prepare-the-test-account-owner-before-t) | It holds at least 2,000 VC | Don't start |
| Before T | Owner | [Check the wallet](#check-the-wallet-first-owner-on-a-day-before-t), and reject the request | The admin's nonce is still 45 | If step 1 was confirmed by mistake, see the end of that section. If anything else was sent, build a new packet and update the addresses |
| T − 15 min | Agent | Build the packet, which also simulates it | The addresses match the table; the first nonce is 45; the printed price, source and limits are right; the old oracle's last update is less than 6 h old; the test account still holds enough. A price from `coingecko` alone is fine: the command says why the VinuSwap pools gave none, the price is still within 20% of the old oracle's, and scheduled updates accept it too. Compare it with CoinGecko's page | Don't start; rebuild. If the price RPC doesn't answer, the command can wait up to 10 minutes before it goes on without the pools. When a build fails, its last line says what is in `packet.json`: never serve a file from an earlier build, unless step 1 was signed from it |
| T | Owner | Sign steps 1–4 | The page finds the expected code at each address | **Stop. Nothing uses the new contracts yet**, so there is nothing to undo |
| T + 10 min | Owner | Sign step 5 | `owner()` on the new oracle is the updater | Stop. If the address is wrong, deploy again: the transfer is one-step and can't be undone by the admin |
| T + 15 min | Owner | Sign steps 6–9 | `controllers(new)` is true on all four | If a step reverted, find out why and sign it again. If it can't work, [roll back](#rollback) |
| T + 20 min | Agent | [Fill in the deployment record](#fill-in-the-deployment-record) in the follow-up pull request. Run `npm run validate:package:live` | No `FILL-AFTER-RUN` is left. The On-chain Cross-check runs again and is **green**. The reviewer confirms that nothing else changed. Don't merge before that | If a message says to re-run the check, an RPC didn't answer: run the job again. Otherwise fix the record; the chain needs no change |
| T + 45 min | Agent, with the owner's OK | [Merge the follow-up pull request](#why-the-merge-comes-before-the-first-update). Then run `vns-oracle-update` by hand on `main`, in `send` mode | The new oracle's `updatedAt()` moves, and `npm run vns:oracle:check` passes | If the run stops because the VinuSwap pools can't be read or don't agree, run it again with `allow_single_source`: scheduled runs on testnet always allow that. If it still fails, [go back to the old oracle](#go-back-to-the-old-oracle). The old controller works all along, because the old oracle's price lasts 24 h after its last update. Then fix the cause, and [merge again](#go-back-to-the-old-oracle) before T + 8 h |
| T + 1 h | Agent | Merge the VNS app change | The app quotes from the new controller | Revert the VNS app change. The old controller still works |
| T + 1 h | Owner, with the **test account** | Open `#test-name`, choose the test account in the wallet, and sign the 2 steps. The second one opens a minute after the first and closes after 24 hours; then the page asks for the first one again | The page says that both steps are done. Then switch the wallet back to the admin account | Revert the VNS app change, and find out why. The old controller still works |
| Before T + 2 h | Agent | If a timer outside GitHub starts the updates (#158), check that it reads the new oracle. It takes the address from `contracts/vns/deployment-testnet.json` on `main`, so the merge deploys it again | Its first hourly run after the merge logs the new oracle's address, and the same `updatedAt()` as the chain | Deploy it again by hand from `main`. Until it has moved, it can still start updates of the new oracle, but it watches the old one, so it can raise a false alert |
| From T + 2 h | Agent | Wait for the first update that nobody started by hand. The price from T + 45 min lasts until after T + 12 h, so there is time for that | `updatedAt()` moved again, and [nobody started the run](#was-an-update-really-started-by-nobody). Only then tell the owner to tick the box | If a run that nobody started writes `+manual`, fix that first. Otherwise see the decision point. Until then both controllers work |
| Straight after that, before T + 8 h | Owner | Tick the box and sign steps 10–13. After that, a browser tab still open on the old app can't register until it is reloaded, and anyone who has committed to a name on the old controller but not registered it has to commit again on the new one | `controllers(old)` is false on all four; the new ones are still true | [Roll back](#rollback) |
| After step 13 | Agent | Open a second pull request for `contracts/vns/deployment-testnet.json`: set `oldControllerRevoked` to `true` and add the hashes and blocks of steps 10–13 as `baseRegistrar.removeController(oldController)`, `nameWrapper.…`, `reverseRegistrar.…` and `defaultReverseRegistrar.…` under `transactions` | CI is green, and it is reviewed and merged | Fix the record; the chain needs no change |
| After step 13 | Agent | Fill in the date and merge the docs change (VinuChain/VinuChain-Docs#27) | The live pages show the new addresses | Fix the docs; the chain needs no change |
| After step 13 | Agent | Update the operations docs and the operators' own check scripts, which still expect the old addresses | The check scripts pass | Fix them; the chain needs no change |
| **T + 8 h** | Agent | **Decision point**, if steps 10–13 aren't signed | | If the updater can't write to the new oracle: [roll back](#rollback). If it can, but nothing starts it, or only runs that count as sent by hand do: leave both controllers allowed, update by hand before the price expires, which gives another 12 h, and fix what starts it. Step 10 opens after the first update that comes by itself |

### Was an update really started by nobody?

Step 10 needs proof that updates arrive without anybody's help. The page looks at the source that the updater stored with each update of the new oracle. It accepts only the six that the updater writes for a run that counts as scheduled, such as `coingecko` or `coingecko+v3-spot`. `+manual` and every unknown source keep step 10 closed. No setting on the Actions page changes this: a run started there or through the API is always a `workflow_dispatch` run, and always gets `+manual`.

The page can't see one case: a person who starts again something that counts as scheduled. So before the owner ticks the box, open the run that sent the update in [the list of runs](https://github.com/VinuChain/Vinuchain-Lists/actions/workflows/vns-oracle-update.yml):

- **GitHub's own schedule:** the run says "Scheduled". There is no "Attempt #2": a person who chooses "Re-run jobs" starts it again as a scheduled run.
- **A timer outside GitHub (#158), if there is one:** the timer's log has a start at the same minute. GitHub's own schedule is enough for step 10, so this isn't needed.

The same check from a terminal: `gh run list -R VinuChain/Vinuchain-Lists -w vns-oracle-update.yml --json event,attempt,createdAt,conclusion,url`. The event must not be `workflow_dispatch`, and the attempt must be 1.

### Fill in the deployment record

Replace every `FILL-AFTER-RUN` in `contracts/vns/deployment-testnet.json`. There are 39:

- the hash and block of steps 1–9, under `contracts` (with the aliases), `transactions` and `roleOwners.transferTxs`;
- under `oracleStack`: `switchedAt` (the time of step 9's block), and the price, source and answer from step 1;
- under `oracleStack.verification`: the oracle's answers, source and `updatedAt`, and the renewal quote, all read from the chain at that point.

Also add each new contract's creation block to its row in `contracts/vns/info.json`, as `deployBlock`. Leave `oldControllerRevoked` at `false`: the old controller is still allowed at the merge.

### Why the merge comes before the first update

After the merge, everything on `main` works on the new oracle: the hourly updates, the health check and the watch. Without it, the hourly runs would go on updating the old oracle, and every update of the new one would have to be sent by hand from a branch.

**What the watch does from then on:** it raises an alert once the new oracle's last update is 6 hours old, and the deployment counts as the first update. The next successful update closes the alert. It can happen in these situations:

- **Step 1 was confirmed early by mistake:** the alert can come right after the merge. It says that the price has expired and that registrations don't work. The first part is true, but the old controller still works, and the update by hand fixes the price.
- **Only the update by hand has arrived:** the alert comes from about T + 6 h 45 min. It is right: no update has come by itself yet. See the decision point.
- **You went back to the old oracle and merged again after T + 6 h:** the alert can come right after the second merge, because the new oracle has had no update since step 1. Its starting price is still valid until T + 12 h, and the update by hand closes the alert.

The merge also makes a GitHub release that names the new contracts as the current ones. By then that is true: they are on the chain, the new controller is allowed, and the new oracle holds its starting price until T + 12 h. The npm package `@vinu/registry` is published separately, by hand. Don't publish it between the merge and step 13. The old controller stays allowed until step 10. The VNS app keeps its own copy of the addresses, so it moves only with its own change.

### Rollback

One page, `http://127.0.0.1:8129/#rollback`, has all eight transactions. **The chain decides what it offers:** first the four that allow the old controller again, if any of them is missing, and only then the four that withdraw the new one. So the new controller can't be withdrawn while the old one isn't allowed.

1. Admin: open the page and sign until the next step is "Revoke the new controller on base registrar", the first one with a box to tick. Don't sign that one yet. If the old controller was never revoked, the page is there at once, or already further if the new controller isn't allowed everywhere. Check that `controllers(old)` is true on all four contracts.
2. Agent: revert the VNS app change, and the docs change, if they are merged.
3. Agent: if the follow-up pull request is merged, [go back to the old oracle](#go-back-to-the-old-oracle). The old controller can quote only while the old oracle's price is fresh, which is for 24 h after its last update.
4. Admin, only if the agent asks for it: tick the box and sign the last four. They withdraw the new controller. The page refuses while the old oracle's price has less than 6 hours left, because then no controller might work. Check that `controllers(new)` is false on all four contracts.

#### Go back to the old oracle

1. Agent: revert the follow-up pull request. That points the updater, the health check and the watch back at the old oracle, and makes a GitHub release with the old addresses. It also removes this runbook and the signing page from `main`, so work from the checkout of the branch.
2. Agent, with the owner's OK: run `vns-oracle-update` by hand on `main`, in `send` mode. Check that the **old** oracle's `updatedAt()` moves. If the price has moved by more than 20% since its last update, tick `step_recovery` as well.
3. Agent: check the timer outside GitHub (#158), if there is one. Its next hourly run must log the **old** oracle's address and the same `updatedAt()` as the chain. If it doesn't, deploy it again by hand from `main`.

**To merge again** after the cause is fixed: a merged pull request can't be merged twice, so open a new one that reverts the revert, and add the fix to it.

## Keep the old controller, or revoke it?

**Recommendation: revoke it, but last.** The deploy script revokes in the same run. This packet waits until the updater has written to the new oracle and the VNS app has moved.

| | Revoke | Keep (`--keep-old-controller`) |
|---|---|---|
| Admin transactions | 13 | 9 |
| Apps still using the old controller | Registrations and renewals revert at once | Keep working until the old oracle expires, 24 h after the updater's last write to it |
| Old bulk renewal helper | Stops working | The same: works until the old oracle expires |
| Ways to register a name | One, priced by the oracle with ceilings | Two. The second is priced by the oracle without ceilings, which is what #129 sets out to remove |
| Whoever controls the updater key | Can't reach registrations through the old oracle | Can write to the old oracle again at any time and reopen the old controller at that price |
| If the new stack fails | The admin signs four transactions to allow the old controller again | The old controller is still allowed, but its oracle also needs updates |

In the rehearsal with the old controller kept, it still quoted 12 h after the last update, when the new one had already refused. After a further 24 h it refused too. So keeping it buys about a day, not a lasting fallback. Revoking last gives the same safety during the switch.

Names that are already registered aren't affected either way.

## Premium price oracle: leave it with the admin

The updater owns today's `ExponentialPremiumPriceOracle`. This packet leaves the new one with the namespace admin. Its owner can call `setRentPrices` and so set any rent price, and the updater never needs that. `scripts/bootstrap-vns.js` makes the same choice for new deployments.

## Rehearsal

**This packet, in its own order and through the signing page,** runs on a local fork of chain 206 in GitHub Actions, with the admin, the updater and the test account impersonated and a stand-in wallet that passes the page's requests to the fork. Nothing is sent to the real chain. The pull request's description links the run at its final version. Every run has to pass all of these:

- **The packet:** its addresses match the record. It isn't built with a price that doesn't come from CoinGecko, or served after a change to a transaction, a check or the expected code in the file.
- **The steps:** all 13 succeed in order. The four contracts have the expected address, code hash, limits, price and owner. The run goes on after a reload, a reverted step and an unrelated transaction.
- **The page's refusals:** a wrong account, chain or nonce, and a pending transaction. Step 10 stays closed until the box is ticked, an update that nobody sent by hand has arrived, its price stays valid for 6 hours, and a name is registered on the new controller. An update with an unknown source counts as sent by hand. A name on the old one doesn't count.
- **The updates:** the real update script writes to the new oracle, once with the settings of a run by hand and once with those of a scheduled run. After 12 hours without an update the new controller stops quoting, and an update starts it again.
- **Names:** the test registration through the page, also after a commitment that expired, and registrations with a resolver and both reverse records, renewals and bulk renewals on the new controller. After every stage, names can be registered on the controllers that should work, and not on the others.
- **The rollback:** from after step 9 and from after step 13, through the page. It refuses to withdraw the new controller while the old oracle's price is too old. After going back to the old oracle, the real script updates it and the old controller works.

**Not rehearsed:** how a real wallet behaves; the VNS app; the merge, the release and the workflow runs themselves; a timer outside GitHub; and registrations with resolver data, which revert on both controllers (#132).

An earlier rehearsal of `deploy-vns-oracle-stack.js`, which revokes before it transfers the ownership and also moves the premium oracle, succeeded both with revoking and with keeping the old controller.

**Rehearse again after any change to `packet.js`, `sign.html` or the packet. The run on the pull request's final version is the one that counts.** A stand-in wallet can't show how a real one behaves, so the owner's wallet check above is still needed.
