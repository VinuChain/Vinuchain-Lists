/**
 * Checks for the @vinu/registry package model (see scripts/package/load-registry.js).
 *
 * Off-chain (checkRegistry): JSON Schema for the registry/*.json sources, EIP-55
 * checksums on every address the package exports, duplicate symbol and address
 * pairs, and that every ABI parses. The build refuses to emit a package that
 * fails these.
 *
 * Live (checkRegistryLive, read-only): compares what the package exports with
 * VinuChain mainnet (chain 207). Every contract, the chain's multicall3 and the
 * blacklisted tokens and pools must have code, pinned codeHashes must match
 * eth_getCode (a proxy's implementation found through its EIP-1967 slot with eth_getStorageAt), every listed RPC of every chain must answer that chain's eth_chainId
 * (an unreachable testnet RPC is a warning), and the current
 * Controller's defaultTickSpacing must agree with the current fee tiers, and each
 * mainnet contract row's ABI must describe its deployed bytecode: fewer than half
 * of the ABI's function selectors in the code's dispatcher is an error (wrong ABI
 * or wrong address); any missing selector is a warning. This is heuristic
 * evidence (see selectorCoverage), and only ABIs attached to a mainnet row are
 * compared.
 * Testnet (206) entries are covered by `npm run validate:onchain` and skipped here.
 */

const fs = require('fs');
const path = require('path');
const Ajv = require('ajv');
const addFormats = require('ajv-formats');
const { getAddress, Fragment, id: keccakId, AbiCoder } = require('ethers');

const { safeReadJSON } = require('../utils/safe-json');
const { CURRENT } = require('../package/load-registry');

const MAINNET = 207;

const SOURCES = [
  ['registry/chains.json', 'schemas/chains.schema.json'],
  ['registry/token-blacklist.json', 'schemas/token-blacklist.schema.json'],
  ['registry/vinuswap.json', 'schemas/vinuswap.schema.json'],
];

// Token and contract entries reuse the schemas validate.js applies, so the
// loader never sees malformed input even when this runs on its own.
function entrySources(root) {
  const out = [];
  const tokensDir = path.join(root, 'tokens');
  if (fs.existsSync(tokensDir)) {
    for (const d of fs.readdirSync(tokensDir).filter(d => d.startsWith('0x'))) {
      out.push([`tokens/${d}/${d}.json`, 'schemas/token.schema.json']);
    }
  }
  const contractsDir = path.join(root, 'contracts');
  if (fs.existsSync(contractsDir)) {
    for (const slug of fs.readdirSync(contractsDir)) {
      if (fs.existsSync(path.join(contractsDir, slug, 'info.json'))) {
        out.push([`contracts/${slug}/info.json`, 'schemas/contract.schema.json']);
      }
    }
  }
  return out;
}

function checkSchemas(root) {
  const ajv = new Ajv({ allErrors: true, strict: false });
  addFormats(ajv);
  const errors = [];
  const compiled = new Map();
  for (const [source, schema] of [...SOURCES, ...entrySources(root)]) {
    if (!compiled.has(schema)) compiled.set(schema, ajv.compile(safeReadJSON(path.join(root, schema))));
    const validate = compiled.get(schema);
    if (!validate(safeReadJSON(path.join(root, source)))) {
      for (const e of validate.errors) {
        errors.push(`${source}${e.instancePath || ''}: ${e.message}`);
      }
    }
  }
  return errors;
}

// Every address the package exports, with a label for error messages.
function exportedAddresses(model) {
  const out = [];
  for (const chain of model.chains) {
    for (const [key, c] of Object.entries(chain.contracts)) {
      out.push({ label: `chain ${chain.id} contracts.${key}`, address: c.address });
    }
  }
  for (const t of model.tokens) out.push({ label: `token ${t.symbol}`, address: t.address });
  for (const t of model.blacklistedTokens) {
    out.push({ label: `blacklisted token ${t.symbol}`, address: t.address });
    if (t.impersonates) out.push({ label: `blacklisted token ${t.symbol} impersonates`, address: t.impersonates });
  }
  for (const [slug, p] of Object.entries(model.projects)) {
    for (const c of p.contracts) {
      out.push({ label: `${slug}/${c.name} (${c.generation})`, address: c.address });
    }
  }
  for (const p of model.vinuswap.poolBlacklist) out.push({ label: 'blacklisted pool', address: p.address });
  return out;
}

function checkChecksums(model) {
  const errors = [];
  for (const { label, address } of exportedAddresses(model)) {
    let expected;
    try {
      expected = getAddress(String(address).toLowerCase());
    } catch (e) {
      errors.push(`${label}: not an address: ${address}`);
      continue;
    }
    if (address !== expected) errors.push(`${label}: ${address} is not EIP-55 checksummed (expected ${expected})`);
  }
  return errors;
}

function checkDuplicates(model) {
  const errors = [];
  const seen = (map, key, label) => {
    if (map.has(key)) errors.push(`${label} duplicates ${map.get(key)}`);
    else map.set(key, label);
  };

  const chainIds = new Map();
  const chainKeys = new Map();
  for (const c of model.chains) {
    seen(chainIds, String(c.id), `chain ${c.key} id ${c.id}`);
    seen(chainKeys, c.key, `chain key ${c.key}`);
  }

  const tokenAddr = new Map();
  const tokenSymbol = new Map();
  for (const t of model.tokens) {
    seen(tokenAddr, `${t.chainId}:${t.address.toLowerCase()}`, `token ${t.symbol} ${t.address}`);
    seen(tokenSymbol, `${t.chainId}:${t.symbol}`, `token symbol ${t.symbol} on ${t.chainId}`);
  }

  const blacklisted = new Map();
  for (const t of model.blacklistedTokens) {
    const key = `${t.chainId}:${t.address.toLowerCase()}`;
    seen(blacklisted, key, `blacklisted token ${t.address}`);
    if (tokenAddr.has(key)) errors.push(`blacklisted token ${t.address} is also a verified token (${tokenAddr.get(key)})`);
    if (t.impersonates && !tokenAddr.has(`${t.chainId}:${t.impersonates.toLowerCase()}`)) {
      errors.push(`blacklisted token ${t.address} impersonates ${t.impersonates}, which is not a verified token`);
    }
  }

  // An address names one contract per chain, whichever project lists it. A
  // token's own contract (e.g. vitainu/VitaInu) legitimately repeats its token row.
  const contractAddr = new Map();
  for (const [slug, p] of Object.entries(model.projects)) {
    for (const c of p.contracts) {
      seen(contractAddr, `${c.chainId}:${c.address.toLowerCase()}`, `${slug}/${c.name} ${c.address}`);
    }
  }

  const pools = new Map();
  for (const p of model.vinuswap.poolBlacklist) {
    const key = `${p.chainId}:${p.address.toLowerCase()}`;
    seen(pools, key, `blacklisted pool ${p.address}`);
    if (contractAddr.has(key)) errors.push(`blacklisted pool ${p.address} is a registry contract (${contractAddr.get(key)})`);
  }

  const fees = new Map();
  for (const t of model.vinuswap.feeTiers) seen(fees, String(t.fee), `fee tier ${t.fee}`);
  return errors;
}

function checkAbis(model) {
  const errors = [];
  for (const [slug, abis] of Object.entries(model.abis)) {
    for (const [name, abi] of Object.entries(abis)) {
      if (!Array.isArray(abi) || abi.length === 0) {
        errors.push(`${slug}/${name}_abi.json: ABI must be a non-empty array`);
        continue;
      }
      // Fragment.from per entry, not new Interface(abi): Interface skips a
      // fragment it cannot parse with a console warning instead of throwing.
      abi.forEach((entry, i) => {
        try {
          Fragment.from(entry);
        } catch (e) {
          errors.push(`${slug}/${name}_abi.json: does not parse: entry ${i}: ${e.shortMessage || e.message}`);
        }
      });
    }
    for (const c of model.projects[slug].contracts) {
      if (!abis[c.artifact]) errors.push(`${slug}/${c.name}: no ABI ${c.artifact}_abi.json`);
    }
  }
  return errors;
}

function checkVinuswap(model) {
  const errors = [];
  const { deployments, contractRoles, feeTiers } = model.vinuswap;
  const current = deployments[CURRENT];
  if (!current) return ['vinuswap: no current deployment'];
  for (const role of Object.keys(contractRoles)) {
    if (!current[role]) errors.push(`vinuswap current deployment has no ${role} (${contractRoles[role]})`);
  }
  for (const tier of feeTiers) {
    if (tier.tickSpacing[CURRENT] === undefined) {
      errors.push(`vinuswap fee tier ${tier.fee}: tickSpacing has no ${CURRENT} entry (record 0 if the Controller has no default)`);
    }
    for (const generation of Object.keys(tier.tickSpacing)) {
      if (!deployments[generation]) {
        errors.push(`vinuswap fee tier ${tier.fee}: generation ${generation} has no contracts`);
      }
    }
  }
  return errors;
}

