# ethereum-lists fixtures

`eip155-207.json` and `eip155-206.json` are copied unchanged from
[ethereum-lists/chains](https://github.com/ethereum-lists/chains) at commit
`9208aeeacc41ec990b8f156434000c4f1ddd95e6` (`_data/chains/`), under the MIT licence in
[`LICENSE`](LICENSE), copied from the same commit. Wallets read these entries.
`tests/unit/chains.test.js` compares the registry's chain and currency names with them, and
with the live upstream files when they can be fetched; if upstream changes a chain name,
currency name, symbol, decimals or first RPC, that test asks for these copies to be refreshed.
For the 207 explorer, the test accepts the address in these copies or the registry's own.
