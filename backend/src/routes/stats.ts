/** Desk totals, who controls what, live activity, listed makers and referrals. */
import type { Hono } from "hono";
import { getAddress, isAddress, type Address, type Hex } from "viem";
import type { ControlReport } from "../control.ts";
import { answeredDeals, makerStats, MakerError, type MakerStats } from "../makers.ts";
import { createStats } from "../stats.ts";
import type { Ctx } from "./context.ts";

export function statsRoutes(app: Hono, x: Ctx) {
  const { cfg, db, deps, now, activity, makers, burnPay, vsDexStore, tokenMarket, quotePrices } = x;
  // ─────────────────────────── stats and referrals ───────────────────────────

  const stats = createStats({
    db,
    chain: deps.statsChain ?? null,
    kntq: cfg.kntq,
    burnToken: burnPay,
    hypeUsd: () => quotePrices.hype(),
    kntqUsd: () => (cfg.kntq ? quotePrices.usd(cfg.kntq) : Promise.resolve(null)),
    burnTokenUsd: burnPay ? () => tokenMarket(burnPay).then((m) => m.priceUsd, () => null) : undefined,
    // the HyperEVM desk pays in USDC and its own KNTQ
    alsoKntq: x.desks.filter((d) => d !== x.primary && d.discountToken).map((d) => d.discountToken!),
    usdc: x.desks.filter((d) => d.key === "hyperevm" && d.quoteToken).map((d) => d.quoteToken!),
    now,
  });

  /** Who controls what, read live from the chain: escrow (no owner), vault owner and keeper, the Safe, the timelock and its queue. */
  let control: { at: number; p: Promise<ControlReport> } | null = null;
  app.get("/control", async (c) => {
    if (!deps.controlReader) return c.json({ error: "not configured" }, 503);
    if (!control || now() - control.at >= 30) {
      // never let a stuck chain read hang every visitor: give up after 25 s and try again on the next request
      let t: ReturnType<typeof setTimeout> | undefined;
      const p = Promise.race([
        deps.controlReader(),
        new Promise<never>((_, rej) => (t = setTimeout(() => rej(new Error("reading the chain timed out")), 25_000))),
      ]).finally(() => clearTimeout(t));
      control = { at: now(), p };
      p.catch(() => (control = null));
    }
    try {
      c.header("cache-control", "public, max-age=30");
      return c.json(await control.p);
    } catch (e) {
      return c.json({ error: (e as Error).message }, 502);
    }
  });

  /** Desk totals: deals and settled volume, fees, and the fee vault's buy-and-burn. */
  /**
   * Live desk activity, for the site's small notifications. Without `after`: just the current cursor.
   * With it: what happened since, oldest first. Public facts only; never prices or addresses.
   */
  app.get("/activity", (c) => {
    const a = c.req.query("after");
    const cursor = a !== undefined && /^\d{1,15}$/.test(a) ? Number(a) : null;
    c.header("cache-control", "no-store");
    return c.json(activity.since(cursor));
  });

  // ── makers ──
  const finalStatus = new Map<string, number>(); // settled (2) and refunded (3) never change
  const readStatus = async (escrow: string | null, dealId: string) => {
    const hit = finalStatus.get(dealId);
    if (hit !== undefined) return hit;
    const e = (escrow ?? cfg.escrow) as Address | null;
    if (!e || !deps.readDeal) throw new Error("can't read the escrow");
    const s = (await deps.readDeal(e, dealId as Hex)).status;
    if (s === 2 || s === 3) finalStatus.set(dealId, s);
    return s;
  };
  const deskKeys = deps.readDeskKeys
    ? (desk: string, escrow: string | null) => {
        const e = (escrow ?? cfg.escrow) as Address | null;
        return e ? deps.readDeskKeys!(getAddress(desk), e) : Promise.reject(new Error("no escrow"));
      }
    : undefined;
  let makerCache: { at: number; p: Promise<{ address: Address; name: string; listedAt: number; stats: MakerStats }[]> } | null = null;
  const makerList = () => {
    if (!makerCache || now() - makerCache.at >= 60) {
      const p = (async () => {
        const list = makers.listed();
        const stats = await makerStats(list.map((m) => m.address), answeredDeals(db), readStatus, now(), deskKeys);
        return list.map((m) => ({ ...m, stats: stats.get(m.address.toLowerCase())! }));
      })();
      makerCache = { at: now(), p };
      p.catch(() => (makerCache = null));
    }
    return makerCache.p;
  };

  /** Listed makers and their track record (deals accepted, settled, open, unsettled), checked on-chain. */
  app.get("/makers", async (c) => {
    try {
      c.header("cache-control", "public, max-age=30");
      return c.json(await makerList());
    } catch (e) {
      return c.json({ error: (e as Error).message }, 502);
    }
  });

  /** List or unlist yourself as a maker with a message signed by the wallet (see makerMessage). */
  app.post("/makers", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (!body) return c.json({ error: "send JSON: action, address, name, issuedAt, signature" }, 400);
    try {
      const r = await makers.apply({ action: body.action, address: body.address, name: body.name, issuedAt: body.issuedAt, signature: body.signature }, now());
      makerCache = null;
      return c.json(r);
    } catch (e) {
      if (e instanceof MakerError) return c.json({ error: e.message }, 400);
      throw e;
    }
  });

  app.get("/stats", async (c) => {
    try {
      return c.json({ ...(await stats.summary()), vsDex: vsDexStore.totals() });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 502);
    }
  });

  /** Deals a wallet referred and what it earned (half the protocol fee, paid by the escrow at settlement). */
  app.get("/referrals/:address", async (c) => {
    const a = c.req.param("address");
    if (!isAddress(a)) return c.json({ error: "invalid address" }, 400);
    try {
      return c.json(await stats.referrals(getAddress(a)));
    } catch (e) {
      return c.json({ error: (e as Error).message }, 502);
    }
  });
}