/**
 * The selectors the contract's function dispatcher branches on. Heuristic, but
 * driven by data flow rather than byte patterns: a small abstract interpreter runs
 * the code from offset 0 along constant jumps (both sides of a JUMPI whose condition it
 * cannot decide; see below for the sides it rules out), tracking
 * one value: the calldata selector, `CALLDATALOAD(0) >> 224`, or on pre-Constantinople
 * targets `CALLDATALOAD(0) / 2**224` (the divisor pushed or built as `2 ** 0xe0`,
 * optionally masked with `0xffffffff`). A selector counts only when that value is
 * compared with a constant of at most 4 bytes (EQ, SUB, or for 0x00000000 ISZERO or the
 * selector itself as a jump condition, as via-IR's optimizer emits)
 * and the result decides a JUMPI. The side of the JUMPI where the selector matched
 * must be reachable: for a case that jumps on a match, the target must be a valid
 * JUMPDEST; a case that jumps on a mismatch matches on its fall-through, whatever
 * its target. What the matched side does is not examined, so a function whose body
 * only reverts counts like any other.
 *
 * Dispatch state is tracked per branch: the matched side of a case is a function
 * body, and the path ends there, so nothing a body does (`x == 0xcc7a262e`, or
 * `uint32(msg.sig) == 0xcc7a262e` extracting the selector again) can count. The
 * other side continues the dispatcher. Once the selector exists, a path continues
 * only through dispatcher instructions (stack ops, comparisons, jumps) and while
 * the selector is still on the stack; the first other instruction, or the selector
 * being popped, is the fallback, and the path ends there.
 *
 * Where cases count. solc 0.4.18 and later guard the dispatcher with a `calldatasize >=
 * 4` test (`PUSH1 4 CALLDATASIZE LT` jumping away, or via-IR's `... LT ISZERO` jumping
 * in, in any of their LT/GT forms). Before 0.4.18, solc tests `CALLDATASIZE ISZERO`
 * instead when the contract has more than 5 functions or a fallback, and emits no guard
 * otherwise; that test's short side is empty calldata only, so its long side takes 1 to
 * 3 bytes too. The first such guard on a path decides it for good: cases count only on
 * its long side, and the short side, where solc puts the fallback, stays short even if
 * the fallback tests the length again. Each length test also narrows the calldata
 * lengths a path allows, and a side that contradicts an earlier test (the same guard
 * twice) is dropped as unreachable. On a side that allows at most 3 bytes, CALLDATALOAD
 * pads the missing selector bytes with zeros, so only a constant with those low bytes
 * zero can match. Comparisons of the selector with a constant by LT or GT (solc's
 * binary-search splits) likewise narrow the selector values a path allows, and a case
 * outside them, or a direct zero-selector test after zero was ruled out, does not count.
 * With no guard (solc before 0.4.18, 5 or fewer functions and no fallback), the selector
 * is extracted first thing, so on a path with no guard a case counts only when its
 * selector was extracted before the path took any conditional jump (a JUMPI on a
 * constant is not one: it is a JUMP, or no jump). Anything else (the selector read after
 * a branch with no guard, such as a fallback behind a `callvalue` check) is fallback
 * code and does not count. Limits, both ways: a contract with no functions whose
 * fallback compares `msg.sig` the way a dispatcher does (a payable one reading it first
 * thing, one that tests the length itself first, or one in a contract with `receive()`,
 * whose own empty-calldata check acts as the guard) reads as having those functions; and
 * a contract that dispatches only from its fallback behind a guard's short side, or
 * after a branch (OpenZeppelin's TransparentUpgradeableProxy admin functions), reads as
 * having none, unless its fallback has the dispatcher shape just described. So does a
 * fallback's `msg.sig` filter behind a guard when every function case before it was on a
 * value that may be the selector (a word read at a lost offset, or shifted by a lost amount):
 * the no-match side of such a case may still be the dispatcher, so the filter counts (Opus
 * R34-4; hiding it would make a real dispatcher after such a filter incomplete). An unknown
 * condition (CALLVALUE, storage, or a widened constant, below) takes either side
 * independently each time it is tested, so a case reachable only under contradictory
 * outcomes of the same value can count. A constant that changes more than WIDEN_AFTER
 * times at one jump destination in one context reads as unknown there: a loop counter,
 * counting every entry to the loop (so an inner loop of 10 run 10 times widens), or a
 * value reaching it by many different paths. A jump destination that has had more than
 * WIDEN_STATES distinct stacks (constants by value, and a jump-destination value by how
 * it was made too; a new range or exclusion set is not a new stack) once the
 * analysis has used a quarter of its budget is crowded: from then on a constant (except
 * a return address: a pushed value that was on the stack when a JUMP or JUMPI ran and
 * that equals the next JUMPDEST in the code after the jump; data equal to that JUMPDEST
 * while such a jump runs counts as one, which can only cost steps), unknown, calldata
 * read or length test that differs there more than CROWDED_CHANGES (16) times reads as
 * unknown (independent branches would otherwise double the stacks each time), and once
 * the values arriving there have come in more than KIND_VARIANTS patterns of how their
 * jump-destination values were made, further patterns merge with each other (return
 * addresses kept apart), so a widening context further on can lose a case. Crowding
 * widens like any widening, and since it waits for the budget, a smaller budget crowds
 * sooner. A case that depends on a widened value can then count although it is
 * unreachable. Arithmetic and comparisons on constants are evaluated (`add(2, 2)`,
 * `exp(0x100, 0)`), so a loop over the code's own constants (`add(i, not(0))`) widens
 * like any loop counter. A widened value and any value computed on the stack from one are
 * marked as lost (unlike a value the analysis never models, such as `callvalue()`,
 * memory, storage or a call's result), and keep where they came from: a widened number,
 * the widened `calldataload(0)` word, or a calldata word read at a lost offset (Codex WH-AI
 * R32b). When a lost value decides the selector, a function can read as missing from the set,
 * but the result is `lost` or the selector is `hidden` (below). Lost, for every selector:
 * the selector's mask, or the calldata word it is extracted from (a widened number is never
 * that word); a lost number compared with it (with no guard, on a selector extracted past
 * the entry, which could not be a counted case, only when the dispatcher guard may have been
 * lost: Opus R33-1), which may be a case on a lost constant, so its matched side is a possible
 * function body where no case counts (Codex WH-AI R35 5; a value that may be the selector
 * compared with one is no dispatcher state, so a path before the guard goes on to it: Codex
 * WH-AI R36 2); a jump destination; a selector read
 * at a lost offset compared with a lost number where the dispatcher's cases count, a possible
 * body included (Opus R34-1); or arithmetic (below). Two calldata values compared with each
 * other (two payload fields, a field and `msg.sig`, or a raw calldata word and `msg.sig`) are
 * never a case and lose nothing (Opus R33-2, Codex WH-AI R35 6); a slot that widening joined
 * from a calldata word and a number may be either, so it is a lost number (Codex WH-AI R36 3).
 * A calldata word shifted or
 * divided by a lost amount (`w >> i` in a loop), at a lost offset or not, may be the selector
 * and may be wider than four bytes (Codex WH-AI R35 2): a lost number compared with it is
 * lost, a case on it is hidden, and it is otherwise a lost number (Opus R33-5); masked to four
 * bytes it stays so, but no longer equals a wider constant (Codex WH-AI R36 4); masked more widely,
 * or shifted again by a lost amount, it stays one (Opus R36-2); arithmetic on it (adding 0, a
 * further constant shift) leaves a value that may still be the selector (Codex WH-AI R37b 1);
 * and the widened word, or a slot that may hold it,
 * shifted by 224 bits or a lost amount is one too, so a case on it is hidden (Codex WH-AI R37b 5).
 * A value whose largest value is known (four bytes; 1 for a true/false comparison result; a
 * mask for a value the analysis does not model, masked) compared with a larger constant (EQ,
 * SUB, LT, GT) is decided, so a branch no input takes is not followed (Codex WH-AI R37b 2 to
 * 4, R38 3, 5, Opus R36-2; a range or length test, and the selector masked below four bytes,
 * have one too). A comparison result records whether it is true/false (EQ, ISZERO), the
 * difference sel - c (SUB, and ADD of any constant, the optimizer's form of SUB: Opus R36-2,
 * Codex WH-AI R38 2), or the reversed difference c - sel (Codex WH-AI R38 1, Opus R37-1). A
 * difference equal to k is the selector equal to c + k (c - k when reversed), modulo 2**256,
 * and a difference plus or less a constant is another one. Any arithmetic of one true/false
 * result (or of such a two-valued value) with constants only is evaluated for both of its
 * values (`V:`), so a result compared, shifted, masked, added or subtracted is folded back
 * to the comparison, its negation, or a constant (Codex WH-AI R37b 6, R38 3, 4, R40 1, Opus
 * R37-3, R39-1). The selector masked below four bytes is a bound derived from it (`B:..:s`),
 * and that bound plus or less a constant a range (`X:`), which is decided when it excludes
 * or is only 0 (Codex WH-AI R39 3, R40 1). Any other arithmetic on the selector, or on a value
 * derived from it, and constants only gives a value derived from it (`T`), and so do the
 * optimizer's reads of its high bits from the word (`shr(240, calldataload(0))`, a division
 * by 2**240, `byte(0, calldataload(0))`: Opus R39-2): a jump on one where the dispatcher's
 * cases count, or a jump to one, makes the result `lost`, so the cases behind it read as
 * incomplete, never as present or as silently missing (Codex WH-AI R39 3, 5, R40 3, 4, Opus
 * R39-3). This is not precise for bit and byte tests: a hand-written dispatcher that tests
 * a bit of the selector before its cases reads as incomplete (#126). Arithmetic that leaves
 * the selector as it is (`shr(0, sel)`, `sar(0, sel)`, `add(sel, 0)`, `sub(sel, 0)`,
 * `mul(sel, 1)`, `and(sel, not(0))`) keeps it (Opus R36-2, Codex WH-AI R40), and the word
 * shifted by constants that add up to 224 bits is the selector (Codex WH-AI R38 6). While such a
 * value, or a selector already shifted from a word read at a lost offset (`S:w`, `S:x`), waits
 * for its comparison after the selector itself was consumed (a second extraction), the path
 * goes on, past the dispatcher's own cases: none counts from there (Codex WH-AI R35 1, Opus
 * R34-2). A raw word read at a lost offset and shifted only later, or a fresh extraction after
 * the selector was consumed, still ends the path (Opus R35-3; tracked in #126). Hidden,
 * only for the selectors of the
 * cases set aside: a case on a word read at a lost offset where the dispatcher's cases count,
 * behind the guard or at the unguarded entry (Codex WH-AI R33b 1 to 3, Opus R32-2), and every
 * case on the matched side of a case on such a word, with a guard or without one, which may
 * be a function body where no case or guard counts (Opus R33-4, Codex WH-AI R35 4; so a
 * `require` on a payload field before the dispatcher's cases makes the check incomplete for
 * the functions behind it); a case
 * rejected for having no guard on the unguarded entry, when a lost condition decided its
 * first jump (Opus R31-1); and every case rejected for having no guard, one on a word read
 * at a lost offset included (a rejected case's path goes on along its no-match side, so the
 * cases after it are recorded too: Codex WH-AI R34b; a length test computed before the
 * extraction can still decide a guard there, after which later cases count, as they do on the
 * EVM: Opus R34-3), when the dispatcher guard may have been lost: a lost condition decided a jump before
 * any guard and a length was lost (calldatasize compared or combined, not tested for
 * equality, with a lost value before any guard, as when a loop counts the guard's bound
 * down, after a `callvalue()` check too, or widening took calldatasize or a length test at a
 * crowded join), both anywhere in the analysis. A word read at a lost offset may be a payload
 * field rather than the selector, so it is otherwise a lost number the dispatcher does not
 * hold: storing, popping or range-testing it neither ends nor narrows the dispatcher, shifted
 * by exactly 224 bits it never equals a constant wider than four bytes (EQ is 0, SUB non-zero:
 * Opus R33-3, Codex WH-AI R35 3; a comparison of it may, since a SUB result is a full word:
 * Codex WH-AI R36 1), and a case on it is followed both ways
 * (Opus R32-1, R32-3). A selector that is neither lost nor hidden
 * reads as missing when no case was found for it, even when other cases were set aside
 * (Codex WH-AI R33b 4 to 6); or arithmetic, other than the dispatcher's own operations, on a lost value that
 * uses the selector, a case or a range (ADD of a widened loop counter and the selector, say).
 * The dispatcher's operations have their own rules: EQ, SUB and AND of the selector and a
 * lost number are lost (above); DIV and SHR are lost only on the selector's word; LT and GT
 * of the selector and a lost bound give a condition the analysis cannot decide, so both
 * sides are followed and nothing is narrowed. Like any other arithmetic, each loses a length
 * when it combines calldatasize with a lost value before any guard (Codex WH-AI R34a F1: a
 * shift of calldatasize by a loop's counter). Arithmetic on a lost value that uses none of
 * them continues (a loop counter that widens while the selector waits on the stack, then
 * reaches its comparison: Opus R29 `afterSel`); other code ends the path, and a shift
 * counted down by a loop of more than WIDEN_AFTER iterations, say, is lost. Arithmetic on
 * constants is evaluated while the selector is on the stack too (a compared constant computed
 * after the extraction). A selector, shift or
 * compared constant passed through memory or storage is a value the analysis never models:
 * the case reads as missing and the result is not `lost` (solc never does this; Codex
 * WH-AI R30b's hand-written `mstore`/`mload` dispatchers). Two more hand-written shapes
 * read as missing without `lost` (Opus R29, VinuChain/Vinuchain-Lists#126): a selector
 * compared in its high bits (`and(calldataload(0), shl(224, 0xffffffff))` against
 * `shl(224, c)`, never shifted down), and a selector extracted again after the first was
 * popped (`if gt(shr(224, calldataload(0)), c) { revert }` then a fresh extraction, with
 * the optimizer off: the pop ends the dispatcher). So do a selector stored before the guard
 * (`sstore(0, sel)`: storing it ends the path), a case on the selector before the guard after a
 * `callvalue()` check and a loop (rejected for having no guard, and its no-match side ends with
 * the selector consumed) (Opus R36-2; #126), a case on the selector with no guard at all after a
 * `callvalue()` check, plain or derived (`mul(sel, 3) == c`), which has the shape of a fallback's
 * own `msg.sig` test (Codex WH-AI R40 5; #126), and arithmetic on a word read at a lost offset
 * other than an identity or an ADD or SUB of a constant (`mul(shr(224, calldataload(i)), 2)`:
 * it stays a lost number, so a fallback's checked `q * i` is not made `lost`; #126). So does
 * a selector read at a lost offset
 * after a branch with no guard and compared with a lost value, while the guard was lost
 * too (Opus R32: a `callvalue()` check, then a loop that counts the guard's bound and the
 * offset; #126): the compared constant is lost, so no selector can be hidden, and making
 * the result `lost` would also make a fallback's payload-field filter (`q == i` in a loop
 * bounded by calldatasize) incomplete; `6effa6c`, which made it `lost`, reported it as
 * incomplete. A jump whose
 * destination is unknown but not lost (computed from values the analysis does not
 * model) ends the path, so cases behind it read as missing. Code
 * that is never jumped to (a factory's embedded child creation code, the metadata) is
 * never reached, and a path that would overflow the EVM's 1024-item stack halts as the
 * EVM would.
 *
 * A missing selector means no dispatcher branch on it was found, which for solc
 * output means the contract has no such function; a dispatcher built some other way
 * (a computed jump table, Vyper) would miss, and so would a function the optimizer
 * compiled away (solc 0.8.28 via-IR folds a function whose body only reverts into the
 * fallback's revert, leaving no branch on its selector at all), and so would one behind
 * a widened dispatcher constant (above). The returned set's `lost` is true when a lost
 * value decided the selector, and its `hidden` holds the selectors of cases set aside
 * (above), so those may be missing because of the analysis; a value the analysis never models does not set it, so a dispatcher that
 * compares the selector with a stored value (a proxy's blocked selector) still reads its
 * missing functions as missing (Codex WH-AI R29b 1), and so do the unmodelled and
 * hand-written shapes above: "incomplete" covers a lost value and an exhausted budget, not
 * every way the analysis can miss a function. selectorCoverage combines every
 * code it is given and, only when some ABI function is then missing and some code's
 * result is `lost`, or a missing function's selector is `hidden` in some code, reports the check as incomplete rather than naming missing functions
 * (Codex WH-AI R28 F1, R29 2). If the
 * analysis exceeds its step budget, or holds more than DISPATCH_MEMORY_BUDGET characters
 * of state (Codex WH-AI R28 F3, R29 1), it throws instead of returning a partial set; a
 * step on a stack deeper than 15 items costs more.
 */
const DISPATCH_STEP_BUDGET = 2000000;
// Characters of state the analysis holds at once: state keys with their exclusion lists,
// widening contexts, crowding records (distinct stacks and kind patterns per JUMPDEST) and
// queued paths. It is a measure, not a byte count: on the test programs a character held
// about 3 to 6 bytes of heap, and with this budget every program tried, including ones built
// to exhaust memory, stayed under 800 MB of process memory (Codex WH-AI R28 F3: about 775 MB;
// Opus R28-2's 1,000 cases behind 5 flags: about 690 MB), while the largest fixtures that
// should complete do (Codex R28's two-stray contract, 121 million characters and about 680 MB;
// rec(5), 112 million and about 315 MB).
const DISPATCH_MEMORY_BUDGET = 150000000;

// [pops, pushes] for every opcode handled generically; absent = handled below or stops.
const STACK_EFFECT = (() => {
  const e = {};
  const set = (ops, pops, pushes) => ops.forEach((op) => { e[op] = [pops, pushes]; });
  set([0x01, 0x02, 0x05, 0x06, 0x07, 0x0a, 0x0b, 0x10, 0x11, 0x12, 0x13, 0x17, 0x18, 0x1a, 0x1b, 0x1d, 0x20], 2, 1);
  set([0x08, 0x09], 3, 1);
  set([0x19, 0x31, 0x3b, 0x3f, 0x40, 0x49, 0x51, 0x54, 0x5c], 1, 1);
  set([0x30, 0x32, 0x33, 0x34, 0x36, 0x38, 0x3a, 0x3d, 0x41, 0x42, 0x43, 0x44, 0x45, 0x46, 0x47, 0x48, 0x4a, 0x58, 0x59, 0x5a], 0, 1);
  set([0x37, 0x39, 0x3e, 0x5e], 3, 0);
  set([0x3c], 4, 0);
  set([0x52, 0x53, 0x55, 0x5d], 2, 0);
  set([0x50], 1, 0);
  set([0x5b], 0, 0);
  for (let n = 0; n <= 4; n += 1) e[0xa0 + n] = [2 + n, 0];
  e[0xf0] = [3, 1];
  e[0xf1] = [7, 1];
  e[0xf2] = [7, 1];
  e[0xf4] = [6, 1];
  e[0xf5] = [4, 1];
  e[0xfa] = [6, 1];
  return e;
})();

// After the selector exists, only these continue a path (dispatcher vocabulary).
const DISPATCH_OPS = new Set([0x03, 0x04, 0x10, 0x11, 0x14, 0x15, 0x16, 0x1c, 0x50, 0x56, 0x57, 0x5b, 0x5f]);
const isDispatchOp = (op) => DISPATCH_OPS.has(op) || (op >= 0x60 && op <= 0x9f);

// Constants: `C:<hex>` was pushed by the code, `J:<hex>` was pushed and was on the stack when
// a JUMP or JUMPI ran whose next JUMPDEST in the code is the one it equals (a call, and that
// value its return address; see tagReturns), and `K:<hex>` was computed from constants (see
// foldConstants). All are the same value everywhere except widening, where only a pushed jump
// destination (a return address) tells call sites apart, and a crowded JUMPDEST keeps only a
// `J:` one. A computed one is data, such as a loop counter that happens to equal a JUMPDEST
// offset, and so is a pushed value equal to a continuation no call it was on the stack for
// returns to (Codex WH-AI R23 F2, Opus R22-1). An AND that leaves an operand unchanged keeps
// its token (a pushed one when both are equal), so a masked internal-function address stays
// pushed. Hex has no leading zeros.
const isPushed = (token) => token.startsWith('C:') || token.startsWith('J:');
const isConst = (token) => isPushed(token) || token.startsWith('K:');
const constValue = (token) => (isConst(token) ? token.slice(2) : null);
const hasValue = (token, hex) => constValue(token) === hex;
// Whether a constant's low four bytes are all ones (a mask that keeps a four-byte value whole).
const lowFourBytesSet = (token) => isConst(token) && (BigInt('0x' + (constValue(token) || '0')) & 0xffffffffn) === 0xffffffffn;
// A value the analysis lost (`W`), as opposed to one it never models (`?`: callvalue(), storage,
// memory, calldata past the selector). Lost: a value widening took away, and any value computed
// from one. Arithmetic on constants is folded (foldConstants), so a loop over the code's own
// constants (`add(i, not(0))`: Opus R28-1's optimized solc loop) widens and is lost too. Only a
// lost value that decides the selector makes a result `lost` (Codex WH-AI R29b 1, Opus R28-3).
// Widened values keep where they came from (Codex WH-AI R32b): `W` is a number (a loop counter,
// arithmetic), which is never the calldata word, `WD` is the `calldataload(0)` word itself, and
// `WO` a calldata word read at a lost offset, which may or may not be the selector's.
const WIDENED = 'W';
const WIDENED_WORD = 'WD';
const WIDENED_OFFSET = 'WO';
// A slot that held a calldata word on some arrivals and a number (such as a selector constant)
// on others: it may be either, so it is lost like `WD` when shifted, and a lost number when
// compared (Codex WH-AI R36 3: a crowded slot mixing `calldataload(0)` and a lost constant).
const WIDENED_MIXED = 'WM';
// A lost number known to be non-zero: a four-byte field less a constant wider than four bytes
// (Codex WH-AI R35 3). ISZERO of it is 0, and a jump on it is taken.
const WIDENED_NONZERO = 'WN';
// A lost number that may be the selector plus an amount the analysis lost: a difference of a value
// that may be the selector, widened at a loop head (`v := add(v, 1)` a hundred times). Compared with
// a constant where the dispatcher's cases count, it may be a case on any selector: `lost` (Codex
// WH-AI R40 2). Arithmetic of it with constants keeps it, and so do its comparisons with constants
// and its test for zero: a jump on any of them is derived (both sides go on as bodies, where cases
// are hidden), never a case (Codex WH-AI R41 3).
const WIDENED_SHIFTED = 'WQ';
// `T`: a value computed only from the selector the dispatcher holds (or a comparison of it) and
// constants, in a way the analysis does not model (`mul(sel, 3)`, `lt(add(sel, 1), 5)`). It is no
// lost number: a jump on it is followed both ways, and either side may then hold any selector, so
// the cases after it are hidden and never count (as in a possible body), and a function behind
// it reads as incomplete, neither present nor missing (Codex WH-AI R39 1 to 5).
const DERIVED = 'T';
// The selector's high bits read from the calldata word (`shr(240, calldataload(0))`, a division by a
// larger power of two, `byte(0, calldataload(0))`; the optimizer's form of `shr(16, sel)`), or the
// word, raw or shifted by fewer bits, tested against constants (`and(shr(222, w), 0x3fffffffc)`, the
// optimizer's `mul(sel, 4)`; `lt(w, c)`; a mask of its high bytes: Opus R40-2): a jump on
// it sends both sides on as possible bodies, so cases behind it are hidden and read as incomplete
// (Opus R39-2), but is no case itself, so a Solidity fallback's own `msg.sig` filter, after the
// dispatcher, does not make the check incomplete (Codex WH-AI R41 2, 5). A dispatcher that decides a
// function by such bits alone, with no case on the whole selector, reads it as missing (#126).
const DERIVED_WORD = 'TW';
// The selector's word read again while the selector is held (see the main loop).
const REREAD_WORD = 'CD0:r';
// Whether a value is 2**k for 224 < k < 256 (a division that keeps only the selector's high bits).
 // A BYTE operand with a known bound or source: the word, the selector or a value derived from it, or an
