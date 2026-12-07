import { getAddress } from "viem";
import { logoUrl } from "./logos.ts";
import { MONTRA } from "./elysium.ts";
import type { Market } from "./markets.ts";

/**
 * Crypto that's trading right now on Elysium: Montra's launches with the most volume over the last 24 hours,
 * from Montra's public API, so the market board isn't only the hand-picked list. Copies and dust are kept out:
 * a token needs at least `minHolders` holders and `minMarketCapUsd` of market cap. Cached for 5 minutes.
 */
export type TrendingMarket = Market & { imageUrl: string | null; priceUsd: number | null; change24h: number | null; trending: true };

export interface TrendingRules {
  limit: number;
  minHolders: number;
  minMarketCapUsd: number;
}
export const DEFAULT_TRENDING: TrendingRules = { limit: 6, minHolders: 200, minMarketCapUsd: 50_000 };

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Normalise Montra's token list. Pure, for tests. */
export function parseTrending(body: unknown, rules: TrendingRules = DEFAULT_TRENDING, exclude: Set<string> = new Set()): TrendingMarket[] {
  const tokens = (body as { tokens?: unknown[] } | null)?.tokens;
  const out: TrendingMarket[] = [];
  for (const t of Array.isArray(tokens) ? tokens : []) {
    const r = t as Record<string, unknown>;
    let address;
    try {
      address = getAddress(String(r.address));
    } catch {
      continue;
    }
    if (exclude.has(address.toLowerCase())) continue;
    if ((num(r.holders) ?? 0) < rules.minHolders || (num(r.marketCapUsd) ?? 0) < rules.minMarketCapUsd) continue;
    const symbol = String(r.symbol ?? "").trim().slice(0, 16);
    if (!/^[\w.$-]{1,16}$/.test(symbol)) continue;
    out.push({
      symbol,
      name: String(r.name ?? symbol).slice(0, 48),
      address,
      kind: "crypto",
      ref: null,
      decimals: 18, // every Montra launch token has 18 decimals
      imageUrl: logoUrl(address, r.imageUrl),
      priceUsd: num(r.priceUsd),
      change24h: num(r.change24hPct),
      trending: true,
    });
    if (out.length >= rules.limit) break;
  }
  return out;
}

type Fetch = (url: string) => Promise<unknown>;
const defaultFetch: Fetch = async (url) => {
  const r = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`trending unavailable (${r.status})`);
  return r.json();
};

export function createTrending(fetchJson: Fetch = defaultFetch, rules: TrendingRules = DEFAULT_TRENDING, ttlMs = 300_000, nowMs = () => Date.now()) {
  let hit: { at: number; p: Promise<unknown> } | null = null;
  return async function trending(exclude: Set<string>): Promise<TrendingMarket[]> {
    if (!hit || nowMs() - hit.at >= ttlMs) {
      const p = fetchJson(`${MONTRA.api}/api/tokens?sort=volume&limit=30`);
      hit = { at: nowMs(), p };
      p.catch(() => {
        if (hit?.p === p) hit = null;
      });
    }
    return parseTrending(await hit.p, rules, exclude);
  };
}
export type Trending = ReturnType<typeof createTrending>;

/**
 * Dollar price of a Montra launch (its pool's last trade, at the pair's dollar price), from Montra's public API.
 * null for a token Montra doesn't know. Cached for 15 s (as fresh as the site reads prices), bounded.
 */
export function createLaunchPrices(fetchJson: Fetch = defaultFetch, ttlMs = 15_000, nowMs = () => Date.now()) {
  const cache = new Map<string, { at: number; p: Promise<number | null> }>();
  return function launchUsd(address: string): Promise<number | null> {
    const k = address.toLowerCase();
    const hit = cache.get(k);
    if (hit && nowMs() - hit.at < ttlMs) return hit.p;
    if (cache.size > 2000) cache.clear();
    const p = fetchJson(`${MONTRA.api}/api/tokens/${k}`).then(
      (b) => num((b as Record<string, unknown> | null)?.priceUsd),
      () => null,
    );
    cache.set(k, { at: nowMs(), p });
    return p;
  };
}
export type LaunchPrices = ReturnType<typeof createLaunchPrices>;
