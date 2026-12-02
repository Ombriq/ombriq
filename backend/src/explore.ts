/**
 * The Explore board: every token launched on Montra, by tab (trending, new, about to graduate, graduated), from
 * Montra's public API, normalised and cached, with what only this desk knows added: how many live requests are open
 * on each token. Reference data only.
 */
import { getAddress, type Address } from "viem";
import { MONTRA } from "./elysium.ts";
import { logoUrl } from "./logos.ts";

export const TABS = {
  trending: "sort=volume",
  new: "stage=new&sort=new",
  graduating: "stage=graduating&sort=volume",
  graduated: "stage=graduated&sort=graduated",
} as const;
export type Tab = keyof typeof TABS;
export const MAX_PAGE = 50;
export const PAGE_SIZE = 30;

export interface ExploreRow {
  address: Address;
  name: string;
  symbol: string;
  imageUrl: string | null;
  /** what it trades against on its Montra pool */
  quote: { symbol: string; address: Address };
  priceUsd: number | null;
  marketCapUsd: number | null;
  volume24hUsd: number | null;
  volume1hUsd: number | null;
  change24hPct: number | null;
  holders: number | null;
  swaps24h: number | null;
  traders1h: number | null;
  launchedAt: number | null;
  lastTradeAt: number | null;
  /** the pool's total fee, percent */
  feePct: number | null;
  graduation: { stage: "new" | "graduating" | "graduated" | string; progressPct: number; graduatedAt: number | null } | null;
  /** who the fee goes to on Montra: the creator, the holders, ... */
  feeTo: string | null;
}

const n = (v: unknown): number | null => {
  const x = typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN;
  return Number.isFinite(x) ? x : null;
};
const text = (v: unknown, max: number) => (typeof v === "string" ? v.replace(/[\u0000-\u001f\u007f]/g, "").slice(0, max) : "");
/** One Montra token as an Explore row; null when it can't be read. Pure, for tests. */
export function parseRow(t: Record<string, unknown>): ExploreRow | null {
  let address: Address;
  let quoteAddr: Address;
  try {
    address = getAddress(String(t.address));
    quoteAddr = getAddress(String((t.quote as { address?: string } | undefined)?.address ?? ""));
  } catch {
    return null;
  }
  const g = t.graduation as { stage?: unknown; progressBps?: unknown; graduatedAt?: unknown } | null | undefined;
  return {
    address,
    name: text(t.name, 48) || "Unnamed",
    symbol: text(t.symbol, 24) || "?",
    imageUrl: logoUrl(address, t.imageUrl),
    quote: { symbol: text((t.quote as { symbol?: unknown } | undefined)?.symbol, 12) || "?", address: quoteAddr },
    priceUsd: n(t.priceUsd),
    marketCapUsd: n(t.marketCapUsd),
    volume24hUsd: n(t.volume24hUsd),
    volume1hUsd: n(t.volume1hUsd),
    change24hPct: n(t.change24hPct),
    holders: n(t.holders),
    swaps24h: n(t.swaps),
    traders1h: n(t.traders1h),
    launchedAt: n(t.launchedAt),
    lastTradeAt: n(t.lastTradeAt),
    feePct: n(t.totalFeePips) === null ? null : n(t.totalFeePips)! / 10_000,
    graduation: g ? { stage: text(g.stage, 16), progressPct: Math.max(0, Math.min(100, (n(g.progressBps) ?? 0) / 100)), graduatedAt: n(g.graduatedAt) } : null,
    feeTo: text(t.recipientKind, 16) || null,
  };
}

type Fetch = (url: string) => Promise<unknown>;
const defaultFetch: Fetch = async (url) => {
  const r = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`Montra answered ${r.status}`);
  return r.json();
};

/** Explore pages from Montra, cached 15 s per tab and page; concurrent misses share one request. */
export function createExplore(fetchJson: Fetch = defaultFetch, nowMs = () => Date.now()) {
  const cache = new Map<string, { at: number; p: Promise<{ rows: ExploreRow[]; total: number; pages: number }> }>();
  return function explore(tab: Tab, page = 1) {
    const key = `${tab}:${page}`;
    const hit = cache.get(key);
    if (hit && nowMs() - hit.at < 15_000) return hit.p;
    if (cache.size > 500) cache.clear();
    const p = fetchJson(`${MONTRA.api}/api/tokens?${TABS[tab]}&limit=${PAGE_SIZE}&page=${page}`).then((b) => {
      const body = b as { tokens?: Record<string, unknown>[]; total?: unknown; pages?: unknown };
      if (!Array.isArray(body?.tokens)) throw new Error("unexpected answer from Montra");
      const rows = body.tokens.map(parseRow).filter((r): r is ExploreRow => r !== null);
      return { rows, total: n(body.total) ?? rows.length, pages: Math.min(n(body.pages) ?? 1, MAX_PAGE) };
    });
    const entry = { at: nowMs(), p };
    cache.set(key, entry);
    p.catch(() => {
      if (cache.get(key) === entry) cache.delete(key);
    });
    return p;
  };
}
export type Explore = ReturnType<typeof createExplore>;