// unmodelled value.
const byteOperand = (x) => x.startsWith('CD0:') || x.startsWith('CS:') || (!isMaybe(x) && (isSelector(x) || isHeldDerived(x))) || x === '?';
const powerOfTwoAbove224 = (v) => v > 1n << 224n && v < 1n << 256n && (v & (v - 1n)) === 0n;
// A true/false proposition: a comparison of the selector (`e`, `n`), held or maybe, the selector
// compared with a lost number (`L:e`, `L:n`), or a range or length test. Its value is 1 or 0.
const isProposition = (t) => /^Q:[0-9a-f]+:[en]:/.test(t) || /^L:[en](:m)?$/.test(t) || t.startsWith('R:') || t.startsWith('G:');
// `V:<v1>:<v0>:<t>`: a value that is v1 when the proposition t holds and v0 when it does not, from
// arithmetic of t and constants (`sub(eq(sel, c), 1)` is 0 or all ones, `sub(2, eq(sel, c))` 1 or
// 2, `and(sub(lt(calldatasize(), 4), 1), 2)` 0 or 2). Arithmetic of one with constants is evaluated
// on both values, and a jump on one is a jump on t, on its negation, or decided (Opus R37-3, R38-3,
// Codex WH-AI R39 5, 6, R40 1, 3).
const parseTwoValued = (token) => {
  const i1 = token.indexOf(':', 2);
  const i2 = token.indexOf(':', i1 + 1);
  return [BigInt('0x' + token.slice(2, i1)), BigInt('0x' + token.slice(i1 + 1, i2)), token.slice(i2 + 1)];
};
const innerOf = (token) => (token.startsWith('V:') ? parseTwoValued(token)[2] : token);
// `X:<lo>:<hi>`: a value derived from the held selector known only to lie in [lo, hi] (a bound on
// one less or plus a constant, when that never wraps: Codex WH-AI R40 1).
const parseRange = (token) => token.slice(2).split(':').map((h) => BigInt('0x' + h));
// A value derived from the held selector: the selector, a comparison or range test of it, `T`, a
// bound on one (`B:<hex>:s`, `X:`), or a two-valued value of a comparison or range test.
const isHeldDerived = (token) => {
  const t = innerOf(token);
  if (isMaybe(t)) return false;
  return t === DERIVED || /^B:[0-9a-f]*:s$/.test(t) || t.startsWith('X:') || t.startsWith('R:') || isSelector(t) || t.startsWith('Q:');
};
// `L:<polarity>`: the selector compared with a lost number (EQ: `e`, SUB: `n`). The result is
// `lost` (see lostCompare), and the comparison may be a case on a lost constant: its matched side
// may be a function body (BODY), so no case there counts (Codex WH-AI R35 5).
// A selector read from a calldata word at a lost offset (`S:w`, or `S:x` at the unguarded entry), and a
// comparison of one: it may or may not be the selector, so it is a lost number that the dispatcher
// does not hold (Opus R32-1), except at a case (see JUMPI). `S:v` is the selector's word shifted or
// divided by a lost amount (a fallback's `w >> i` in a loop, Opus R33-5): it may be the selector, so
// a case on it is hidden wherever it is, and a lost number compared with it is `lost`, as for the
// selector; otherwise it too is a lost number the dispatcher does not hold.
// `S:y` is `S:v` masked to four bytes (`AND 0xffffffff`): it may still be the selector, so it is
// treated as `S:v`, but it is known to fit in four bytes (Codex WH-AI R36 4). `L:<polarity>:m` is
// a value that may be the selector (not the selector itself) compared with a lost number: it is
// waiting like the value it came from, and never dispatcher state (Codex WH-AI R36 2).
const isMaybe = (token) => {
  const t = innerOf(token);
  return /^[SQ]:.*[wxvy]$/.test(t) || /^L:[end]:m$/.test(t);
};
// Whether a maybe value's case is hidden wherever it is: shifted by a lost amount, masked or not.
const shiftedByLost = (token) => token.endsWith('v') || token.endsWith('y');
// A selector that a lost number compared with it may hide: the selector, or `S:v` (or `S:y`).
const hidesCase = (token) => isSelector(token) && (!isMaybe(token) || shiftedByLost(token));
// A maybe value whose width is known to be four bytes: a word read at a lost offset shifted by
// exactly 224 bits (`S:w`, `S:x`), or `S:v` masked (`S:y`). A comparison of one (`Q:`) is not: a
// SUB result is a full 256-bit difference (Codex WH-AI R36 1).
const isNarrowMaybe = (token) => /^S:[wxy]$/.test(token);
// The selector's word shifted by a lost amount (`S:v`, masked or not: `S:y`): arithmetic on one may
// still leave the selector (`add(v, 0)`, `shr(8, w)` after `shr(216 + i, w)`), so its result is
// `S:v`, never a plain lost number (Codex WH-AI R37b 1). A word read at a lost offset (`S:w`, `S:x`)
// is more often a payload field: arithmetic on it stays a lost number, as before, so a fallback's
// checked `q * i` is not made `lost` (its overflow test compares the product with the loop
// counter); a case on such arithmetic reads as missing (#126), except an identity (`add(w, 0)`),
// which keeps the value itself, and an ADD or SUB of a constant, which keeps the exact difference
// (see the arithmetic rules).
const isLostSelector = (token) => /^S:[vy]$/.test(token);
// `B:<hex>`: a value the analysis does not model (`?`), masked by a constant: it is unknown, but
// never above the mask, so a comparison with a larger constant is decided (Opus R36-2's
// `eq(and(shr(i, w), 0xffffffff), 0x26121ff000)`, never true). Anywhere else it is unknown.
// The largest value a token can hold, when the analysis knows one below 2^256: four bytes for a
// narrow maybe value, and 1 for a true/false result (an EQ or ISZERO of the selector, `e` or
// `n`, held or maybe). A SUB result (`d`) is a full-word difference, so it has none. A comparison
// with a constant above it is decided (Codex WH-AI R37b 2 to 4). Null otherwise.
const maxOf = (token) => {
  if (isNarrowMaybe(token)) return 0xffffffffn;
  if (token.startsWith('B:')) return BigInt('0x' + (token.slice(2).split(':')[0] || '0'));
  if (/^Q:[0-9a-f]+:[en]:/.test(token) || /^L:[en](:m)?$/.test(token)) return 1n;
  // A range or length test is true/false too (Codex WH-AI R38 3: `eq(gt(sel, 123), 2)`).
  if (token.startsWith('R:') || token.startsWith('G:')) return 1n;
  return null;
};
// The smallest and largest values a token can hold, when the analysis knows both: [0, maxOf], or
// for a difference of the selector and a constant c that never wraps around, the values it takes
// as the selector runs over four bytes: sel - c for c = 0 or c above four bytes, c - sel for c of
// at least 0xffffffff (Codex WH-AI R39 2: `lt(add(sel, 1), 1)` is never true). `S:v` may be wider.
const boundsOf = (token) => {
  if (token.startsWith('X:')) return parseRange(token);
  const max = maxOf(token);
  if (max !== null) return [0n, max];
  const m = /^Q:([0-9a-f]+):([dr]):(.)$/.exec(token);
  if (!m || m[3] === 'v') return null;
  const c = BigInt('0x' + m[1]);
  const top = 0xffffffffn;
  if (m[2] === 'r') return c >= top ? [c - top, c] : null;
  if (c === 0n) return [0n, top];
  return c > top ? [TWO_POW_256 - c, TWO_POW_256 - c + top] : null;
};
// Comparison polarities (see EQ, SUB): `e` 1 when equal, else 0; `n` 1 when different, else 0;
// `d` the difference sel - c; `r` the reversed difference c - sel (Codex WH-AI R38 1, Opus R37-1:
// `sub(c, sel)`). A polarity is non-zero when equal for `e`, and when different for the rest.
const nonZeroWhenEqual = (polarity) => polarity === 'e';
// The ISZERO of a comparison: 1 when equal for the polarities non-zero when different, else 1 when different.
const negatedPolarity = (polarity) => (nonZeroWhenEqual(polarity) ? 'n' : 'e');
// The ISZERO of a true/false token.
const negatedTruth = (token) => {
  // An unknown 0 or 1 (a value masked with 1): 1 less it is again an unknown 0 or 1.
  if (token.startsWith('B:')) return token;
  if (token.startsWith('G:')) return negateLengthTest(token);
  if (token.startsWith('R:')) return negateRangeTest(token);
  if (token.startsWith('L:')) return token.replace(/^L:[end]/, token[2] === 'e' ? 'L:n' : 'L:e');
  const [, sel, polarity, mark] = token.split(':');
  return `Q:${sel}:${negatedPolarity(polarity)}:${mark}`;
};
const TWO_POW_256 = 1n << 256n;
const hex8 = (v) => v.toString(16).padStart(8, '0');
// A constant token for a value (hex with no leading zeros, empty for 0).
const constToken = (v) => 'K:' + (v === 0n ? '' : v.toString(16));
// The value v1 when the proposition t holds and v0 when it does not: a constant when both agree, t
// or its negation when they are 1 and 0, otherwise `V:`.
const twoValued = (v1, v0, t) => {
  if (v1 === v0) return constToken(v1);
  if (v1 === 1n && v0 === 0n) return t;
  if (v1 === 0n && v0 === 1n) return negatedTruth(t);
  return `V:${v1.toString(16)}:${v0.toString(16)}:${t}`;
};
// A bound on a value derived from the selector (`B:<hex>:s`, `X:`), and the interval [lo, hi] taken
// modulo 2^256 as `X:` when it does not wrap, otherwise `T`.
const isRanged = (token) => /^B:[0-9a-f]*:s$/.test(token) || token.startsWith('X:');
const rangeToken = (lo, hi) => {
  const wrap = (v) => ((v % TWO_POW_256) + TWO_POW_256) % TWO_POW_256;
  const [l, h] = [wrap(lo), wrap(hi)];
  if (h - l !== hi - lo) return DERIVED;
  // A range of one value is that value (Codex WH-AI R41 7: `sub(add(and(sel, 0x100000000), 1), 1)`).
  return l === h ? constToken(l) : `X:${l.toString(16)}:${h.toString(16)}`;
};
// The two values and the proposition of a two-valued token or a proposition (1 and 0), else null.
const valuesOf = (token) => (token.startsWith('V:') ? parseTwoValued(token) : isProposition(token) ? [1n, 0n, token] : null);
const bigOf = (token) => BigInt('0x' + (constValue(token) || '0'));
const isZeroConst = (token) => isConst(token) && constValue(token) === '';
// A lost number: not calldata (a word read at a lost offset, raw or shifted, or the widened
// `calldataload(0)` word), which is never a compared constant (Opus R33-2, Codex WH-AI R35 6).
// `WM`, which may be the word or a number, is one (Codex WH-AI R36 3).
const isLostNumber = (token) => isWidened(token) && !isMaybe(token) && token !== WIDENED_OFFSET && token !== WIDENED_WORD;
const isWidened = (token) => token === WIDENED || token === WIDENED_NONZERO || token === WIDENED_SHIFTED || token === WIDENED_WORD || token === WIDENED_OFFSET || token === WIDENED_MIXED || isMaybe(token);
// A calldata word at an offset the analysis lost may be the selector's word.
const unknownFrom = (...inputs) => (inputs.some(isWidened) ? WIDENED_OFFSET : '?');
// Pure arithmetic and comparison (0x01 to 0x1d) on a value that is not a constant: lost when an
// input was lost, otherwise unknown.
// Computed only from the held selector (or values derived from it) and constants: `T`.
// The calldata word read whole or shifted by fewer than 224 bits (`CD0:`, `CS:`) holds the selector's
// bits: computed from it and constants only, as from its high bits, it is `TW` (Opus R40-2: the
// optimizer writes `mul(sel, 4) == 4` as `and(shr(222, w), 0x3fffffffc) == 4`, and `lt(w, c)` tests
// the selector's high bits). Its high bits (`TW`) with the held selector are `T` (`add(sel, shr(240,
// w))`); the selector met with the word itself is not (`eq(sel, w)`, Codex WH-AI R36 3), so it stays `?`.
const isRawWord = (t) => t.startsWith('CD0:') || t.startsWith('CS:');
const isWordDerived = (t) => t === DERIVED_WORD || isRawWord(t);
// Inputs computed from the held selector, its high bits and constants only, with the selector among them.
const heldOnly = (inputs) => inputs.some(isHeldDerived) && inputs.every((t) => isHeldDerived(t) || t === DERIVED_WORD || isConst(t));
// Inputs computed from the selector's word (whole, shifted or its high bits) and constants only.
const wordOnly = (inputs) => inputs.some(isWordDerived) && inputs.every((t) => isWordDerived(t) || isConst(t));
// The lowest bit the selector occupies in the word (224) or in the word shifted by `bits` (224 - bits).
const selectorBitAt = (t) => (t.startsWith('CS:') ? 224n - BigInt('0x' + t.split(':')[1]) : 224n);
const computedFrom = (...inputs) => {
  if (inputs.includes(WIDENED_SHIFTED) && inputs.every((t) => t === WIDENED_SHIFTED || isConst(t))) return WIDENED_SHIFTED;
  if (wordOnly(inputs)) return DERIVED_WORD;
  if (inputs.some(isWidened)) return WIDENED;
  return heldOnly(inputs) ? DERIVED : '?';
};
const isArithmetic = (op) => op >= 0x01 && op <= 0x1d;
const TWO_POW_224 = 'C:1' + '0'.repeat(56);
const EVM_STACK_LIMIT = 1024;
// After a stack slot's constant has changed more than this many times between visits to one
// JUMPDEST in one context (a loop counter), it reads as unknown there from then on, so loops
// converge. Changes are counted per slot, so an inner loop's iterations do not count
// against an outer loop's counter, which changes at the inner head only once per outer
// iteration: it widens there only after more than WIDEN_AFTER outer iterations in all. The
// context is the stack with every constant except a pushed jump destination blanked: calls
// to a shared helper from different sites carry different return addresses and are counted
// apart, while the iterations of one loop share it.
const WIDEN_AFTER = 64;
// A JUMPDEST with more distinct stacks than this (as keyOf gives them), once the analysis
// has used a quarter of its budget, is crowded: later arrivals whose return addresses,
// selector values, comparisons and stack shape agree share one context (see contextOf), and a
// value that differs there more than CROWDED_CHANGES times widens, except a return address
// (see widen). The exact
// values are tuning: the tests pin that crowding happens (independent flags fit a small
// budget), that it waits for the cost (cheap helpers and joins stay exact), and that 1024
// is too late, but not the quarter itself (a half passes too) or 256 against 64.
const WIDEN_STATES = 256;
// A crowded JUMPDEST keeps provenance exact for up to KIND_VARIANTS kind patterns of one
// set of values (a pushed and a computed copy of the same jump destination, say), then
// merges further ones (see collapseAt). 16 is tuning: 15 independent flags that are each a
// JUMPDEST pushed or computed are 2 ** 15 patterns, and the tests pin that they fit.
const KIND_VARIANTS = 16;
// In a crowded context a slot may change value CROWDED_CHANGES times before it widens (an
// arrival bringing the value the slot already has is not a change), so up to 16 stray values
// before the dispatcher's own leave its shift known (Codex WH-AI R27 and R28, Opus R27); the
// 17th change widens it, and the result is then marked `lost`. Each slot can widen at most
// once, so the extra states grow with the number of slots times the allowance, not with the
// allowance raised to the number of slots.
const CROWDED_CHANGES = 16;
// A path's guard state: no dispatcher guard seen yet, or on its long or short side.
const NO_GUARD = 0;
const LONG = 1;
const SHORT = 2;
// The matched side of a case on a value that may be the selector (a word read at a lost offset,
// where the dispatcher's cases count): it may be a function body, so a case there is hidden and
// never counts (Opus R33-4).
const BODY = 3;
// The same, entered before any guard (a case on such a value, or on a lost constant, with no guard
// yet): it is treated as BODY, except that a value that may be the selector compared with a lost
// number there is no loss, as before the guard (Opus R36-1: a payload loop before the guard whose
// matched side runs the loop again).
const BODY_PRE = 4;
const isBody = (guard) => guard === BODY || guard === BODY_PRE;
// Calldata-length tests: `G:<lo>-<hi>` is non-zero exactly when lo <= calldatasize <= hi
// (hi `x` for no bound). solc's guards are `G:0-3` (CALLDATASIZE < 4), `G:4-x` (its ISZERO,
// or 3 < CALLDATASIZE) and `G:0-0` (CALLDATASIZE ISZERO, some pre-0.4.18 versions).
const NO_BOUND = Infinity;
const lengthTest = (lo, hi) => `G:${lo}-${hi === NO_BOUND ? 'x' : hi}`;
const parseLengthTest = (token) => {
  const [lo, hi] = token.slice(2).split('-');
  return [Number(lo), hi === 'x' ? NO_BOUND : Number(hi)];
};
// Selector range tests: `R:<lo>-<hi>` is non-zero exactly when lo <= selector <= hi, from
// LT/GT of the selector with a constant (solc's binary-search dispatchers, or any test that
// rules values out). A path carries the selector values its tests allow.
const SELECTOR_MAX = 0xffffffff;
const rangeTest = (lo, hi) => `R:${lo}-${hi}`;
// A test no selector passes (sel < 0, or sel > 0xffffffff). Negating it gives the full range.
const NO_SELECTOR = rangeTest(SELECTOR_MAX + 1, SELECTOR_MAX);
const parseRangeTest = (token) => token.slice(2).split('-').map(Number);
const negateRangeTest = (token) => {
  const [lo, hi] = parseRangeTest(token);
  return lo === 0 ? rangeTest(hi + 1, SELECTOR_MAX) : rangeTest(0, lo - 1);
};
// The complement of a prefix [0, hi] or suffix [lo, no bound] range.
const negateLengthTest = (token) => {
  const [lo, hi] = parseLengthTest(token);
  return lo === 0 ? lengthTest(hi + 1, NO_BOUND) : lengthTest(0, lo - 1);
};
// Selector tokens carry a mark: `u` when the selector was extracted on a path with no
// guard and no conditional jump yet (the pre-0.4.18 dispatcher entry); `l` when it was
// extracted there but a lost condition decided the entry's first jump (a rejected case on it
// is hidden, Opus R31-1); `w` when it came from a calldata word at a lost offset, so it may
// not be the selector, and `x` for one read so at the unguarded entry (see `isMaybe`: a case
// on it is hidden where the dispatcher's cases count, Codex WH-AI R32b, R33b, Opus R32);
// `v` for a calldata word shifted or divided by a lost amount, at a lost offset or not, which may
// be the selector and may be wider than four bytes (a case on it is hidden wherever it is, Opus
// R33-5, Codex WH-AI R35 2); `y` for a `v` value masked to four bytes (Codex WH-AI R36 4);
// `-` otherwise.
const isSelector = (token) => token.startsWith('S:');
// A jump destination computed from the selector, a lost value, a two-valued value or the selector's
// high bits: the code it reaches is not followed, so cases there may be missed (Opus R39-3, Codex WH-AI
// R41 6: `jump(add(11, mul(8, gt(calldatasize(), 3))))`).
const computedDestination = (d) => isWidened(d) || isHeldDerived(d) || d.startsWith('V:') || d.startsWith('X:') || d === DERIVED_WORD;
const isSelectorConst = (token) => {
  const v = constValue(token);
  return v !== null && v.length <= 8;
};
// A constant wider than four bytes: larger than any selector, so a comparison with it is
// decided (constValue has no leading zeros).
const isWideConst = (token) => {
  const v = constValue(token);
  return v !== null && v.length > 8;
};
const ALL_SELECTORS = rangeTest(0, SELECTOR_MAX);

