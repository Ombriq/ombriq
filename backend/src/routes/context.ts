/**
 * What the API's route modules share: the database helpers for postings and answers, token metadata, payment
 * currencies, deal receipts and their "saved vs DEX" snapshots, and the market data sources. Built once per app.
 */
import { createHmac } from "node:crypto";
import type { Context } from "hono";
import { getAddress, isAddress, zeroAddress, type Address, type Hex } from "viem";
import type { Deps } from "../app.ts";
import type { QuoteRow, RfqRow } from "../db.ts";
import { createTokenMarkets } from "../dexmarket.ts";
import type { DealReceipt } from "../receipt.ts";
import { createReferencePrices, MARKETS, type Market } from "../markets.ts";
import { createQuotePrices } from "../quoteprices.ts";
import { createLaunchPrices, createTrending } from "../trending.ts";
import { openVsDexStore, vsDex, vsQuote } from "../vsdex.ts";
import { openActivity } from "../activity.ts";
import { openMakers } from "../makers.ts";
import { deskById, desksOf, payTokenOn, type Desk } from "../desks.ts";
import { createRoom } from "../room.ts";
import type { Relayer } from "../relayer.ts";
import { trimEnd } from "../text.ts";

/** A client mistake: answered 400 with its message (see middleware.ts). */
export class BadRequest extends Error {}

export const bearer = (c: Context) => c.req.header("authorization")?.replace(/^Bearer\s+/i, "");

const NO_FILLS = { count: 0, amount: null } as const;

export function publicRfq(r: RfqRow, quoteCount: number, fills: { count: number; amount: string | null } = NO_FILLS) {
  return {
    id: r.id,
    /** in the private room: only makers with a room pass see it */
    private: !!r.private,
    side: r.side,
    token: r.token,
    payToken: r.pay_token,
    amount: r.amount,
    sizeUsd: r.size_usd,
    note: r.note,
    /** The poster's NaCl box key: encrypt answers to this. */
    encPubKey: r.buyer_enc_pubkey,
    /** the request's one-time fill key: with it a maker can answer with a firm quote (firm.ts); null = ordinary quotes only */
    fillKey: r.fill_key ?? null,
    createdAt: r.created_at,
    expiresAt: r.expires_at,
    status: r.status,
    quoteCount,
    /** several answers can each fill part of this block */
    partial: !!r.partial,
    /** accepted fills so far, and (for a fixed size) how much of it they cover, in token base units */
    filled: fills.count,
    filledAmount: fills.amount,
    /** a locked sale: the buyer gets the tokens on this schedule, counted from when the deal is made */
    lock: r.lock_end ? { cliffSeconds: r.lock_cliff ?? 0, endSeconds: r.lock_end } : null,
  };
}

