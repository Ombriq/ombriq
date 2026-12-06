import { getAddress, type Address } from "viem";
import type { PoolKey } from "./pools.ts";

/**
 * The desk's featured markets on Elysium (99901): crypto (KNTQ and the biggest Montra launches) and tokenized
 * stocks. Trending Montra launches are added on top at runtime (see trending.ts). Every address was read on chain: the stock tokens are
 * Montra quote assets (wrapped xStocks, 18 decimals, EIP-2612 permit; EQX tokenized stocks, 8 decimals).
 * Any other ERC-20 still trades by address; this list only powers the market board. The platform token is
 * added at runtime once PLATFORM_TOKEN_ADDRESS is set (see app.ts).
 *
 * `ref` is the token's own spot market on Hyperliquid (HyperCore), e.g. "@702" is NVDAX/USDC: the market Montra
 * prices the token from (its `usdMarket`), live and around the clock. Read and cached by this server, so visitors
 * never call a third party. The token on Elysium can trade away from it.
 *
 * `pool` pins the plain Uniswap v4 pool a token that isn't a Montra launch is quoted and ghost-swapped in: native
 * HYPE against the token, no hook, static fee (checked in pools.ts and live in test/pools.test.ts). Only tokens with
 * such a pool have one; the others' main pools have their own hooks or aren't on Uniswap v4.
 */
export type Market = { symbol: string; name: string; address: Address; kind: "stock" | "etf" | "crypto"; ref: string | null; decimals: number; pool?: PoolKey };
export const MARKETS: Market[] = [
  { symbol: "KNTQ", name: "Kinetiq", address: "0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0", kind: "crypto", ref: "@334", decimals: 18 },
  { symbol: "wNVDAx", name: "NVIDIA xStock", address: "0x11265018bF2d5a99fb71EFaE73aD670203C1dF44", kind: "stock", ref: "@702", decimals: 18,
    pool: { currency0: "0x0000000000000000000000000000000000000000", currency1: "0x11265018bF2d5a99fb71EFaE73aD670203C1dF44", fee: 3000, tickSpacing: 60, hooks: "0x0000000000000000000000000000000000000000" } },
  { symbol: "EQTSLA", name: "Tesla (EQX)", address: "0x7559191F12413d122493Fe43dE6d0B4544C6579F", kind: "stock", ref: "@1156", decimals: 8,
    pool: { currency0: "0x0000000000000000000000000000000000000000", currency1: "0x7559191F12413d122493Fe43dE6d0B4544C6579F", fee: 3000, tickSpacing: 60, hooks: "0x0000000000000000000000000000000000000000" } },
  { symbol: "wSPYx", name: "S&P 500 xStock", address: "0x437c847644ff22Cbcf0eA56896aA25504Aad93b4", kind: "etf", ref: "@703", decimals: 18 },
  { symbol: "wQQQx", name: "Nasdaq 100 xStock", address: "0x9039Ebd84eE2a0e198EB265E692390762995872C", kind: "etf", ref: "@704", decimals: 18 },
  { symbol: "EQSPCX", name: "SPCX (EQX)", address: "0x8264c91CedFE6CC078116083d5a3e198c16B1898", kind: "stock", ref: "@1163", decimals: 8 },
  { symbol: "EQANT", name: "ANT (EQX)", address: "0x529F5B123D6782f0A09f59587Bc87D86aDC65652", kind: "stock", ref: "@1190", decimals: 8 },
  { symbol: "MONTRA", name: "Montra", address: "0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327", kind: "crypto", ref: null, decimals: 18 },
  { symbol: "LiquidV", name: "LiquidV", address: "0xd12609Ddb1CD18280C7C14fB2CB5091CFEa37f2D", kind: "crypto", ref: null, decimals: 18 },
  { symbol: "BLOB", name: "Blob", address: "0x547A2a9C5AF6E4372EAD794e80EaF3F42dbBaaaC", kind: "crypto", ref: null, decimals: 18 },
  { symbol: "NUM", name: "Numpay", address: "0xE9C952CD198Ff412113a465D34Ff2C233F6F4ca1", kind: "crypto", ref: null, decimals: 18 },
];

/** chart range -> candle interval on HyperCore */
export const RANGES = {
  "1d": "5m",
  "5d": "1h",
  "1mo": "4h",
  "6mo": "1d",
  "1y": "1w",
} as const;
export type Range = keyof typeof RANGES;
const DAY = 86_400_000;
const RANGE_MS: Record<Range, number> = { "1d": DAY, "5d": 5 * DAY, "1mo": 30 * DAY, "6mo": 182 * DAY, "1y": 365 * DAY };

export interface Candle {
  t: number; // unix seconds, the candle's open
  o: number;
  h: number;
  l: number;
  c: number;
  /** volume in the token */
  v: number;
}
export interface RefQuote {
  source: "hypercore";
  /** the HyperCore spot market, e.g. "@702" */
  ticker: string;
  exchange: string;
  currency: string;
  /** mid price now (mark price when the book is one-sided) */
  price: number;
  /** price 24 hours ago (HyperCore trades around the clock: there is no session close) */
  prevClose: number | null;
  /** change over the last 24 hours */
  changePct: number | null;
  /** change over the whole requested range (first candle's open -> now) */
  rangeChangePct: number | null;
  /** traded in the last 24 hours, in USD */
  volume24hUsd: number | null;
  /** unix seconds of the read */
  time: number;
  candles: Candle[];
}

