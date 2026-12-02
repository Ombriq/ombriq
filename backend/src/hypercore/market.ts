/**
 * HyperCore spot markets: their metadata, the order book, what an order of a given size really gets (walked level by
 * level through the live book), and the IOC order that trades it within a price limit. Pure functions plus a small
 * reader with caches; prices and sizes leave here as the decimal strings the exchange wants (no floats are signed).
 *
 * Rules (Hyperliquid docs, "Tick and lot size"): a spot price has at most 5 significant figures and at most
 * 8 - szDecimals decimals (integers always allowed); a size is a multiple of 10^-szDecimals; an order must be worth
 * at least $10. Spot asset id = 10000 + the pair's index ("@702" is pair 702, asset 10702).
 */
import { getAddress, type Address } from "viem";
import { trimEnd } from "../text.ts";

export const HL_INFO = "https://api.hyperliquid.xyz/info";
export const HL_EXCHANGE = "https://api.hyperliquid.xyz/exchange";
/** the smallest order the exchange takes, in USDC */
export const MIN_ORDER_USD = 10;
/** base-tier spot fees (taker, maker) when an address's own rates can't be read */
export const BASE_SPOT_FEES = { taker: 0.0007, maker: 0.0004 };

export interface SpotToken {
  name: string;
  index: number;
  tokenId: string;
  szDecimals: number;
  weiDecimals: number;
  /** the linked ERC-20 on HyperEVM, and how many more decimals it has than HyperCore (can be negative: USDC is -2) */
  evm: { address: Address; extraWeiDecimals: number } | null;
}
export interface SpotPair {
  /** "@702", or "PURR/USDC" for the first pair */
  name: string;
  index: number;
  /** the order's asset id */
  asset: number;
  base: SpotToken;
  quote: SpotToken;
}

/** A spotMeta answer as pairs by name and tokens by name. Pure, for tests. */
export function parseSpotMeta(body: unknown): { pairs: Map<string, SpotPair>; tokens: Map<string, SpotToken> } {
  const b = body as { tokens?: Record<string, unknown>[]; universe?: Record<string, unknown>[] };
  if (!Array.isArray(b?.tokens) || !Array.isArray(b?.universe)) throw new Error("unexpected spotMeta from Hyperliquid");
  const byIndex = new Map<number, SpotToken>();
  const tokens = new Map<string, SpotToken>();
  for (const t of b.tokens) {
    const evm = t.evmContract as { address?: string; evm_extra_wei_decimals?: number } | null | undefined;
    const tok: SpotToken = {
      name: String(t.name),
      index: Number(t.index),
      tokenId: String(t.tokenId),
      szDecimals: Number(t.szDecimals),
      weiDecimals: Number(t.weiDecimals),
      evm: evm?.address && Number.isInteger(evm.evm_extra_wei_decimals) ? { address: getAddress(evm.address), extraWeiDecimals: evm.evm_extra_wei_decimals! } : null,
    };
    byIndex.set(tok.index, tok);
    tokens.set(tok.name, tok);
  }
  const pairs = new Map<string, SpotPair>();
  for (const u of b.universe) {
    const [bi, qi] = (u.tokens as number[]) ?? [];
    const base = byIndex.get(bi);
    const quote = byIndex.get(qi);
    if (!base || !quote) continue;
    const index = Number(u.index);
    pairs.set(String(u.name), { name: String(u.name), index, asset: 10_000 + index, base, quote });
  }
  return { pairs, tokens };
}

/** A whole number of `10^-d` units as a decimal string, trailing zeros dropped. */
function fixed(units: bigint, d: number): string {
  const neg = units < 0n;
  const s = (neg ? -units : units).toString().padStart(d + 1, "0");
  const int = s.slice(0, s.length - d) || "0";
  const frac = d ? trimEnd(s.slice(s.length - d), "0") : "";
  return `${neg ? "-" : ""}${int}${frac ? `.${frac}` : ""}`;
}

/** Round to a whole number of units, snapping float noise (153.24 * 100 = 15323.999...) before rounding the given way. */
function toUnits(x: number, d: number, round: "up" | "down"): bigint {
  const scaled = x * 10 ** d;
  const near = Math.round(scaled);
  if (Math.abs(scaled - near) < 1e-6 * Math.max(1, Math.abs(scaled))) return BigInt(near);
  return BigInt(round === "up" ? Math.ceil(scaled) : Math.floor(scaled));
}