export function createContext(deps: Deps) {
  const { cfg, db, relayer } = deps;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  // the private room: makers holding enough of the platform token see its requests (room.ts)
  const room = createRoom({
    token: deps.roomBalance && deps.verifySig ? cfg.platformToken.address : null,
    minWhole: cfg.privateRoomMin,
    balanceOf: (h) => deps.roomBalance!(h),
    verify: (a, m, s) => deps.verifySig!(a, m, s),
    now,
    // the same secret across restarts, so passes already handed out keep working: ROOM_SECRET when set, else
    // one derived from the relayer key (one-way, and only for this); random (passes end with the process) without either
    secret: process.env.ROOM_SECRET?.trim()
      ? Buffer.from(process.env.ROOM_SECRET.trim())
      : cfg.relayerKey
        ? createHmac("sha256", cfg.relayerKey).update("ombriq private room pass v1").digest()
        : undefined,
  });
  /** the wallet behind this request's room pass (x-room-pass header), or null */
  const roomPass = (c: Context) => room.check(c.req.header("x-room-pass"));

  // the desk's chains (desks.ts): Elysium first, then HyperEVM for stocks when it is on
  const desks = desksOf(cfg);
  const primary = desks[0];
  /** the desk a posting (or a chain id) belongs to; a posting made before HyperEVM is the primary desk's */
  const deskOf = (r: { chain_id?: number | null } | number | null | undefined): Desk => {
    const id = typeof r === "number" ? r : r?.chain_id;
    return (id ? deskById(desks, id) : null) ?? primary;
  };
  /** the veil-delivery relayer of a desk's chain */
  const relayerFor = (chainId: number): Relayer | null => (chainId === primary.chainId ? relayer : (deps.relayers?.[chainId] ?? null));

  // market data sources (each injectable for tests)
  const refQuote = deps.refQuote ?? createReferencePrices();
  const tokenMarket = deps.tokenMarket ?? createTokenMarkets();
  const quotePrices = deps.quotePrices ?? createQuotePrices();
  const trending = deps.trending ?? createTrending();
  const launchPrices = deps.launchPrices ?? createLaunchPrices();

  const getRfq = db.prepare("SELECT * FROM rfqs WHERE id = ?");
  const countQuotes = db.prepare("SELECT COUNT(*) AS n FROM quotes WHERE rfq_id = ?");
  const rfq = (id: string) => getRfq.get(id) as unknown as RfqRow | undefined;
  const quoteCount = (id: string) => Number((countQuotes.get(id) as { n: number }).n);
  const acceptedQuotes = db.prepare("SELECT * FROM quotes WHERE rfq_id = ? AND status = 'accepted' ORDER BY created_at");
  /** accepted fills of a posting and how much of a fixed size they cover */
  /** The escrow a stored deal settles on: recorded at accept, else its desk's current one. */
  const escrowOf = (row: { escrow?: string | null } | undefined, desk: Desk = primary) => (row?.escrow ? getAddress(row.escrow) : null) ?? desk.escrow;
  const fillsOf = (r: RfqRow) => {
    const rows = acceptedQuotes.all(r.id) as unknown as QuoteRow[];
    let sum = 0n;
    for (const q of rows) if (q.terms_json) sum += BigInt(JSON.parse(q.terms_json).amount);
    return { rows, count: rows.length, amount: rows.length ? sum.toString() : null, sum };
  };
  /** public desk activity for the site's live notifications (no prices, no addresses) */
  const activity = openActivity(db);
  /** makers who chose to be listed, with a track record checked on-chain */
  const makers = openMakers(db);

  const pub = (r: RfqRow) => {
    const f = fillsOf(r);
    return { ...publicRfq(r, quoteCount(r.id), { count: f.count, amount: f.amount }), chainId: deskOf(r).chainId };
  };

  /** The featured markets, with the platform token first once it is live. */
  const markets = (): Market[] =>
    cfg.platformToken.address
      ? [{ symbol: cfg.platformToken.symbol, name: cfg.productName, address: cfg.platformToken.address, kind: "crypto", ref: null, decimals: 18 }, ...MARKETS]
      : MARKETS;

  /** The platform token: the escrow accepts it as payment and burns the fee on those deals. */
  const burnPay = cfg.platformToken.address;
  const sym = cfg.platformToken.symbol;
  const payTokenFor = (v: string, desk: Desk = primary): Address => {
    if (desk !== primary) {
      const r = payTokenOn(desk, v);
      if ("problem" in r) throw new BadRequest(r.problem);
      return r.address;
    }
    const u = v.toUpperCase();
    if (u === "HYPE") return zeroAddress;
    if (u === "KNTQ") {
      if (!cfg.kntq) throw new BadRequest("KNTQ is not configured on this server");
      return cfg.kntq;
    }
    if (u === sym || u === "PLATFORM") {
      if (!burnPay) throw new BadRequest(`Paying in ${sym} isn't available until the token is live`);
      return burnPay;
    }
    const a = isAddress(v) ? getAddress(v) : null;
    if (a === null || (a !== zeroAddress && a !== cfg.kntq && a !== burnPay)) throw new BadRequest(burnPay ? `payToken must be HYPE, KNTQ or ${sym}` : "payToken must be HYPE or KNTQ");
    return a;
  };

  const publicRpc = `${trimEnd(cfg.publicUrl, "/")}/api/rpc`;
  const cardHost = (() => {
    try {
      const h = new URL(cfg.publicUrl).host;
      return /^(localhost|127\.|0\.0\.0\.0)/.test(h) ? undefined : h;
    } catch {
      return undefined;
    }
  })();

  // ─────────────────────────── deal receipts ───────────────────────────
  // Public and read from the chain: the settlement tx carries the terms, its Settled event the fees.
  const receipts = new Map<string, DealReceipt>(); // settled txs never change
  const receiptFor = async (hash: Hex, chainId: number = primary.chainId) => {
    const k = `${chainId}:${hash.toLowerCase()}`;
    const hit = receipts.get(k);
    if (hit) return hit;
    if (!deps.readReceipt) throw new Error("receipts not configured");
    const r = await deps.readReceipt(hash, chainId);
    if (receipts.size > 5000) receipts.clear();
    receipts.set(k, r);
    return r;
  };
  const isHash = (v: string) => /^0x[0-9a-fA-F]{64}$/.test(v);

  // ─────────────────────────── "saved vs DEX" and share cards ───────────────────────────
  const vsDexStore = openVsDexStore(db);
  const metaCache = new Map<string, Promise<{ symbol: string; decimals: number }>>();
  const tokenMeta = (a: Address, chainId: number = primary.chainId) => {
    const k = a.toLowerCase();
    const desk = deskOf(chainId);
    if (a === zeroAddress) return Promise.resolve({ symbol: "HYPE", decimals: 18 });
    const pay = desk.payTokens.find((t) => t.address.toLowerCase() === k);
    if (pay) return Promise.resolve({ symbol: pay.symbol, decimals: pay.decimals });
    if (desk === primary && cfg.kntq && k === cfg.kntq.toLowerCase()) return Promise.resolve({ symbol: "KNTQ", decimals: 18 });
    if (desk === primary && burnPay && k === burnPay.toLowerCase()) return Promise.resolve({ symbol: sym, decimals: 18 });
    const ck = `${desk.chainId}:${k}`;
    let p = metaCache.get(ck);
    if (!p) {
      const listed = desk === primary ? markets().find((m) => m.address.toLowerCase() === k) : undefined;
      p = (deps.readToken ? deps.readToken(getAddress(a), desk.chainId) : Promise.reject(new Error("no token reads")))
        .then((t) => ({ symbol: t.symbol ?? listed?.symbol ?? "TOKEN", decimals: t.decimals ?? 18 }))
        .catch(() => ({ symbol: listed?.symbol ?? "TOKEN", decimals: 18 }));
      if (metaCache.size > 2000) metaCache.clear();
      metaCache.set(ck, p);
    }
    return p;
  };
  const payUsdOf = async (pay: Address): Promise<number | null> => {
    const q = await quotePrices.usd(pay).catch(() => null);
    if (q !== null) return q;
    return tokenMarket(pay).then((m) => m.priceUsd, () => null);
  };
  /**
   * Snapshot the DEX price and liquidity for a settled deal, once, and only while the settlement is recent
   * (within an hour), so the comparison reflects the market when the deal happened.
   */
  const ensureVsDex = async (rec: DealReceipt, chainId: number = primary.chainId) => {
    // the comparison is against Elysium's pools; a HyperEVM deal (a stock) has none to compare with here
    if (chainId !== primary.chainId) return;
    if (vsDexStore.get(rec.dealId)) return;
    if (now() - rec.timestamp > 3600) return;
    const token = getAddress(rec.terms.token);
    const pay = getAddress(rec.terms.payToken);
    const [tm, payUsd, tok, pm, launchUsd] = await Promise.all([
      tokenMarket(token).catch(() => null),
      payUsdOf(pay),
      tokenMeta(token),
      tokenMeta(pay),
      launchPrices(token).catch(() => null),
    ]);
    const tokenUsd = tm?.priceUsd ?? launchUsd;
    if (!tokenUsd || !payUsd) return;
    const amount = Number(BigInt(rec.terms.amount)) / 10 ** tok.decimals;
    const paid = Number(BigInt(rec.terms.price)) / 10 ** pm.decimals;
    // a Montra launch: what the same size would really cost on its pool, from Montra's quote
    if (deps.impact) {
      const sizeUsd = amount * tokenUsd;
      const [b, s] = await Promise.allSettled([deps.impact(token, "buy", sizeUsd), deps.impact(token, "sell", sizeUsd)]);
      if (b.status === "fulfilled" && s.status === "fulfilled") {
        const q = vsQuote({ amount, paid, tokenUsd, payUsd, buyCostPct: b.value.costPct, sellCostPct: s.value.costPct, liquidityUsd: tm?.liquidityUsd ?? null });
        if (q) return vsDexStore.put(rec.dealId, rec.txHash, rec.timestamp, q);
      }
    }
    if (!tm?.priceUsd || !tm.liquidityUsd) return;
    const v = vsDex({
      amount: Number(BigInt(rec.terms.amount)) / 10 ** tok.decimals,
      paid: Number(BigInt(rec.terms.price)) / 10 ** pm.decimals,
      tokenUsd: tm.priceUsd,
      payUsd,
      liquidityUsd: tm.liquidityUsd,
    });
    if (v) vsDexStore.put(rec.dealId, rec.txHash, rec.timestamp, v);
  };

  return {
    cfg, db, relayer, deps, now, desks, primary, deskOf, relayerFor, room, roomPass,
    rfq, quoteCount, escrowOf, fillsOf, activity, makers, pub, markets,
    burnPay, sym, payTokenFor, publicRpc, cardHost,
    receiptFor, isHash, vsDexStore, tokenMeta, payUsdOf, ensureVsDex,
    refQuote, tokenMarket, quotePrices, trending, launchPrices,
  };
}
export type Ctx = ReturnType<typeof createContext>;
