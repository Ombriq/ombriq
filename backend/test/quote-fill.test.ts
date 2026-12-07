import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { parseUnits, zeroAddress } from "viem";
import { affordable, amountField, buyUsdFrom, marketTotal, payUsdOf, suggestAmount, vsAt, type MarketPrices } from "../../web/src/lib/quote-fill.ts";

// The seller's quote form fills itself in from the wallet and the market price (web/src/pages/SellerOffer.tsx).
const KNTQ = "0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0";
const market = (priceUsd: number | null): MarketPrices => ({ priceUsd, hypeUsd: 62.6045, kntqUsd: 0.2084 });
const t = (s: string) => parseUnits(s, 18);

describe("filling in a seller's quote", () => {
  it("turns a dollar-sized request into tokens at the market price, capped at what the wallet holds", () => {
    // $5 of OMBR at $0.00005871: about 85,164.37 OMBR
    const need = suggestAmount({ held: t("1000000"), left: null, sizeUsd: 5, priceUsd: 0.00005871, decimals: 18 })!;
    assert.equal(amountField(need, 18), "85164.367228");
    // the wallet holds less than that: offer all it holds
    assert.equal(suggestAmount({ held: t("1000"), left: null, sizeUsd: 5, priceUsd: 0.00005871, decimals: 18 }), t("1000"));
  });

  it("offers what a token-sized partial request still needs, or what the wallet holds if that's less", () => {
    assert.equal(suggestAmount({ held: t("50"), left: t("20"), sizeUsd: null, priceUsd: null, decimals: 18 }), t("20"));
    assert.equal(suggestAmount({ held: t("5"), left: t("20"), sizeUsd: null, priceUsd: null, decimals: 18 }), t("5"));
  });

  it("fills in no amount when the wallet holds none, isn't known, or a dollar request has no price", () => {
    assert.equal(suggestAmount({ held: 0n, left: null, sizeUsd: 5, priceUsd: 1, decimals: 18 }), null);
    assert.equal(suggestAmount({ held: null, left: t("1"), sizeUsd: null, priceUsd: null, decimals: 18 }), null);
    assert.equal(suggestAmount({ held: t("1"), left: null, sizeUsd: 5, priceUsd: null, decimals: 18 }), null);
    assert.equal(suggestAmount({ held: t("1"), left: 0n, sizeUsd: null, priceUsd: null, decimals: 18 }), null);
  });

  it("prices the amount at market in the pay token, and never as 1e-7 or with too many decimals", () => {
    // 85,164.37 OMBR × $0.00005871 / $62.6045 per HYPE = 0.0798… HYPE
    const total = marketTotal({ amount: t("85164.367228"), decimals: 18, priceUsd: 0.00005871, payUsd: 62.6045, payDecimals: 18 })!;
    assert.match(total, /^0\.0798\d{0,4}$/);
    assert.doesNotThrow(() => parseUnits(total, 18));
    // USDC has 6 decimals: the total must still parse
    const usdc = marketTotal({ amount: t("3"), decimals: 18, priceUsd: 1.23456789, payUsd: 1, payDecimals: 6 })!;
    assert.equal(usdc, "3.703703");
    assert.doesNotThrow(() => parseUnits(usdc, 6));
    // a total too small to write in the pay token's decimals: nothing filled in
    assert.equal(marketTotal({ amount: 1n, decimals: 18, priceUsd: 0.0001, payUsd: 60, payDecimals: 18 }), null);
    assert.equal(marketTotal({ amount: t("1"), decimals: 18, priceUsd: null, payUsd: 60, payDecimals: 18 }), null);
    // big amounts stay plain digits
    assert.match(marketTotal({ amount: t("1000000000"), decimals: 18, priceUsd: 50, payUsd: 1, payDecimals: 18 })!, /^\d+$/);
  });

  it("prices HYPE and KNTQ from the market answer and the platform token from its own price", () => {
    assert.equal(payUsdOf(market(1), zeroAddress), 62.6045);
    assert.equal(payUsdOf(market(1), KNTQ), 0.2084);
    assert.equal(payUsdOf(market(1), "0x6e50368e79439d13dEcc03206736FEB89f4436C9", 0.00005871), 0.00005871);
    assert.equal(payUsdOf(market(1), "0x6e50368e79439d13dEcc03206736FEB89f4436C9", null), null);
    assert.equal(payUsdOf(null, zeroAddress), null);
  });

  it("writes amounts rounded down, so the field never claims more than the wallet holds", () => {
    assert.equal(amountField(t("1.23456789"), 18), "1.234567");
    assert.equal(amountField(123456789n, 6), "123.456789");
    assert.equal(amountField(5n, 18), "0.000000000000000005"); // smaller than the rounding: shown whole
  });
});

