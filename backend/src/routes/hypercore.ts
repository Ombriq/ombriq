/**
 * Stocks on HyperCore, Hyperliquid's own order book: the pairs the desk lists there (with their HyperEVM tokens
 * and system addresses), and what an order of a given size really gets, walked through the live book, with the
 * IOC order to sign for it. The server never sees a signed order: the browser (or an agent's SDK) signs with its
 * own approved agent key and sends it to Hyperliquid itself.
 */
import type { Hono } from "hono";
import { getAddress, isAddress } from "viem";
import { iocOrder, MIN_ORDER_USD, walk, type HyperCore } from "../hypercore/market.ts";
import { HYPE_SYSTEM_ADDRESS, systemAddress } from "../hypercore/transfers.ts";
import { findMarket } from "../markets.ts";
import type { Ctx } from "./context.ts";

export function hypercoreRoutes(app: Hono, x: Ctx, hc: HyperCore) {
  const { markets } = x;
  const listed = () => markets().filter((m) => m.ref);

  app.get("/hypercore/pairs", async (c) => {
    try {
      const meta = await hc.spotMeta();
      const hype = meta.tokens.get("HYPE");
      const out = [];
      for (const m of listed()) {
        const p = meta.pairs.get(m.ref!);
        if (!p) continue;
        out.push({
          symbol: m.symbol,
          name: m.name,
          kind: m.kind,
          /** the token on Elysium (the desk's OTC side) */
          elysiumAddress: m.address,
          pair: p.name,
          asset: p.asset,
          base: { ...p.base, systemAddress: systemAddress(p.base.index) },
          quote: { ...p.quote, systemAddress: systemAddress(p.quote.index) },
        });
      }
      c.header("cache-control", "public, max-age=300");
      return c.json({
        pairs: out,
        hype: hype ? { ...hype, systemAddress: HYPE_SYSTEM_ADDRESS, pair: "@107", asset: 10107 } : null,
        minOrderUsd: MIN_ORDER_USD,
        /** base-tier spot fees; an address's own come with ?user= on /hypercore/quote */
        fees: await hc.fees(),
      });
    } catch (e) {
      return c.json({ error: (e as Error).message.split(/\r?\n/)[0].slice(0, 200) }, 502);
    }
  });

  /** An address on HyperCore: activated yet (a new account pays about $1 once, from its first deposit), and its spot balances. */
  app.get("/hypercore/account/:address", async (c) => {
    const a = c.req.param("address");
    if (!isAddress(a)) return c.json({ error: "invalid address" }, 400);
    try {
      const r = await hc.account(getAddress(a));
      c.header("cache-control", "no-store");
      return c.json({ address: getAddress(a), ...r, activationFeeUsd: r.activated ? 0 : 1 });
    } catch (e) {
      return c.json({ error: (e as Error).message.split(/\r?\n/)[0].slice(0, 200) }, 502);
    }
  });

  /**
   * ?symbol=wNVDAx (or pair=@702) &side=buy|sell &usd=1000 or &size=6.5 [&slippageBps=100] [&user=0x... for its fee rate]
   * The walk through the live book, the fee, and the IOC order (unsigned) that trades it within the slippage.
   */
  app.get("/hypercore/quote", async (c) => {
    const q = (k: string) => c.req.query(k);
    const m = q("symbol") ? findMarket(q("symbol")!, listed()) : listed().find((x) => x.ref === q("pair"));
    const pairName = m?.ref ?? (q("pair") === "@107" ? "@107" : null);
    if (!pairName) return c.json({ error: "unknown symbol or pair" }, 404);
    const side = q("side") ?? "buy";
    if (side !== "buy" && side !== "sell") return c.json({ error: "side must be buy or sell" }, 400);
    const usd = q("usd") !== undefined ? Number(q("usd")) : undefined;
    const size = q("size") !== undefined ? Number(q("size")) : undefined;
    if ((usd === undefined) === (size === undefined)) return c.json({ error: "give usd or size" }, 400);
    if (usd !== undefined && !(usd >= 1 && usd <= 10_000_000)) return c.json({ error: "usd must be between 1 and 10,000,000" }, 400);
    if (size !== undefined && !(size > 0 && Number.isFinite(size))) return c.json({ error: "size must be positive" }, 400);
    const slippageBps = Number(q("slippageBps") ?? "100");
    if (!(slippageBps >= 0 && slippageBps <= 1000)) return c.json({ error: "slippageBps must be 0 to 1000" }, 400);
    const user = q("user");
    if (user !== undefined && !isAddress(user)) return c.json({ error: "invalid user address" }, 400);
    try {
      const [pair, book, fees] = await Promise.all([hc.pair(pairName), hc.book(pairName), hc.fees(user ? getAddress(user) : undefined)]);
      const w = walk(book, side, usd !== undefined ? { usd } : { size: size! });
      let order = null;
      let orderError: string | null = null;
      try {
        order = iocOrder(pair, w, slippageBps, side === "buy" ? usd : undefined);
      } catch (e) {
        orderError = (e as Error).message;
      }
      c.header("cache-control", "no-store");
      return c.json({
        symbol: m?.symbol ?? "HYPE",
        pair: pair.name,
        asset: pair.asset,
        side,
        mid: w.mid,
        avgPx: w.avgPx,
        worstPx: w.worstPx,
        size: w.size,
        notionalUsd: w.notional,
        impactPct: w.impactPct,
        /** the taker fee, charged in what the order receives: the token on a buy, USDC on a sell */
        feePct: fees.taker * 100,
        feeAsset: side === "buy" ? pair.base.name : pair.quote.name,
        /** what arrives after the fee, if the book doesn't move: a buy's tokens can be a little under a whole lot */
        receive: side === "buy" ? { asset: pair.base.name, amount: w.size * (1 - fees.taker) } : { asset: pair.quote.name, amount: w.notional * (1 - fees.taker) },
        costPct: w.impactPct + fees.taker * 100,
        /** false when the book's top levels can't fill the whole size */
        complete: w.complete,
        bookTime: book.time,
        order,
        orderError,
      });
    } catch (e) {
      return c.json({ error: (e as Error).message.split(/\r?\n/)[0].slice(0, 200) }, 502);
    }
  });
}
