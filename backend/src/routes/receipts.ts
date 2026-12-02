/** Deal receipts read from the settlement transaction, their share cards, and a deal's state on the escrow. */
import type { Hono } from "hono";
import { getAddress, type Address, type Hex } from "viem";
import type { DealReceipt } from "../receipt.ts";
import type { Ctx } from "./context.ts";

export function receiptRoutes(app: Hono, x: Ctx) {
  const { cfg, db, deps, now, burnPay, cardHost, receiptFor, isHash, vsDexStore, tokenMeta, ensureVsDex, desks, primary } = x;
  /** the desk's chain a request names (?chainId=), else the primary desk's; null when it isn't one of the desk's */
  const chainOf = (q: string | undefined): number | null => {
    if (q === undefined) return primary.chainId;
    const id = Number(q);
    return desks.some((d) => d.chainId === id) ? id : null;
  };
  app.get("/receipts/:tx", async (c) => {
    const tx = c.req.param("tx");
    if (!isHash(tx)) return c.json({ error: "invalid transaction hash" }, 400);
    try {
      const chainId = chainOf(c.req.query("chainId"));
      if (chainId === null) return c.json({ error: "unknown chainId" }, 400);
      const rec = await receiptFor(tx as Hex, chainId);
      await ensureVsDex(rec, chainId).catch(() => {});
      return c.json({ ...rec, vsDex: vsDexStore.get(rec.dealId) });
    } catch (e) {
      return c.json({ error: (e as Error).message }, 404);
    }
  });

  /** A 1200x630 share card for a settled deal (link previews on X and elsewhere). Public data only. */
  app.get("/receipts/:tx/card.png", async (c) => {
    const tx = c.req.param("tx");
    if (!isHash(tx)) return c.json({ error: "invalid transaction hash" }, 400);
    let rec: DealReceipt;
    let cardChain = primary.chainId;
    try {
      const chainId = chainOf(c.req.query("chainId"));
      if (chainId === null) return c.json({ error: "unknown chainId" }, 400);
      rec = await receiptFor(tx as Hex, chainId);
      cardChain = chainId;
    } catch (e) {
      return c.json({ error: (e as Error).message }, 404);
    }
    await ensureVsDex(rec, cardChain).catch(() => {});
    const pay = getAddress(rec.terms.payToken);
    const [tok, pm] = await Promise.all([tokenMeta(getAddress(rec.terms.token), cardChain), tokenMeta(pay, cardChain)]);
    // loaded on first use: the image library is native, and a missing build must never take the API down
    let renderCard: typeof import("../card.ts").renderCard;
    try {
      ({ renderCard } = await import("../card.ts"));
    } catch {
      return c.json({ error: "share cards are unavailable on this server" }, 503);
    }
    const png = renderCard({
      tokenSymbol: tok.symbol,
      amount: Number(BigInt(rec.terms.amount)) / 10 ** tok.decimals,
      paySymbol: pm.symbol,
      paid: Number(BigInt(rec.terms.price)) / 10 ** pm.decimals,
      fee: { amount: Number(BigInt(rec.protocolFee)) / 10 ** pm.decimals, symbol: pm.symbol, burned: !!burnPay && pay.toLowerCase() === burnPay.toLowerCase() },
      vs: vsDexStore.get(rec.dealId),
      timestamp: rec.timestamp,
      txHash: rec.txHash,
      block: rec.block,
      site: cardHost,
    });
    return c.body(new Uint8Array(png), 200, { "content-type": "image/png", "cache-control": "public, max-age=300" });
  });

  /**
   * A deal's state read on-chain by the server, so the deal page works whatever network the visitor's
   * wallet is on and wherever their own RPC is blocked. Only our escrows; cached for a few seconds.
   */
  const dealReads = new Map<string, { at: number; p: Promise<{ status: number; buyerFunded: boolean; sellerFunded: boolean }> }>();
  app.get("/deals/:dealId/state", async (c) => {
    const id = c.req.param("dealId").toLowerCase();
    if (!isHash(id)) return c.json({ error: "invalid deal id" }, 400);
    if (!deps.readDeal) return c.json({ error: "not configured" }, 503);
    // any desk's escrow (Elysium's or HyperEVM's): the server reads it on its own chain
    const known = desks.map((d) => d.escrow).filter((a): a is Address => !!a);
    const q = c.req.query("escrow");
    const escrow = q ? known.find((a) => a.toLowerCase() === q.toLowerCase()) : cfg.escrow;
    if (!escrow) return c.json({ error: "unknown escrow" }, 400);
    const k = `${escrow.toLowerCase()}:${id}`;
    let hit = dealReads.get(k);
    if (!hit || now() - hit.at >= 4) {
      if (dealReads.size > 5000) dealReads.clear();
      hit = { at: now(), p: deps.readDeal(escrow, id as Hex) };
      dealReads.set(k, hit);
      hit.p.catch(() => dealReads.delete(k));
    }
    try {
      const s = await hit.p;
      c.header("cache-control", "no-store");
      return c.json({ escrow, dealId: id, ...s });
    } catch (e) {
      return c.json({ error: (e as Error).message.slice(0, 200) }, 502);
    }
  });

  /** Find a deal's receipt by its id (once a party has reported the settlement transaction). */
  app.get("/deals/:dealId/receipt", (c) => {
    const id = c.req.param("dealId").toLowerCase();
    if (!isHash(id)) return c.json({ error: "invalid deal id" }, 400);
    const row = (db.prepare("SELECT settle_tx FROM quotes WHERE lower(deal_id) = ? AND settle_tx IS NOT NULL").get(id) ??
      db.prepare("SELECT settle_tx FROM rfqs WHERE lower(deal_id) = ? AND settle_tx IS NOT NULL").get(id)) as { settle_tx: string } | undefined;
    if (!row) return c.json({ error: "no receipt yet" }, 404);
    return c.json({ txHash: row.settle_tx });
  });
}
