import { formatUnits, parseUnits, zeroAddress, type Address } from "viem";

/**
 * Filling in a seller's quote from what the wallet holds and the market price, so answering a request can take one
 * click. Everything here is a suggestion the seller can change before sending; nothing is sent from here.
 * (No imports from the app, so the backend's tests run it as it is.)
 */

/** The prices a market answer (TokenMarket) carries that a quote needs. */
export interface MarketPrices {
  priceUsd: number | null;
  hypeUsd: number | null;
  kntqUsd: number | null;
}

/** USD price of the pay token: HYPE and KNTQ from the market answer, anything else (the platform token) as passed in. */
export function payUsdOf(market: MarketPrices | null, payToken: Address, payUsd?: number | null): number | null {
  if (!market) return null;
  const v = payToken === zeroAddress ? market.hypeUsd : payUsd !== undefined ? payUsd : market.kntqUsd;
  return v && Number.isFinite(v) && v > 0 ? v : null;
}

/** A decimal number as a plain string with at most `places` decimals, rounded down (never "1e-7"). */
function plain(n: number, places: number): string | null {
  if (!Number.isFinite(n) || n <= 0) return null;
  const s = n.toLocaleString("en-US", { useGrouping: false, maximumFractionDigits: Math.max(0, Math.min(places, 20)), roundingMode: "trunc" } as Intl.NumberFormatOptions);
  return Number(s) > 0 ? s : null;
}

/** A token amount for an input field: rounded down to `places` decimals, so it never claims more than there is. */
export function amountField(v: bigint, decimals: number, places = 6): string {
  if (v <= 0n) return "0";
  const cut = decimals > places ? 10n ** BigInt(decimals - places) : 1n;
  const floored = v - (v % cut);
  return formatUnits(floored > 0n ? floored : v, decimals);
}

/**
 * How many tokens to offer: what the request still needs, capped at what the wallet holds. null when the wallet
 * holds none (or isn't known), or when a USD-sized request can't be turned into tokens without a market price.
 *  - `amount`/`left`: a request sized in tokens (`left` is what a partial one still needs)
 *  - `sizeUsd`: a request sized in dollars, turned into tokens at the market price
 */
export function suggestAmount(o: {
  held: bigint | null;
  left: bigint | null;
  sizeUsd: number | null;
  priceUsd: number | null;
  decimals: number;
}): bigint | null {
  if (o.held === null || o.held <= 0n) return null;
  let need: bigint | null = o.left;
  if (need === null) {
    if (!o.sizeUsd || !o.priceUsd || o.priceUsd <= 0) return null;
    const s = plain(o.sizeUsd / o.priceUsd, Math.min(o.decimals, 8));
    if (!s) return null;
    need = parseUnits(s, o.decimals);
  }
  if (need <= 0n) return null;
  return o.held < need ? o.held : need;
}

/** HYPE a buyer paying in HYPE keeps back for the gas of the deposit itself. */
export const HYPE_GAS_RESERVE = 5_000_000_000_000_000n; // 0.005 HYPE

/**
 * How many tokens a buyer's balance of the pay token buys at market (the fee comes out of the seller's proceeds, so the
 * buyer pays only the price). Paying in HYPE keeps HYPE_GAS_RESERVE back for gas. null without prices.
 */
export function affordable(o: {
  payHeld: bigint | null;
  payToken: Address;
  payDecimals: number;
  payUsd: number | null;
  priceUsd: number | null;
  decimals: number;
}): bigint | null {
  if (o.payHeld === null || !o.payUsd || !o.priceUsd || o.priceUsd <= 0) return null;
  const spendable = o.payToken === zeroAddress ? o.payHeld - HYPE_GAS_RESERVE : o.payHeld;
  if (spendable <= 0n) return 0n;
  const s = plain((Number(formatUnits(spendable, o.payDecimals)) * o.payUsd) / o.priceUsd, Math.min(o.decimals, 8));
  return s ? parseUnits(s, o.decimals) : 0n;
}

/** The total price at market for `amount` tokens, in the pay token, as an input string; null without prices. */
export function marketTotal(o: {
  amount: bigint | null;
  decimals: number;
  priceUsd: number | null;
  payUsd: number | null;
  payDecimals: number;
}): string | null {
  if (!o.amount || o.amount <= 0n || !o.priceUsd || !o.payUsd) return null;
  const total = (Number(formatUnits(o.amount, o.decimals)) * o.priceUsd) / o.payUsd;
  return plain(total, Math.min(o.payDecimals, 8));
}

/** How a total price for an amount compares with the market, in percent (negative = under); null without prices. */
export function vsAt(o: { amount: bigint | null; decimals: number; total: bigint | null; payDecimals: number; priceUsd: number | null; payUsd: number | null }): number | null {
  if (!o.amount || o.amount <= 0n || !o.total || o.total <= 0n || !o.priceUsd || !o.payUsd) return null;
  const unitUsd = (Number(formatUnits(o.total, o.payDecimals)) * o.payUsd) / Number(formatUnits(o.amount, o.decimals));
  return Number.isFinite(unitUsd) && unitUsd > 0 ? (unitUsd / o.priceUsd - 1) * 100 : null;
}

/**
 * A buy request's size in whole dollars from what the wallet holds of the pay token (HYPE keeps its gas reserve);
 * null under the desk's $5 minimum or without a price.
 */
export function buyUsdFrom(o: { payHeld: bigint | null; payToken: Address; payDecimals: number; payUsd: number | null }): string | null {
  if (o.payHeld === null || !o.payUsd) return null;
  const spendable = o.payToken === zeroAddress ? o.payHeld - HYPE_GAS_RESERVE : o.payHeld;
  if (spendable <= 0n) return null;
  const usd = Math.floor(Number(formatUnits(spendable, o.payDecimals)) * o.payUsd);
  return Number.isFinite(usd) && usd >= 5 ? String(usd) : null;
}
