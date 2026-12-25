const { expect } = require('chai');
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '../..');

function read(filePath) {
  return fs.readFileSync(path.join(root, filePath), 'utf8');
}

function abi(filePath) {
  return JSON.parse(read(filePath));
}

function names(items) {
  return items.map(item => item.name).filter(Boolean);
}

function normalizeNewlines(value) {
  return value.replace(/\r\n/g, '\n');
}

describe('VNS pricing oracle registry', () => {
  it('parses ordered RPC fallback lists without leaking full URLs in diagnostics', () => {
    const updater = require('../../scripts/update-vns-oracle');

    expect(
      updater.parseRpcUrls(
        'https://primary.example/rpc, https://backup.example/rpc',
        'https://legacy.example/rpc\nhttps://space.example/rpc',
      ),
    ).to.deep.equal([
      'https://primary.example/rpc',
      'https://backup.example/rpc',
      'https://legacy.example/rpc',
      'https://space.example/rpc',
    ]);
    expect(
      updater.rpcUrlsWithFallback(
        'https://default.example/rpc',
        'https://configured.example/rpc',
      ),
    ).to.deep.equal(['https://configured.example/rpc']);
    expect(updater.rpcUrlsWithFallback('https://default.example/rpc', '')).to.deep.equal([
      'https://default.example/rpc',
    ]);
    expect(
      updater.sanitizeRpcError(
        new Error('failed https://rpc.example/secret-token'),
        ['https://rpc.example/secret-token'],
      ),
    ).to.equal('failed https://rpc.example');
    expect(
      updater.sanitizeRpcError(
        new Error('failed https://rpc.example/secret-token-extra'),
        ['https://rpc.example/secret-token', 'https://rpc.example/secret-token-extra'],
      ),
    ).to.equal('failed https://rpc.example');
    // A server's error page can repeat the request path without the host.
    const key = 'secret-key-0123456789';
    expect(
      updater.sanitizeRpcError(new Error(`Cannot POST /v1/${key}`), [
        'https://rpc.example',
        `https://backup.example/v1/${key}`,
      ]),
    ).to.equal('Cannot POST /v1/[hidden]');
  });

  it('keeps the USD rent curve owner-governed and VC-enforced through the oracle', () => {
    const stableOracle = read('contracts/vns/source/contracts/ethregistrar/StablePriceOracle.sol');
    const controller = read('contracts/vns/source/contracts/ethregistrar/ETHRegistrarController.sol');

    expect(stableOracle).to.include('contract StablePriceOracle is IPriceOracle, Ownable');
    expect(stableOracle).to.include('function setRentPrices');
    expect(stableOracle).to.include('external onlyOwner');
    expect(stableOracle).to.include('return (amount * 1e8) / ethPrice;');

    expect(controller).to.include('IPriceOracle.Price memory price = _rentPrice');
    expect(controller).to.include('if (msg.value < totalPrice) revert InsufficientValue();');
    expect(controller).to.include('if (msg.value < price.base) revert InsufficientValue();');
  });

  it('guards automated oracle updates with the target chain and V3 TWAP pricing', () => {
    const updater = read('scripts/update-vns-oracle.js');

    expect(updater).to.include("'https://testnet-rpc.vinuchain.org'");
    expect(updater).to.include('process.env.VNS_ORACLE_RPC_URLS');
    expect(updater).to.include('resolveCheckedProvider(');
    expect(updater).to.include("await rawJsonRpc(url, 'eth_blockNumber')");
    expect(updater).to.include(
      'const EXPECTED_TARGET_CHAIN_ID = Number(process.env.VNS_ORACLE_CHAIN_ID || 206)',
    );
    expect(updater).to.include("await rawJsonRpc(url, 'eth_chainId')");
    expect(updater).to.include("'function observe(uint32[] secondsAgos) view returns");
    expect(updater).to.not.include('balanceOf(poolAddress)');
    expect(updater).to.include('const price = await resolveVnsOraclePrice(targetChainId);');

    // The strict gate is no longer keyed on chain id. It used to force strict on
    // mainnet, on the assumption that the pool corroborated the price. It does
    // not: all three VinuChain pools have observationCardinality 1, so observe()
    // returns spot rather than a TWAP. Forcing strict against a spot quote
    // guarantees an outage (guard fails -> no update -> StaleAnswer ->
    // rentPrice() reverts) while defending nothing. The pool is the price source
    // only when CoinGecko gives no price. Once all three pools keep a price
    // history, the guard applies again, but only to sends that don't allow a
    // single source.
    expect(updater).to.include('const observationCardinality = Number(');
    expect(updater).to.include('const isRealTwap = observationCardinality > 1;');
    expect(updater).to.include('const poolCanCorroborate = pool ? Boolean(pool.isRealTwap) : true;');
    expect(updater).to.include(
      'poolCanCorroborate && requirePoolGuard && !allowSingleSource',
    );
    expect(updater).to.not.include('targetChainId === MAINNET_CHAIN_ID');
  });

  it('keeps oracle maxAge defaults consistent across deploy, update, and workflow paths', () => {
    const deployer = read('scripts/deploy-vns-oracle-stack.js');
    const updater = read('scripts/update-vns-oracle.js');
    const workflow = read('.github/workflows/vns-oracle-update.yml');

    expect(deployer).to.include(
      'const ORACLE_MAX_AGE = BigInt(process.env.VNS_ORACLE_MAX_AGE_SECONDS || 12 * 60 * 60);',
    );
    expect(updater).to.include('function readRecordedOracleMaxAgeSeconds(chainId = EXPECTED_TARGET_CHAIN_ID)');
    expect(updater).to.include('deployment.oracleStack?.oracleMaxAgeSeconds');
    expect(updater).to.include('return readRecordedOracleMaxAgeSeconds() || 12n * 60n * 60n;');
    expect(workflow).to.not.include('VNS_EXPECTED_ORACLE_MAX_AGE_SECONDS');
    expect(workflow).to.include('VNS_ORACLE_RPC_URLS');
    expect(workflow).to.include('vars.VNS_ORACLE_RPC_URLS || vars.VNS_ORACLE_RPC_URL');
    expect(workflow).to.include("cron: '17 * * * *'");
  });

  it('caps VinuUsdOracle setter rails so owner cannot widen tolerances in a single tx', () => {
    const oracle = read('contracts/vns/VinuUsdOracle.sol');
    const mirror = read('contracts/vns/source/contracts/ethregistrar/VinuUsdOracle.sol');

    // Mirror invariant — top-level .sol must match source/contracts/.sol.
    expect(oracle).to.equal(mirror);

    // Three ceiling constants must be public so they're observable on-chain.
    expect(oracle).to.include('uint256 public constant MAX_CHANGE_BPS_CEILING = 2_000;');
    expect(oracle).to.include('uint256 public constant MAX_AGE_CEILING = 12 hours;');
    expect(oracle).to.include('uint256 public constant BOUNDS_WIDEN_FACTOR_CEILING = 2;');

    // Each ceiling enforced in the matching internal setter.
    expect(oracle).to.include('if (newMaxChangeBps > MAX_CHANGE_BPS_CEILING)');
    expect(oracle).to.include('revert MaxChangeBpsAboveCeiling(');
    expect(oracle).to.include('if (newMaxAge > MAX_AGE_CEILING)');
    expect(oracle).to.include('revert MaxAgeAboveCeiling(');
    expect(oracle).to.include('uint256 ceiling = priorWidth * BOUNDS_WIDEN_FACTOR_CEILING;');
    expect(oracle).to.include('revert BoundsWidenedTooMuch(');

    // First-set exemption: uninitialized state (minAnswer == 0) skips the widening cap.
    expect(oracle).to.include('if (minAnswer != 0)');
  });

  it('keeps the VinuUsdOracle artifact and build-info source aligned with the checked-in source', () => {
    const oracle = read('contracts/vns/source/contracts/ethregistrar/VinuUsdOracle.sol');
    const artifact = JSON.parse(
      read('contracts/vns/source/artifacts/contracts/ethregistrar/VinuUsdOracle.sol/VinuUsdOracle.json'),
    );
    const buildInfo = JSON.parse(
      read(`contracts/vns/source/artifacts/build-info/${artifact.buildInfoId}.json`),
    );
    const compiledSource =
      buildInfo.input.sources[artifact.inputSourceName]?.content;
    const abiNames = names(artifact.abi);

    expect(normalizeNewlines(compiledSource)).to.equal(normalizeNewlines(oracle));
    expect(abiNames).to.include('MAX_AGE_CEILING');
    expect(abiNames).to.include('MAX_CHANGE_BPS_CEILING');
    expect(abiNames).to.include('BOUNDS_WIDEN_FACTOR_CEILING');
    expect(abiNames).to.include('MaxAgeAboveCeiling');
    expect(abiNames).to.include('BoundsWidenedTooMuch');
  });

  it('publishes ABI entries for owner-controlled rent price updates', () => {
    const stableAbi = abi('contracts/vns/abis/contracts/ethregistrar/StablePriceOracle.sol/StablePriceOracle_abi.json');
    const exponentialAbi = abi(
      'contracts/vns/abis/contracts/ethregistrar/ExponentialPremiumPriceOracle.sol/ExponentialPremiumPriceOracle_abi.json',
    );
    const flatExponentialAbi = abi('contracts/vns/ExponentialPremiumPriceOracle_abi.json');

    for (const contractAbi of [stableAbi, exponentialAbi, flatExponentialAbi]) {
      const entryNames = names(contractAbi);
      expect(entryNames).to.include('owner');
      expect(entryNames).to.include('setRentPrices');
      expect(entryNames).to.include('InvalidRentPrices');
      expect(entryNames).to.include('RentPriceChanged');
    }
  });
});


