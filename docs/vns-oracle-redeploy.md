# Testnet VNS oracle redeploy (chain 206)

Run order for [#129](https://github.com/VinuChain/Vinuchain-Lists/issues/129). It replaces the testnet VC/USD oracle with the version that has setter ceilings, together with the three contracts that point at it.

The namespace admin `0x9214C638e240eda8D47AAc4A01C57b08C10fcdCd` signs **13 transactions** in their own wallet. Everything else is read-only checks, one pull request and one workflow run.

## Don't start until all of these are true

- [x] #157 is merged. Without it, the deploy can revert because the price source's label is too long.
- [x] #159 is merged, so the price update is scheduled every hour instead of every four.
- [ ] #162 is merged, so a price move of more than 20% no longer stops scheduled updates (#161).
- [ ] The failure alert is proven end to end. The `VNS_ORACLE_ALERT_ASSIGNEE` repository variable is set. A run of `vns-oracle-update` on `main` with `test_alert` opens an issue assigned to that account, the owner confirms that the notification arrived, and the next successful update closes the issue.
- [ ] The hourly watch (#164) is merged and has completed a scheduled run, so that somebody is also told when no update runs at all.
- [ ] VinuChain-Landing#117 is live. Until then, every registration from the site reverts, on the new controller too, because the resolver trusts only the legacy controller (#132).
- [ ] The VNS app's address change (VinuChain-Landing#194) is reviewed and ready. It needs at least 24 hours' notice of the date.
- [ ] Something that doesn't skip runs starts the updates, and since then the current oracle's `AnswerUpdated` events show at least 3 days with no gap over 6 hours (#158). GitHub's own schedule isn't enough: it starts only a few of 24 hourly runs a day. **Don't set T before this is settled.**

**Why:** the current oracle accepts a price for 24 hours, the new one for 12. In the 90 days to 25 December 2026, 17 gaps between updates were longer than 12 hours. On the new oracle, each would have stopped registrations and renewals until the next update. In 14 of them no run had failed: GitHub had skipped scheduled runs. The other 3, including the two longest (15 and 17 days), contained runs that failed on the 20% limit.

## What gets signed

| Step | Nonce | Transaction | Gas in rehearsal |
|---|---|---|---|
| 1 | 45 | Deploy `VinuUsdOracle` at `0x9cBc3aFC0a2429b55355bb0902D8b51348f715B5` | 1,083,941 |
| 2 | 46 | Deploy `ExponentialPremiumPriceOracle` at `0x5fbF391bA9Cb5E856137a1A287CCFF4828FfB921` | 1,153,082 |
| 3 | 47 | Deploy `ETHRegistrarController` at `0x3Ab5bfC6486395Ee144b8014da6590DF5b760aC6` | 2,299,915 |
| 4 | 48 | Deploy `StaticBulkRenewal` at `0xD67cB7047542E0EC3ea8c33463E13894e7e82670` | 462,160 |
| 5 | 49 | Give the new `VinuUsdOracle` to the updater `0xD77b037c1F6F8Eb0D21629C97F6E330a7816557e` | 28,555 |
| 6–9 | 50–53 | Allow the new controller on the base registrar, NameWrapper, ReverseRegistrar and DefaultReverseRegistrar | 190,777 |
| **Gate** | | The updater has written a price to the new oracle, the VNS app uses the new controller, and a test registration on it has succeeded | |
| 10–13 | 54–57 | Revoke the old controller `0x67f98dD44B88bE9fAB06e3b94C77EB2444E81695` on the same four contracts | 103,178 |

The total is about 5.32 million gas, or 0.14 VC at the rehearsal's gas price. The admin holds 98 VC.

**Addresses and nonces.** Each contract's address depends only on the admin's address and the nonce that deploys it. The addresses above hold only if step 1 is the admin's nonce 45. If the admin sends anything else on chain 206 first, build the packet again and update this table and the pull request.

**The price.** Step 1's data contains the VC/USD price from when the packet was built, so build the packet on the day. A rebuild at the same nonce changes only step 1's data, not the addresses.

## How the owner signs

No script or agent needs the private key. `packet.js` builds unsigned transactions, and a local page passes them to the owner's browser wallet one at a time:

```sh
node scripts/vns-redeploy/packet.js > packet.json
node scripts/vns-redeploy/packet.js --serve packet.json   # http://127.0.0.1:8129/
```

A page is needed because browser wallets usually have no form for deploying a contract from raw data, and steps 1–4 are deployments. The page stops if the account, chain or nonce is wrong. After each step it checks the result on chain before offering the next one. Progress is read from the chain, so reloading is safe.

The admin account must be in a wallet that the browser can reach: a hardware wallet connected through the extension, or the account in the extension itself. If the account exists only as a raw key, the owner has to import it into a wallet once. That import is the only time the key is handled.

### Check the wallet first (owner, on a day before T)

This shows that the owner's wallet can handle the page. **Nothing is signed.**

1. The agent builds a packet and starts the page as above.
2. Open the page and choose **Connect wallet**. The page stops unless the wallet is on chain 206 with the admin account `0x9214C638e240eda8D47AAc4A01C57b08C10fcdCd`.
3. Choose **Sign step 1 of 13**. The wallet opens a request.
4. In the wallet, check that the network is chain **206**, the account is the admin address above, and the request deploys a contract, so it names no recipient. The address where the new contract is expected is on the page, not in the wallet.
5. **Press Reject.** The page says that it stopped. Nothing was sent, and the admin's nonce is still 45.

**If you press Confirm by mistake:** sign nothing else, and tell the agent. Step 1 is then on the chain: it created the new oracle, which nothing uses yet, so registrations carry on as before and there is nothing to undo. The admin's nonce is now 46, so the redeploy needs a new packet with new addresses, and this table, the pull request, the docs and the VNS app's change have to be updated before T.

`scripts/deploy-vns-oracle-stack.js --send` does the same job but reads a raw private key from the environment. Don't use it for this run.

## Timed checklist

**T** is the time step 1 is mined. The new oracle's price expires at **T + 12 h** unless the updater has written to it. Start early in the day, and only when everyone involved is free for the next few hours.

| When | Who | Do | Check | If it fails |
|---|---|---|---|---|
| Before T | Agent | Confirm every condition at the top. Bring the follow-up pull request up to date with `main`. Have the VNS app's address change ready to merge. | CI is green | Don't start |
| Before T | Owner | [Check the wallet](#check-the-wallet-first-owner-on-a-day-before-t), and reject the request | The admin's nonce is still 45 | Build a new packet and update the addresses |
| T − 15 min | Agent | Build the packet and simulate it | The addresses match the table; the first nonce is 45; the admin has no pending transaction; the old oracle's last update is less than 6 h old | Don't start; rebuild |
| T | Owner | Sign steps 1–4 | The page finds code at each expected address | **Stop. Nothing uses the new contracts yet**, so there is nothing to undo |
| T + 10 min | Owner | Sign step 5 | `owner()` on the new oracle is the updater | Stop. If the address is wrong, deploy again: the transfer is one-step and can't be undone by the admin |
| T + 15 min | Owner | Sign steps 6–9 | `controllers(new)` is true on all four | Rollback A |
| T + 20 min | Agent | Put the real transaction hashes and blocks in the follow-up pull request, and each new contract's creation block in its `contracts/vns/info.json` row as `deployBlock`. Run `npm run validate:package:live`. | Every new row is complete and its code hash matches. The pull request's On-chain Cross-check, red until now because the contracts didn't exist, runs again and is **green**. Don't merge before that | Fix the record; the chain needs no change |
| T + 45 min | Agent, with the owner's OK | Run `vns-oracle-update` by hand from the pull request's branch, in `send` mode | The new oracle's `updatedAt()` moves, and `npm run vns:oracle:check` passes | The old controller still works, so there is time. Fix and retry before T + 8 h |
| T + 1 h | Agent | Merge the follow-up pull request and the VNS app change | The app quotes from the new controller. The owner signs a test registration on it from prepared, simulated transactions, and it succeeds | Revert the merge. The old oracle and controller still work |
| T + 2 h, and only after the test registration has succeeded | Owner | Sign steps 10–13. After that, a browser tab still open on the old app can't register until it is reloaded | `controllers(old)` is false on all four; the new ones are still true | Rollback B |
| T + 6 h | Agent | Confirm that a **scheduled** run updated the new oracle | The run succeeded, and `updatedAt()` moved | Run it by hand before T + 12 h, then fix the schedule |
| **T + 8 h** | Agent | **Decision point.** If the updater still can't write to the new oracle, don't sign steps 10–13 | | Rollback A. If steps 10–13 are already signed, Rollback B first |

**Rollback A: withdraw the new controller.** Four transactions from the admin: `packet.json` → `rollback.revokeNewController`. Revert the follow-up pull request too, if it is merged.

**Rollback B: restore the old controller.** Four transactions from the admin: `packet.json` → `rollback.restoreOldController`. The old controller can only quote while the old oracle is fresh, which is 24 h after its last update. So revert the follow-up pull request as well, which points the updater back at the old oracle.

The rollback transactions aren't in the signing page and carry no nonces. Sign them in the order listed.

## Keep the old controller, or revoke it?

**Recommendation: revoke it, but last.** The deploy script revokes in the same run. This packet waits until the updater has written to the new oracle and the VNS app has moved.

| | Revoke | Keep (`--keep-old-controller`) |
|---|---|---|
| Admin transactions | 13 | 9 |
| Apps still using the old controller | Registrations and renewals revert at once | Keep working until the old oracle expires, 24 h after the updater's last write to it |
| Old bulk renewal helper | Stops working | The same: works until the old oracle expires |
| Ways to register a name | One, priced by the oracle with ceilings | Two. The second is priced by the oracle without ceilings, which is what #129 sets out to remove |
| Whoever controls the updater key | Can't reach registrations through the old oracle | Can write to the old oracle again at any time and reopen the old controller at that price |
| If the new stack fails | The admin signs four transactions to restore the old controller | The old controller is still allowed, but its oracle also needs updates |

In the rehearsal with the old controller kept, it still quoted 12 h after the last update, when the new one had already refused. After a further 24 h it refused too. So keeping it buys about a day, not a lasting fallback. Revoking last gives the same safety during the switch.

Names that are already registered aren't affected either way.

## Premium price oracle: leave it with the admin

The updater owns today's `ExponentialPremiumPriceOracle`. This packet leaves the new one with the namespace admin. Its owner can call `setRentPrices` and so set any rent price, and the updater never needs that. `scripts/bootstrap-vns.js` makes the same choice for new deployments.

## Rehearsal

The deploy ran on a local fork of chain 206 at block 1,766,547, with the admin and the updater impersonated. Nothing was sent to the real chain.

- With revoking and with keeping, every transaction succeeded and all four addresses matched the nonces.
- `update-vns-oracle.js --send`, run as the updater, wrote a price to the new oracle one hour later.
- That rehearsal used the deploy script's order, which revokes before the ownership transfer, and it also moved the premium oracle.

**This packet, in its own order and through the signing page,** ran on a fork at block 1,766,747 in [GitHub Actions](https://github.com/VinuChain/Vinuchain-Lists/actions/runs/51771158246), at c2f7800. A stand-in wallet passed the page's requests to the fork.

- All 13 steps succeeded in order. The page refused a wrong account, chain or nonce, and it refused step 10 until the updater had written.
- The real update script wrote to the new oracle after step 9, and a test name was registered on the new controller.
- Rollback A, rollback B, and B followed by A each left the right controllers working.

**Rehearse again after any change to `packet.js`, `sign.html` or the packet. The run on the pull request's final version is the one that counts.** A stand-in wallet can't show how a real one behaves, so the owner's wallet check above is still needed.