export const HYPERCORE_INFO = "https://api.hyperliquid.xyz/info";
/** POST a request to Hyperliquid's public info endpoint and return the JSON answer */
export type InfoPost = (body: object) => Promise<unknown>;

const defaultPost: InfoPost = async (body) => {
  const res = await fetch(HYPERCORE_INFO, {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(8000),
  });
  if (!res.ok) throw new Error(`Hyperliquid answered ${res.status}`);
  return res.json();
};

const num = (v: unknown): number | null => {
  const n = typeof v === "string" || typeof v === "number" ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : null;
};

export interface SpotCtx {
  price: number;
  prevDay: number | null;
  volume24hUsd: number | null;
}

/** One spot market's numbers from a spotMetaAndAssetCtxs answer ([meta, ctxs], each ctx names its coin). Pure, for tests. */
export function parseSpotCtx(body: unknown, market: string): SpotCtx {
  const ctxs = Array.isArray(body) && Array.isArray(body[1]) ? (body[1] as Record<string, unknown>[]) : null;
  if (!ctxs) throw new Error("unexpected answer from Hyperliquid");
  const c = ctxs.find((x) => x && x.coin === market);
  if (!c) throw new Error(`no HyperCore market ${market}`);
  const mid = num(c.midPx);
  const mark = num(c.markPx);
  const price = mid && mid > 0 ? mid : mark && mark > 0 ? mark : null;
  if (!price) throw new Error(`no price on HyperCore market ${market}`);
  const prev = num(c.prevDayPx);
  return { price, prevDay: prev && prev > 0 ? prev : null, volume24hUsd: num(c.dayNtlVlm) };
}

/** A candleSnapshot answer, oldest first; malformed rows are dropped. Pure, for tests. */
export function parseCandles(body: unknown): Candle[] {
  if (!Array.isArray(body)) throw new Error("unexpected candles from Hyperliquid");
  const out: Candle[] = [];
  for (const r of body as Record<string, unknown>[]) {
    const t = num(r?.t), o = num(r?.o), h = num(r?.h), l = num(r?.l), c = num(r?.c), v = num(r?.v);
    if (t === null || o === null || h === null || l === null || c === null || o <= 0 || c <= 0) continue;
    out.push({ t: Math.floor(t / 1000), o, h, l, c, v: v ?? 0 });
  }
  return out.sort((a, b) => a.t - b.t);
}

/**
 * Reference quotes from HyperCore. The market numbers (one request for every spot market) are cached for 15 s and
 * candles for 60 s; concurrent misses share one request and failures are not kept. A candle failure still returns
 * the price, without a chart.
 */
export function createReferencePrices(post: InfoPost = defaultPost, nowMs = () => Date.now(), ctxTtlMs = 15_000, candleTtlMs = 60_000) {
  let ctx: { at: number; p: Promise<unknown> } | null = null;
  const candles = new Map<string, { at: number; p: Promise<Candle[]> }>();
  const ctxs = () => {
    if (!ctx || nowMs() - ctx.at >= ctxTtlMs) {
      const p = post({ type: "spotMetaAndAssetCtxs" });
      const entry = { at: nowMs(), p };
      ctx = entry;
      p.catch(() => {
        if (ctx === entry) ctx = null;
      });
    }
    return ctx.p;
  };
  const candlesOf = (market: string, range: Range) => {
    const key = `${market}:${range}`;
    const hit = candles.get(key);
    if (hit && nowMs() - hit.at < candleTtlMs) return hit.p;
    const end = nowMs();
    const p = post({ type: "candleSnapshot", req: { coin: market, interval: RANGES[range], startTime: end - RANGE_MS[range], endTime: end } }).then(parseCandles);
    const entry = { at: end, p };
    candles.set(key, entry);
    p.catch(() => {
      if (candles.get(key) === entry) candles.delete(key);
    });
    return p;
  };
  return async function quote(market: string, range: Range): Promise<RefQuote> {
    if (!/^@\d{1,6}$/.test(market)) throw new Error(`not a HyperCore spot market: ${market}`);
    const [m, k] = await Promise.all([ctxs().then((b) => parseSpotCtx(b, market)), candlesOf(market, range).catch(() => [] as Candle[])]);
    const first = k[0]?.o ?? null;
    return {
      source: "hypercore",
      ticker: market,
      exchange: "Hyperliquid",
      currency: "USD",
      price: m.price,
      prevClose: m.prevDay,
      changePct: m.prevDay ? ((m.price - m.prevDay) / m.prevDay) * 100 : null,
      rangeChangePct: first ? ((m.price - first) / first) * 100 : null,
      volume24hUsd: m.volume24hUsd,
      time: Math.floor(nowMs() / 1000),
      candles: k,
    };
  };
}

export function findMarket(symbol: string, list: Market[] = MARKETS) {
  const want = symbol.toLowerCase();
  return list.find((m) => m.symbol.toLowerCase() === want);
}

export function marketByAddress(address: string, list: Market[] = MARKETS) {
  const a = getAddress(address);
  return list.find((m) => m.address === a);
}