/** A valid spot price: 5 significant figures, at most 8 - szDecimals decimals; rounded `up` or `down`. */
export function priceString(px: number, szDecimals: number, round: "up" | "down"): string {
  if (!(px > 0) || !Number.isFinite(px)) throw new Error(`bad price ${px}`);
  const maxDec = 8 - szDecimals;
  const e = Math.floor(Math.log10(px));
  const d = Math.max(0, Math.min(maxDec, 4 - e));
  return fixed(toUnits(px, d, round), d);
}

/** A valid size: a multiple of 10^-szDecimals, never above `sz`. */
export function sizeString(sz: number, szDecimals: number): string {
  if (!(sz >= 0) || !Number.isFinite(sz)) throw new Error(`bad size ${sz}`);
  return fixed(toUnits(sz, szDecimals, "down"), szDecimals);
}

export interface Level {
  px: number;
  sz: number;
}
export interface Book {
  bids: Level[];
  asks: Level[];
  /** ms */
  time: number;
}

/** An l2Book answer: [bids high to low, asks low to high]. Pure, for tests. */
export function parseBook(body: unknown): Book {
  const b = body as { levels?: { px: string; sz: string }[][]; time?: number };
  if (!Array.isArray(b?.levels) || b.levels.length !== 2) throw new Error("unexpected order book from Hyperliquid");
  const side = (l: { px: string; sz: string }[]) => l.map((x) => ({ px: Number(x.px), sz: Number(x.sz) })).filter((x) => x.px > 0 && x.sz > 0);
  const bids = side(b.levels[0]).sort((a, c) => c.px - a.px);
  const asks = side(b.levels[1]).sort((a, c) => a.px - c.px);
  return { bids, asks, time: Number(b.time ?? 0) };
}

export interface Walk {
  side: "buy" | "sell";
  /** base filled */
  size: number;
  /** USDC paid (buy) or received (sell), before fees */
  notional: number;
  avgPx: number;
  /** the last level reached */
  worstPx: number;
  mid: number;
  /** how far the average is from the mid, percent */
  impactPct: number;
  /** false when the book (its top 20 levels) is too thin for the whole size */
  complete: boolean;
}

/**
 * Walk the book: a buy spends up to `usd` (or takes `size`), a sell sells `size` (or enough to get `usd`).
 * Pure, for tests.
 */
export function walk(book: Book, side: "buy" | "sell", want: { usd?: number; size?: number }): Walk {
  const levels = side === "buy" ? book.asks : book.bids;
  if (!book.bids.length || !book.asks.length) throw new Error("the order book is empty on one side");
  const mid = (book.bids[0].px + book.asks[0].px) / 2;
  if ((want.usd === undefined) === (want.size === undefined)) throw new Error("give usd or size");
  let size = 0;
  let notional = 0;
  let worstPx = levels[0].px;
  let left = want.usd ?? want.size!;
  for (const l of levels) {
    if (left <= 1e-12) break;
    const take = want.usd !== undefined ? Math.min(l.sz, left / l.px) : Math.min(l.sz, left);
    size += take;
    notional += take * l.px;
    left -= want.usd !== undefined ? take * l.px : take;
    worstPx = l.px;
  }
  const avgPx = size > 0 ? notional / size : levels[0].px;
  return { side, size, notional, avgPx, worstPx, mid, impactPct: Math.abs(avgPx / mid - 1) * 100, complete: left <= 1e-9 * Math.max(1, want.usd ?? want.size!) };
}

export interface IocOrder {
  action: { type: "order"; orders: { a: number; b: boolean; p: string; s: string; r: boolean; t: { limit: { tif: "Ioc" } } }[]; grouping: "na" };
  /** the limit price and size as sent */
  limitPx: string;
  size: string;
  /** the most USDC a buy can spend (size at the limit) or the least a sell gets */
  boundUsd: number;
}

/**
 * The IOC order that trades a walk within `slippageBps` of its last level: a buy's limit rounds down and a sell's
 * up, so rounding never makes the price worse than asked. A buy with a dollar budget is sized so that even at the
 * limit it costs no more than the budget. Throws below the $10 minimum.
 */
