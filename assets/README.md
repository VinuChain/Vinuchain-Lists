# Assets

| File | Origin |
|---|---|
| `vc.png` | The VinuChain icon, the native VC logo (`nativeCurrency.logoURI` in `registry/chains.json`). Made from the icon that ethereum-lists lists in `_data/icons/vinuchain.json`: IPFS `bafybeiderli6uaaxk7eboyf7g4abnybgrkbglmqbkmf25z57ode7zdzmvy`, 613x613, sha256 `5512ed17964e5475a7ab93fa15cfdc9ec8a25dde0c2d6671ec496e4959e2ab31`. Resized to 256x256 with a colour palette, sha256 `21f450d9a5e7091f0368e1f5520c382dd91c07c16c804fac3185301c43a2370b`. |
| `apps/vinuswap.png` | VinuSwap's own app icon, https://vinuchain.vinuswap.org/icon-512.png, resized to 256x256. |
| `apps/vinunft.png` | The VinuNFT mark, https://www.vinuchain.org/images/vinunft.svg, drawn at 256x256. Mostly black on a transparent background. |

`npm run validate:package` checks that a chain's logo is a PNG, JPEG or WebP file
in this repository, of at most 100 KB. For an app's logo it allows PNG or WebP only, and also
checks that the image is square and at least 64 px.
