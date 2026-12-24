#!/usr/bin/env node

/**
 * `prepare` hook: builds lib/ so a git dependency install
 * (`github:VinuChain/Vinuchain-Lists#<sha>`) gets a usable package.
 *
 * This repo's own CI sets VINU_REGISTRY_SKIP_PREPARE=1 on `npm ci`, so a broken
 * submission fails at its named validation step instead of inside
 * "Install dependencies", and the scheduled oracle jobs do not depend on the
 * package build. `npm pack` / `npm publish` still build through `prepack`.
 */

if (process.env.VINU_REGISTRY_SKIP_PREPARE === '1') {
  console.error('prepare: VINU_REGISTRY_SKIP_PREPARE=1, skipping the @vinu/registry build');
} else {
  require('./build-package').main();
}