describe('reconcileVnsPrice deviation / pool-advisory policy', () => {
  const { reconcileVnsPrice, toOracleSourceTag } = require('../../scripts/update-vns-oracle');
  const cg = { usd: 0.0003, source: 'coingecko', updatedAt: 1234567890 };
  // ~1% apart (within cap) and ~21% apart (over the 500 bps cap)
  // isRealTwap distinguishes a pool with a grown observation buffer (a genuine
  // TWAP, allowed to veto) from one at cardinality 1 (spot in disguise, not
  // allowed to veto). All three live VinuChain pools are the latter today.
  const poolClose = { usd: 0.000303, source: 'v3-twap', priceChainId: 207, deviationBps: 10, isRealTwap: true, pools: [] };
  const poolFar = { usd: 0.00037, source: 'v3-twap', priceChainId: 207, deviationBps: 10, isRealTwap: true, pools: [] };
  const poolFarSpotOnly = { ...poolFar, source: 'v3-spot', isRealTwap: false };

  it('returns coingecko+v3-twap when both sources agree within the cap', () => {
    const r = reconcileVnsPrice({
      coingecko: cg, pool: poolClose,
      requirePoolGuard: true, allowSingleSource: false, maxDeviationBps: 500,
    });
    expect(r.source).to.equal('coingecko+v3-twap');
    expect(r.usd).to.equal(cg.usd);
  });

  it('throws on deviation in strict mode (pool required, single-source disallowed)', () => {
    expect(() => reconcileVnsPrice({
      coingecko: cg, pool: poolFar,
      requirePoolGuard: true, allowSingleSource: false, maxDeviationBps: 500,
    })).to.throw(/deviation .* exceeds 500/);
  });

  it('falls back to CoinGecko on deviation when single-source is allowed (testnet send)', () => {
    const r = reconcileVnsPrice({
      coingecko: cg, pool: poolFar,
      requirePoolGuard: true, allowSingleSource: true, maxDeviationBps: 500,
      targetChainId: 206,
    });
    expect(r.usd).to.equal(cg.usd);
    expect(r.source).to.match(/pool advisory/);
    expect(toOracleSourceTag(r.source)).to.equal('coingecko-pool-advisory');
    expect(r.poolUsd).to.equal(poolFar.usd);
    expect(r.deviationBps).to.be.greaterThan(500);
  });

  it('still hard-fails a deviation against a REAL TWAP under the guard, on any chain', () => {
    for (const targetChainId of [206, 207]) {
      expect(() => reconcileVnsPrice({
        coingecko: cg, pool: poolFar,
        requirePoolGuard: true, allowSingleSource: false, maxDeviationBps: 500,
        targetChainId,
      })).to.throw(/deviation .* exceeds 500/);
    }
  });

  it('labels the on-chain source spot, not twap, when the pool has no buffer', () => {
    const poolCloseSpotOnly = { ...poolClose, source: 'v3-spot', isRealTwap: false };
    const r = reconcileVnsPrice({
      coingecko: cg, pool: poolCloseSpotOnly,
      requirePoolGuard: true, allowSingleSource: false, maxDeviationBps: 500,
    });
    expect(r.source).to.equal('coingecko+v3-spot');
    expect(r.usd).to.equal(cg.usd);
  });

  it('does NOT let a cardinality-1 pool veto CoinGecko, including on mainnet', () => {
    // This is the reversal. A pool at cardinality 1 returns spot, not a TWAP, so
    // it corroborates nothing — and letting it veto causes the outage it looks
    // like it prevents: no update, then StaleAnswer, then rentPrice() reverts and
    // registration stops chain-wide. The on-chain maxChangeBps/minAnswer/maxAnswer
    // clamps remain the real manipulation defence.
    const r = reconcileVnsPrice({
      coingecko: cg, pool: poolFarSpotOnly,
      requirePoolGuard: true, allowSingleSource: false, maxDeviationBps: 500,
      targetChainId: 207,
    });
    expect(r.usd).to.equal(cg.usd);
    expect(r.source).to.match(/pool advisory/);
  });

  it('still requires the pool on mainnet when the read fails outright', () => {
    // A MISSING pool is an infrastructure failure, not a useless answer: the
    // operator asked for corroboration and the read never happened. That keeps
    // failing under the guard.
    expect(() => reconcileVnsPrice({
      coingecko: cg, pool: null, poolError: 'OLD',
      requirePoolGuard: true, allowSingleSource: false, maxDeviationBps: 500,
      targetChainId: 207,
    })).to.throw(/V3 TWAP guard failed/);
  });

  it('falls back to CoinGecko on deviation when the pool guard is off (testnet dry-run)', () => {
    const r = reconcileVnsPrice({
      coingecko: cg, pool: poolFar,
      requirePoolGuard: false, allowSingleSource: false, maxDeviationBps: 500,
      targetChainId: 206,
    });
    expect(r.usd).to.equal(cg.usd);
    expect(r.source).to.match(/pool advisory/);
  });

  it('maps verbose diagnostic sources to contract-safe on-chain source tags', () => {
    const tag = toOracleSourceTag('coingecko (pool advisory: deviation exceeded cap)');
    expect(tag).to.equal('coingecko-pool-advisory');
    expect(Buffer.byteLength(tag, 'utf8')).to.be.at.most(32);
    expect(toOracleSourceTag('coingecko+v3-twap')).to.equal('coingecko+v3-twap');
    // a cardinality-1 pool is reported as spot, and that tag must survive to
    // the chain unchanged and within the 32-byte limit
    expect(toOracleSourceTag('coingecko+v3-spot')).to.equal('coingecko+v3-spot');
    expect(Buffer.byteLength('coingecko+v3-spot', 'utf8')).to.be.at.most(32);
    expect(() => toOracleSourceTag('x'.repeat(33))).to.throw(/max is 32/);
  });

  it('deploys the oracle with the contract-safe source tag when the pool is advisory (#156)', () => {
    const { vinuUsdOracleArgs } = require('../../scripts/deploy-vns-oracle-stack');
    const price = reconcileVnsPrice({
      coingecko: cg, pool: poolFarSpotOnly,
      requirePoolGuard: false, allowSingleSource: false, maxDeviationBps: 500,
      targetChainId: 206,
    });
    const [answer, source] = vinuUsdOracleArgs(price);
    expect(answer).to.equal(30000n);
    expect(source).to.equal('coingecko-pool-advisory');
  });

  it('requires the pool in strict mode when it is missing', () => {
    expect(() => reconcileVnsPrice({
      coingecko: cg, pool: null, poolError: 'OLD',
      requirePoolGuard: true, allowSingleSource: false, maxDeviationBps: 500,
    })).to.throw(/V3 TWAP guard failed/);
  });

  it('allows CoinGecko-only when not strict and the pool is missing', () => {
    const r = reconcileVnsPrice({
      coingecko: cg, pool: null, poolError: 'OLD',
      requirePoolGuard: false, allowSingleSource: false, maxDeviationBps: 500,
    });
    expect(r.usd).to.equal(cg.usd);
    expect(r.source).to.equal('coingecko');
  });

  it('throws when neither source is available', () => {
    expect(() => reconcileVnsPrice({
      coingecko: null, pool: null,
      requirePoolGuard: false, allowSingleSource: false, maxDeviationBps: 500,
    })).to.throw(/Unable to price VC/);
  });
});