// The buyer's side and the request forms (BuyerAnswer, /otc, /trade, the new-request sheet).
describe("filling in a buyer's quote and a request", () => {
  const USDC = "0xb88339CB7199b77E23DB6E890353E22632Ba630f";

  it("buys what the pay token balance is worth at market, keeping HYPE back for gas", () => {
    // 1.005 HYPE, 0.005 kept for gas: $60 of a $2 token
    assert.equal(affordable({ payHeld: t("1.005"), payToken: zeroAddress, payDecimals: 18, payUsd: 60, priceUsd: 2, decimals: 18 }), t("30"));
    assert.equal(affordable({ payHeld: t("100"), payToken: KNTQ, payDecimals: 18, payUsd: 0.2, priceUsd: 0.5, decimals: 18 }), t("40"));
    assert.equal(affordable({ payHeld: 250_000_000n, payToken: USDC, payDecimals: 6, payUsd: 1, priceUsd: 125, decimals: 18 }), t("2"));
  });

  it("buys nothing on less HYPE than the gas reserve, and doesn't guess without prices", () => {
    assert.equal(affordable({ payHeld: t("0.004"), payToken: zeroAddress, payDecimals: 18, payUsd: 60, priceUsd: 2, decimals: 18 }), 0n);
    assert.equal(affordable({ payHeld: t("1"), payToken: zeroAddress, payDecimals: 18, payUsd: null, priceUsd: 2, decimals: 18 }), null);
    assert.equal(affordable({ payHeld: t("1"), payToken: zeroAddress, payDecimals: 18, payUsd: 60, priceUsd: null, decimals: 18 }), null);
    assert.equal(affordable({ payHeld: null, payToken: zeroAddress, payDecimals: 18, payUsd: 60, priceUsd: 2, decimals: 18 }), null);
  });

  it("compares a total for the amount quoted with the market, not the whole listing", () => {
    const at = (total: bigint) => vsAt({ amount: t("10"), decimals: 18, total, payDecimals: 6, priceUsd: 2, payUsd: 1 });
    assert.ok(Math.abs(at(21_000_000n)! - 5) < 1e-9); // $2.10 a token on a $2 market
    assert.ok(Math.abs(at(19_000_000n)! + 5) < 1e-9);
    assert.equal(vsAt({ amount: 0n, decimals: 18, total: 1n, payDecimals: 6, priceUsd: 2, payUsd: 1 }), null);
    assert.equal(vsAt({ amount: t("1"), decimals: 18, total: 1n, payDecimals: 6, priceUsd: null, payUsd: 1 }), null);
  });

  it("sizes a buy request in whole dollars from the wallet, and not under the $5 minimum", () => {
    assert.equal(buyUsdFrom({ payHeld: t("1.005"), payToken: zeroAddress, payDecimals: 18, payUsd: 60 }), "60");
    assert.equal(buyUsdFrom({ payHeld: 1_234_560_000n, payToken: USDC, payDecimals: 6, payUsd: 1 }), "1234");
    assert.equal(buyUsdFrom({ payHeld: t("0.05"), payToken: zeroAddress, payDecimals: 18, payUsd: 60 }), null); // $2.70 after gas
    assert.equal(buyUsdFrom({ payHeld: null, payToken: zeroAddress, payDecimals: 18, payUsd: 60 }), null);
    assert.equal(buyUsdFrom({ payHeld: t("1"), payToken: zeroAddress, payDecimals: 18, payUsd: null }), null);
  });
});
