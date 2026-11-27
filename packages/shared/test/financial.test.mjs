import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  catastrophicSplit,
  feeRateBps,
  findKnownToken,
  getChainMetadata,
  isTimely,
  LOW_GAS_MAINNET_CHAIN_IDS,
  minBondUnits,
  minPrincipalUnits,
  normalSettlement,
  partialBondCosts,
  quoteFee,
  SUPPORTED_CHAINS,
  toUsd6Units,
} from "../dist/index.js";

describe("fee tiers (locked boundaries)", () => {
  it("matches spec boundaries", () => {
    assert.equal(feeRateBps(10800), 25);
    assert.equal(feeRateBps(10801), 50);
    assert.equal(feeRateBps(86399), 50);
    assert.equal(feeRateBps(86400), 70);
    assert.equal(feeRateBps(259200), 70);
    assert.equal(feeRateBps(259201), 100);
    assert.equal(feeRateBps(604800), 100);
    assert.equal(feeRateBps(604801), 200);
  });
});

describe("quote ceil (P-01)", () => {
  it("takes the 0.50 minimum on small deals", () => {
    assert.equal(quoteFee(5_000_000n, 3600), 500_000n);
  });
  it("ceils fractional schedule amounts", () => {
    // 10,000,001 * 25bps = 25,000.0025 -> ceil 25,001 -> clamped to 500,000 minimum
    assert.equal(quoteFee(10_000_001n, 3600), 500_000n);
    // Large principal where schedule exceeds minimum: 100,000,001 * 200bps = 2,000,000.02 -> ceil
    assert.equal(quoteFee(100_000_001n, 604801), 2_000_001n);
  });
});

describe("L-NORMAL (ledger examples)", () => {
  it("buyer-paid 100 USDC, 70 award", () => {
    const r = normalSettlement(100_000_000n, 500_000n, 70_000_000n, 10_000);
    assert.deepEqual(
      [r.buyerClaim, r.sellerClaim, r.earnedFee],
      [30_150_000n, 70_000_000n, 350_000n],
    );
  });
  it("seller-paid 5 USDC, 0.10 award", () => {
    const r = normalSettlement(5_000_000n, 500_000n, 100_000n, 0);
    assert.deepEqual([r.buyerClaim, r.sellerClaim, r.earnedFee], [4_900_000n, 90_000n, 10_000n]);
  });
  it("split odd fee stays within one unit", () => {
    const r = normalSettlement(100_000_000n, 500_001n, 50_000_000n, 5_000);
    assert.equal(r.buyerFee + r.sellerFee, r.earnedFee);
    assert.ok(r.sellerFee - r.buyerFee <= 1n && r.buyerFee - r.sellerFee <= 1n);
  });
  it("S=0 earns zero and returns funding", () => {
    const r = normalSettlement(5_000_000n, 500_000n, 0n, 10_000);
    assert.equal(r.earnedFee, 0n);
    assert.equal(r.buyerClaim, r.funded);
  });
});

describe("P-03 partial bond costs", () => {
  it("generalizes full-win endpoints", () => {
    assert.deepEqual(partialBondCosts(100n, 0n, 5n, 5n), { buyerCost: 0n, sellerCost: 5n });
    assert.deepEqual(partialBondCosts(100n, 100n, 5n, 5n), { buyerCost: 5n, sellerCost: 0n });
  });
});

describe("P-02 catastrophic split", () => {
  it("odd unit goes to buyer", () => {
    assert.deepEqual(catastrophicSplit(5_000_001n), { buyerShare: 2_500_001n, sellerShare: 2_500_000n });
  });
});

describe("deadline comparisons", () => {
  it("timely is strict <", () => {
    assert.equal(isTimely(99, 100), true);
    assert.equal(isTimely(100, 100), false);
  });
});

describe("18-decimal BSC scaling and chain catalog", () => {
  it("scales minimums, quotes, and settlements for 18-decimal tokens", () => {
    const e18 = 10n ** 18n;
    assert.equal(minPrincipalUnits(18), 5n * e18);
    assert.equal(minBondUnits(18), 5n * e18);
    assert.equal(quoteFee(5n * e18, 3600, 18), (e18 / 2n));
    const settled = normalSettlement(100n * e18, e18 / 2n, 70n * e18, 10_000, 18);
    assert.equal(settled.earnedFee, 350_000n * 10n ** 12n);
    assert.equal(settled.buyerClaim + settled.sellerClaim + settled.earnedFee, settled.funded);
    assert.equal(toUsd6Units(5n * e18 + 1n, 18), 5_000_001n);
  });

  it("exposes verified Base, BSC, Arbitrum, Optimism, Polygon, and Ethereum metadata", () => {
    const bsc = getChainMetadata(56);
    assert.equal(bsc.nativeSymbol, "BNB");
    assert.equal(bsc.hasSequencerFeed, false);
    const bscUsdt = findKnownToken(56, "0x55d398326f99059ff775485246999027b3197955");
    assert.equal(bscUsdt.symbol, "USDT");
    assert.equal(bscUsdt.decimals, 18);
    assert.equal(bscUsdt.supportsEip3009, false);
    const ethUsdt = findKnownToken(1, "0xdAC17F958D2ee523a2206206994597C13D831ec7");
    assert.equal(ethUsdt.resetApprovalBeforeIncrease, true);
    const baseUsdc = findKnownToken(8453, "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
    assert.equal(baseUsdc.supportsEip3009, true);
    assert.deepEqual([...LOW_GAS_MAINNET_CHAIN_IDS], [56, 8453, 137, 42161, 10]);
    assert.equal(SUPPORTED_CHAINS[0].chainId, 56);
    assert.equal(LOW_GAS_MAINNET_CHAIN_IDS.includes(1), false);
  });
});
