import { getAddress, zeroAddress, type Address } from "viem";
import { MONTRA } from "./elysium.ts";

/**
 * Dollar prices of Elysium's quote assets (HYPE, KNTQ, the tokenized stocks, ...), from Montra's public API
 * (`/api/config`), which prices them from Hyperliquid's own markets (HyperCore). Reference only: deals settle
 * at the sealed price. Cached for 15 s (as fresh as the site reads prices); concurrent misses share one request.
 */
export interface QuoteUsd {
  address: Address;
  symbol: string;
  decimals: number;
  usd: number | null;
  source: string | null;
}

/** Normalise Montra's config answer. Pure, for tests. */
export function parseMontraQuotes(body: unknown): Map<string, QuoteUsd> {
  const out = new Map<string, QuoteUsd>();
  const quotes = (body as { quotes?: unknown[] } | null)?.quotes;
  for (const q of Array.isArray(quotes) ? quotes : []) {
    const r = q as Record<string, unknown>;
    let a: Address;
    try {
      a = getAddress(String(r.address));
    } catch {
      continue;
    }
    const usd = typeof r.usd === "number" && Number.isFinite(r.usd) && r.usd > 0 ? r.usd : null;
    out.set(a.toLowerCase(), {
      address: a,
      symbol: String(r.symbol ?? "").slice(0, 24),
      decimals: Number.isInteger(r.decimals) ? (r.decimals as number) : 18,
      usd,
      source: typeof r.usdSource === "string" ? r.usdSource : null,
    });
  }
  return out;
}

type Fetch = (url: string) => Promise<unknown>;
const defaultFetch: Fetch = async (url) => {
  const r = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`quote prices unavailable (${r.status})`);
  return r.json();
};

export function createQuotePrices(fetchJson: Fetch = defaultFetch, ttlMs = 15_000, nowMs = () => Date.now()) {
  let hit: { at: number; p: Promise<Map<string, QuoteUsd>> } | null = null;
  const all = () => {
    if (!hit || nowMs() - hit.at >= ttlMs) {
      const p = fetchJson(`${MONTRA.api}/api/config`).then(parseMontraQuotes);
      hit = { at: nowMs(), p };
      p.catch(() => {
        if (hit?.p === p) hit = null;
      });
    }
    return hit.p;
  };
  return {
    all,
    /** USD per whole unit of `asset` (address(0) = HYPE), or null when nothing prices it */
    async usd(asset: Address): Promise<number | null> {
      const m = await all();
      return m.get(asset.toLowerCase())?.usd ?? null;
    },
    hype: async () => (await all()).get(zeroAddress)?.usd ?? null,
  };
}
export type QuotePrices = ReturnType<typeof createQuotePrices>;
