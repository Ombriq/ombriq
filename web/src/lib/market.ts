import { useEffect, useState } from "react";
import { zeroAddress, type Address } from "viem";
import { api, type TokenMarket } from "./api.ts";
import { HYPEREVM_STOCKS, PAY_TOKENS } from "./tokens.ts";
import { payUsdOf } from "./quote-fill.ts";

/** How often a price on screen is read again. The server's own price caches are as fresh (15 s). */
export const PRICE_REFRESH_MS = 15_000;

/**
 * Reference price of a token, from its deepest on-chain DEX pool (via our server).
 * Reference only: a block settles at the price the two sides agreed.
 * One read is shared for a few seconds (every form on a page asks at once), never longer than a refresh.
 */
const cache = new Map<string, { at: number; p: Promise<TokenMarket | null> }>();
export function marketOf(token: Address): Promise<TokenMarket | null> {
  const k = token.toLowerCase();
  const hit = cache.get(k);
  if (hit && Date.now() - hit.at < PRICE_REFRESH_MS - 2_000) return hit.p;
  const p = api.tokenMarket(token).then(
    (m) => m,
    () => null,
  );
  void p.then((m) => m === null && cache.get(k)?.p === p && cache.delete(k));
  cache.set(k, { at: Date.now(), p });
  return p;
}

/**
 * Run `load` now, every PRICE_REFRESH_MS while the tab is in view, and at once when it comes back into view
 * (a tab left in the background shows the price of when it was left, so it reads again before anyone acts on it).
 */
export function everyRefresh(load: () => void, ms = PRICE_REFRESH_MS): () => void {
  load();
  const id = setInterval(() => {
    if (!document.hidden) load();
  }, ms);
  const back = () => {
    if (!document.hidden) load();
  };
  document.addEventListener("visibilitychange", back);
  return () => {
    clearInterval(id);
    document.removeEventListener("visibilitychange", back);
  };
}

/** A token's market, kept fresh (see everyRefresh). A failed refresh keeps the last price it had. */
export function useMarket(token: Address | null | undefined) {
  const [m, setM] = useState<TokenMarket | null>(null);
  useEffect(() => {
    setM(null);
    if (!token) return;
    let alive = true;
    const stop = everyRefresh(() => void marketOf(token).then((v) => alive && v && setM(v)));
    return () => {
      alive = false;
      stop();
    };
  }, [token]);
  return m;
}

const KNTQ = PAY_TOKENS.find((p) => p.symbol === "KNTQ")!.address.toLowerCase();

/**
 * USD price of what a deal is paid in when that isn't HYPE or KNTQ (a deal paid in the platform token), for
 * comparing it with the market. undefined for HYPE and KNTQ (vsMarket prices those itself).
 */
export function usePayUsd(payToken: Address | null | undefined): number | null | undefined {
  const other = payToken && payToken !== zeroAddress && payToken.toLowerCase() !== KNTQ ? payToken : null;
  const m = useMarket(other);
  return other ? (m?.priceUsd ?? null) : undefined;
}

export { vsLabel, vsMarket } from "./vs-market.ts";

const HYPEREVM_ID = 999;
const HE_USDC = PAY_TOKENS.find((p) => p.symbol === "USDC")!.address.toLowerCase();
const HE_KNTQ = PAY_TOKENS.filter((p) => p.symbol === "KNTQ")[1]!.address.toLowerCase();

/** HyperCore prices of the listed stocks by symbol: one read shared by every form, as fresh as a refresh. */
let refs: { at: number; p: Promise<Map<string, number>> } | null = null;
function stockRefs(): Promise<Map<string, number>> {
  if (!refs || Date.now() - refs.at >= PRICE_REFRESH_MS - 2_000) {
    const p = api.markets().then(
      (rows) => new Map(rows.filter((r) => r.ref?.price).map((r) => [r.symbol, r.ref!.price])),
      () => new Map<string, number>(),
    );
    refs = { at: Date.now(), p };
  }
  return refs.p;
}

/**
 * The two prices a deal needs, kept fresh, for either desk:
 *  - priceUsd: the token's own price (an Elysium token from its DEX pool, a HyperEVM stock from its book on HyperCore)
 *  - payUsd: what it's paid in (HYPE and KNTQ at their Hyperliquid prices, USDC at a dollar, the platform token from
 *    its own pool)
 * Either is null while unknown.
 */
export function useDealPrices(token: Address | null | undefined, payToken: Address | null | undefined, chainId?: number | null): { priceUsd: number | null; payUsd: number | null } {
  const he = chainId === HYPEREVM_ID;
  const tokenMarket = useMarket(token && !he ? token : null);
  // HYPE's and KNTQ's prices ride on every market answer: on HyperEVM they're read from KNTQ's market on Elysium
  const quoteMarket = useMarket(he ? (KNTQ as Address) : null);
  const platformUsd = usePayUsd(he ? null : payToken);
  const symbol = he && token ? (HYPEREVM_STOCKS.find((s) => s.address.toLowerCase() === token.toLowerCase())?.symbol ?? null) : null;
  const [stockUsd, setStockUsd] = useState<number | null>(null);
  useEffect(() => {
    setStockUsd(null);
    if (!symbol) return;
    let alive = true;
    const stop = everyRefresh(
      () =>
        void stockRefs().then((m) => {
          const p = m.get(symbol);
          if (alive && p) setStockUsd(p);
        }),
    );
    return () => {
      alive = false;
      stop();
    };
  }, [symbol]);

  if (he) {
    const p = payToken?.toLowerCase();
    const payUsd = !p ? null : p === zeroAddress ? (quoteMarket?.hypeUsd ?? null) : p === HE_USDC ? 1 : p === HE_KNTQ ? (quoteMarket?.kntqUsd ?? null) : null;
    return { priceUsd: stockUsd, payUsd };
  }
  return { priceUsd: tokenMarket?.priceUsd ?? null, payUsd: payToken ? payUsdOf(tokenMarket, payToken, platformUsd) : null };
}
