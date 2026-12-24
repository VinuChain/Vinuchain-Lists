# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- `@vinu/registry` package: typed, tree-shakeable ESM (`lib/*.mjs` + `.d.mts`) generated
  from the JSON sources by `npm run build`. Exports chain metadata, verified tokens with
  status, the token blacklist, contract addresses per product and generation, `as const`
  ABIs, and VinuSwap fee tiers, tick spacings, role-keyed deployments, pool blacklist and
  pool init code hash.
- `registry/chains.json`, `registry/token-blacklist.json`, `registry/vinuswap.json` and
  their schemas. The token blacklist holds the VinuSwap frontend's three hidden tokens and the
  VIR look-alike `0x6BC30Ebb…4d00` (`symbol()` VIR, `name()` VinuRepublic) that the
  blacklisted pool pairs with WVC.
- Optional `generation` on contract entries (`current` when omitted, `legacy-YYYY-MM`
  for superseded deployments). The legacy-2024-09 and legacy-2024-06 VinuSwap factory,
  router, position manager and quoter are now listed, with code hashes, and the legacy-2024-06
  position descriptor (legacy-2024-09 has none).
- `npm run validate:package` (schemas, EIP-55 checksums, duplicate symbol and address pairs,
  strict ABI parsing) and `npm run validate:package:live` (read-only: every chain's RPCs probed
  for its own `eth_chainId`, then a comparison with VinuChain mainnet: `eth_getCode`/codeHash, Controller `defaultTickSpacing`, and the
  function selectors of each mainnet contract row's ABI against its deployed dispatcher; testnet
  rows and ABIs with no mainnet row, such as `VinuSwapPool`, `TieredDiscount` and `WETH9`, are
  not compared). The validation, release and npm publish workflows run both live checks with
  a 3000 ms retry backoff (`ONCHAIN_RPC_RETRY_BASE_MS`), and the package live check also with
  3000 ms between requests (`PACKAGE_LIVE_PACE_MS`), because the public RPC answers HTTP 429 at
  the 250 ms defaults. The selector check is a heuristic built on a small abstract interpreter: it
  follows the code's control flow from offset 0, tracks the calldata selector (`CALLDATALOAD(0)
  >> 224`, or the pre-Constantinople `DIV` by `2**224`, pushed or built with `EXP`, masked or
  not), and counts a selector only where that value is compared with it (`EQ`, `SUB`, or for
  `0x00000000` `ISZERO` or the selector itself as the jump condition, as via-IR's optimizer
  emits) and the result decides a jump whose matched side is reachable. A case counts behind
  solc's `calldatasize >= 4` dispatcher guard, on its long side (or, for the `CALLDATASIZE
  ISZERO` test solc before 0.4.18 emits when a contract has more than 5 functions or a fallback,
  on its non-empty side, which includes 1 to 3 bytes); the first guard on a path decides it, so
  a fallback on the short side stays short even if it tests the length again, and a side that
  contradicts an earlier length test (the same guard twice) is dropped as unreachable. On a side
  allowing at most 3 bytes, only a selector whose missing low bytes are zero can match
  (`CALLDATALOAD` pads them), and `LT`/`GT` comparisons of the selector (binary-search splits)
  narrow the selector values a path allows, so a case outside them does not count (a comparison
  no selector passes, such as `sel < 0` or an equality with a constant wider than four bytes,
  never jumps, and a jump condition that is a constant, or is computed from constants by any
  arithmetic, comparison or bitwise opcode (`0x01`–`0x0b` and `0x10`–`0x1d`, `ADD` to
  `SIGNEXTEND` and `LT` to `SAR`, with the EVM's wrap-around, signed and zero-divisor results), is decided; once a stack slot's
  constant has changed more than 64 times at one jump destination in one context (the same
  pushed return addresses on the stack, so calls to a shared helper from different sites are not
  a loop; a constant computed by those operations is data, even when it equals a jump
  destination, except an `AND` that leaves a pushed one unchanged, as legacy solc's
  internal-function mask does, keeping the pushed one when both operands are equal), it reads as
  unknown there from then on, so loop counters converge (an arrival already seen at that jump
  destination ends before it counts as a change; arrivals and executed states are recorded
  apart), and changes are counted per slot, so an inner loop's iterations do not count against
  an outer loop's counter, which changes at the inner head only once per outer iteration and
  widens there only after more than 64 outer iterations in all), and a selector a failed case
  has ruled out does not match a later case; a side on which no selector is left (counting those
  ruled out) is not followed, and neither is the guard's short side, where no case can count.
  Paths that rejoin share one state (constants keyed by value, and a jump-destination value also
  by whether it was pushed, a return address or computed, since that decides its widening
  context), which runs again only when a path does not rule out every selector all earlier
  ones did (their intersection shrinks), so the work is no
  longer exponential in the subsets of failed cases (it can still grow quadratically in the
  number of cases). With no guard, a case counts only when the selector was read and extracted
  before any conditional jump (a jump on a constant is a `JUMP` or none, so it is not one) (solc
  before 0.4.18 emits no guard for 5 or fewer functions and no fallback). The matched side of a
  case is a function body and is not followed, so a comparison in a body (including one that
  re-reads `msg.sig`), in a fallback beside real functions, or in code that is never jumped to
  (a factory's embedded child code) does not count; a function whose body only reverts counts
  like any other. Known limits: a contract with no functions whose fallback compares `msg.sig`
  the way a dispatcher does (a payable one reading it first thing, one that tests the length
  itself, or one in a contract with `receive()`, whose own empty-calldata check acts as the
  guard) reads as having those functions; a contract that dispatches only from its fallback
  (OpenZeppelin's TransparentUpgradeableProxy admin functions) reads as having none, unless its
  fallback has the dispatcher shape just described; a fallback's `msg.sig` filter behind the
  guard reads as a function when every function case before it was on a value that may be the
  selector (a calldata word at a lost offset, or shifted by a lost amount), since that case's
  no-match side may still be the dispatcher (tracked in #126); a condition the check cannot evaluate
  (`CALLVALUE`, storage, or a widened constant) takes either side each time it is tested, so a
  case reachable only under contradictory outcomes of the same value can count; a constant
  widens when it changes more than 64 times at one jump destination in one context, whether it
  is a loop counter (counting every entry to the loop, so an inner loop of 10 run 10 times
  widens) or a value reaching it by many paths (and a jump destination that has had more than
  256 distinct stacks, once a quarter of the step budget is used, is crowded: from then on a
  constant other than an internal call's pushed return address (a pushed value on the stack when
  a jump ran and that equals the next jump destination in the code after the jump), an unknown,
  a calldata read or a length test that differs there more than 16 times reads as unknown, and
  past 16 patterns of how the same values' jump destinations were made, further ones merge, so a
  widening context further on can lose a case), and then a case that depends on it can count
  although it is unreachable, and when a lost value (a widened one, or one computed from it;
  arithmetic and comparisons on constants are evaluated as the EVM does) decides the
  selector (the selector's mask, or the calldata word it is extracted from, which a widened
  number never is; a lost number compared with it, which with no guard, on a selector
  extracted past the entry, counts only when the dispatcher guard may have been lost; a jump
  destination; two calldata values compared with each other, such as two payload fields, a
  field and `msg.sig`, or a raw calldata word and `msg.sig`, are never a case, while a slot that
  widening joined from a calldata word and a number may be either, so it is a lost number; a
  calldata word,
  at a lost offset or not, shifted or divided by a lost amount, such as a fallback's `w >> i` in
  a loop, may be the selector and may be wider than four bytes, so a lost number compared with
  it is lost, a case on it is hidden (masked to four bytes, it no longer equals a wider
  constant; arithmetic on it, such as adding 0 or a further constant shift, leaves a value that
  may still be the selector, and so does the widened word, or a slot that may hold it, shifted
  by 224 bits), and a path keeps going while one still waits for its
  comparison after the selector itself was consumed; the selector compared with a lost number
  may be a case on a lost constant, so its matched side is a possible function body where no
  case counts, while a value that may be the selector compared with one is no dispatcher state,
  so a path before the guard goes on to it; and,
  for only the selectors of the cases it set aside, a case on a word read at a lost offset where
  the dispatcher's cases count (behind the guard or at the unguarded entry) and every case on
  the matched side of a case on such a word, with a guard or without one, which may be a
  function body where no guard counts either (so a `require` on a payload field before the
  dispatcher's cases makes the check incomplete for the functions after it), a case rejected for
  having no guard on the unguarded entry when a lost condition decided its first jump, and every
  case rejected for having no guard (its path goes on past it as fallback code, so later cases
  are recorded too) when the dispatcher guard may have been lost: a length was lost
  (its bound counted down by a loop, also after a `callvalue()` check, or calldatasize or its
  length test widened; an equality with calldatasize is no bound) and a lost condition decided
  a jump before it, while another selector with no case still reads as missing (a word read at a
  lost offset may be a payload field, so it is otherwise a lost number: storing, popping or
  range-testing it neither ends nor narrows the dispatcher, shifted by exactly 224 bits it never
  equals a constant wider than four bytes (EQ is 0 and SUB non-zero; a SUB of it with a
  constant is a full word, so a comparison of that may), and a case on it is followed
  both ways; any value whose largest value is known, four bytes, 1 for a true/false comparison
  result or a range or length test, or a mask's value for a masked unknown or a selector masked
  below four bytes, compared with a larger constant is decided, so a branch no input takes is
  not followed; a SUB or ADD of the selector and any constant, four bytes or wider, is the
  exact difference, in its direction, so `sub(sel, c) == k` is `sel == c + k`, `sub(c, sel) == k`
  is `sel == c - k` and `add(sel, c) == k` is `sel == k - c`, all modulo 2^256; one plus or less
  a constant is another difference, one
  compared with a constant outside the values it can take is decided, and one changed on every
  pass of a loop widens at the loop's head like a constant; for a true/false result t (an EQ or
  ISZERO of the selector, or a range or length test), `eq(t, 0)` and `sub(1, t)` and `lt(t, 1)`
  are its negation, `eq(t, 1)`, `sub(t, 0)`, `gt(t, 0)` and `and(t, 1)` are t, `and(t, 2)` is 0,
  and `sub(t, 1)` (the optimizer's `add(t, not(0))`) is 0 or all ones, non-zero exactly when t
  is 0, and in general any arithmetic of t with constants is evaluated for t true and t false
  (`eq(sub(2, t), 1)` is t, `and(sub(lt(calldatasize(), 4), 1), 2)` is the guard's long side);
  `lt(x, 0)` is false and `and(x, 0)` is 0; a byte is at most 255, and 0 at index 32 or more, and
  the selector's bytes 0 to 27 are 0, and so are the bytes a right shift of the word filled
  with zeros, while a byte below the selector's bits is payload; the word shifted by 256 bits or
  more is 0; a range of one
  value is that value; a masked value derived from the selector, less or plus
  a constant, keeps its bounds when it cannot wrap, so a comparison outside them is decided; the
  word shifted by constants that add up to 224 bits, a zero shift included, is the selector;
  arithmetic that leaves the selector or the word as it is, such as `shr(0, sel)`,
  `sar(0, calldataload(0))` or `sub(calldataload(0), 0)`, keeps it; a value computed only from
  the held selector and constants in a way the check does not model (`mul(sel, 3)`, a bit test
  such as `eq(and(sel, 1), 0)`) makes a jump on it lost where a case would count (behind the
  guard or at the unguarded entry; elsewhere with no guard only if the guard may have been lost,
  so a fallback's own `msg.sig % 3` test is not), the cases behind it hidden and the result
  incomplete, never present or missing; so do the optimizer's reads of the selector's high bits
  from the word (`shr(240, calldataload(0))`, a division by 2^240, `byte(0, calldataload(0))`)
  and its tests of the word against constants (`mul(sel, 4)` as `and(shr(222, w), 0x3fffffffc)`,
  `lt(w, c)`, a mask of its high bytes), where a jump sends both sides on as possible bodies, so
  the cases behind it are hidden (a dispatcher that tests only the word's high bits, with no
  extracted selector, still reads missing: #126); a jump to a destination computed from the
  selector, a two-valued value or a range; any operation that meets a value derived from the
  selector, or a comparison of it, with a lost number (at f6e445c the path ended there as the
  fallback, with nothing marked, and 42 of 144 Hardhat-checked shapes missed a live function);
  and a word read at a lost offset, changed by a constant on every pass of a loop, widens to a
  number that may be the selector plus a lost amount, which, compared with a constant or tested
  for zero, decides a jump only as a value derived from the selector does: the cases behind it
  hidden, and behind the guard the result lost); or arithmetic, other than the dispatcher's
  own operations, on a lost value that reaches the selector, a case or a range, while
  arithmetic that does not continues (of the dispatcher's operations, `EQ`, `SUB` and `AND`
  of the selector and a lost number are lost, `DIV` and `SHR` only on the selector's word,
  and `LT`/`GT` against a lost bound leave the jump undecided, both sides followed; each,
  like other arithmetic, loses a length when it combines calldatasize with a lost value before
  any guard, as a shift of calldatasize by a loop's counter does); a shift counted
  down by a loop of more than 64 iterations, say; a fallback's own loops, which lose no length
  and decide no dispatcher case, do not count)
  a function can read as missing, and the check then reports itself incomplete (below); a
  selector, shift or compared constant passed through memory or storage is not modelled, so its
  case reads as missing (solc never does this), and so does a selector compared in its high bits
  (`and(calldataload(0), shl(224, 0xffffffff))` against `shl(224, c)`) or extracted again after
  the first was popped (a range check, then a fresh extraction, with the optimizer off), or read
  at a lost offset after a branch with no guard and compared with a lost value while the guard
  was lost too (a `callvalue()` check, then a loop counting both), or stored before the guard,
  or compared in a case before the guard after a `callvalue()` check and a loop, or computed by
  arithmetic other than an identity or an ADD or SUB of a constant (a MUL, say) on a word read
  at a lost offset (all hand-written, tracked in #126); a jump whose destination is unknown but not lost
  (computed from values the check does not model) ends the path, so cases behind it read as
  missing; and a function
  the optimizer compiles away (solc 0.8.28 via-IR drops a revert-only function into the
  fallback's revert) reads as missing. An analysis that exceeds its step budget (a step on a
  stack deeper than 15 items costs more) or its memory budget (150 million characters of
  state held at once, a measure rather than bytes: every program tried stayed under 800 MB),
  or in which a lost value decided the selector (above; a value the check never models,
  such as `callvalue()`, memory, storage or a call's result, does not count) while an ABI function reads as missing
  across all the codes checked, or whose set-aside cases include a missing function's selector, is reported as "selector check incomplete", never as missing
  functions; the unmodelled and hand-written shapes above are not detected, and read as missing. A proxy is checked against its shell
  and EIP-1967 implementation together, using the bytes whose code hashes were just checked, read
  once, so an upgrade between two reads cannot make the two checks cover different code.
- `requireContract(project, name, filter)`: like `getContract`, but throws when the row is
  absent, for consumers that must not run with a missing address.
- `contracts/vinuearn`: the four VinuEarn staking pools, with the `VinuEarnInitializable`
  source and ABI from VinuChain/VinuEarn.
- `contracts/vns/ETHRegistrarControllerPrePause`: the registrar controller source and ABI
  from before the F3 pause change, now the artifact of the three superseded testnet
  controllers (Legacy, Previous, Retired), whose deployed dispatchers match it exactly.
- VinuSwap fee tiers record `tickSpacing.current` for every tier: a number is the
  Controller's default for new pools, `0` means it has none (`createStandardPool` reverts).
  An absent generation means the spacing was not recorded; `getTickSpacing` returns
  `undefined` for it rather than reporting the tier unavailable. The `FeeTier` type makes
  `tickSpacing.current` a required number. Generation tags must name a real month
  (`legacy-YYYY-01` to `-12`).
- `docs/consumers.md`: migration map for VinuSwap-Frontend.
- Manual `publish-npm.yml` workflow (dry run by default). A read-only check job validates, tests
  and packs; a separate publish job, the only one with an OIDC token, runs only for a real publish
  from main in the `npm` environment (restrict its deployment branches to main). It publishes with
  npm trusted publishing (OIDC, npm 11.5.1 or later, no secret) or, until that is set up, a
  granular access token in that environment's `NPM_TOKEN` secret.

### Changed

- `contracts/vinufinance`: the four `BasePool` rows were VinuEarn staking pools (their
  bytecode has every `VinuEarnInitializable` selector and none of `BasePool`'s). They moved
  to `contracts/vinuearn`, and the ten pools the VinuFinance Controller has whitelisted
  (`getProposal` action 2, executed, `poolWhitelisted`) replace them, each with its code hash.
- `contracts/vinuchain/NodeDriverAuth`: the ABI and source described an undeployed
  time-locked version (17 of 34 functions absent on chain). The ABI is replaced with the
  deployed one, and `NodeDriverAuth.sol` and `NodeDriver.sol` are now the complete flattened
  upstream source they were compiled from, which compiles on its own (solc 0.5.17, optimizer
  200 runs, istanbul) to runtime bytecode equal to the code at `0xD100ae…0000` and
  `0xd100A01E…0000` apart from the metadata hash.
- `scripts/deploy-vns-oracle-stack.js` writes `generation` on every Legacy and Previous
  row, dated from the archived contract's deployment block or transaction, and pins each
  row's `codeHash` to its own address. All archived rows are dated and hashed before the
  first transaction; a row that moves to a new address never keeps the old contract's
  hash, a curated `artifact` survives a rerun for the same deployment, and every row it
  writes carries the verified target `chainId`. Newly inserted rows pass the schema once
  their `codeHash` is pinned: if the just-deployed code cannot be read after three tries,
  the row is written without one (the transactions are already on chain), the schema
  rejects it, and `npm run capture:codehashes` pins it from the live code. Rows
  are found by chain and name, so a same-name row on another chain is never overwritten or
  read.
- Testnet `VNSRegistrarController` is the pause-enabled `0x67f98d…1695` (the F3 swap);
  `0x313b4C…Db14` is archived as `RetiredVNSRegistrarController`. The superseded testnet
  Quota proxy and `QuotaContract` are tagged `legacy-2024-04`.
- Package renamed from `vinuchain-lists` to `@vinu/registry`; the published files no
  longer include `scripts/` or the VNS hardhat project (`contracts/vns/source`,
  `contracts/vns/abis`).
- Duplicate contract-name warnings are scoped per chain and generation.
- CI and publishing set `package-manager-cache: false` on `actions/setup-node`: the
  `devEngines.packageManager` field would otherwise turn npm caching on, including in the
  publish job. The VNS oracle workflows keep their explicit `cache: 'npm'`.

## [1.1.0] - 2026-01-03

### Added

#### Logo File Requirement
- **BREAKING:** Token submissions now require a logo file (`{address}.png/jpg/webp`)
- New `logo-validator.js` module validates:
  - Logo file existence (required)
  - File size limits (warning >100KB, error >500KB)
  - Magic byte validation (file content matches extension)
- 23 new unit tests for logo validation
- Downloaded logos for all 7 existing tokens from their `logoURI` URLs

#### Documentation Updates
- Updated README.md with logo requirements and specifications
- Updated token submission issue template (logo now required)
- Updated `tokens/EXAMPLE.md` with logo file documentation
- Updated token schema description to note logo requirement

### Changed
- Token validation now checks for logo file before validating other fields
- `logoURI` field is now optional (physical logo file is required instead)

## [1.0.0] - 2025-11-23

### Added

#### Tokens Registry
- 7 initial tokens migrated from tokens-list
  - VINU (Vita Inu)
  - WVC (Wrapped VC)
  - USDT@VinuChain
  - ETH@VinuChain
  - VIN (VINUHUB)
  - BTC@VinuChain
  - VIR (VinuRepublic)
- Token schema with optional "project" field for cross-referencing
- Address-based folder structure: `tokens/{address}/{address}.json`

#### Contracts Registry
- VinuSwap example project with 6 contracts
  - Controller, Factory, Router, PositionDescriptor, PositionManager, Quoter
- Project-based folder structure: `contracts/{project-slug}/`
- Contract metadata in `info.json`
- Source code files (`.sol`)
- ABI files (`_abi.json`)
- Contract schema for project validation

#### Validation
- Unified validation script for both tokens and contracts
- EIP-55 checksum validation
- Schema validation with AJV
- Cross-reference validation (tokens ↔ projects)
- Duplicate address detection
- Contract file existence verification
- ABI format validation

#### Automation
- GitHub Actions workflow for automated validation
- PR comment automation
- JSON format checking

#### Documentation
- Comprehensive README.md
- Issue templates:
  - Token submission form
  - Contract project submission form
  - Bug report template
- CODE_OF_CONDUCT.md
- LICENSE (MIT)
- CHANGELOG.md

### Changed
- Merged tokens-list and contracts-list into unified vinuchain-lists repository
- Removed chain ID prefix from contract structure (VinuChain only)
- Simplified directory structure for better organization

### Security
- EIP-55 checksum validation for all addresses
- HTTPS-only URL validation
- Input validation through JSON schemas
- Maximum string length constraints to prevent DoS
- Symbol format validation (uppercase alphanumeric)

[1.0.0]: https://github.com/VinuChain/vinuchain-lists/releases/tag/v1.0.0