// The constant result of an arithmetic or comparison opcode (0x01 to 0x0b, 0x10 to 0x1d) on
// constant operands (a is the top of the stack), or null when an operand is not a constant or
// the op is another. `2 ** 0xe0`, the divisor at low runs, is one.
const WORD = 1n << 256n;
const SIGN_BIT = 1n << 255n;
// Operands each arithmetic and comparison opcode (0x01 to 0x1d) pops: foldConstants evaluates
// all of them when every operand is a constant (Codex WH-AI R30b: `add(2, 2)` as the guard's
// bound, `exp(0x100, 0)` in an unoptimized proxy's storage read).
const foldArity = (op) => (op === 0x15 || op === 0x19 ? 1 : op === 0x08 || op === 0x09 ? 3 : 2);
const toSigned = (v) => (v & SIGN_BIT ? v - WORD : v);
const toWord = (v) => ((v % WORD) + WORD) % WORD;
function foldConstants(op, stack) {
  if (!isArithmetic(op) || (op > 0x0b && op < 0x10)) return null;
  const n = foldArity(op);
  if (stack.length < n) return null;
  const operands = stack.slice(-n).reverse().map(constValue);
  if (operands.some((v) => v === null)) return null;
  // AND that leaves an operand unchanged (legacy solc masks an internal function's pushed
  // address with 0xffffffff) keeps that operand, so a pushed jump destination stays pushed.
  if (op === 0x16) {
    const [ta, tb] = stack.slice(-2).reverse();
    const a = BigInt('0x' + (operands[0] || '0'));
    const b = BigInt('0x' + (operands[1] || '0'));
    // When both are equal, a pushed one is kept.
    if (a === b) return isPushed(ta) ? ta : tb;
    if ((a & b) === a) return ta;
    if ((a & b) === b) return tb;
  }
  // Operands in pop order: a is the top of the stack (the EVM's first argument).
  const [a, b, c] = operands.map((v) => BigInt('0x' + (v || '0')));
  let x;
  switch (op) {
    case 0x01: x = a + b; break; // ADD
    case 0x02: x = a * b; break; // MUL
    case 0x03: x = a - b; break; // SUB(a, b)
    case 0x04: x = b === 0n ? 0n : a / b; break; // DIV(a, b); the EVM gives 0 for b = 0
    case 0x05: { // SDIV, truncating toward zero; 0 for b = 0
      const sa = toSigned(a);
      const sb = toSigned(b);
      x = sb === 0n ? 0n : sa / sb;
      break;
    }
    case 0x06: x = b === 0n ? 0n : a % b; break; // MOD
    case 0x07: { // SMOD: the sign of a; 0 for b = 0
      const sb = toSigned(b);
      x = sb === 0n ? 0n : toSigned(a) % sb;
      break;
    }
    case 0x08: x = c === 0n ? 0n : (a + b) % c; break; // ADDMOD, unbounded intermediate
    case 0x09: x = c === 0n ? 0n : (a * b) % c; break; // MULMOD, unbounded intermediate
    case 0x0a: { // EXP(base a, exponent b) mod 2 ** 256
      x = 1n;
      for (let base = a, e = b; e > 0n; e >>= 1n, base = (base * base) % WORD) if (e & 1n) x = (x * base) % WORD;
      break;
    }
    case 0x0b: { // SIGNEXTEND(byte index a, value b)
      if (a >= 31n) { x = b; break; }
      const bits = (a + 1n) * 8n;
      const low = b & ((1n << bits) - 1n);
      x = low & (1n << (bits - 1n)) ? low - (1n << bits) : low;
      break;
    }
    case 0x10: x = a < b ? 1n : 0n; break; // LT(a, b)
    case 0x11: x = a > b ? 1n : 0n; break; // GT(a, b)
    case 0x12: x = toSigned(a) < toSigned(b) ? 1n : 0n; break; // SLT
    case 0x13: x = toSigned(a) > toSigned(b) ? 1n : 0n; break; // SGT
    case 0x14: x = a === b ? 1n : 0n; break; // EQ
    case 0x15: x = a === 0n ? 1n : 0n; break; // ISZERO
    case 0x16: x = a & b; break; // AND
    case 0x17: x = a | b; break; // OR
    case 0x18: x = a ^ b; break; // XOR
    case 0x19: x = (WORD - 1n) ^ a; break; // NOT
    case 0x1a: x = a >= 32n ? 0n : (b >> (8n * (31n - a))) & 0xffn; break; // BYTE(index a, value b)
    case 0x1b: x = a >= 256n ? 0n : b << a; break; // SHL(shift a, value b)
    case 0x1c: x = a >= 256n ? 0n : b >> a; break; // SHR(shift a, value b)
    default: { // 0x1d SAR(shift a, value b)
      const sb = toSigned(b);
      x = a >= 256n ? (sb < 0n ? -1n : 0n) : sb >> a;
    }
  }
  x = toWord(x);
  return 'K:' + (x === 0n ? '' : x.toString(16));
}

// Whether some selector value is still possible: inside [slo, shi], not ruled out, and,
// on calldata of at most hi < 4 bytes, with its missing low bytes zero (CALLDATALOAD pads).
function selectorsRemain(slo, shi, excl, hi) {
  if (slo > shi) return false;
  const padding = hi < 4 ? 256 ** (4 - hi) : 1;
  const first = Math.ceil(slo / padding);
  const last = Math.floor(shi / padding);
  if (first > last) return false;
  const ruledOut = excl ? excl.split(',').map((v) => parseInt(v, 16)).filter((v) => v >= slo && v <= shi && v % padding === 0) : [];
  return last - first + 1 > ruledOut.length;
}

function decodeOps(code) {
  const hex = String(code || '').toLowerCase().replace(/^0x/, '');
  const ops = [];
  const indexAt = new Map();
  for (let i = 0; i + 2 <= hex.length; ) {
    const op = parseInt(hex.slice(i, i + 2), 16);
    const offset = i / 2;
    i += 2;
    let immediate = null;
    if (op >= 0x60 && op <= 0x7f) {
      const n = op - 0x5f;
      immediate = hex.slice(i, i + n * 2).padEnd(n * 2, '0');
      i += n * 2;
    }
    indexAt.set(offset, ops.length);
    ops.push([op, immediate]);
  }
  return { ops, indexAt };
}