export function iocOrder(pair: SpotPair, w: Walk, slippageBps: number, budgetUsd?: number): IocOrder {
  if (!(slippageBps >= 0 && slippageBps <= 1000)) throw new Error("slippage must be 0 to 10%");
  const buy = w.side === "buy";
  const limitPx = priceString(w.worstPx * (buy ? 1 + slippageBps / 10_000 : 1 - slippageBps / 10_000), pair.base.szDecimals, buy ? "down" : "up");
  const px = Number(limitPx);
  let sz = w.size;
  if (buy && budgetUsd !== undefined) sz = Math.min(sz, budgetUsd / px);
  const size = sizeString(sz, pair.base.szDecimals);
  const boundUsd = Number(size) * px;
  if (Number(size) <= 0 || boundUsd < MIN_ORDER_USD) throw new Error(`Hyperliquid's smallest order is $${MIN_ORDER_USD} (this one is $${boundUsd.toFixed(2)})`);
  return {
    action: { type: "order", orders: [{ a: pair.asset, b: buy, p: limitPx, s: size, r: false, t: { limit: { tif: "Ioc" } } }], grouping: "na" },
    limitPx,
    size,
    boundUsd,
  };
}

type Post = (url: string, body: object) => Promise<unknown>;
const defaultPost: Post = async (url, body) => {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error(`Hyperliquid answered ${r.status}`);
  return r.json();
};

/** Spot metadata (cached 10 minutes) and order books (cached 1 s), concurrent misses sharing one request. */
export function createHyperCore(post: Post = defaultPost, nowMs = () => Date.now()) {
  let meta: { at: number; p: Promise<ReturnType<typeof parseSpotMeta>> } | null = null;
  const books = new Map<string, { at: number; p: Promise<Book> }>();
  const spotMeta = () => {
    if (!meta || nowMs() - meta.at >= 600_000) {
      const entry = { at: nowMs(), p: post(HL_INFO, { type: "spotMeta" }).then(parseSpotMeta) };
      meta = entry;
      entry.p.catch(() => {
        if (meta === entry) meta = null;
      });
    }
    return meta.p;
  };
  const pair = async (name: string) => {
    const p = (await spotMeta()).pairs.get(name);
    if (!p) throw new Error(`no HyperCore spot pair ${name}`);
    return p;
  };
  const book = (name: string) => {
    const hit = books.get(name);
    if (hit && nowMs() - hit.at < 1000) return hit.p;
    if (books.size > 200) books.clear();
    const entry = { at: nowMs(), p: post(HL_INFO, { type: "l2Book", coin: name }).then(parseBook) };
    books.set(name, entry);
    entry.p.catch(() => {
      if (books.get(name) === entry) books.delete(name);
    });
    return entry.p;
  };
  /** an address's own spot fee rates (taker = crossing the book), or the base tier */
  const fees = async (user?: Address) => {
    if (!user) return BASE_SPOT_FEES;
    try {
      const f = (await post(HL_INFO, { type: "userFees", user: user.toLowerCase() })) as { userSpotCrossRate?: string; userSpotAddRate?: string };
      const taker = Number(f.userSpotCrossRate);
      const maker = Number(f.userSpotAddRate);
      return Number.isFinite(taker) && Number.isFinite(maker) ? { taker, maker } : BASE_SPOT_FEES;
    } catch {
      return BASE_SPOT_FEES;
    }
  };
  /**
   * An address's spot balances on HyperCore, and whether its account exists yet: a new one pays a one-time
   * activation fee (about $1, taken from its first deposit). The ledger is only read when there are no balances.
   */
  const account = async (user: Address) => {
    const u = user.toLowerCase();
    const s = (await post(HL_INFO, { type: "spotClearinghouseState", user: u })) as { balances?: { coin: string; token: number; total: string; hold: string }[] };
    const balances = (s.balances ?? []).map((b) => ({ coin: b.coin, token: b.token, total: b.total, hold: b.hold }));
    let activated = balances.length > 0;
    if (!activated) {
      const ledger = await post(HL_INFO, { type: "userNonFundingLedgerUpdates", user: u, startTime: 0 });
      activated = Array.isArray(ledger) && ledger.length > 0;
    }
    return { activated, balances };
  };
  return { spotMeta, pair, book, fees, account };
}
export type HyperCore = ReturnType<typeof createHyperCore>;
