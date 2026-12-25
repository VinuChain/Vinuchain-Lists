# ethereum-lists fixtures

`eip155-207.json` and `eip155-206.json` are copied unchanged from
[ethereum-lists/chains](https://github.com/ethereum-lists/chains) at commit
`9208aeeacc41ec990b8f156434000c4f1ddd95e6` (`_data/chains/`), MIT licence. Wallets read
these entries. `tests/unit/chains.test.js` compares the registry's chain and currency names
with them, and with the live upstream files when they can be fetched; if upstream changes,
that test asks for these copies to be refreshed.