// `options` is for tests only: `kindVariants` lowers the cap, so small contracts reach merged
// states, `crowdedChanges` sets the crowded allowance, `memoryBudget` the stored characters
// allowed, and `stats.steps`, `stats.stored` (the most characters held at once) and `stats.held`
// (those held at the end) report what a completed analysis used.
function dispatchedSelectors(code, budget = DISPATCH_STEP_BUDGET, options = {}) {
  const { kindVariants = KIND_VARIANTS, crowdedChanges = CROWDED_CHANGES, stats } = options;
  const memoryBudget = options.memoryBudget === undefined ? DISPATCH_MEMORY_BUDGET : options.memoryBudget;
  // Characters of state held now (`stored`) and at most (`peak`): see DISPATCH_MEMORY_BUDGET.
  let stored = 0;
  let peak = 0;
  let lost = false;
  // The dispatcher guard may have been lost when both happened: a lost condition decided a
  // jump before any guard (`lostJump`), and a length was lost (`lengthLost`: widening took
  // calldatasize or a length test, or calldatasize met a lost value before any guard). Then every
  // selector whose case was rejected for having no guard is hidden, not a missing function (Opus
  // R29-1; Codex WH-AI R30b, a guard after a `callvalue()` check whose bound a loop counts
  // down), and only those: another selector with no case still reads as missing (Codex WH-AI
  // R33b 4 to 6). A fallback's unrelated loop loses no length, and one that never reads the
  // selector rejects no case, so neither hides anything (Codex WH-AI R31b 1 to 3).
  let lostJump = false;
  let lengthLost = false;
  // The selectors whose case was rejected for having no guard. All three are recorded over the
  // whole analysis and combined at the end, so the order paths run in does not matter: a path
  // that would reject a case after the others is pruned when an earlier one covered its state
  // (Opus R30-1).
  const unguarded = new Set();
  // Selectors whose case the analysis rejected or set aside because of a lost value: each may
  // be a function, so only these read as incomplete rather than missing (Codex WH-AI R33b).
  const hidden = new Set();
  // An equality with calldatasize is no length bound, so it loses none (Codex WH-AI R32b 1: a
  // fallback loop's `require(i != msg.data.length)`).
  const lengthFrom = (guard, inputs, equality = false) => {
    if (!equality && guard === NO_GUARD && inputs.includes('CDS') && inputs.some(isWidened)) lengthLost = true;
    // A value derived from the held selector (a comparison of it, `T`, a bound) met with a lost
    // number in a dispatcher opcode's rule: the result is lost, and the derived value it consumed may
    // have been the dispatcher's last, so the path may end as the fallback before the cases after it.
    // It is `lost`, as for other arithmetic (see hasSelector). Found by the round 41 mutation run:
    // `and(iszero(w), eq(sel, f))`, w the selector plus a lost amount, then g's case (Hardhat: g() 43).
    // The selector itself has lostCompare's rules.
    if (inputs.some(isWidened) && inputs.some((t) => !isMaybe(t) && !isSelector(t) && (t.startsWith('L:') || isHeldDerived(t)))) lost = true;
    return computedFrom(...inputs);
  };
  // Arithmetic: as lengthFrom, but a value that may be the selector stays one (see isLostSelector).
  const arithmeticFrom = (guard, inputs) => {
    const result = lengthFrom(guard, inputs);
    return inputs.some(isLostSelector) ? 'S:v' : result;
  };
  // A comparison (EQ, SUB, AND) that lost values may decide. The selector (or `S:v`) met with a lost
  // number is `lost`; with no guard, on a selector extracted past the entry, it could not be a
  // counted case, so it is `lost` only if the guard may have been lost (see the end: Opus R33-1). A
  // word read at a lost offset met with a lost number is `lost` where the dispatcher's cases count.
  // Two words read at lost offsets, or one and the selector, are calldata compared with calldata:
  // never a case (Opus R33-2). It returns whether the selector, or a value that may be it, met a
  // lost number: a comparison that may be a case on a lost constant (`L:`, see JUMPI): 'held' for
  // the selector itself, 'maybe' for a value that may be it, or false.
  let unguardedLost = false;
  let preBodyLost = false;
  // A jump on a value derived from the selector with no guard yet, past the entry (see JUMPI).
  let derivedUnguarded = false;
  const lostCompare = (guard, a, b) => {
    let lostCase = false;
    for (const [s, o] of [[a, b], [b, a]]) {
      if (!isLostNumber(o)) continue;
      if (hidesCase(s)) {
        if (guard === NO_GUARD && s.endsWith('-')) unguardedLost = true;
        else lost = true;
      }
      // In a possible body too (Opus R34-1: a lost constant after a `require` on a field).
      if (isMaybe(s) && (guard === LONG || guard === BODY || s.endsWith('x'))) lost = true;
      // In a body entered before any guard, only when the guard may have been lost (see the end):
      // the guard after it, if intact, still decides (Opus R36-1), but a lost one may hide the
      // dispatcher there (Opus R37-2).
      if (isMaybe(s) && guard === BODY_PRE) preBodyLost = true;
      if (isSelector(s)) lostCase = lostCase === 'held' || !isMaybe(s) ? 'held' : 'maybe';
    }
    return lostCase;
  };
  const store = (chars) => {
    stored += chars;
    if (stored > peak) peak = stored;
    if (stored > memoryBudget) {
      throw new Error(`dispatcher analysis exceeded its memory budget (incomplete, not a missing selector)`);
    }
  };
  // A stack's size for the budget: its tokens' characters plus one per slot.
  const sizeOf = (stack) => stack.reduce((n, t) => n + t.length + 1, 0);
  // Queues a path; its stack and exclusion list count until it is taken off the queue.
  const enqueue = (item) => {
    const chars = sizeOf(item[1]) + item[9].length;
    store(chars);
    item.push(chars);
    work.push(item);
  };
  const { ops, indexAt } = decodeOps(code);
  const selectors = new Set();
  const seen = new Map();
  const arrivals = new Map();
  // [instruction index, abstract stack, whether this path has had the selector,
  //  its guard state, whether it has taken no conditional jump yet, and the calldata
  //  lengths [lo, hi] its length tests so far allow, the selector values [slo, shi]
  //  its selector tests so far allow, and the selectors (sorted, comma-separated) its
  //  failed cases have ruled out]
  const work = [[0, [], false, NO_GUARD, true, 0, NO_BOUND, 0, SELECTOR_MAX, '']];
  let steps = 0;
  // Per instruction, the index of the next JUMPDEST after it in code order, or -1.
  const nextDest = new Int32Array(ops.length);
  for (let i = ops.length - 1, d = -1; i >= 0; i -= 1) {
    nextDest[i] = d;
    if (ops[i][0] === 0x5b) d = i;
  }
  // A call: a pushed value equal to the next JUMPDEST after a JUMP or JUMPI is its return
  // address from now on. A JUMPI counts too, because the optimizer shares a call's tail
  // (`PUSH ret ... PUSH ok JUMPI ... ret:`, the shared `ok` block calling on), leaving only
  // a reverting JUMP right before `ret` (Opus R22-1, R23-1; Codex WH-AI R23 F2).
  const tagReturns = (k, stack) => {
    const d = nextDest[k];
    if (d < 0) return stack;
    return stack.map((t) => (t.startsWith('C:') && jumpTarget(t) === d ? 'J:' + constValue(t) : t));
  };
  const jumpTarget = (token) => {
    const v = constValue(token);
    if (v === null || v.length > 8) return null;
    const index = indexAt.get(parseInt(v || '0', 16));
    return index !== undefined && ops[index][0] === 0x5b ? index : null;
  };
  // Per JUMPDEST and context: the stack it last had, and per slot how often its value
  // changed and whether it is widened. In a normal context only constants differ between
  // visits (everything else is part of the context), and a pushed jump destination is part
  // of it, so it never widens there. A crowded context (below) also leaves out unknowns,
  // calldata reads and length tests, and of jump destinations keeps only a `J:` one (a
  // pushed call continuation); return addresses and selector values still tell it apart.
  const loopHeads = new Map();
  // Per JUMPDEST: the distinct stacks (as keyOf gives them) that have arrived, up to one more
  // than WIDEN_STATES.
  const stacksAt = new Map();
  const variantsAt = new Map();
  const continuation = (t) => t.startsWith('J:');
  // Values crowding may blank: constants other than a pushed call continuation, unknowns,
  // and calldata reads and length tests a branch may or may not have left in a slot. The
  // selector and its comparisons stay apart.
  const blankable = (t) => (isConst(t) && !continuation(t)) || t === '?' || (t.startsWith('B:') && !t.endsWith(':s')) || (isWidened(t) && !isMaybe(t)) || t === 'CDS' ||
    t.startsWith('CD0:') || t.startsWith('CS:') || t.startsWith('G:');
  // A difference of the selector (or a value that may be it) and a constant changes like a
  // constant: a loop that adds to one (`p := add(p, 32)` from a field) widens it at its head, so
  // the loop converges (Opus R38-2). Its context keeps only its direction and mark.
  // A two-valued value (`V:`) changes the same way (`v := add(v, 1)` from a comparison).
  const isDifference = (t) => /^Q:[0-9a-f]+:[dr]:/.test(t) || t.startsWith('V:');
  const differenceShape = (t) => (t.startsWith('V:') ? 'V#' + innerOf(t) : 'Q#' + t.slice(t.indexOf(':', 2)));
  const contextOf = (k, stack, crowded) => (crowded
    ? k + '|*|' + stack.map((t) => (blankable(t) ? '#' : isDifference(t) ? differenceShape(t) : t)).join(',')
    : k + '|' + stack.map((t) => (isConst(t) && !(isPushed(t) && jumpTarget(t) !== null) ? '#' : isDifference(t) ? differenceShape(t) : t)).join(','));
  // One arrival in one context: per slot, whether its value is kept (false: widened).
  const keepIn = (context, stack, crowded) => {
    const prior = loopHeads.get(context);
    if (prior === undefined) {
      loopHeads.set(context, { stack, changes: stack.map(() => 0), wide: stack.map(() => false) });
      // The context, the stack, and two numbers or flags per slot.
      store(context.length + sizeOf(stack) + stack.length * 16);
      return stack.map(() => true);
    }
    const kept = stack.map((t, i) => {
      if (crowded) {
        if (!blankable(t) && !isDifference(t)) return true;
        const before = prior.stack[i];
        const same = isConst(t) ? constValue(t) === constValue(before) : t === before;
        if (!same && !prior.wide[i]) {
          prior.changes[i] += 1;
          prior.wide[i] = prior.changes[i] > crowdedChanges;
        }
        return !prior.wide[i];
      }
      if (isDifference(t)) {
        if (!prior.wide[i] && t !== prior.stack[i]) {
          prior.changes[i] += 1;
          prior.wide[i] = prior.changes[i] > WIDEN_AFTER;
        }
        return !prior.wide[i];
      }
      if (!isConst(t)) return true;
      if (!prior.wide[i] && constValue(t) !== constValue(prior.stack[i])) {
        prior.changes[i] += 1;
        prior.wide[i] = prior.changes[i] > WIDEN_AFTER;
      }
      // Once widened, a slot stays unknown here, whatever constant later visits bring.
      return !prior.wide[i];
    });
    // Whether a slot ever held the `calldataload(0)` word here: it then widens to `WD` on every
    // later path, so the widened token depends on the slot, not the path (a path-dependent token
    // would split the states that widening joins).
    // A word read at a lost offset counts too: as a number, a later SHR would lose it (Codex
    // WH-AI R33b 3).
    const pureWord = (t) => t.startsWith('CD0:') || t === WIDENED_WORD || t === WIDENED_OFFSET;
    const isWord = (t) => t !== undefined && (pureWord(t) || t === WIDENED_MIXED);
    prior.word = stack.map((t, i) => Boolean(prior.word && prior.word[i]) || isWord(t) || isWord(prior.stack[i]));
    // Whether a slot ever held something other than a calldata word here (a constant, a number):
    // with `word` it widens to `WM`, which may be either (Codex WH-AI R36 3).
    const isNum = (t) => t !== undefined && !pureWord(t);
    prior.num = stack.map((t, i) => Boolean(prior.num && prior.num[i]) || isNum(t) || isNum(prior.stack[i]));
    // The record keeps this stack from now on: the count follows its size (Neon substitute R1 4).
    store(sizeOf(stack) - sizeOf(prior.stack));
    prior.stack = stack;
    kept.word = prior.word;
    kept.num = prior.num;
    return kept;
  };
  // A JUMPDEST with more than WIDEN_STATES distinct stacks (independent branches
  // each doubling them, or data that happens to equal jump destinations and splits
  // contexts) is crowded once the analysis has used a quarter of its budget, so cheap
  // analyses stay exact: later arrivals share one context with blankable values left out,
  // and a slot whose value differs there more than CROWDED_CHANGES times widens. Paths whose
  // provenance differs are separate states (see keyOf), up to the KIND_VARIANTS cap.
  // A stack as a key: constants by value, except that a jump-destination-valued one keeps its
  // provenance (`C:` pushed, `J:` a return address, `K:` computed), which decides its widening
  // context. With `collapsed` (see collapseAt) only a return address is told apart.
  const keyOf = (stack, collapsed) => stack.map((t) => {
    if (!isConst(t)) return t;
    if (jumpTarget(t) === null) return 'C:' + constValue(t);
    return (collapsed ? (t[0] === 'J' ? 'J' : 'C') : t[0]) + ':' + constValue(t);
  }).join(',');
  // Records an arrival's stack at JUMPDEST k and says whether k is crowded.
  const crowdedAt = (k, stack) => {
    let distinct = stacksAt.get(k);
    if (distinct === undefined) stacksAt.set(k, (distinct = new Set()));
    if (distinct.size <= WIDEN_STATES) {
      const key = keyOf(stack, false);
      if (!distinct.has(key)) {
        distinct.add(key);
        store(key.length);
      }
    }
    return distinct.size > WIDEN_STATES && steps > budget / 4;
  };
  // At a crowded JUMPDEST k, whether this arrival's segment merges kinds: once the values it
  // brings have come in more than KIND_VARIANTS kind patterns, and only for a pattern beyond
  // the first KIND_VARIANTS: those stay exact whenever they return (Opus R26-1), so a later
  // uncrowded join still gets each one's own widening context (Codex WH-AI R26 F1, F2).
  // Merged states carry a `*` in their key and never cover an exact one.
  const collapseAt = (k, stack) => {
    let byValue = variantsAt.get(k);
    if (byValue === undefined) variantsAt.set(k, (byValue = new Map()));
    const values = keyOf(stack, true);
    let kinds = byValue.get(values);
    if (kinds === undefined) {
      byValue.set(values, (kinds = new Set()));
      store(values.length);
    }
    const exact = keyOf(stack, false);
    if (kinds.size < kindVariants && !kinds.has(exact)) {
      kinds.add(exact);
      store(exact.length);
    }
    return !kinds.has(exact);
  };
  // The selector from a `calldataload(0)` token: marked `u` only when both the read and this
  // extraction come before the path's first conditional jump with no guard (Codex WH-AI R29 7).
  const extracted = (read, unguarded) => (!/^CD0:[ul]$/.test(read) || !unguarded ? 'S:-' : read === 'CD0:l' || unguarded === 'l' ? 'S:l' : 'S:u');
  const widen = (k, stack, crowded) => {
    const context = contextOf(k, stack, crowded);
    const kept = keepIn(context, stack, crowded);
    return stack.map((t, i) => {
      if (kept[i]) return t;
      // A widened difference: of a value that may be the selector, a lost number that may be it plus
      // a lost amount (Codex WH-AI R40 2); of the selector itself, a value derived from it (`T`). A
      // widened two-valued value of a length test loses a length.
      if (isDifference(t)) {
        if (t.startsWith('V:') && !isMaybe(t) && !isHeldDerived(t)) {
          lengthLost = true;
          return WIDENED;
        }
        // A two-valued test of a value that may be the selector keeps that, as a difference does: it may
        // be a case on any selector (Codex WH-AI R41 4).
        return isMaybe(t) ? WIDENED_SHIFTED : DERIVED;
      }
      if (t === 'CDS' || t.startsWith('G:')) lengthLost = true;
      if (!(kept.word && kept.word[i])) return WIDENED;
      return kept.num && kept.num[i] ? WIDENED_MIXED : WIDENED_WORD;
    });
  };
  while (work.length) {
    let [k, stack, had, guard, entry, lo, hi, slo, shi, excl, queued = 0] = work.pop();
    stored -= queued;
    // Whether this path's last JUMPDEST merged kinds (see collapseAt). Set at each JUMPDEST;
    // every path resumed from the work list starts at one.
    let collapsed = false;
    for (;;) {
      if (k >= ops.length || stack.length > EVM_STACK_LIMIT) break;
      // The guard's short side never becomes long again and has no cases, so nothing
      // reached only from it can count: it is not followed.
      if (guard === SHORT) break;
      // A state is visited again when this path does not rule out every selector that all
      // earlier visits ruled out (their intersection would shrink). It then continues with the
      // smaller intersection.
      // Within this abstraction (an unknown condition takes either side, independently of any
      // other test of the same value), a case counts when some abstract path reaching here
      // could match it, exactly as with one state per exclusion set. Each revisit shrinks the
      // stored set, so a state runs at most once per selector ruled out, plus once: no longer
      // exponential in the subsets of failed cases. A state is keyed by its stack as keyOf
      // gives it: paths whose jump-destination values differ only in how they were made are
      // separate states (where a union or a per-slot summary lost a case: Codex WH-AI R21 to
      // R26, Opus R24-1), except past KIND_VARIANTS patterns at a crowded JUMPDEST, and their
      // stacks count toward crowding like any others.
      const visit = (map, stackNow) => {
        const key = k + '|' + (had ? 1 : 0) + guard + (entry === 'l' ? 2 : entry ? 1 : 0) + '|' + lo + '-' + hi + '|' + slo + '-' + shi + '|' +
          (collapsed ? '*' : '') + keyOf(stackNow, collapsed);
        const prior = map.get(key);
        if (prior === undefined) {
          map.set(key, excl ? excl.split(',') : []);
          // The key and its exclusion list (a revisit only shrinks the list).
          store(key.length + excl.length);
          return stackNow;
        }
        const mine = new Set(excl ? excl.split(',') : []);
        const common = prior.filter((v) => mine.has(v));
        if (common.length === prior.length) return null; // nothing new reachable from here
        // The stored list shrinks to the intersection: the count follows (Neon substitute R1 4).
        const shrunk = common.join(',');
        store(shrunk.length - prior.join(',').length);
        excl = shrunk;
        map.set(key, common);
        return stackNow;
      };
      if (ops[k][0] === 0x5b) {
        // An arrival already covered ends here, before it can count as a change for
        // widening. Arrivals have their own map: a raw stack that was widened never ran as
        // itself, so it must not cover a later state that happens to equal it.
        const crowded = crowdedAt(k, stack);
        collapsed = crowded && collapseAt(k, stack);
        if (visit(arrivals, stack) === null) break;
        stack = widen(k, stack, crowded);
      }
      if (visit(seen, stack) === null) break;
      // A step costs more on a deep stack: each state keeps its whole stack (up to 1024
      // items) in its key. The step budget bounds time; memory has its own budget (above).
      steps += 1 + (stack.length >> 4);
      if (steps > budget) {
        throw new Error(`dispatcher analysis exceeded ${budget} steps (incomplete, not a missing selector)`);
      }
      const [op, immediate] = ops[k];
      // The selector, or a pending comparison of it, is dispatcher state.
      const hasSelector = stack.some((t) => !isMaybe(t) && (t.startsWith('L:') || isHeldDerived(t)));
      // An extracted selector itself, not only a value derived from one (Codex WH-AI R41 2: high bits
      // read before the extraction).
      const selectorHeld = stack.some((t) => isSelector(t) && !isMaybe(t));
      if (hasSelector) had = true;
      // The selector was popped: the fallback. A value that may be the selector, still waiting
      // for its comparison, keeps the path going (Codex WH-AI R35 1, Opus R34-2: a second
      // extraction), but past the dispatcher's own cases: none counts from here on (BODY).
      else if (had) {
        if (!stack.some(isMaybe)) break;
        if (guard === LONG) guard = BODY;
      }
      // Other code ends a path that holds the selector, except arithmetic on constants, which is
      // evaluated (a compared constant computed after the selector's extraction: Neon substitute
      // R1 1), and arithmetic on a lost value, which goes on lost (a loop counter widened while
      // the selector waits on the stack: Opus R29's `afterSel`), so only a comparison with the
      // selector makes it matter (the EQ, SUB and AND rules) and a fallback's own loop does not
      // (Opus R30-2). Arithmetic on the selector itself with a lost value may hide a case: `lost`.
      // ADD of the selector and a constant is the exact difference SUB gives (see the ADD rule below):
      // the optimizer writes `iszero(sub(sel, c))` as `iszero(add(sel, -c))` (Opus R36-2). Arithmetic
      // on the held selector and constants only, of a kind not modelled, is `T` (see DERIVED).
      // Arithmetic that leaves the selector (or a value that may be it) as it is: `shr(0, sel)`,
      // `add(sel, 0)`, `or`, `xor` with 0, `mul` by 1, `div` by 1 (Opus R36-2, `shr(i, sel)` after
      // a loop counted down to 0). SUB by 0 is the comparison rule's (a difference with 0).
      // Arithmetic or a comparison of one proposition or two-valued value with constants only: each
      // of its two values is evaluated (see `V:`).
      // The selector's word read again while the selector is held (`CD0:r`, Opus R39-2) goes on only
      // into its high bits: a shift right by more than 224 bits, a division by a larger power of two,
      // or a byte. Anything else ends the path, as any code past the dispatcher does: a fallback that
      // extracts `msg.sig` again is no second dispatcher.
      if (stack.includes(REREAD_WORD) && !(op >= 0x80 && op <= 0x9f) && op !== 0x50 && op !== 0x5b && op !== 0x5f && !(op >= 0x60 && op <= 0x7f)) {
        const arity = op === 0x15 || op === 0x19 || op === 0x56 ? 1 : STACK_EFFECT[op] ? STACK_EFFECT[op][0] : 2;
        const used = stack.slice(-arity);
        if (used.includes(REREAD_WORD)) {
          const [x, y] = used; // y is the top of the stack
          const high = (op === 0x1c && x === REREAD_WORD && isConst(y) && bigOf(y) > 224n && bigOf(y) < 256n)
            || (op === 0x04 && y === REREAD_WORD && isConst(x) && powerOfTwoAbove224(bigOf(x)))
            || (op === 0x1a && x === REREAD_WORD && isConst(y));
          if (!high) break;
        }
      }
      if (isArithmetic(op) && !(op > 0x0b && op < 0x10) && stack.length >= foldArity(op)) {
        const inputs = stack.slice(-foldArity(op));
        const values = inputs.map(valuesOf);
        const at = values.findIndex((v) => v !== null);
        if (at >= 0 && inputs.every((t, i) => i === at || isConst(t))) {
          const [v1, v0, t] = values[at];
          const evaluate = (v) => {
            const with1 = [...inputs];
            with1[at] = constToken(v);
            return foldConstants(op, with1);
          };
          const r1 = evaluate(v1);
          const r0 = evaluate(v0);
          if (r1 !== null && r0 !== null) {
            stack = [...stack.slice(0, -inputs.length), twoValued(bigOf(r1), bigOf(r0), t)];
            k += 1;
            continue;
          }
        }
      }
      if (stack.length >= 2 && [0x01, 0x02, 0x03, 0x04, 0x16, 0x17, 0x18, 0x1b, 0x1c, 0x1d].includes(op)) {
        const [b2, a2] = stack.slice(-2); // a2 is the top of the stack
        const zero = (t) => isConst(t) && constValue(t) === '';
        const one = (t) => hasValue(t, '1');
        const allOnes = (t) => hasValue(t, 'f'.repeat(64));
        // The calldata word, whole or partly shifted, too (Codex WH-AI R39 7: `shr(0, calldataload(0))`).
        const same = (t) => isSelector(t) || t.startsWith('CD0:') || t.startsWith('CS:');
        const word = (t) => t.startsWith('CD0:') || t.startsWith('CS:');
        let kept = null;
        // SAR by 0, SUB of 0 and AND with all ones keep the word too (Codex WH-AI R40 4); the selector's
        // own SUB and AND have their rules.
        if (op === 0x1b || op === 0x1c || op === 0x1d) kept = zero(a2) && same(b2) ? b2 : null;
        else if (op === 0x03) kept = zero(b2) && word(a2) ? a2 : null;
        else if (op === 0x16) kept = allOnes(a2) && word(b2) ? b2 : allOnes(b2) && word(a2) ? a2 : null;
        else if (op === 0x04) kept = one(b2) && same(a2) ? a2 : null;
        else {
          const unit = op === 0x02 ? one : zero;
          kept = unit(a2) && same(b2) ? b2 : unit(b2) && same(a2) ? a2 : null;
        }
        if (kept !== null) {
          stack = [...stack.slice(0, -2), kept];
          k += 1;
          continue;
        }
      }
      if (op === 0x01 && stack.length >= 2) {
        const [x, y] = stack.slice(-2);
        // sel + c is sel - (2^256 - c), the difference SUB gives, for any c: the optimizer's form of
        // `sub(sel, c)` (Opus R36-2), with c four bytes or wider. Kept exact, so a later comparison
        // of it is decided (Codex WH-AI R38 2: `add(sel, not(0xffffffff)) == 0` is never true).
        const plus = (sel, t) => isSelector(sel) && isConst(t) && constValue(t) !== '';
        // A difference plus a constant is another difference: (sel - c) + k = sel - (c - k).
        const moved = (t, kk) => /^Q:[0-9a-f]+:[dr]:/.test(t) && isConst(kk);
        if (plus(x, y) || plus(y, x)) {
          const [sel, c] = plus(x, y) ? [x, y] : [y, x];
          stack = [...stack.slice(0, -2), `Q:${hex8(TWO_POW_256 - bigOf(c))}:d:${sel.slice(2)}`];
          k += 1;
          continue;
        }
        // A bounded value derived from the selector plus a constant: bounded too, if it never wraps.
        const bump = (t, kk) => isRanged(t) && isConst(kk);
        if (bump(x, y) || bump(y, x)) {
          const [t, kk] = bump(x, y) ? [x, y] : [y, x];
          const [lo, hi] = boundsOf(t);
          stack = [...stack.slice(0, -2), rangeToken(lo + bigOf(kk), hi + bigOf(kk))];
          k += 1;
          continue;
        }
        if (moved(x, y) || moved(y, x)) {
          const [t, kk] = moved(x, y) ? [x, y] : [y, x];
          const [, c, polarity, mark] = t.split(':');
          // d: sel - c + k = sel - (c - k); r: c - sel + k = (c + k) - sel.
          const v = polarity === 'd' ? (BigInt('0x' + c) - bigOf(kk) + TWO_POW_256) % TWO_POW_256 : (BigInt('0x' + c) + bigOf(kk)) % TWO_POW_256;
          stack = [...stack.slice(0, -2), `Q:${hex8(v)}:${polarity}:${mark}`];
          k += 1;
          continue;
        }
      }
      if (hasSelector && !isDispatchOp(op) && !(isArithmetic(op) && foldConstants(op, stack) !== null)) {
        const effect = STACK_EFFECT[op];
        const inputs = effect ? stack.slice(stack.length - effect[0]) : [];
        // Arithmetic on the held selector (or values derived from it) and constants only goes on
        // as `T` (Codex WH-AI R39 3, 5).
        // So does arithmetic on the selector's word read before the extraction (`CD0:`, `CS:`, `TW`, see
        // computedFrom), which ended the path before (Opus R40-2: `sub(mul(sel, 2), f)` optimized).
        const derived = isArithmetic(op) && (heldOnly(inputs) || wordOnly(inputs));
        // The selector's word read again goes on: the optimizer rewrites `shr(16, sel)` as
        // `shr(240, calldataload(0))` and `byte(28, sel)` as `byte(0, calldataload(0))` (Opus R39-2;
        // see SHR, DIV and BYTE). A byte of the word is arithmetic of the word (`derived`, above).
        const top = stack[stack.length - 1];
        const reread = op === 0x35 && top !== undefined && hasValue(top, '');
        if (!derived && !reread) {
          if (!isArithmetic(op) || !inputs.some(isWidened)) break;
          if (inputs.some((t) => !isMaybe(t) && (t.startsWith('L:') || isHeldDerived(t)))) {
            lost = true;
            break;
          }
        }
      }
      const pop = () => (stack.length ? stack.pop() : undefined);
      if (op === 0x5f || (op >= 0x60 && op <= 0x7f)) {
        stack = [...stack, 'C:' + (op === 0x5f ? '' : immediate.replace(/^0+/, ''))];
        k += 1;
        continue;
      }
      if (op >= 0x80 && op <= 0x8f) {
        const n = op - 0x7f;
        if (stack.length < n) break;
        stack = [...stack, stack[stack.length - n]];
        k += 1;
        continue;
      }
      if (op >= 0x90 && op <= 0x9f) {
        const n = op - 0x8f;
        if (stack.length < n + 1) break;
        stack = [...stack];
        const top = stack.length - 1;
        [stack[top], stack[top - n]] = [stack[top - n], stack[top]];
        k += 1;
        continue;
      }
      stack = [...stack];
      // Comparisons of constants are folded, so a condition built from them (PUSH1 1 ISZERO)
      // decides its JUMPI instead of reading as unknown. A loop counter they produce is
      // widened to unknown at its loop head (see widen), so loops still converge.
      const folded = foldConstants(op, stack);
      if (folded !== null) {
        stack.length -= foldArity(op);
        stack.push(folded);
        k += 1;
        continue;
      }
      if (op === 0x36) { // CALLDATASIZE
        stack.push('CDS');
      } else if (op === 0x10 || op === 0x11) { // LT(a, b) = a < b, GT(a, b) = a > b
        const a = pop();
        const b = pop();
        if (b === undefined) break;
        // The dispatcher guard's comparisons of calldatasize with 4 (or 3).
        const lt = op === 0x10;
        // A true/false result above 0 (`gt(eq(sel, c), 0)`, `lt(0, eq(sel, c))`) is itself, and one
        // below 1 (`lt(eq(sel, c), 1)`, `gt(1, eq(sel, c))`) its negation (Codex WH-AI R38 4).
        const truth = (x, y) => maxOf(x) === 1n && isZeroConst(y);
        const falsity = (x, y) => maxOf(x) === 1n && hasValue(y, '1');
        // Nothing is below 0: `lt(x, 0)` and `gt(0, x)` are false (Codex WH-AI R38 3).
        const belowZero = lt ? isZeroConst(b) : isZeroConst(a);
        // a < b (or a > b) when one side has known bounds (see boundsOf) and the other is a
        // constant outside them.
        const decided = (x, y) => {
          const bx = boundsOf(x);
          if (bx !== null && isConst(y)) {
            const c = bigOf(y);
            const [low, high] = bx;
            if (lt && high < c) return 'K:1';
            if (lt && low >= c) return 'K:';
            if (!lt && low > c) return 'K:1';
            if (!lt && high <= c) return 'K:';
          }
          const by = boundsOf(y);
          if (by !== null && isConst(x)) {
            const c = bigOf(x);
            const [low, high] = by;
            if (lt && c < low) return 'K:1';
            if (lt && c >= high) return 'K:';
            if (!lt && c > high) return 'K:1';
            if (!lt && c <= low) return 'K:';
          }
          return null;
        };

        if ((lt && a === 'CDS' && hasValue(b, '4')) || (!lt && hasValue(a, '4') && b === 'CDS')) stack.push(lengthTest(0, 3));
        else if ((lt && hasValue(a, '3') && b === 'CDS') || (!lt && a === 'CDS' && hasValue(b, '3'))) stack.push(lengthTest(4, NO_BOUND));
        // A value with a known largest value (four bytes, or a true/false result) compared with a
        // constant at or above it is decided (Codex WH-AI R37b 3).
        else if (belowZero) stack.push('K:');
        else if (lt ? truth(b, a) : truth(a, b)) stack.push(lt ? b : a);
        else if (lt ? falsity(a, b) : falsity(b, a)) stack.push(negatedTruth(lt ? a : b));
        else if (decided(a, b) !== null) stack.push(decided(a, b));
        // A word read at a lost offset may not be the selector: it narrows nothing (Opus R32-1).
        else if (isMaybe(a) || isMaybe(b)) stack.push(lengthFrom(guard, [a, b]));
        else if (isSelector(a) && isSelectorConst(b)) {
          // LT(sel, c): sel < c; GT(sel, c): sel > c.
          const c = parseInt(constValue(b) || '0', 16);
          if (lt) stack.push(c === 0 ? NO_SELECTOR : rangeTest(0, c - 1));
          else stack.push(c === SELECTOR_MAX ? NO_SELECTOR : rangeTest(c + 1, SELECTOR_MAX));
        } else if (isSelectorConst(a) && isSelector(b)) {
          // LT(c, sel): sel > c; GT(c, sel): sel < c.
          const c = parseInt(constValue(a) || '0', 16);
          if (lt) stack.push(c === SELECTOR_MAX ? NO_SELECTOR : rangeTest(c + 1, SELECTOR_MAX));
          else stack.push(c === 0 ? NO_SELECTOR : rangeTest(0, c - 1));
        } else if (isSelector(a) && isWideConst(b)) stack.push(lt ? ALL_SELECTORS : NO_SELECTOR); // sel < wide always, sel > wide never
        else if (isWideConst(a) && isSelector(b)) stack.push(lt ? NO_SELECTOR : ALL_SELECTORS); // wide < sel never, wide > sel always
        else {
          stack.push(lengthFrom(guard, [a, b]));
        }
      } else if (op === 0x35) { // CALLDATALOAD
        const offset = pop();
        if (offset === undefined) break;
        if (hasValue(offset, '') && selectorHeld) stack.push(REREAD_WORD);
        else stack.push(hasValue(offset, '') ? `CD0:${guard === NO_GUARD && entry ? (entry === 'l' ? 'l' : 'u') : '-'}` : unknownFrom(offset));
      } else if (op === 0x1c) { // SHR(shift, value)
        const shift = pop();
        const value = pop();
        if (value === undefined) break;
        // Widening took the shift, the calldata word, or both, of what may be the selector's
        // extraction. A word read at a lost offset gives a selector that may not be one
        // (`S:w`, see the cases); a widened number is never the calldata word.
        // The widened word (or a slot that may hold it) so shifted may be the selector: `lost`, and
        // a case on it is hidden (Codex WH-AI R37b 5).
        if ((value === WIDENED_WORD || value === WIDENED_MIXED) && (hasValue(shift, 'e0') || isWidened(shift))) {
          lost = true;
          stack.push('S:v');
        }
        // Only a shift by exactly 224 leaves four bytes (Codex WH-AI R35 2).
        else if (value === WIDENED_OFFSET && hasValue(shift, 'e0')) stack.push(guard === NO_GUARD && entry ? 'S:x' : 'S:w');
        else if ((value.startsWith('CD0:') || value.startsWith('CS:') || value === WIDENED_OFFSET) && isWidened(shift)) stack.push('S:v');
        // The word shifted by constants that add up to 224 is the selector (Codex WH-AI R38 6:
        // `shr(8, shr(216, calldataload(0)))`); `CS:<bits>:<mark>` is the word shifted by fewer bits.
        else if ((value.startsWith('CD0:') || value.startsWith('CS:')) && isConst(shift) && !(value.startsWith('CD0:') && hasValue(shift, 'e0'))) {
          const [, before, mark] = value.startsWith('CS:') ? value.split(':') : ['', '0', value.slice(4)];
          const bits = BigInt('0x' + before) + bigOf(shift);
          if (bits === 224n) stack.push(extracted(`CD0:${mark}`, guard === NO_GUARD && entry));
          else if (bits > 0n && bits < 224n) stack.push(`CS:${bits.toString(16)}:${mark}`);
          // Shifted further, it keeps only the selector's high bits: derived from it (Opus R39-2).
          else if (bits > 224n && bits < 256n) stack.push(DERIVED_WORD);
          // Shifted by 256 bits or more, nothing is left: 0 (the 17-pattern test's `shr(0x7530, calldataload(0))`).
          else if (bits >= 256n) stack.push('K:');
          else stack.push(arithmeticFrom(guard, [shift, value]));
        }
        // The selector (or a value that may be it) shifted right by a lost amount is still the
        // selector when the amount is 0, and no wider than before (Opus R36-2: `shr(i, sel)`).
        else if (isSelector(value) && isWidened(shift)) stack.push(value === 'S:v' ? 'S:v' : 'S:y');
        else stack.push(hasValue(shift, 'e0') && value.startsWith('CD0:') ? extracted(value, guard === NO_GUARD && entry) : arithmeticFrom(guard, [shift, value]));
      } else if (op === 0x04) { // DIV(a, b)
        const a = pop();
        const b = pop();
        if (b === undefined) break;
        // The quotient already fits in 32 bits: it is the selector, with or without a mask.
        const divisor = hasValue(b, TWO_POW_224.slice(2)) || isWidened(b);
        if ((a === WIDENED_WORD || a === WIDENED_MIXED) && divisor) {
          lost = true;
          stack.push('S:v');
        } else if (a === WIDENED_OFFSET && hasValue(b, TWO_POW_224.slice(2))) stack.push(guard === NO_GUARD && entry ? 'S:x' : 'S:w');
        else if ((a.startsWith('CD0:') || a === WIDENED_OFFSET) && isWidened(b)) stack.push('S:v');
        else if (isSelector(a) && isWidened(b)) stack.push(a === 'S:v' ? 'S:v' : 'S:y');
        // The word divided by a larger power of two keeps only the selector's high bits (Opus R39-2):
        // `TW`, as any arithmetic of the word with constants is (see computedFrom).
        else stack.push(a.startsWith('CD0:') && hasValue(b, TWO_POW_224.slice(2)) ? extracted(a, guard === NO_GUARD && entry) : arithmeticFrom(guard, [a, b]));
      } else if (op === 0x1a && stack.length >= 2 && isConst(stack[stack.length - 1]) && byteOperand(stack[stack.length - 2])) { // BYTE(i, x)
        // A byte is at most 255, and 0 at index 32 or more (Codex WH-AI R41 1). One of the word's
        // first four bytes is a byte of the selector (Opus R39-2); a later one is calldata past it. The
        // selector's bytes 0 to 27 are 0, and its last four, like a byte of a value derived from it,
        // are bounded and derived from it.
        const i = bigOf(pop());
        const x = pop();
        if (i >= 32n) stack.push('K:');
        else if (x.startsWith('CD0:')) stack.push(i >= 4n ? 'B:ff' : DERIVED_WORD);
        // A byte of the word shifted right by fewer than 224 bits: 0 in the bits the shift filled with
        // zeros (from bit 256 less the shift up; the selector's bits end there), derived where it
        // overlaps the selector's bits, and payload, bounded, below them.
        else if (x.startsWith('CS:')) {
          const lowBit = (31n - i) * 8n;
          const at = selectorBitAt(x);
          stack.push(lowBit >= at + 32n ? 'K:' : lowBit + 8n > at ? DERIVED_WORD : 'B:ff');
        }
        else if (isSelector(x)) stack.push(i < 28n ? 'K:' : 'B:ff:s');
        else if (isHeldDerived(x)) stack.push('B:ff:s');
        else stack.push('B:ff');
      } else if (op === 0x16) { // AND
        const a = pop();
        const b = pop();
        if (b === undefined) break;
        // A mask whose low four bytes are all ones keeps a four-byte selector as it is, and keeps
        // `S:v` possibly the selector: exactly 0xffffffff leaves four bytes, so `S:v` becomes `S:y`
        // (Codex WH-AI R36 4), and a wider one leaves it `S:v` (Opus R36-2).
        const masked = (x, y) => isSelector(x) && lowFourBytesSet(y);
        const narrowed = (x, y) => (x === 'S:v' && hasValue(y, 'ffffffff') ? 'S:y' : x);
        lostCompare(guard, a, b);
        // An unmodelled value (`?`, a calldata word, an earlier bound) masked by a constant: bounded.
        // So is the selector masked below four bytes (Codex WH-AI R38 5: `and(sel, 0xff)`), and any
        // value derived from it (Codex WH-AI R39 3: `and(add(sel, 1), 0xff)`), as `B:<hex>:s`.
        const bounded = (x, y) => isConst(y) && (x === '?' || x.startsWith('CD0:') || x.startsWith('B:') || isHeldDerived(x));
        // A true/false comparison result masked with an odd constant is itself (Codex WH-AI R37b 6:
        // `and(eq(sel, c), 1)`).
        // With an even one, it is 0 (Codex WH-AI R38 3: `and(eq(sel, 1), 2)`).
        const truth = (x, y) => maxOf(x) === 1n && isConst(y);
        // Anything masked with 0 is 0 (Codex WH-AI R39 3: `and(sel, 0)` as a jump condition).
        // The calldata word, or the word shifted by fewer than 224 bits, masked: a mask with a bit on
        // the selector's bits keeps some of them (`TW`, Opus R40-2: `and(shr(216, w), 0xffffffff00)`
        // for `shl(8, sel)`); one below them leaves payload, bounded by the mask.
        const wordMask = (x, y) => isRawWord(x) && isConst(y);
        if (isZeroConst(a) || isZeroConst(b)) stack.push('K:');
        else if (wordMask(a, b) || wordMask(b, a)) {
          const [x, c] = wordMask(a, b) ? [a, b] : [b, a];
          stack.push(bigOf(c) >> selectorBitAt(x) !== 0n ? DERIVED_WORD : `B:${bigOf(c).toString(16)}`);
        }
        else if (truth(a, b) || truth(b, a)) {
          const [x, c] = truth(a, b) ? [a, b] : [b, a];
          stack.push((bigOf(c) & 1n) === 1n ? x : 'K:');
        }
        else if (masked(a, b)) stack.push(narrowed(a, b));
        else if (masked(b, a)) stack.push(narrowed(b, a));
        else if (bounded(a, b) || bounded(b, a)) {
          const [x, c] = bounded(a, b) ? [a, b] : [b, a];
          // A value with a largest value (four bytes for the selector) keeps the mask's bits below
          // it when that largest value is all ones in binary, and is never above it otherwise
          // (Codex WH-AI R39 3: `and(sel, 0x1000000ff)` is at most 0xff).
          const bounds = isSelector(x) ? [0n, 0xffffffffn] : boundsOf(x);
          let m = bigOf(c);
          if (bounds !== null) {
            const [, high] = bounds;
            m = (high & (high + 1n)) === 0n ? m & high : high < m ? high : m;
          }
          stack.push(`B:${m.toString(16).replace(/^0+/, '')}${isHeldDerived(x) ? ':s' : ''}`);
        } else stack.push(arithmeticFrom(guard, [a, b]));
      } else if (op === 0x14 || op === 0x03) { // EQ, SUB
        const a = pop();
        const b = pop();
        if (b === undefined) break;
        // Q:<selector>:<polarity>:<mark> (polarities: see nonZeroWhenEqual): EQ gives `e`, SUB of the
        // selector less a constant `d`, and of a constant less the selector `r` (Codex WH-AI R38 1);
        // the mark is the selector's. The same holds for `L:`.
        const polarity = op === 0x14 ? 'e' : 'd';
        const compares = (x, y) => isSelector(x) && isSelectorConst(y);
        const lostCase = lostCompare(guard, a, b);
        // SUB(a, b) is a - b: the selector on top is sel - c (`d`), below it c - sel (`r`).
        const q = (x, c) => `Q:${constValue(c).padStart(8, '0')}:${op === 0x14 ? 'e' : x === a ? 'd' : 'r'}:${x.slice(2)}`;
        const isTruth = (t) => maxOf(t) === 1n;
        // A comparison of the selector tested against zero is its negation, whether it was an EQ, a
        // SUB (zero exactly when the selector equals the constant) or an ISZERO of one (Opus R36-2),
        // and so is a true/false result (a range or length test too).
        const zeroTest = (x, y) => op === 0x14 && (x.startsWith('Q:') || isTruth(x)) && isZeroConst(y);
        // A value with a largest value compared with a constant above it: EQ is 0, SUB non-zero.
        const beyond = (x, y) => maxOf(x) !== null && isConst(y) && bigOf(y) > maxOf(x);
        // A true/false result equal to 1, or less 0, is itself; 1 less it is its negation; it less 1
        // is non-zero exactly when it is 0 (Opus R37-3, Codex WH-AI R38 4).
        const isTrue = (x, y) => isTruth(x) && ((op === 0x14 && hasValue(y, '1')) || (op === 0x03 && x === a && isZeroConst(y)));
        const oneLess = op === 0x03 && isTruth(b) && hasValue(a, '1');
        // A bound on a value derived from the selector against a constant (Codex WH-AI R40 1): equal
        // to one outside its bounds never, and less or from a constant, bounded again (or `T`).
        const ranged = (x, y) => isRanged(x) && isConst(y);
        const rangedResult = () => {
          const [x, c] = ranged(a, b) ? [a, b] : [b, a];
          const [lo, hi] = boundsOf(x);
          const v = bigOf(c);
          if (op === 0x14) return v < lo || v > hi ? 'K:' : DERIVED;
          return x === a ? rangeToken(lo - v, hi - v) : rangeToken(v - hi, v - lo);
        };
        // A lost number that may be the selector plus a lost amount, compared with a constant, may be
        // a case on any selector (Codex WH-AI R40 2): a jump on it is one on a value derived from the
        // selector, so cases behind it are hidden too (Codex WH-AI R41 3). The comparison stays one
        // until the jump, as do the value plus or less a constant and a range test of it: no rule
        // below takes it, and computedFrom keeps it (the round 41 mutation run found a rule of its own
        // here redundant). It is never `T`, which counts as the held selector: a path whose jump took
        // it would end as the fallback, and the cases behind it would not be hidden.
        // SUB of the selector and any constant, four bytes or wider, is the exact difference (Codex
        // WH-AI R39 4: `sub(0x100000000, sel) == 0xd9ede010` is f()).
        const subtracted = op === 0x03 && ((isSelector(a) && isConst(b)) || (isSelector(b) && isConst(a)));
        // A difference equal to k: sel - c = k is sel = c + k, c - sel = k is sel = c - k (Codex WH-AI
        // R37b 2, R38 1). A difference less k is another one (Opus R37-3).
        const diff = (x) => /^Q:[0-9a-f]+:[dr]:/.test(x);
        const shifted = (x, y) => op === 0x14 && diff(x) && isConst(y);
        const less = op === 0x03 && ((diff(a) && isConst(b)) || (diff(b) && isConst(a)));
        if (ranged(a, b) || ranged(b, a)) stack.push(rangedResult());
        else if (zeroTest(a, b) || zeroTest(b, a)) stack.push(negatedTruth(zeroTest(a, b) ? a : b));
        else if (isTrue(a, b) || (op === 0x14 && isTrue(b, a))) stack.push(isTrue(a, b) ? a : b);
        else if (oneLess) stack.push(negatedTruth(b));
        else if (subtracted) stack.push(isSelector(a) ? q(a, b) : q(b, a));
        else if (beyond(a, b) || beyond(b, a)) stack.push(op === 0x14 ? 'K:' : WIDENED_NONZERO);
        else if (shifted(a, b) || shifted(b, a)) {
          const [t, k2] = shifted(a, b) ? [a, b] : [b, a];
          const [, sel, pol, mark] = t.split(':');
          const c = BigInt('0x' + sel);
          const v = pol === 'd' ? (c + bigOf(k2)) % TWO_POW_256 : (c - bigOf(k2) + TWO_POW_256) % TWO_POW_256;
          if (v < (1n << 32n)) stack.push(`Q:${hex8(v)}:e:${mark}`);
          // Equal to a value wider than four bytes: never for the selector or a four-byte value.
          else stack.push(mark === 'v' ? WIDENED : 'K:');
        } else if (less) {
          // (sel - c) - k = sel - (c + k); k - (sel - c) = (c + k) - sel; (c - sel) - k = (c - k) - sel;
          // k - (c - sel) = sel - (c - k).
          const [t, k2, top] = diff(a) ? [a, b, true] : [b, a, false];
          const [, sel, pol, mark] = t.split(':');
          const c = BigInt('0x' + sel);
          const v = pol === 'd' ? (c + bigOf(k2)) % TWO_POW_256 : (c - bigOf(k2) + TWO_POW_256) % TWO_POW_256;
          const flipped = top ? pol : pol === 'd' ? 'r' : 'd';
          stack.push(`Q:${hex8(v)}:${flipped}:${mark}`);
        } else if (compares(a, b)) stack.push(q(a, b));
        else if (compares(b, a)) stack.push(q(b, a));
        else if (lostCase) stack.push(lostCase === 'held' ? `L:${polarity}` : `L:${polarity}:m`);
        else if ([a, b].some(isMaybe) && [a, b].some(isWideConst)) {
          // A word read at a lost offset, shifted to four bytes, never equals a wider constant (Opus
          // R33-3): EQ is 0 and SUB non-zero (Codex WH-AI R35 3); `S:v`, shifted by a lost amount, may,
          // and so may a comparison of one, since a SUB result is a full word (Codex WH-AI R36 1).
          // Neither is the selector the dispatcher holds.
          const narrow = [a, b].every((x) => !isMaybe(x) || isNarrowMaybe(x));
          stack.push(!narrow ? WIDENED : op === 0x14 ? 'K:' : WIDENED_NONZERO);
        }
        else if ((isSelector(a) && isWideConst(b)) || (isWideConst(a) && isSelector(b))) {
          // No selector equals a constant wider than four bytes: EQ is never true, SUB never zero.
          stack.push(op === 0x14 ? NO_SELECTOR : ALL_SELECTORS);
        } else {
          stack.push(lengthFrom(guard, [a, b], op === 0x14));
        }
      } else if (op === 0x15) { // ISZERO
        const a = pop();
        if (a === undefined) break;
        if (a.startsWith('G:')) stack.push(negateLengthTest(a));
        else if (a.startsWith('R:')) stack.push(negateRangeTest(a));
        else if (a === 'CDS') stack.push(lengthTest(0, 0)); // pre-0.4.18's guard: no calldata at all
        else if (isSelector(a)) stack.push(`Q:00000000:e:${a.slice(2)}`); // the optimizer's test for 0x00000000
        else if (a.startsWith('Q:')) stack.push(negatedTruth(a));
        // A range holds two values or more (see rangeToken): above 0 it is never 0.
        else if (a.startsWith('X:')) stack.push(parseRange(a)[0] > 0n ? 'K:' : DERIVED);
        // A test for zero of a value that may be the selector plus a lost amount stays one (see the
        // EQ rule).
        else if (a === WIDENED_SHIFTED) stack.push(WIDENED_SHIFTED);
        // A bound is 0 or not: an unknown 0 or 1, derived from the selector if the bound was.
        else if (a.startsWith('B:')) stack.push(maxOf(a) === 0n ? 'K:1' : a.endsWith(':s') ? 'B:1:s' : 'B:1');
        else if (a.startsWith('L:')) stack.push(a.replace(/^L:[end]/, a[2] === 'e' ? 'L:n' : 'L:e'));
        else if (a === WIDENED_NONZERO) stack.push('K:');
        else stack.push(computedFrom(a));
      } else if (op === 0x56) { // JUMP
        const dest = pop() || '';
        const target = jumpTarget(dest);
        // A widened destination ends a path the code may take: cases behind it may be missed.
        // So does one computed from the selector (Opus R39-3: `jump(add(base, mul(8, eq(sel, c))))`).
        if (computedDestination(dest)) lost = true;
        if (target === null) break;
        stack = tagReturns(k, stack);
        k = target;
        continue;
      } else if (op === 0x57) { // JUMPI
        const dest = pop();
        let cond = pop();
        if (cond === undefined) break;
        // A two-valued value is non-zero for none, both, or one of its proposition's two outcomes.
        if (cond.startsWith('V:')) {
          const [v1, v0, t] = parseTwoValued(cond);
          cond = v1 !== 0n && v0 !== 0n ? 'K:1' : v1 === 0n && v0 === 0n ? 'K:' : v1 !== 0n ? t : negatedTruth(t);
        }
        // A bound of 0 is 0, and a range above 0 is non-zero.
        if (cond.startsWith('B:') && maxOf(cond) === 0n) cond = 'K:';
        if (cond.startsWith('X:')) {
          const [lo, hi] = parseRange(cond);
          if (lo > 0n) cond = 'K:1';
          else if (hi === 0n) cond = 'K:';
        }
        // A four-byte value (anything but `S:v`) compared with a constant wider than four bytes is
        // never equal: an EQ is 0, a difference non-zero (Codex WH-AI R35 3 with the exact SUB of
        // Codex WH-AI R39 4).
        const wide = /^Q:([0-9a-f]{9,}):([endr]):(.)$/.exec(cond);
        if (wide && wide[3] !== 'v') cond = wide[2] === 'e' ? 'K:' : 'K:1';
        stack = tagReturns(k, stack);
        const target = jumpTarget(dest);
        // A widened destination of a jump that may be taken: cases the code reaches may not
        // count (a constant-false condition never takes it: Codex WH-AI R31a 1). A widened
        // condition before any guard may be the guard's (see lostJump).
        if (computedDestination(dest) && !(isConst(cond) && constValue(cond) === '')) lost = true;
        if (cond === WIDENED_NONZERO) cond = 'K:1'; // a jump on a non-zero value is taken
        // A lost number that may be the selector plus a lost amount, tested for non-zero (Codex WH-AI R41 3).
        if (cond === WIDENED_SHIFTED) cond = DERIVED;
        if (cond === DERIVED_WORD) {
          // The selector's high bits read from the word (see DERIVED_WORD): both sides go on as
          // possible bodies, and the jump is no case.
          const bodyGuard = guard === NO_GUARD || guard === BODY_PRE ? BODY_PRE : BODY;
          if (target !== null) enqueue([target, stack, had, bodyGuard, false, lo, hi, slo, shi, excl]);
          guard = bodyGuard;
          entry = false;
          k += 1;
          continue;
        }
        if ((isWidened(cond) || cond.startsWith('L:')) && guard === NO_GUARD) lostJump = true;
        if (isConst(cond)) {
          // A constant condition decides the jump: it is a JUMP, or no jump at all. Either way
          // it is not a conditional jump, so the path's entry state is kept, as for JUMP.
          if (constValue(cond) === '') { k += 1; continue; }
          if (target === null) break;
          k = target;
          continue;
        }
        if (cond.startsWith('G:')) {
          // A length test. Each side narrows the lengths the path allows, and a side that
          // contradicts an earlier test (the same guard twice) cannot run and is dropped.
          // Only the first guard on a path decides which side is the dispatcher's (the one
          // with no upper bound); a later one (a fallback testing the length again) leaves
          // the guard state as it was.
          const side = (test) => {
            const [tlo, thi] = parseLengthTest(test);
            const nlo = Math.max(lo, tlo);
            const nhi = Math.min(hi, thi);
            // A long path (after a CALLDATASIZE ISZERO guard) can still be narrowed to 1 to 3
            // bytes, where only zero-padded selectors are possible.
            if (nlo > nhi || !selectorsRemain(slo, shi, excl, nhi)) return null;
            return [guard === NO_GUARD ? (thi === NO_BOUND ? LONG : SHORT) : guard, nlo, nhi];
          };
          const jump = side(cond);
          const fall = side(negateLengthTest(cond));
          if (target !== null && jump) {
            enqueue([target, stack, had, jump[0], false, jump[1], jump[2], slo, shi, excl]);
          }
          if (!fall) break;
          [guard, lo, hi] = fall;
          entry = false;
          k += 1;
          continue;
        }
        if (cond.startsWith('R:')) {
          // A selector range test: each side narrows the selector values the path allows.
          // A side no selector can take (counting the values failed cases ruled out) cannot
          // run and is dropped, so code behind it, which may loop, is not followed.
          const side = (test) => {
            const [tlo, thi] = parseRangeTest(test);
            const nlo = Math.max(slo, tlo);
            const nhi = Math.min(shi, thi);
            return selectorsRemain(nlo, nhi, excl, hi) ? [nlo, nhi] : null;
          };
          const jump = side(cond);
          const fall = side(negateRangeTest(cond));
          if (target !== null && jump) {
            enqueue([target, stack, had, guard, false, lo, hi, jump[0], jump[1], excl]);
          }
          if (!fall) break;
          [slo, shi] = fall;
          entry = false;
          k += 1;
          continue;
        }
        if (cond === DERIVED || /^B:[0-9a-f]*:s$/.test(cond) || cond.startsWith('X:')) {
          // A condition computed from the selector in a way the analysis does not model: either side
          // may hold any selector, so both go on as possible bodies, where cases are hidden and
          // never count (Codex WH-AI R39 1 to 5). The jump itself may be a case on any selector
          // (`mul(sel, 3) == 3f`), so the result is `lost`, incomplete and never missing, where a case
          // would count: behind the guard, or at the unguarded entry. With no guard otherwise, only if
          // the guard may have been lost, as for a rejected case: a fallback's own `msg.sig % 3` test
          // is no dispatcher (Codex WH-AI R40 5). It may have been when the path already jumped on a
          // lost value with no guard (a loop's counter: the guard may test it, and with the selector
          // held the path ends before it), or when one is found later (see the end).
          if (guard === LONG || (guard === NO_GUARD && entry)) lost = true;
          else if ((guard === NO_GUARD || guard === BODY_PRE) && lostJump) lost = true;
          else if (guard === NO_GUARD || guard === BODY_PRE) derivedUnguarded = true;
          const bodyGuard = guard === NO_GUARD || guard === BODY_PRE ? BODY_PRE : BODY;
          if (target !== null) enqueue([target, stack, had, bodyGuard, false, lo, hi, slo, shi, excl]);
          guard = bodyGuard;
          entry = false;
          k += 1;
          continue;
        }
        // via-IR's optimizer tests the zero selector by jumping on the selector itself:
        // non-zero (a mismatch) jumps, zero falls through to the function.
        if (isSelector(cond)) cond = `Q:00000000:n:${cond.slice(2)}`;
        if (isMaybe(cond) || cond.startsWith('L:')) {
          // A case on a value that may be the selector (a word read at a lost offset, or one shifted
          // by a lost amount), or the selector compared with a lost number: it may be a dispatcher
          // case, or a payload field's test. Where the dispatcher's cases count (behind the guard,
          // or at the unguarded entry: `x`; anywhere for `v`), its selector is hidden (Codex WH-AI
          // R33b 1 to 3, Opus R32-2); with no guard, it is hidden if the guard was lost. Its matched
          // side may be a function body, with a guard or without one, so a case there is hidden and
          // never counts, and no guard there counts (Opus R33-4, Codex WH-AI R35 4, 5); the other side
          // goes on as before (Opus R32-1).
          const [, a1, a2] = cond.split(':');
          const lostConstant = cond.startsWith('L:');
          const polarity = lostConstant ? a1 : a2;
          if (!lostConstant) {
            if (guard === LONG || isBody(guard) || cond.endsWith('x') || shiftedByLost(cond)) hidden.add(a1);
            else unguarded.add(a1);
          }
          entry = entry ? 'l' : false;
          const body = nonZeroWhenEqual(polarity) ? target : k + 1;
          const bodyGuard = guard === NO_GUARD || guard === BODY_PRE ? BODY_PRE : BODY;
          if (body !== null) enqueue([body, stack, had, bodyGuard, entry, lo, hi, slo, shi, excl]);
          if (nonZeroWhenEqual(polarity)) {
            k += 1;
            continue;
          }
          if (target === null) break;
          k = target;
          continue;
        }
        if (cond.startsWith('Q:')) {
          // Only the function dispatcher has cases: behind the guard, or, with no guard,
          // on a selector extracted at the pre-0.4.18 entry. Anything else is fallback
          // code, and the path ends.
          const [, sel, polarity, mark] = cond.split(':');
          if (!(guard === LONG || (guard === NO_GUARD && mark === 'u'))) {
            // Rejected for having no guard (the guard's short side is never followed): hidden
            // if the guard was lost (see the end).
            unguarded.add(sel);
            // The unguarded entry's first jump was decided by a lost condition (`l`, Opus
            // R31-1): this may be a dispatcher case, so this selector is hidden.
            if (mark === 'l') hidden.add(sel);
            // In a body after a case on a value that may be the selector (Opus R33-4): hidden.
            if (isBody(guard)) hidden.add(sel);
            // The path goes on along the no-match side, so the cases after this one are recorded
            // too and a lost guard hides them all, not only the first (Codex WH-AI R34b). A later
            // case counts only behind a guard: CALLDATASIZE ends a path holding the selector, but a
            // length test computed before the extraction can still be on the stack, and its jump
            // decides the guard (Opus R34-3: `lt(calldatasize(), 4)` kept, then a filter, then the
            // guard and f, which counts, as f() returns 42).
            entry = false;
            if (nonZeroWhenEqual(polarity)) {
              k += 1;
              continue;
            }
            if (target === null) break;
            k = target;
            continue;
          }
          // A dispatcher case. The matched side is a function body and is not followed;
          // the other side continues the dispatcher. An invalid jump halts. A match needs
          // a selector the path allows: inside its selector range, and, on calldata of at
          // most hi < 4 bytes, with the missing low bytes zero (CALLDATALOAD pads them).
          entry = false;
          const value = parseInt(sel, 16);
          const padding = hi < 4 ? 256 ** (4 - hi) : 1;
          const ruledOut = excl ? excl.split(',') : [];
          const feasible = value >= slo && value <= shi && value % padding === 0 && !ruledOut.includes(sel);
          // The no-match side rules the value out. It is remembered in the exclusion set,
          // never by narrowing the range, which is part of the state key: narrowing at
          // the ends would make each subset of failed end values its own state again.
          // It returns whether any selector is still possible on that side.
          const noMatch = () => {
            if (feasible) excl = [...ruledOut, sel].sort().join(',');
            return selectorsRemain(slo, shi, excl, hi);
          };
          if (nonZeroWhenEqual(polarity)) {
            if (target !== null && feasible) selectors.add(sel); // jump = match, which must be reachable
            if (!noMatch()) break;
            k += 1; // the fall-through (no match) continues
            continue;
          }
          if (feasible) selectors.add(sel); // jump = no match: the fall-through matched
          if (target === null || !noMatch()) break;
          k = target;
          continue;
        }
        // A lost condition deciding the unguarded entry's first jump keeps the entry, marked
        // `l`: a selector extracted there then makes a rejected case hidden (Opus R31-1).
        entry = entry && isWidened(cond) ? 'l' : false;
        if (target !== null) {
          enqueue([target, stack, had, guard, entry, lo, hi, slo, shi, excl]);
        }
      } else if (STACK_EFFECT[op]) {
        const [pops, pushes] = STACK_EFFECT[op];
        if (stack.length < pops) break;
        const inputs = stack.slice(stack.length - pops);
        // Anything else (storage, memory, calls, the environment) is never modelled, whatever
        // its inputs: its result is unknown, not lost.
        const result = isArithmetic(op) ? arithmeticFrom(guard, inputs) : '?';
        stack.length -= pops;
        for (let n = 0; n < pushes; n += 1) stack.push(result);
      } else {
        break; // STOP, RETURN, REVERT, INVALID, SELFDESTRUCT or an undefined opcode
      }
      k += 1;
    }
  }
  if (stats) {
    stats.steps = steps;
    stats.stored = peak;
    stats.held = stored;
  }
  if (lostJump && lengthLost) {
    for (const sel of unguarded) hidden.add(sel);
    if (unguardedLost) lost = true;
    if (preBodyLost) lost = true;
    if (derivedUnguarded) lost = true;
  }
  selectors.lost = lost;
  selectors.hidden = hidden;
  return selectors;
}

