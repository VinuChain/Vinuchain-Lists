const { expect } = require("chai");
const fs = require("fs");
const path = require("path");
const { Interface } = require("ethers");

const QUOTA_PROXY = "0x824B93dE7221cf8a35FBd29d5202f6eFa3A29C5D";
const PRE_RECEIVER_IMPLEMENTATION =
  "0x0c8735bD6b3E90eaD4cdAB917474Cc6e8E58ce82";
const KNOWN_BUG_PAYBACK_V2 = "0xdEA4687FDBA2528d1b30222e199c90b63AF8c850";
const STALE_RECEIVER_IMPLEMENTATION =
  "0x80DA5f5e78c94EE5125Be515Ad4cd248469B57ba";
const CORRECTED_PAYBACK_V2 = "0x89D1cBD9DEAaB4dFf6f800a336FBDd9A5c6829e4";

function readJson(relativePath) {
  return JSON.parse(
    fs.readFileSync(path.join(__dirname, "../..", relativePath), "utf8"),
  );
}

function readText(relativePath) {
  return fs.readFileSync(path.join(__dirname, "../..", relativePath), "utf8");
}

// Testnet rows only: mainnet rows share these names (the mainnet Quota V1 proxy and
// implementation), and a lookup must not depend on row order.
function getContract(info, name) {
  return info.contracts.find((entry) => entry.name === name && entry.chainId === 206);
}

function hasPayableStakeFor(abi) {
  return abi.some(
    (entry) =>
      entry.type === "function" &&
      entry.name === "stakeFor" &&
      entry.stateMutability === "payable" &&
      entry.inputs?.length === 1 &&
      entry.inputs[0]?.type === "address",
  );
}

function hasUnstakeFor(abi) {
  return abi.some(
    (entry) =>
      entry.type === "function" &&
      entry.name === "unstakeFor" &&
      entry.stateMutability === "nonpayable" &&
      entry.inputs?.length === 2 &&
      entry.inputs[0]?.type === "address" &&
      entry.inputs[1]?.type === "uint256",
  );
}

function hasGetFundedStake(abi) {
  return abi.some(
    (entry) =>
      entry.type === "function" &&
      entry.name === "getFundedStake" &&
      entry.stateMutability === "view" &&
      entry.inputs?.length === 2 &&
      entry.inputs[0]?.type === "address" &&
      entry.inputs[1]?.type === "address",
  );
}

function hasGetExternallyFundedStake(abi) {
  return abi.some(
    (entry) =>
      entry.type === "function" &&
      entry.name === "getExternallyFundedStake" &&
      entry.stateMutability === "view" &&
      entry.inputs?.length === 1 &&
      entry.inputs[0]?.type === "address",
  );
}

// The deployed implementation's full surface, from the solc 0.8.19 compile that reproduces its
// runtime code: any substitution, not just a change in count, fails (Codex review of #131, 9).
const DEPLOYED_FUNCTIONS = [
  "MAX_FEE_REFUND_BLOCK_COUNT()", "MAX_HOLD_TIME()", "MAX_MIN_STAKE()", "MAX_QUOTA_FACTOR()",
  "MIN_FEE_REFUND_BLOCK_COUNT()", "MIN_HOLD_TIME()", "MIN_MIN_STAKE()", "MIN_QUOTA_FACTOR()",
  "completedWithdrawalRequestIDs(address,uint256)", "feeRefundBlockCount()",
  "getActiveWithdrawalRequestIDs(address,uint256,uint256)", "getActiveWrRequests(address,uint256,uint256)",
  "getCompletedWrRequests(address,uint256,uint256)", "getNumberOfActiveWithdrawalRequestIDs(address)",
  "getNumberOfCompletedWithdrawalRequestIDs(address)", "getStake(address)",
  "getWithdrawalRequest(address,uint256)", "hasActiveWithdrawalRequestId(address,uint256)", "holdTime()",
  "initialize(address,uint16,uint256,uint256,uint256)", "minStake()", "owner()", "quotaFactor()",
  "renounceOwnership()", "setFeeRefundBlockCount(uint16)", "setHoldTime(uint256)", "setMinStake(uint256)",
  "setQuotaFactor(uint256)", "stake()", "totalStake()", "transferOwnership(address)", "unstake(uint256)",
  "withdrawStake(uint256)", "withdrawalRequestIdCounter()",
];
const DEPLOYED_EVENTS = [
  "Delegate(address,uint256)", "FeeRefundBlockCountUpdated(uint16)", "HoldTimeUpdated(uint256)",
  "Initialized(uint8)", "MinStakeUpdated(uint256)", "OwnershipTransferred(address,address)",
  "QuotaFactorUpdated(uint256)", "Undelegated(address,uint256,uint256)", "Withdrawn(address,uint256,uint256)",
];

function signatures(abi, type) {
  const iface = new Interface(abi);
  const out = [];
  if (type === "function") iface.forEachFunction((f) => out.push(f.format("sighash")));
  else iface.forEachEvent((e) => out.push(e.format("sighash")));
  return out.sort();
}

