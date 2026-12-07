/** The market board and its charts. */
import type { Hono } from "hono";
import { getAddress } from "viem";
import { findMarket, RANGES, type Market, type Range } from "../markets.ts";
import type { Ctx } from "./context.ts";
import { createExplore, MAX_PAGE, TABS, type Tab } from "../explore.ts";
import { createLogos } from "../logos.ts";

export function marketRoutes(app: Hono, x: Ctx) {
  const { db, now, markets, refQuote, quotePrices, trending, launchPrices } = x;
  const openByToken = db.prepare(
    "SELECT token, side, COUNT(*) AS n FROM rfqs WHERE status = 'open' AND expires_at > ? AND private = 0 GROUP BY token, side",
  );
  const deskCounts = () => {
    const out = new Map<string, { buy: number; sell: number }>();
    for (const r of openByToken.all(now()) as unknown as { token: string; side: string; n: number }[]) {
      const k = getAddress(r.token);
      const v = out.get(k) ?? { buy: 0, sell: 0 };
      if (r.side === "sell") v.sell += Number(r.n);
      else v.buy += Number(r.n);
      out.set(k, v);
    }
    return out;
  };

  /** Featured markets: HyperCore reference price + 5-day sparkline, the on-chain price, and how many blocks are open on this desk. */
  app.get("/markets", async (c) => {
    const desk = deskCounts();
    const fixed = markets();
    const hot = await trending(new Set(fixed.map((m) => m.address.toLowerCase()))).catch(() => []);
    const list: (Market & { imageUrl?: string | null; priceUsd?: number | null; trending?: boolean })[] = [...fixed, ...hot];
    const [refs, onchain, launches] = await Promise.all([
      Promise.allSettled(list.map((m) => (m.ref ? refQuote(m.ref, "5d") : Promise.reject(new Error("no HyperCore market"))))),
      quotePrices.all().catch(() => new Map()),
      // Montra's price for the crypto that isn't a quote asset (LiquidV, BLOB, ...)
      Promise.all(list.map((m) => (m.kind === "crypto" && m.priceUsd == null ? launchPrices(m.address) : Promise.resolve(null)))),
    ]);
    c.header("cache-control", "public, max-age=15"); // prices: as fresh as the site reads them
    return c.json(
      list.map((m, i) => {
        const r = refs[i];
        const d = desk.get(m.address) ?? { buy: 0, sell: 0 };
        return {
          symbol: m.symbol,
          name: m.name,
          address: m.address,
          kind: m.kind,
          decimals: m.decimals,
          /** the token's own dollar price on Elysium (Montra quote assets, priced from Hyperliquid), when known */
          onchainUsd: onchain.get(m.address.toLowerCase())?.usd ?? m.priceUsd ?? launches[i] ?? null,
          /** one of the busiest Montra launches right now, not on the fixed list */
          trending: m.trending ?? false,
          imageUrl: m.imageUrl ?? null,
          ref:
            r.status === "fulfilled"
              ? {
                  source: r.value.source,
                  ticker: r.value.ticker,
                  exchange: r.value.exchange,
                  currency: r.value.currency,
                  price: r.value.price,
                  prevClose: r.value.prevClose,
                  changePct: r.value.changePct,
                  weekChangePct: r.value.rangeChangePct,
                  volume24hUsd: r.value.volume24hUsd,
                  time: r.value.time,
                  spark: r.value.candles.map((k) => k.c),
                }
              : null,
          desk: { open: d.buy + d.sell, buy: d.buy, sell: d.sell },
        };
      }),
    );
  });

  /**
   * The Explore board: Montra's launches by tab (trending | new | graduating | graduated), page 1..50, each with the
   * live requests open on this desk for it.
   */
  const explore = x.deps.explore ?? createExplore();

  /**
   * A token's logo, from our own origin (see logos.ts): the API hands browsers this URL instead of the creator's
   * image host, so visitors never load third-party images and the image is checked before anyone sees it.
   */
  const logos = x.deps.logos ?? createLogos();
  app.get("/logo/:address", async (c) => {
    const a = c.req.param("address");
    if (!/^0x[0-9a-fA-F]{40}$/.test(a)) return c.json({ error: "not an address" }, 400);
    const img = await logos(a);
    if (!img) {
      c.header("cache-control", "public, max-age=300");
      return c.json({ error: "no logo for this token" }, 404);
    }
    return new Response(img.body.slice().buffer as ArrayBuffer, {
      headers: {
        "content-type": img.type,
        "cache-control": "public, max-age=86400",
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
      },
    });
  });
  app.get("/explore", async (c) => {
    const tab = (c.req.query("tab") ?? "trending") as Tab;
    if (!(tab in TABS)) return c.json({ error: `tab must be one of ${Object.keys(TABS).join(", ")}` }, 400);
    const page = Number(c.req.query("page") ?? "1");
    if (!Number.isInteger(page) || page < 1 || page > MAX_PAGE) return c.json({ error: `page must be 1 to ${MAX_PAGE}` }, 400);
    try {
      const r = await explore(tab, page);
      const desk = deskCounts();
      c.header("cache-control", "public, max-age=15");
      return c.json({
        tab,
        page,
        pages: r.pages,
        total: r.total,
        rows: r.rows.map((row) => {
          const d = desk.get(row.address) ?? { buy: 0, sell: 0 };
          return { ...row, desk: { open: d.buy + d.sell, buy: d.buy, sell: d.sell } };
        }),
      });
    } catch (e) {
      return c.json({ error: (e as Error).message.split(/\r?\n/)[0].slice(0, 200) }, 502);
    }
  });

  /** OHLC candles of a market's HyperCore spot market. range: 1d | 5d | 1mo | 6mo | 1y */
  app.get("/markets/:symbol/chart", async (c) => {
    const m = findMarket(c.req.param("symbol"), markets());
    if (!m) return c.json({ error: "unknown market" }, 404);
    if (!m.ref) return c.json({ error: "this market has no HyperCore market" }, 404);
    const range = (c.req.query("range") ?? "1d") as Range;
    if (!(range in RANGES)) return c.json({ error: "range must be one of " + Object.keys(RANGES).join(", ") }, 400);
    try {
      const q = await refQuote(m.ref, range);
      c.header("cache-control", "public, max-age=15");
      return c.json({ symbol: m.symbol, range, ...q });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 502);
    }
  });
}