describe('computeSteppedAnswers recovery helper', () => {
  const { computeSteppedAnswers } = require('../../scripts/update-vns-oracle');

  function assertEachStepWithinBps(start, steps, allowedBps) {
    let prev = start;
    for (const next of steps) {
      const delta = prev > next ? prev - next : next - prev;
      expect(delta * 10_000n <= prev * allowedBps).to.equal(true);
      prev = next;
    }
  }

  it('steps downward within allowedBps per transaction', () => {
    const steps = computeSteppedAnswers(42543n, 26136n, 2000n, 5);
    expect(steps).to.deep.equal([34035n, 27228n, 26136n]);
    assertEachStepWithinBps(42543n, steps, 2000n);
  });

  it('steps upward within allowedBps per transaction', () => {
    const steps = computeSteppedAnswers(20000n, 32000n, 2000n, 5);
    expect(steps).to.deep.equal([24000n, 28800n, 32000n]);
    assertEachStepWithinBps(20000n, steps, 2000n);
  });

  it('returns [target] when already within allowedBps', () => {
    expect(computeSteppedAnswers(10000n, 9000n, 2000n, 5)).to.deep.equal([9000n]);
    expect(computeSteppedAnswers(10000n, 10000n, 2000n, 5)).to.deep.equal([10000n]);
  });

  it('throws when drift exceeds maxSteps', () => {
    expect(() => computeSteppedAnswers(42543n, 26136n, 2000n, 2)).to.throw(
      /requires more than 2 step\(s\)/,
    );
  });

  it('gates VNS_ORACLE_STEP_RECOVERY strictly to manual workflow_dispatch runs', () => {
    const workflow = read('.github/workflows/vns-oracle-update.yml');
    expect(workflow).to.include(
      "VNS_ORACLE_STEP_RECOVERY: ${{ github.event_name == 'workflow_dispatch' && inputs.step_recovery == true && '1' || '0' }}",
    );
  });
});