describe("VinuChain quota registry receiver metadata", () => {
  // The QuotaContract artifact describes the implementation actually deployed at
  // 0x0c87…: the source verified for it on the testnet explorer (fully verified, solc
  // 0.8.19), which compiles to its runtime code byte for byte. That implementation predates the
  // receiver functions (stakeFor, unstakeFor, getFundedStake) and
  // getWithdrawalRequestDelegator, which QuotaContractV2 has; getExternallyFundedStake is in
  // neither deployed generation (issue #110).
  it("tracks the Quota proxy and the pre-receiver implementation's deployed ABI/source", () => {
    const info = readJson("contracts/vinuchain/info.json");
    const abi = readJson("contracts/vinuchain/QuotaContract_abi.json");
    const source = readText("contracts/vinuchain/QuotaContract.sol");

    const proxy = getContract(info, "OptimizedTransparentUpgradeableProxy");
    const quota = getContract(info, "QuotaContract");

    expect(proxy.address).to.equal(QUOTA_PROXY);
    expect(proxy.description).to.include("Legacy testnet Quota/Payback");
    expect(quota).to.exist;
    expect(quota.address).to.equal(PRE_RECEIVER_IMPLEMENTATION);
    expect(quota.artifact || quota.name).to.equal("QuotaContract");
    expect(quota.description).to.include("Historical verified pre-PaybackV2");
    expect(signatures(abi, "function")).to.deep.equal([...DEPLOYED_FUNCTIONS].sort());
    expect(signatures(abi, "event")).to.deep.equal([...DEPLOYED_EVENTS].sort());
    expect(hasPayableStakeFor(abi)).to.equal(false);
    expect(hasUnstakeFor(abi)).to.equal(false);
    expect(hasGetFundedStake(abi)).to.equal(false);
    expect(hasGetExternallyFundedStake(abi)).to.equal(false);
    expect(source).to.include("pragma solidity 0.8.19;");
    expect(source).to.include(
      "contract QuotaContract is Initializable, OwnableUpgradeable",
    );
    expect(source).to.not.include("function stakeFor(");
    expect(source).to.not.include("function unstakeFor(");
    expect(source).to.not.include("getFundedStake");
    expect(source).to.not.include("getExternallyFundedStake");
    expect(source).to.not.include("getWithdrawalRequestDelegator");

    // Both getters on both generations: V2 has getWithdrawalRequestDelegator and, like the
    // legacy implementation, no getExternallyFundedStake.
    const v2 = readJson("contracts/vinuchain/QuotaContractV2_abi.json");
    expect(signatures(abi, "function")).to.not.include("getWithdrawalRequestDelegator(address,uint256)");
    expect(signatures(v2, "function")).to.include("getWithdrawalRequestDelegator(address,uint256)");
    expect(hasGetExternallyFundedStake(v2)).to.equal(false);

    expect(getContract(info, "QuotaContractReceiverImplementation")).to.equal(
      undefined,
    );
    expect(
      info.contracts.find(
        (entry) =>
          entry.address.toLowerCase() ===
          STALE_RECEIVER_IMPLEMENTATION.toLowerCase(),
      ),
    ).to.equal(undefined);
  });

  it("binds the corrected PaybackV2 address to the V2 artifacts only", () => {
    const info = readJson("contracts/vinuchain/info.json");
    const v2Abi = readJson("contracts/vinuchain/QuotaContractV2_abi.json");
    const v2Source = readText("contracts/vinuchain/QuotaContractV2.sol");
    const v2 = info.contracts.find(
      (entry) =>
        entry.name === "QuotaContractV2" &&
        entry.chainId === 206 &&
        (entry.generation || "current") === "current",
    );

    // The superseded 2026-05-14 deployment is listed only as a legacy row with its own
    // artifact, never as the current generation and never bound to the V2 artifacts.
    const superseded = info.contracts.filter(
      (entry) =>
        entry.address.toLowerCase() === KNOWN_BUG_PAYBACK_V2.toLowerCase(),
    );
    expect(superseded).to.have.length(1);
    expect(superseded[0].generation).to.equal("legacy-2026-05");
    expect(superseded[0].artifact).to.equal("QuotaContractV2Legacy202605");
    const supersededAbi = readJson(
      "contracts/vinuchain/QuotaContractV2Legacy202605_abi.json",
    );
    expect(hasUnstakeFor(supersededAbi)).to.equal(false);
    expect(hasGetFundedStake(supersededAbi)).to.equal(false);
    expect(v2).to.exist;
    expect(v2.address).to.equal(CORRECTED_PAYBACK_V2);
    expect(v2.artifact).to.equal("QuotaContractV2");
    expect(v2.description).to.include("Active testnet PaybackV2");
    expect(v2.description).to.include("unstakeFor(address,uint256)");
    expect(hasPayableStakeFor(v2Abi)).to.equal(true);
    expect(hasUnstakeFor(v2Abi)).to.equal(true);
    expect(hasGetFundedStake(v2Abi)).to.equal(true);
    expect(v2Source).to.include(
      "function unstakeFor(address delegator, uint256 amount)",
    );
    expect(v2Source).to.include("getFundedStake[msg.sender][delegator]");
  });
});
