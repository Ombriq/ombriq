/** A token's ERC-20 facts, on-chain price, market snapshot, the pool ghost swaps trade in, and the true cost of a market order. */
import type { Hono } from "hono";
import { getAddress, isAddress } from "viem";
import { NoPool } from "../impact.ts";
import { parseSource, type PriceSource, type TokenInfo } from "../price.ts";
import type { Ctx } from "./context.ts";

export function tokenRoutes(app: Hono, x: Ctx) {
  const { cfg, deps, now, tokenMarket, quotePrices, launchPrices, desks, primary } = x;
  // ─────────────────────────── on-chain reference price ───────────────────────────

  /** ERC-20 facts read on-chain by the server (useful when a client's own RPC is blocked). */
  const tokenCache = new Map<string, { at: number; p: Promise<TokenInfo> }>();
  app.get("/token/:address", async (c) => {
    const a = c.req.param("address");
    if (!isAddress(a)) return c.json({ error: "invalid address" }, 400);
    if (!deps.readToken) return c.json({ error: "token reads not configured" }, 503);
    // ?chainId= reads it on another of the desk's chains (HyperEVM's stock tokens); default the primary desk's
    const q = c.req.query("chainId");
    const chainId = q === undefined ? primary.chainId : Number(q);
    if (!desks.some((d) => d.chainId === chainId)) return c.json({ error: "unknown chainId" }, 400);
    const token = getAddress(a);
    const key = `${chainId}:${token}`;
    const hit = tokenCache.get(key);
    if (hit && now() - hit.at < 300) {
      try {
        return c.json(await hit.p);
      } catch {
        tokenCache.delete(key);
      }
    }
    if (tokenCache.size > 1000) tokenCache.clear();
    const p = deps.readToken(token, chainId);
    tokenCache.set(key, { at: now(), p });
    p.catch(() => tokenCache.delete(key));
    try {
      return c.json(await p);
    } catch (e) {
      return c.json({ error: (e as Error).message }, 502);
    }
  });

  app.get("/price/:token", async (c) => {
    const token = c.req.param("token");
    if (!isAddress(token)) return c.json({ error: "invalid token address" }, 400);
    let src: PriceSource;
    try {
      src = parseSource(c.req.query("source") ?? "");
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
    try {
      return c.json(await deps.readPrice(getAddress(token), src));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 502);
    }
  });

  // Price, market cap and logo of any token for the trade page, plus HYPE/USD and KNTQ/USD to size payments.
  // Reference only: deals settle at the sealed price.
  app.get("/token/:address/market", async (c) => {
    const a = c.req.param("address");
    if (!isAddress(a)) return c.json({ error: "invalid address" }, 400);
    const token = getAddress(a);
    const [m, hype, kntq, own, launch] = await Promise.allSettled([
      tokenMarket(token),
      quotePrices.hype(),
      cfg.kntq ? quotePrices.usd(cfg.kntq) : Promise.resolve(null),
      quotePrices.usd(token),
      launchPrices(token),
    ]);
    const hypeUsd = hype.status === "fulfilled" ? hype.value : null;
    const kntqUsd = kntq.status === "fulfilled" ? kntq.value : null;
    // a quote asset (KNTQ, a tokenized stock) has its own Hyperliquid-sourced price even with no DEX pool,
    // and a Montra launch has its pool's price from Montra
    const quoteUsd = (own.status === "fulfilled" ? own.value : null) ?? (launch.status === "fulfilled" ? launch.value : null);
    if (m.status === "rejected") {
      if (quoteUsd === null) return c.json({ error: (m.reason as Error).message }, 502);
      return c.json({ address: token, symbol: null, name: null, priceUsd: quoteUsd, marketCap: null, liquidityUsd: null, change24h: null, volume24h: null, imageUrl: null, pairUrl: null, pools: 0, hypeUsd, kntqUsd });
    }
    return c.json({ ...m.value, priceUsd: m.value.priceUsd ?? quoteUsd, hypeUsd, kntqUsd });
  });

  /**
   * The pool a ghost swap of this token trades in, for LaunchRouter.swapExactIn: a Montra launch's own pool, or the
   * plain HYPE pool a listed market pins (wNVDAx, EQTSLA). 404 for anything else: the desk never routes through a
   * pool it found by searching (anyone can make one, with any fee or hook).
   */
  app.get("/token/:address/pool", async (c) => {
    const a = c.req.param("address");
    if (!isAddress(a)) return c.json({ error: "invalid address" }, 400);
    if (!deps.pool) return c.json({ error: "not configured" }, 503);
    try {
      const p = await deps.pool(getAddress(a));
      c.header("cache-control", "public, max-age=15");
      return c.json({
        token: p.token,
        kind: p.kind,
        poolId: p.id,
        key: p.key,
        pair: p.pair,
        tokenIs0: p.tokenIs0,
        /** pass to swapExactIn: buying the token spends the pair */
        zeroForOne: { buy: !p.tokenIs0, sell: p.tokenIs0 },
        feePct: { buy: p.buyFeePips / 10_000, sell: p.sellFeePips / 10_000 },
        sqrtPriceX96: p.sqrtPriceX96.toString(),
      });
    } catch (e) {
      if (e instanceof NoPool) return c.json({ error: e.message }, 404);
      return c.json({ error: (e as Error).message.split(/\r?\n/)[0].slice(0, 200) }, 502);
    }
  });

  /**
   * What a market order of `usd` dollars really costs in the token's pool, from Montra's own quote: total cost
   * against the pool price now, the fee in it, and the price move. 404 for a token without a pool the desk uses.
   */
  app.get("/token/:address/impact", async (c) => {
    const a = c.req.param("address");
    if (!isAddress(a)) return c.json({ error: "invalid address" }, 400);
    const side = c.req.query("side") ?? "buy";
    if (side !== "buy" && side !== "sell") return c.json({ error: "side must be buy or sell" }, 400);
    const usd = Number(c.req.query("usd") ?? "1000");
    if (!Number.isFinite(usd) || usd < 1 || usd > 10_000_000) return c.json({ error: "usd must be between 1 and 10,000,000" }, 400);
    if (!deps.impact) return c.json({ error: "not configured" }, 503);
    try {
      c.header("cache-control", "public, max-age=15");
      return c.json(await deps.impact(getAddress(a), side, usd));
    } catch (e) {
      if (e instanceof NoPool) return c.json({ error: e.message }, 404);
      const msg = (e as Error).message.split("\n")[0];
      // the pool's own quote reverts when the size is more than the pool can fill: an answer, not a server error
      if (/revert/i.test(msg)) return c.json({ error: `$${usd.toLocaleString("en-US")} is more than this token's pool can fill in one trade`, tooLarge: true }, 422);
      return c.json({ error: msg.slice(0, 200) }, 502);
    }
  });
}
