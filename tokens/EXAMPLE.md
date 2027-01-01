# Example Token Entry

This is an example of how to structure a token entry in the VinuChain Tokens List.

## Directory Structure

Each token must have its own directory named by its EIP-55 checksummed contract address, containing both the JSON metadata file and the **required logo file**:

```
tokens/
└── 0x00c1E515EA9579856304198EFb15f525A0bb50f6/
    ├── 0x00c1E515EA9579856304198EFb15f525A0bb50f6.json   # Token metadata
    └── 0x00c1E515EA9579856304198EFb15f525A0bb50f6.png    # Logo file (REQUIRED)
```

See [Logo Requirements](../README.md#logo-requirements) for the format and size.

## File Content

The JSON file must contain the following structure:

### Minimal Example (Required Fields Only)

```json
{
  "symbol": "VINU",
  "name": "Vita Inu",
  "address": "0x00c1E515EA9579856304198EFb15f525A0bb50f6",
  "decimals": 18,
  "chainId": 207,
  "codeHash": "0x<keccak256 of the deployed bytecode — run `npm run capture:codehashes`>"
}
```

### Complete Example

```json
{
  "symbol": "VINU",
  "name": "Vita Inu",
  "address": "0x00c1E515EA9579856304198EFb15f525A0bb50f6",
  "decimals": 18,
  "chainId": 207,
  "codeHash": "0xa640...<64 hex>",
  "description": "Bridged VINU on VinuChain, bringing the vibrant community and innovative features of Vita Inu to the VinuChain ecosystem.",
  "project": "vitainu",
  "logoURI": "https://raw.githubusercontent.com/VinuChain/vinuchain-lists/main/tokens/0x00c1E515EA9579856304198EFb15f525A0bb50f6/0x00c1E515EA9579856304198EFb15f525A0bb50f6.png",
  "website": "https://www.vitainu.org",
  "support": "hello@vitainu.org",
  "github": "https://github.com/vita-inu",
  "twitter": "https://twitter.com/vitainucoin",
  "telegram": "https://t.me/vitainu",
  "discord": "https://discord.gg/vinu",
  "coingecko": "https://www.coingecko.com/en/coins/vita-inu",
  "coinmarketcap": "https://coinmarketcap.com/currencies/vita-inu/",
  "medium": "https://medium.com/vitainu",
  "linkedin": "https://linkedin.com/company/vinufoundation",
  "instagram": "https://instagram.com/vitainucoin",
  "facebook": "https://facebook.com/vitainucoin",
  "reddit": "https://reddit.com/r/vitainu",
  "youtube": "https://youtube.com/c/vitainucoin",
  "redFlags": [
    {
      "severity": "low",
      "description": "Contract not verified on explorer",
      "evidence": "https://mainnet.vinuexplorer.org/address/0x00c1E515EA9579856304198EFb15f525A0bb50f6",
      "reportedDate": "2024-01-15"
    }
  ]
}
```

## Field Rules

The README lists the [required](../README.md#required-json-fields) and
[optional](../README.md#optional-fields) fields. The exact URL format of each link is in
[`schemas/token.schema.json`](../schemas/token.schema.json). `npm run capture:codehashes` fills in
`codeHash`, and `implCodeHash` for a proxy.

## Validation

Before submitting, validate your token file:

```bash
npm install
npm run validate
```

It checks the directory name, logo format, schema and address checksum. On one chain,
each address and symbol must be unique. The same rule applies in the package build.

The checks also compare symbols and names without regard to case or spaces. They treat
`l`, `I` and `1` as equal, and `O` and `0` as equal. For example, `VIN` and `VLN` collide.

After reviewing a legitimate pair, a maintainer can list **both spellings** in
`tokens/symbol-collisions.allowlist.json`. Use the chain ID, uppercase symbols and lowercase
names. Keep the original spaces. For example, these entries allow `VIN` and `VLN` on chain
207 and permit the name `Example Token` to repeat on that chain.

```json
{ "symbols": ["207:VIN", "207:VLN"], "names": ["207:example token"] }
```

Permission applies to the spelling on that chain, including later repeats of the same name.
An identical symbol can never repeat on one chain because the package indexes tokens by symbol.
This file applies only to local tokens. External tokens have no exceptions.

## Common Mistakes to Avoid

1. **Missing logo file**
   ```
   ❌ tokens/0xAddress/0xAddress.json (only)
   ✅ tokens/0xAddress/0xAddress.json + 0xAddress.png
   ```

2. **Wrong directory structure**
   ```
   ❌ tokens/vinu/0xAddress.json
   ✅ tokens/0xAddress/0xAddress.json
   ```

3. **Filename doesn't match directory**
   ```
   ❌ tokens/0xAddress/token.json
   ✅ tokens/0xAddress/0xAddress.json
   ```

4. **Address not checksummed**
   ```
   ❌ "address": "0x00c1e515ea9579856304198efb15f525a0bb50f6"
   ✅ "address": "0x00c1E515EA9579856304198EFb15f525A0bb50f6"
   ```

5. **Address mismatch**
   ```json
   // Directory: tokens/0x00c1E515EA9579856304198EFb15f525A0bb50f6/
   {
     "address": "0xDifferentAddress"  // ❌ Must match directory!
   }
   ```

## Getting Help

- Check existing tokens for examples
- Run validation and read error messages
- Open an issue if you need assistance

---

For more information, see the [README.md](../README.md).