/**
 * Which of an ABI's function selectors the deployed dispatcher handles. Heuristic
 * evidence both ways, not proof: a present selector means the code has a
 * dispatcher-shaped branch on it (see dispatchedSelectors); a missing one means no
 * such branch was found, which for solc output means the contract has no such
 * function, but a dispatcher shape the scan does not recognise would also miss.
 */
function selectorCoverage(abi, code, budget = DISPATCH_STEP_BUDGET) {
  // A list of codes is one contract seen through several bytecodes (a proxy shell and
  // its implementation): a call reaches whichever dispatcher handles the selector.
  const words = new Set();
  const hidden = new Set();
  let lost = false;
  for (const c of Array.isArray(code) ? code : [code]) {
    const found = dispatchedSelectors(c, budget);
    if (found.lost) lost = true;
    for (const w of found) words.add(w);
    for (const w of found.hidden) hidden.add(w);
  }
  const present = [];
  const missing = [];
  const hiddenMissing = [];
  for (const entry of abi) {
    if (entry.type !== 'function') continue;
    const fn = Fragment.from(entry);
    const selector = keccakId(fn.format('sighash')).slice(2, 10);
    if (words.has(selector)) present.push(fn.name);
    else {
      missing.push(fn.name);
      if (hidden.has(selector)) hiddenMissing.push(fn.name);
    }
  }
  // A widened value deciding the selector may have hidden these: an incomplete check, never
  // missing functions. A lost guard, entry or offset hides only the selectors of the cases it
  // set aside, so a function the code never compares still reads as missing.
  if (missing.length && lost) {
    throw new Error('dispatcher analysis widened a value that decides the selector (incomplete, not a missing selector)');
  }
  if (hiddenMissing.length) {
    throw new Error(`dispatcher analysis lost the guard or offset of the case for ${hiddenMissing.join(', ')} (incomplete, not a missing selector)`);
  }
  return { present, missing, total: present.length + missing.length };
}