describe('scheduled updates after a large price move (#161)', () => {
  const {
    isManualUpdate,
    resolveExpectedOracleMaxAge,
    toOracleSourceTag,
    verifyOracleForUpdate,
  } = require('../../scripts/update-vns-oracle');
  const HOUR = 3600n;
  const T = 1_798_000_000n;
  const OWNER = '0xD77b037c1F6F8Eb0D21629C97F6E330a7816557e';

  // updates: [hours before T, answer, source], oldest first. One update per
  // 20,000 blocks, so reading a day of them takes more than one query.
  function plan(updates, answer, options = {}) {
    const events = updates.map(([hoursAgo, current, source = 'coingecko'], i) => ({
      blockNumber: 1_000_000 + i * 20_000,
      args: { current, source, updatedAt: T - BigInt(hoursAgo) * HOUR },
    }));
    const last = events.at(-1).args;
    let eventReads = 0;
    const oracle = {
      getAddress: async () => OWNER,
      owner: async () => OWNER,
      decimals: async () => 8n,
      description: async () => 'VC / USD',
      version: async () => 1n,
      maxAge: async () => resolveExpectedOracleMaxAge(),
      minAnswer: async () => 1000n,
      maxAnswer: async () => 1_000_000n,
      maxChangeBps: async () => 2000n,
      latestStoredAnswer: async () => options.stored ?? last.current,
      updatedAt: async () => last.updatedAt,
      queryFilter: async (name, from, to) => {
        eventReads += 1;
        return events.filter((e) => e.blockNumber >= from && e.blockNumber <= to);
      },
    };
    const provider = {
      getCode: async () => '0x01',
      getBlockNumber: async () => events.at(-1).blockNumber + 10,
    };
    return verifyOracleForUpdate(provider, { getAddress: async () => OWNER }, oracle, answer, {
      scheduled: true,
      chainId: 206,
      source: 'coingecko',
      ...options,
    }).then(
      ({ steps }) => ({ steps, eventReads }),
      (error) => ({ error: error.message, advice: error.advice, eventReads }),
    );
  }

  it('takes one step of at most 20% towards the market, and never past it', async () => {
    const day = [[30, 20_000n], [1, 20_000n]];
    expect((await plan(day, 39_000n)).steps).to.deep.equal([24_000n]);
    expect((await plan(day, 11_000n)).steps).to.deep.equal([16_000n]);
    expect((await plan(day, 23_000n)).steps).to.deep.equal([23_000n]);
    // 24,001 is 2000 bps away once rounded down, but the contract rejects it.
    expect((await plan(day, 24_001n)).steps).to.deep.equal([24_000n]);
  });

  it('never steps towards a price that is not from CoinGecko, by hand either', async () => {
    const day = [[30, 20_000n], [1, 20_000n]];
    for (const options of [{}, { scheduled: false, stepRecovery: true }]) {
      const result = await plan(day, 39_000n, { source: 'v3-spot', ...options });
      expect(result.error).to.match(/v3-spot, not CoinGecko/);
      expect(result.advice).to.match(/continue when it is back/).and.not.match(/step_recovery/);
    }
  });

  it('stops for a person past 2x in 24 hours, however small the last move is', async () => {
    const up = [[30, 20_000n], [3, 24_000n], [2, 28_800n], [1, 34_560n]];
    expect((await plan(up, 40_000n)).steps).to.deep.equal([40_000n]);
    const doubled = await plan(up, 40_001n);
    expect(doubled.error).to.match(/more than 2x away .* \(20000-34560\)/);
    expect(doubled.advice).to.match(/person has to check the VC price/);

    const down = [[30, 20_000n], [3, 16_000n], [2, 12_800n]];
    expect((await plan(down, 10_300n)).steps).to.deep.equal([10_300n]);
    expect((await plan([...down, [1, 10_300n]], 9_999n)).error).to.match(/more than 2x away/);
  });

  it('counts 24 hours back from the last update, so waiting does not lift the limit', async () => {
    const stopped = [[100, 20_000n], [73, 24_000n], [72, 28_800n], [71, 34_560n]];
    expect((await plan(stopped, 60_000n)).error).to.match(/more than 2x away/);
    // Moves older than that no longer count.
    const old = [[60, 20_000n], [50, 24_000n], [40, 28_800n], [1, 34_560n]];
    expect((await plan(old, 60_000n)).steps).to.deep.equal([41_472n]);
  });

  it('starts the limit again from an update a person sent', async () => {
    const tag = toOracleSourceTag('coingecko', true);
    const recovered = [[30, 20_000n], [3, 20_000n], [2, 41_472n, tag], [1, 49_766n, tag]];
    expect((await plan(recovered, 59_000n)).steps).to.deep.equal([59_000n]);
    expect(
      Buffer.byteLength(
        toOracleSourceTag('coingecko (pool advisory: deviation exceeded cap)', true),
        'utf8',
      ),
    ).to.be.at.most(32);
  });

  it('refuses when the events do not account for the stored answer', async () => {
    const result = await plan([[30, 20_000n], [1, 20_000n]], 20_100n, { stored: 20_050n });
    expect(result.error).to.match(/don't match its stored answer/);
  });

  it('never applies outside testnet, whatever the workflow sets', async () => {
    for (const chainId of [205, 207]) {
      const day = [[30, 20_000n], [1, 20_000n]];
      const large = await plan(day, 39_000n, { chainId });
      expect(large.error).to.equal('Answer update deviation 9500 bps exceeds 2000');
      expect(large.eventReads).to.equal(0);
      expect((await plan(day, 23_000n, { chainId })).steps).to.deep.equal([23_000n]);
    }
  });

  it('tags only updates a person sends on testnet, going by the run that started them', () => {
    expect(isManualUpdate(206, false)).to.equal(true);
    expect(isManualUpdate(206, true)).to.equal(false);
    expect(isManualUpdate(207, false)).to.equal(false);
    expect(read('.github/workflows/vns-oracle-update.yml')).to.include(
      "VNS_ORACLE_SCHEDULED: ${{ github.event_name == 'schedule' && '1' || '0' }}",
    );
  });
});

describe('a malformed private key', () => {
  const key = '1234567890abcdef'.repeat(4);
  const malformed = [`${key} `, `${key.slice(0, -1)}g`, key.slice(1), `0x${key}\n`, 'not a key'];

  // Any 8 characters in a row count as showing the key.
  function expectHidden(output, value) {
    for (let i = 0; i + 8 <= value.length; i++) {
      expect(output).to.not.include(value.slice(i, i + 8));
    }
  }

  it('is never part of the error, its stack or its cause', () => {
    const { walletFromKey } = require('../../scripts/utils/wallet-from-key');
    expect(walletFromKey('KEY', key).address).to.match(/^0x[0-9a-fA-F]{40}$/);
    for (const value of malformed) {
      let error;
      try {
        walletFromKey('KEY', value);
      } catch (thrown) {
        error = thrown;
      }
      expect(error.message).to.match(/^KEY is not a valid private key/);
      expect(error.cause).to.equal(undefined);
      expectHidden(error.stack, value);
    }
  });

  // The RPC is a closed port, so a script that called it first would fail in another way.
  for (const [script, ...args] of [
    ['update-vns-oracle.js', '--send'],
    ['transfer-vns-ownership.js', '--send', `--new-owner=0x${'11'.repeat(20)}`],
    ['lock-vinu-root.js'],
    ['deploy-vns-oracle-stack.js'],
  ]) {
    it(`stops ${script} before any RPC call and is never printed`, function () {
      this.timeout(20_000);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vns-key-'));
      try {
        const summary = path.join(dir, 'summary.md');
        fs.writeFileSync(summary, '');
        const run = spawnSync(process.execPath, [`scripts/${script}`, ...args], {
          cwd: root,
          encoding: 'utf8',
          timeout: 15_000,
          env: {
            ...process.env,
            GITHUB_STEP_SUMMARY: summary,
            VNS_DEPLOYER_PRIVATE_KEY: malformed[1],
            VNS_ORACLE_PRIVATE_KEY: malformed[1],
            VNS_ORACLE_RPC_URL: 'http://127.0.0.1:1',
            VNS_ORACLE_RPC_URLS: 'http://127.0.0.1:1',
            VNS_PRICE_RPC_URLS: 'http://127.0.0.1:1',
          },
        });
        const output = `${run.stdout}${run.stderr}${fs.readFileSync(summary, 'utf8')}`;
        expect(run.status).to.equal(1);
        expect(output).to.include('is not a valid private key');
        expectHidden(output, malformed[1]);
      } finally {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  }
});

describe('VNS oracle health check script', () => {
  const { Interface } = require('ethers');
  const {
    DEFAULT_TESTNET_ORACLE,
    ORACLE_HEALTH_ABI,
    describeConfirmedRevert,
    evaluateOracleHealth,
    resolveCheckConfig,
    safeErrorMessage,
  } = require('../../scripts/check-vns-oracle');

  it('pins the actual VinuUsdOracle selectors and avoids AggregatorV3 getters', () => {
    const oracleAbi = abi('contracts/vns/VinuUsdOracle_abi.json');
    const fnNames = names(oracleAbi.filter(item => item.type === 'function'));

    expect(fnNames).to.include('updatedAt');
    expect(fnNames).to.include('maxAge');
    expect(fnNames).to.include('latestAnswer');
    expect(fnNames).to.include('latestStoredAnswer');
    expect(fnNames).to.include('decimals');
    expect(fnNames).to.include('source');
    expect(fnNames).to.not.include('latestRoundData');
    expect(fnNames).to.not.include('latestTimestamp');

    // Every function the check calls must exist, with the same selector, in
    // the published contract ABI; the hex values are the ones documented in
    // contracts/vns/README.md.
    const published = new Interface(oracleAbi);
    const used = new Interface(ORACLE_HEALTH_ABI);
    const usedSelectors = {};
    used.forEachFunction((fn) => {
      usedSelectors[fn.name] = fn.selector;
      expect(published.getFunction(fn.name).selector, fn.name).to.equal(fn.selector);
    });
    expect(usedSelectors).to.deep.equal({
      latestAnswer: '0x50d25bcd',
      latestStoredAnswer: '0x98920d46',
      updatedAt: '0x7519ab50',
      maxAge: '0x687043c5',
      decimals: '0x313ce567',
      source: '0x67e828bf',
    });
    expect(used.getError('StaleAnswer').selector).to.equal(
      published.getError('StaleAnswer').selector,
    );

    const pkg = JSON.parse(read('package.json'));
    expect(pkg.scripts['vns:oracle:check']).to.equal('node scripts/check-vns-oracle.js');
  });

  it('passes when the oracle answer is fresh and consistent', () => {
    const result = evaluateOracleHealth({
      answer: 25867n,
      storedAnswer: 25867n,
      updatedAt: 1_797_939_812n,
      maxAge: 86_400n,
      decimals: 8,
      source: 'coingecko+v3-spot',
      nowSeconds: 1_797_953_556,
      recordedMaxAgeSeconds: 86_400n,
    });

    expect(result.ok).to.equal(true);
    expect(result.isFresh).to.equal(true);
    expect(result.formattedUsd).to.equal('0.00025867');
    expect(result.ageSeconds).to.equal(13_744);
    expect(result.remainingSeconds).to.equal(72_656);
    expect(result.errors).to.deep.equal([]);
    expect(result.warnings).to.deep.equal([]);
  });

  it('fails when the answer is stale, mismatched, zero, or in the future', () => {
    const stale = evaluateOracleHealth({
      answer: 25867n,
      storedAnswer: 25867n,
      updatedAt: 1_000n,
      maxAge: 3_600n,
      decimals: 8,
      source: 'coingecko',
      nowSeconds: 5_000,
    });
    expect(stale.ok).to.equal(false);
    expect(stale.isFresh).to.equal(false);
    expect(stale.errors.join(' ')).to.match(/stale/i);

    const mismatched = evaluateOracleHealth({
      answer: 25867n,
      storedAnswer: 25000n,
      updatedAt: 1_000n,
      maxAge: 3_600n,
      decimals: 8,
      source: 'coingecko',
      nowSeconds: 1_500,
    });
    expect(mismatched.ok).to.equal(false);
    expect(mismatched.errors.join(' ')).to.match(/latestStoredAnswer/);

    const future = evaluateOracleHealth({
      answer: 0n,
      storedAnswer: 0n,
      updatedAt: 2_000n,
      maxAge: 3_600n,
      decimals: 8,
      source: 'coingecko',
      nowSeconds: 1_000,
    });
    expect(future.ok).to.equal(false);
    expect(future.errors.join(' ')).to.match(/must be > 0/);
    expect(future.errors.join(' ')).to.match(/in the future/);
  });

  it('fails the watch once half of the lifetime has passed, and only the watch (#164)', () => {
    const check = (ageSeconds, watch) =>
      evaluateOracleHealth({
        answer: 25867n,
        storedAnswer: 25867n,
        updatedAt: 1_797_939_812n,
        maxAge: 43_200n,
        decimals: 8,
        source: 'coingecko',
        nowSeconds: 1_797_939_812 + ageSeconds,
        watch,
      });
    expect(check(21_599, true).ok).to.equal(true);
    expect(check(21_600, true).errors).to.deep.equal([
      'no update for 6.0 h: the price expires in 6.0 h',
    ]);
    expect(check(21_600, false).ok).to.equal(true);
    expect(check(43_201, true).errors.join()).to.match(/stale/).and.not.match(/no update for/);
  });

  it('retries a failed read before the watch gives up, and names the right reason (#164)', async () => {
    const { alertReason, checkWithRetries } = require('../../scripts/check-vns-oracle');
    const attempts = [];
    const failing = (failures) => async (attempt) => {
      attempts.push(attempt);
      if (attempt < failures) throw new Error('RPC down');
      return 'report';
    };
    const wait = async () => {};
    expect(await checkWithRetries({ check: failing(3), wait })).to.equal('report');
    expect(attempts).to.deep.equal([0, 1, 2, 3]);
    const error = await checkWithRetries({ check: failing(4), wait }).catch((e) => e);
    expect(error.message).to.equal('RPC down');

    const reason = (ageSeconds, isFresh) => alertReason({ ageSeconds, isFresh, maxAgeSeconds: 43_200 });
    expect(reason(43_201, false)).to.equal('expired');
    expect(reason(21_600, true)).to.equal('overdue');
    expect(reason(60, true)).to.equal('invalid');
  });

  it('warns when on-chain maxAge diverges from recorded deployment metadata', () => {
    const result = evaluateOracleHealth({
      answer: 25867n,
      storedAnswer: 25867n,
      updatedAt: 1_000n,
      maxAge: 43_200n,
      decimals: 8,
      source: 'coingecko',
      nowSeconds: 1_500,
      recordedMaxAgeSeconds: 86_400n,
    });

    expect(result.ok).to.equal(true);
    expect(result.warnings).to.have.lengthOf(1);
    expect(result.warnings[0]).to.match(/differs from recorded deployment maxAge/);
  });

  it('reports a latestAnswer() revert together with the staleness math', () => {
    const result = evaluateOracleHealth({
      answer: null,
      answerError: 'StaleAnswer(1000, 3600)',
      storedAnswer: 25867n,
      updatedAt: 1_000n,
      maxAge: 3_600n,
      decimals: 8,
      source: 'coingecko',
      nowSeconds: 5_000,
    });

    expect(result.ok).to.equal(false);
    expect(result.answer).to.equal(null);
    expect(result.storedAnswer).to.equal('25867');
    expect(result.isFresh).to.equal(false);
    expect(result.errors).to.deep.equal([
      'latestAnswer() reverted: StaleAnswer(1000, 3600)',
      'oracle answer is stale: age 4000s > maxAge 3600s',
    ]);
  });

  it('decodes the StaleAnswer revert by name through the health-check ABI', async () => {
    const { Contract, makeError } = require('ethers');
    const oracleAbi = abi('contracts/vns/VinuUsdOracle_abi.json');
    const revertData = new Interface(oracleAbi).encodeErrorResult('StaleAnswer', [1n, 86_400n]);
    // Same bytes the live testnet oracle returned for latestAnswer() with
    // updatedAt forced to 1 via an eth_call state override.
    expect(revertData).to.equal(
      '0xee2191120000000000000000000000000000000000000000000000000000000000000001' +
        '0000000000000000000000000000000000000000000000000000000000015180',
    );

    const runner = {
      call: async () => {
        throw makeError('execution reverted', 'CALL_EXCEPTION', { data: revertData });
      },
    };
    const oracle = new Contract(DEFAULT_TESTNET_ORACLE, ORACLE_HEALTH_ABI, runner);
    let caught;
    try {
      await oracle.latestAnswer();
    } catch (error) {
      caught = error;
    }
    expect(caught, 'latestAnswer() should reject').to.exist;
    expect(caught.revert.name).to.equal('StaleAnswer');
    expect(caught.revert.args.map(String)).to.deep.equal(['1', '86400']);
    expect(describeConfirmedRevert(caught)).to.equal('StaleAnswer(1, 86400)');

    // A failed call with no revert data (rate limit, dropped connection) is an
    // RPC failure, not an oracle fault, so it must not be reported as a revert.
    const noData = makeError('missing revert data', 'CALL_EXCEPTION', { data: null });
    expect(describeConfirmedRevert(noData)).to.equal(null);
    expect(describeConfirmedRevert(new Error('rate limited'))).to.equal(null);
  });

  it('reads the recorded maxAge for the chain being checked', () => {
    const { readRecordedOracleMaxAgeSeconds } = require('../../scripts/update-vns-oracle');
    const recorded = JSON.parse(read('contracts/vns/deployment-testnet.json')).oracleStack
      .oracleMaxAgeSeconds;
    expect(readRecordedOracleMaxAgeSeconds(206)).to.equal(BigInt(recorded));
    // No mainnet deployment record yet, so there is nothing to compare against.
    expect(readRecordedOracleMaxAgeSeconds(207)).to.equal(null);
  });

  it('picks the RPC per chain and requires an explicit oracle off testnet', () => {
    expect(resolveCheckConfig({})).to.deep.equal({
      expectedChainId: 206,
      oracleAddress: DEFAULT_TESTNET_ORACLE,
      rpcUrls: ['https://testnet-rpc.vinuchain.org'],
    });

    expect(() => resolveCheckConfig({ VNS_ORACLE_CHAIN_ID: '207' })).to.throw(
      /VNS_USD_ORACLE_ADDRESS is required for chain 207/,
    );
    expect(
      resolveCheckConfig({
        VNS_ORACLE_CHAIN_ID: '207',
        VNS_USD_ORACLE_ADDRESS: '0x0000000000000000000000000000000000000001',
      }),
    ).to.deep.equal({
      expectedChainId: 207,
      oracleAddress: '0x0000000000000000000000000000000000000001',
      rpcUrls: ['https://rpc.vinuchain.org'],
    });
    expect(
      resolveCheckConfig({
        VNS_ORACLE_RPC_URLS: 'https://a.example/rpc,https://b.example/rpc',
      }).rpcUrls,
    ).to.deep.equal(['https://a.example/rpc', 'https://b.example/rpc']);
    expect(() => resolveCheckConfig({ VNS_ORACLE_CHAIN_ID: '205' })).to.throw(
      /not a supported oracle network/,
    );
  });

  it('keeps RPC response bodies and request URLs out of reported errors', () => {
    const { makeError } = require('ethers');
    // A gateway 503 whose body echoes the keyed request path.
    const error = makeError('server response 503 Service Unavailable', 'SERVER_ERROR', {
      info: {
        requestUrl: 'https://rpc.example/v1/SECRET-KEY',
        responseBody: 'upstream failed for /v1/SECRET-KEY',
        responseStatus: '503 Service Unavailable',
      },
    });
    expect(error.message).to.include('SECRET-KEY');

    const reported = safeErrorMessage(error);
    expect(reported).to.equal('server response 503 Service Unavailable (SERVER_ERROR)');
    expect(safeErrorMessage(new Error('no contract code at 0x01'))).to.equal(
      'no contract code at 0x01',
    );
  });
});