/** 'error': under half the ABI's functions are deployed (wrong ABI or address); 'warn': some are missing. */
function classifyCoverage({ present, missing, total }) {
  if (!total) return 'ok';
  if (present.length * 2 < total) return 'error';
  return missing.length ? 'warn' : 'ok';
}

function checkRegistry(model, root) {
  return [
    ...checkSchemas(root),
    ...checkChecksums(model),
    ...checkDuplicates(model),
    ...checkAbis(model),
    ...checkVinuswap(model),
  ];
}

// --- live ---------------------------------------------------------------

const DEFAULT_TICK_SPACING = keccakId('defaultTickSpacing(address,uint24)').slice(0, 10);

async function checkRegistryLive(model, options = {}) {
  const onchain = require('./onchain-validator');
  const { fetchImpl = globalThis.fetch, timeoutMs = 10_000 } = options;
  // The public RPC rate-limits bursts (HTTP 429); pace calls so a full run stays under it.
  const paceMs = options.paceMs === undefined ? Number(process.env.PACKAGE_LIVE_PACE_MS || 250) : options.paceMs;
  const pace = () => new Promise(resolve => setTimeout(resolve, paceMs));
  const log = options.log || (() => {});
  const warn = options.warn || (line => log(`WARN ${line}`));
  const errors = [];
  const mainnet = model.chains.find(c => c.id === MAINNET);
  if (!mainnet) return [`registry/chains.json has no chain ${MAINNET}`];
  const url = await onchain.resolveCheckedRpc(MAINNET, fetchImpl, timeoutMs);
  // Every chain's exported RPCs must answer its own chain ID (Neon substitute R1 2: a testnet
  // URL pointing at mainnet). Any failure on mainnet is an error; on another chain an
  // endpoint answering the wrong chain is an error and an unreachable one a warning (testnet
  // outages are not registry errors).
  for (const chain of model.chains) {
    for (const rpc of chain.rpcUrls || []) {
      try {
        await onchain.probeEndpoint(rpc, chain.id, fetchImpl, timeoutMs);
        log(`ok   rpc ${rpc} (chain ${chain.id})`);
      } catch (e) {
        if (chain.id === MAINNET || e.chainMismatch) errors.push(`chain ${chain.id} rpcUrl ${rpc}: ${e.message}`);
        else warn(`chain ${chain.id} rpcUrl ${rpc} unreachable: ${e.message}`);
      }
    }
  }

  const pinned = [];
  for (const [key, c] of Object.entries(mainnet.contracts)) {
    pinned.push({ slug: 'chains', contract: { name: key, chainId: MAINNET, ...c } });
  }
  for (const [slug, p] of Object.entries(model.projects)) {
    for (const c of p.contracts) if (c.chainId === MAINNET) pinned.push({ slug, contract: c });
  }
  for (const { slug, contract } of pinned) {
    await pace();
    const result = await onchain.checkContractCode(url, contract, slug, fetchImpl, timeoutMs);
    errors.push(...result.errors);
    if (!result.errors.length) log(`ok   ${slug}/${contract.name} ${contract.address}`);
    const abi = slug === 'chains' ? undefined : model.abis[slug] && model.abis[slug][contract.artifact];
    if (!abi || result.errors.length) continue;
    // A proxy row's ABI may describe the shell's own functions (admin, upgradeTo) or the
    // implementation's, so compare against both dispatchers. These are the bytes whose hashes
    // were just checked: fetching them again could analyse an implementation upgraded in
    // between (Neon substitute R4 1).
    const codes = [result.code];
    if (result.implCode) codes.push(result.implCode);
    let coverage;
    try {
      coverage = selectorCoverage(abi, codes, options.dispatchStepBudget);
    } catch (e) {
      errors.push(`${slug}/${contract.name} ${contract.address}: selector check incomplete: ${e.message}`);
      continue;
    }
    const { present, missing, total } = coverage;
    const verdict = classifyCoverage(coverage);
    const label = `${slug}/${contract.name} ${contract.address}: ${contract.artifact}_abi.json`;
    if (verdict === 'error') {
      errors.push(`${label} matches only ${present.length}/${total} function selectors in the deployed bytecode (wrong ABI or wrong address)`);
    } else if (verdict === 'warn') {
      warn(`${label} has ${missing.length}/${total} functions not in the deployed bytecode: ${missing.join(', ')}`);
    } else if (total) {
      log(`ok   ${slug}/${contract.name} ABI ${present.length}/${total} selectors`);
    }
  }

  const mustHaveCode = [
    ...model.blacklistedTokens.filter(t => t.chainId === MAINNET).map(t => [`blacklisted token ${t.symbol}`, t.address]),
    ...model.vinuswap.poolBlacklist.filter(p => p.chainId === MAINNET).map(p => ['blacklisted pool', p.address]),
  ];
  for (const [label, address] of mustHaveCode) {
    await pace();
    const code = await onchain.getCode(url, address, fetchImpl, timeoutMs);
    if (!code || code === '0x') errors.push(`${label} ${address}: no code on chain ${MAINNET}`);
    else log(`ok   ${label} ${address}`);
  }

  if (model.vinuswap.chainId === MAINNET) {
    const { controller, factory } = model.vinuswap.deployments[CURRENT];
    const coder = AbiCoder.defaultAbiCoder();
    for (const tier of model.vinuswap.feeTiers) {
      const data = DEFAULT_TICK_SPACING + coder.encode(['address', 'uint24'], [factory, tier.fee]).slice(2);
      await pace();
      const raw = await onchain.ethCall(url, controller, data, fetchImpl, timeoutMs);
      const live = Number(coder.decode(['int24'], raw)[0]);
      const expected = tier.tickSpacing[CURRENT];
      if (live !== expected) {
        errors.push(`vinuswap fee ${tier.fee}: Controller.defaultTickSpacing is ${live}, registry says ${expected}`);
      } else {
        log(`ok   vinuswap fee ${tier.fee} tickSpacing ${live}`);
      }
    }
  }
  return errors;
}

module.exports = {
  checkRegistry,
  checkRegistryLive,
  checkSchemas,
  checkChecksums,
  checkDuplicates,
  checkAbis,
  checkVinuswap,
  exportedAddresses,
  selectorCoverage,
  classifyCoverage,
  dispatchedSelectors,
};
