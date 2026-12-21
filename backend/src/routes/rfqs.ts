/** Postings (bids and sell listings), their encrypted quotes, accepting one, the deals, and settlement reports. */
import type { Hono } from "hono";
import { getAddress, isAddress, recoverMessageAddress, type Hex } from "viem";
import { z } from "zod";
import type { QuoteRow, RfqRow } from "../db.ts";
import { fillReportMessage } from "../firm.ts";
import type { DealReceipt } from "../receipt.ts";
import { hashToken, isB64, newId, newToken, tokenMatches } from "../secrets.ts";
import { dealId, termsToJson, TermsSchema } from "../terms.ts";
import { BadRequest, bearer, type Ctx } from "./context.ts";
import { deskById } from "../desks.ts";
import { DealLockSchema, LockPlanSchema, lockProblems, type DealLock } from "../locked.ts";

const MIN_REPLY = 15 * 60;
const MAX_REPLY = 24 * 60 * 60;
const ACCEPT_GRACE = 24 * 60 * 60; // buyer may accept up to 24h after the reply window closes
const MAX_DEAL_WINDOW = 7 * 24 * 60 * 60;
const MAX_QUOTES_PER_RFQ = 100;
const MAX_CIPHERTEXT_B64 = 4096;

export function rfqRoutes(app: Hono, x: Ctx) {
  const { cfg, db, deps, now, rfq, quoteCount, escrowOf, fillsOf, pub, payTokenFor, tokenMeta, cardHost, receiptFor, isHash, ensureVsDex, desks, primary, deskOf, room, roomPass } = x;
  /** a deal's lock, as stored with its answer (null for an ordinary deal) */
  const lockOf = (q: { lock_json?: string | null } | undefined | null): DealLock | null => (q?.lock_json ? (JSON.parse(q.lock_json) as DealLock) : null);
  /** Public activity, except for private-room postings: the feed and the live notices never show them. */
  const activity = {
    add: (e: Parameters<typeof x.activity.add>[0]) => {
      const r = rfq(e.rfqId);
      if (!r?.private) x.activity.add(e);
    },
  };
  /** May this request see a private-room posting? Its poster (manage token) or a maker with a room pass. */
  const mayView = (c: Parameters<typeof roomPass>[0], r: { private?: number; manage_hash: string }) =>
    !r.private || roomPass(c) !== null || tokenMatches(bearer(c), r.manage_hash);
  const roomGate = (c: Parameters<typeof roomPass>[0]) =>
    c.json({ error: "private", message: `This request is in the private room: makers holding at least ${room.info().minHolding} ${cfg.platformToken.symbol} can see and quote it.`, room: room.info() }, 403);
  // ─────────────────────────── RFQs (buyer bids) ───────────────────────────

  const CreateRfq = z
    .object({
      side: z.enum(["buy", "sell"]).default("buy"),
      token: z.string().refine(isAddress, "invalid token address"),
      payToken: z.string(),
      amount: z.string().regex(/^[1-9]\d*$/).optional(),
      sizeUsd: z.number().min(5, "minimum size is $5").max(1e12).optional(),
      replySeconds: z.number().int().min(MIN_REPLY).max(MAX_REPLY),
      encPubKey: z.string().refine((s) => isB64(s, 32), "must be a base64 32-byte NaCl box public key"),
      note: z.string().max(280).optional(),
      /** let several answers each fill part of the block (each becomes its own deal) */
      allowPartial: z.boolean().optional(),
      /** the desk's chain to trade on (desks.ts): Elysium by default, or HyperEVM (999) for tokenized stocks */
      chainId: z.number().int().positive().optional(),
      /** the private room: only makers holding enough of the platform token see it */
      private: z.boolean().optional(),
      /** a locked sale: the buyer gets the tokens on this schedule (LockedOtc), counted from when the deal is made */
      lock: LockPlanSchema.optional(),
      /** the address of the request's one-time fill key (firm.ts), so makers can answer with quotes filled in one transaction */
      fillKey: z.string().refine((a) => isAddress(a), "invalid fill key address").optional(),
    })
    .refine((v) => v.amount || (v.side === "buy" && v.sizeUsd), "give amount (token base units); buy bids may give sizeUsd instead");

  app.post("/rfqs", async (c) => {
    const body = CreateRfq.parse(await c.req.json());
    const desk = body.chainId === undefined ? primary : (deskById(desks, body.chainId) ?? null);
    if (!desk) throw new BadRequest(`this desk trades on ${desks.map((d) => `${d.name} (${d.chainId})`).join(" and ")}, not chain ${body.chainId}`);
    const payToken = payTokenFor(body.payToken, desk);
    // the escrow refuses deals where the token is paid for in itself (e.g. KNTQ for KNTQ)
    if (getAddress(body.token) === payToken) throw new BadRequest("Pick a different payment currency than the token you're trading.");
    if (body.private && !room.enabled) throw new BadRequest("the private room isn't open on this desk");
    // a token address with no contract can never be deposited (the escrow refuses it), so the request could never
    // settle. A failed read lets it through: the escrow still refuses at deposit, nobody can lose funds to it.
    if (deps.readToken) {
      const info = await deps.readToken(getAddress(body.token), desk.chainId).catch(() => null);
      if (info && !info.isContract) throw new BadRequest(`There's no token contract at ${getAddress(body.token)} on ${desk.name}.`);
    }
    if (body.lock) {
      if (!cfg.lockedOtc || desk !== primary) throw new BadRequest("locked sales aren't open on this desk");
      if (body.side !== "sell") throw new BadRequest("only a sell request can lock the tokens for the buyer");
      if (!body.amount) throw new BadRequest("a locked sale needs a fixed amount");
      // one buyer, one lock contract: a locked sale is taken whole
      if (body.allowPartial) throw new BadRequest("a locked sale is taken whole: turn off partial fills");
    }
    const id = newId();
    const manageToken = newToken();
    const t = now();
    db.prepare(
      `INSERT INTO rfqs (id, side, manage_hash, token, pay_token, amount, size_usd, buyer_enc_pubkey, note, expires_at, created_at, partial, chain_id, private, lock_cliff, lock_end, fill_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      id,
      body.side,
      hashToken(manageToken),
      getAddress(body.token),
      payToken,
      body.amount ?? null,
      body.sizeUsd ?? null,
      body.encPubKey,
      body.note ?? null,
      t + body.replySeconds,
      t,
      body.allowPartial ? 1 : 0,
      // the primary desk's postings keep chain_id null, as every posting made before HyperEVM has it
      desk === primary ? null : desk.chainId,
      body.private ? 1 : 0,
      body.lock ? body.lock.cliffSeconds : null,
      body.lock ? body.lock.endSeconds : null,
      // a locked sale is paid through LockedOtc, which a maker's desk can't do
      body.fillKey && !body.lock ? getAddress(body.fillKey) : null,
    );
    activity.add({ kind: "posted", ref: id, rfqId: id, side: body.side, token: getAddress(body.token), payToken, amount: body.amount ?? null, sizeUsd: body.sizeUsd ?? null, at: t });
    // The manage token is shown once. The share link carries no secret: the other side only needs the id.
    return c.json({ id, manageToken, shareUrl: `${cfg.publicUrl}/rfq/${id}`, expiresAt: t + body.replySeconds }, 201);
  });

  /** "Where demand is forming": open bids (side=buy) and sell listings (side=sell), newest first. */
  app.get("/rfqs", (c) => {
    const token = c.req.query("token");
    const side = c.req.query("side");
    const where = ["status = 'open'", "expires_at > ?"];
    // private-room postings only for a maker with a room pass
    if (!roomPass(c)) where.push("private = 0");
    const args: (string | number)[] = [now()];
    if (token && isAddress(token)) {
      where.push("token = ?");
      args.push(getAddress(token));
    }
    if (side === "buy" || side === "sell") {
      where.push("side = ?");
      args.push(side);
    }
    // where[] holds only fixed SQL fragments; all values go through placeholders.
    const rows = db
      .prepare(`SELECT * FROM rfqs WHERE ${where.join(" AND ")} ORDER BY created_at DESC LIMIT 100`)
      .all(...args) as unknown as RfqRow[];
    return c.json(rows.map(pub));
  });

  app.get("/rfqs/:id", (c) => {
    const r = rfq(c.req.param("id"));
    if (!r) return c.json({ error: "not found" }, 404);
    if (!mayView(c, r)) return roomGate(c);
    return c.json(pub(r));
  });

  /** A maker signs once for a room pass (room.ts): the desk checks the signature and their holding. */
  app.post("/room/pass", async (c) => {
    const body = (await c.req.json().catch(() => null)) as Record<string, unknown> | null;
    try {
      return c.json(await room.issue(body ?? {}));
    } catch (e) {
      const err = e as Error & { status?: 400 | 403 };
      return c.json({ error: err.message, room: room.info() }, err.status ?? 400);
    }
  });

  /** A 1200x630 share card for an open block: side, size, token, pay token, answers, time left. Never a price. */
  app.get("/rfqs/:id/card.png", async (c) => {
    const r = rfq(c.req.param("id"));
    // a private-room posting has no public card
    if (!r || r.private) return c.json({ error: "not found" }, 404);
    const p = pub(r) as { side?: "buy" | "sell"; quoteCount: number; status: string };
    const chain = deskOf(r).chainId;
    const [tok, pm] = await Promise.all([tokenMeta(getAddress(r.token), chain), tokenMeta(getAddress(r.pay_token), chain)]);
    const amount = r.amount ? Number(BigInt(r.amount)) / 10 ** tok.decimals : null;
    const size = amount !== null ? `${amount.toLocaleString("en-US", { maximumFractionDigits: 2 })} ${tok.symbol}` : `~$${Math.round(r.size_usd ?? 0).toLocaleString("en-US")} of ${tok.symbol}`;
    let renderBlockCard: typeof import("../card.ts").renderBlockCard;
    try {
      ({ renderBlockCard } = await import("../card.ts"));
    } catch {
      return c.json({ error: "share cards are unavailable on this server" }, 503);
    }
    const png = renderBlockCard({
      side: p.side === "sell" ? "sell" : "buy",
      size,
      paySymbol: pm.symbol,
      answers: p.quoteCount,
      secondsLeft: r.expires_at - now(),
      open: r.status === "open",
      id: r.id,
      site: cardHost,
    });
    return c.body(new Uint8Array(png), 200, { "content-type": "image/png", "cache-control": "public, max-age=60" });
  });

  app.post("/rfqs/:id/cancel", (c) => {
    const r = rfq(c.req.param("id"));
    if (!r) return c.json({ error: "not found" }, 404);
    if (!tokenMatches(bearer(c), r.manage_hash)) return c.json({ error: "unauthorized" }, 401);
    if (r.status !== "open") return c.json({ error: `rfq is ${r.status}` }, 409);
    db.prepare("UPDATE rfqs SET status = 'cancelled' WHERE id = ?").run(r.id);
    db.prepare("UPDATE quotes SET status = 'rejected' WHERE rfq_id = ? AND status = 'pending'").run(r.id);
    return c.json({ ok: true });
  });

  // ─────────────────────────── sealed quotes (seller offers) ───────────────────────────

  const CreateQuote = z.object({
    sellerEncPubKey: z.string().refine((s) => isB64(s, 32), "must be a base64 32-byte NaCl box public key"),
    nonce: z.string().refine((s) => isB64(s, 24), "must be a base64 24-byte nonce"),
    ciphertext: z.string().max(MAX_CIPHERTEXT_B64).refine((s) => isB64(s), "must be base64"),
  });
  // A firm quote (firm.ts) says so in the open. Only those can be refreshed, and none of those can be accepted: what a
  // poster accepts is always exactly what they read.
  const NewQuote = CreateQuote.extend({ firm: z.boolean().optional() });

  /**
   * The seller encrypts their offer to the buyer's public key (nacl.box) in the browser.
   * The server only ever sees ciphertext: it can't read prices, and nobody else can front-run them.
   */
  app.post("/rfqs/:id/quotes", async (c) => {
    const r = rfq(c.req.param("id"));
    if (!r) return c.json({ error: "not found" }, 404);
    if (r.private && !roomPass(c)) return roomGate(c);
    if (r.status !== "open" || r.expires_at <= now()) return c.json({ error: "rfq is closed" }, 409);
    if (quoteCount(r.id) >= MAX_QUOTES_PER_RFQ) return c.json({ error: "too many quotes on this rfq" }, 409);
    const body = NewQuote.parse(await c.req.json());
    const id = newId();
    const quoteToken = newToken();
    db.prepare(
      `INSERT INTO quotes (id, rfq_id, quote_hash, seller_enc_pubkey, nonce, ciphertext, created_at, firm)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, r.id, hashToken(quoteToken), body.sellerEncPubKey, body.nonce, body.ciphertext, now(), body.firm ? 1 : 0);
    activity.add({ kind: "answered", ref: id, rfqId: r.id, side: r.side, token: r.token, payToken: r.pay_token, amount: r.amount, sizeUsd: r.size_usd, at: now() });
    return c.json({ quoteId: id, quoteToken }, 201);
  });

  /**
   * A maker puts a newer price in the place of its own firm quote, while the request is open. Firm quotes last minutes, so
   * the autopilot keeps them fresh this way instead of filling the request with old ones.
   */
  app.post("/quotes/:id/refresh", async (c) => {
    const q = db.prepare("SELECT * FROM quotes WHERE id = ?").get(c.req.param("id")) as unknown as QuoteRow | undefined;
    if (!q) return c.json({ error: "not found" }, 404);
    if (!tokenMatches(bearer(c), q.quote_hash)) return c.json({ error: "unauthorized" }, 401);
    if (!q.firm) return c.json({ error: "only a firm quote can be refreshed" }, 409);
    const r = rfq(q.rfq_id)!;
    if (q.status !== "pending") return c.json({ error: `that answer is already ${q.status}` }, 409);
    if (r.status !== "open" || r.expires_at <= now()) return c.json({ error: "rfq is closed" }, 409);
    const body = CreateQuote.parse(await c.req.json());
    db.prepare("UPDATE quotes SET seller_enc_pubkey = ?, nonce = ?, ciphertext = ? WHERE id = ? AND status = 'pending'").run(body.sellerEncPubKey, body.nonce, body.ciphertext, q.id);
    return c.json({ ok: true });
  });

  /** The poster reads the encrypted quotes (still encrypted; decrypted client-side). */
  app.get("/rfqs/:id/quotes", (c) => {
    const r = rfq(c.req.param("id"));
    if (!r) return c.json({ error: "not found" }, 404);
    if (!tokenMatches(bearer(c), r.manage_hash)) return c.json({ error: "unauthorized" }, 401);
    const rows = db.prepare("SELECT * FROM quotes WHERE rfq_id = ? ORDER BY created_at").all(r.id) as unknown as QuoteRow[];
    return c.json(
      rows.map((q) => ({
        id: q.id,
        sellerEncPubKey: q.seller_enc_pubkey,
        nonce: q.nonce,
        ciphertext: q.ciphertext,
        createdAt: q.created_at,
        status: q.status,
      })),
    );
  });

  const Accept = z.object({ quoteId: z.string().min(1), terms: TermsSchema, lock: DealLockSchema.optional() });

  /** The poster picks an answer and fixes the on-chain terms both sides will deposit against. */
  app.post("/rfqs/:id/accept", async (c) => {
    const r = rfq(c.req.param("id"));
    if (!r) return c.json({ error: "not found" }, 404);
    if (!tokenMatches(bearer(c), r.manage_hash)) return c.json({ error: "unauthorized" }, 401);
    if (r.status !== "open") return c.json({ error: `rfq is ${r.status}` }, 409);
    if (now() > r.expires_at + ACCEPT_GRACE) return c.json({ error: "acceptance window has passed" }, 409);

    const { quoteId, terms, lock } = Accept.parse(await c.req.json());
    const q = db.prepare("SELECT * FROM quotes WHERE id = ? AND rfq_id = ?").get(quoteId, r.id) as unknown as
      | QuoteRow
      | undefined;
    if (!q) return c.json({ error: "quote not found" }, 404);
    if (q.status !== "pending") return c.json({ error: `that answer is already ${q.status}` }, 409);
    if (q.firm) return c.json({ error: "a firm quote is filled in one transaction, not accepted" }, 409);
    const partial = !!r.partial;
    const fills = fillsOf(r);
    // the deal settles on the posting's own desk: its escrow, its chain
    const desk = deskOf(r);

    const problems: string[] = [];
    if (terms.token !== r.token) problems.push("terms.token differs from the rfq token");
    if (terms.payToken !== r.pay_token) problems.push("terms.payToken differs from the rfq payToken");
    if (r.amount && !partial && terms.amount !== BigInt(r.amount)) problems.push("terms.amount differs from the rfq amount");
    if (r.amount && partial && terms.amount > BigInt(r.amount) - fills.sum) problems.push("terms.amount is more than what's left to fill");
    if (terms.deadline <= BigInt(now() + 60)) problems.push("terms.deadline must be at least 60s away");
    if (terms.deadline > BigInt(now() + MAX_DEAL_WINDOW)) problems.push("terms.deadline is more than 7 days away");
    if (terms.buyer === terms.seller) problems.push("buyer and seller must differ");
    // the escrow's own rules (OtcEscrow._validate): terms that break them could never be deposited into, and the
    // request would be stuck as accepted
    const zeroAddr = "0x0000000000000000000000000000000000000000";
    if (terms.buyer === zeroAddr || terms.seller === zeroAddr || terms.sellerPayout === zeroAddr) problems.push("terms.buyer, seller and sellerPayout must be real addresses");
    if (terms.amount <= 0n || terms.price <= 0n) problems.push("terms.amount and terms.price must be above 0");
    // the relayer fee must leave the seller something even at the escrow's highest fee (2.5%)
    if (terms.relayerFee + (terms.price * 250n) / 10_000n >= terms.price) problems.push("terms.relayerFee leaves the seller nothing");
    // A party naming itself as referrer would take back half the protocol fee. The contract can't stop a
    // second wallet, but the obvious self-referral is refused here.
    const zero = "0x0000000000000000000000000000000000000000";
    if (terms.referrer !== zero && [terms.buyer, terms.seller, terms.sellerPayout].includes(terms.referrer))
      problems.push("terms.referrer can't be the buyer, the seller or the seller's payout address");
    // a locked sale pays into its own lock (the box LockedOtc makes for it) with the salt of its schedule
    const plan = r.lock_end ? { cliffSeconds: r.lock_cliff ?? 0, endSeconds: r.lock_end } : null;
    if (plan) {
      if (!cfg.lockedOtc) problems.push("locked sales aren't open on this desk");
      else if (!lock) problems.push("a locked sale needs its lock");
      else if (!deps.lockBoxAddress) problems.push("locked sales aren't open on this desk");
      else {
        // the box comes from LockedOtc itself, not from the request
        const box = await deps.lockBoxAddress(lock).catch(() => null);
        if (!box) problems.push("couldn't read LockedOtc to check the lock; try again in a moment");
        else problems.push(...lockProblems(plan, lock, terms, box, now()));
      }
    } else {
      if (lock) problems.push("this request has no lock");
    }
    // LockedOtc itself never takes part in a deal: whatever reached it would be stuck there
    if (cfg.lockedOtc && [terms.buyer, terms.seller, terms.sellerPayout, terms.referrer].includes(cfg.lockedOtc))
      problems.push("LockedOtc can't be a party to a deal");
    if (problems.length) return c.json({ error: "invalid terms", problems }, 400);
    const lockJson = plan && lock ? JSON.stringify(lock) : null;

    const id = dealId(terms);
    const termsJson = JSON.stringify(termsToJson(terms));
    // A fixed size is complete once fills cover it; a whole-block posting is complete at its first deal.
    const complete = !partial || (r.amount !== null && fills.sum + terms.amount >= BigInt(r.amount));
    db.exec("BEGIN");
    try {
      // the first deal also goes on the posting itself, for clients that read a single deal
      const first = fills.count === 0;
      const res = db
        .prepare(
          `UPDATE rfqs SET status = ?, accepted_quote_id = CASE WHEN ? THEN ? ELSE accepted_quote_id END,
             deal_id = CASE WHEN ? THEN ? ELSE deal_id END, terms_json = CASE WHEN ? THEN ? ELSE terms_json END,
             escrow = CASE WHEN ? THEN ? ELSE escrow END
           WHERE id = ? AND status = 'open'`,
        )
        .run(complete ? "accepted" : "open", first ? 1 : 0, q.id, first ? 1 : 0, id, first ? 1 : 0, termsJson, first ? 1 : 0, desk.escrow, r.id);
      if (Number(res.changes) !== 1) throw new Error("race");
      const won = db
        .prepare("UPDATE quotes SET status = 'accepted', deal_id = ?, terms_json = ?, escrow = ?, lock_json = ? WHERE id = ? AND status = 'pending'")
        .run(id, termsJson, desk.escrow, lockJson, q.id);
      if (Number(won.changes) !== 1) throw new Error("race");
      if (complete) db.prepare("UPDATE quotes SET status = 'rejected' WHERE rfq_id = ? AND status = 'pending'").run(r.id);
      db.exec("COMMIT");
    } catch {
      db.exec("ROLLBACK");
      return c.json({ error: "rfq is no longer open" }, 409);
    }
    activity.add({ kind: "accepted", ref: id, rfqId: r.id, side: r.side, token: r.token, payToken: r.pay_token, amount: terms.amount.toString(), sizeUsd: null, at: now() });
    return c.json({ dealId: id, terms: termsToJson(terms), escrow: desk.escrow, chainId: desk.chainId, quoteId: q.id, complete, lock: plan ? (lock ?? null) : null });
  });

  /** The poster re-reads the accepted deal (e.g. after reopening their key link). */
  app.get("/rfqs/:id/deal", (c) => {
    const r = rfq(c.req.param("id"));
    if (!r) return c.json({ error: "not found" }, 404);
    if (!tokenMatches(bearer(c), r.manage_hash)) return c.json({ error: "unauthorized" }, 401);
    if (!r.terms_json) return c.json({ error: "no accepted deal yet" }, 404);
    return c.json({
      dealId: r.deal_id,
      quoteId: r.accepted_quote_id,
      terms: JSON.parse(r.terms_json),
      escrow: escrowOf(r, deskOf(r)),
      chainId: deskOf(r).chainId,
      lock: lockOf(r.accepted_quote_id ? (db.prepare("SELECT lock_json FROM quotes WHERE id = ?").get(r.accepted_quote_id) as { lock_json: string | null } | undefined) : null),
    });
  });

  /** Every deal on this posting: one per accepted answer (partial fills), oldest first. */
  app.get("/rfqs/:id/deals", (c) => {
    const r = rfq(c.req.param("id"));
    if (!r) return c.json({ error: "not found" }, 404);
    if (!tokenMatches(bearer(c), r.manage_hash)) return c.json({ error: "unauthorized" }, 401);
    const f = fillsOf(r);
    return c.json({
      partial: !!r.partial,
      complete: r.status === "accepted",
      filledAmount: f.amount,
      /** where new fills settle; each deal below carries its own escrow */
      escrow: deskOf(r).escrow,
      chainId: deskOf(r).chainId,
      deals: f.rows.map((q) => ({
        quoteId: q.id,
        dealId: q.deal_id,
        terms: q.terms_json ? JSON.parse(q.terms_json) : null,
        settleTx: q.settle_tx ?? null,
        escrow: escrowOf(q, deskOf(r)),
        lock: lockOf(q),
      })),
    });
  });


  /**
   * Either side reports the transaction that settled their deal. No token needed: the server reads the
   * chain and only records it if that transaction really settled this posting's deal.
   */
  app.post("/rfqs/:id/settled", async (c) => {
    const r = rfq(c.req.param("id"));
    if (!r) return c.json({ error: "not found" }, 404);
    const dealIds = new Set([r.deal_id, ...fillsOf(r).rows.map((q) => q.deal_id)].filter(Boolean).map((d) => d!.toLowerCase()));
    if (!dealIds.size) return c.json({ error: "no accepted deal" }, 409);
    const body = (await c.req.json().catch(() => null)) as { txHash?: unknown } | null;
    const tx = typeof body?.txHash === "string" ? body.txHash : "";
    if (!isHash(tx)) return c.json({ error: "invalid transaction hash" }, 400);
    let rec: DealReceipt;
    try {
      rec = await receiptFor(tx as Hex, deskOf(r).chainId);
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
    const settled = rec.dealId.toLowerCase();
    if (!dealIds.has(settled)) return c.json({ error: "that transaction settled a different deal" }, 400);
    db.prepare("UPDATE quotes SET settle_tx = ? WHERE rfq_id = ? AND lower(deal_id) = ?").run(tx.toLowerCase(), r.id, settled);
    if (r.deal_id && r.deal_id.toLowerCase() === settled) db.prepare("UPDATE rfqs SET settle_tx = ? WHERE id = ?").run(tx.toLowerCase(), r.id);
    const rt = (rec.terms ?? {}) as Record<string, string | undefined>;
    activity.add({
      kind: "settled",
      ref: settled,
      rfqId: r.id,
      side: r.side,
      token: rt.token && isAddress(rt.token) ? getAddress(rt.token) : r.token,
      payToken: rt.payToken && isAddress(rt.payToken) ? getAddress(rt.payToken) : r.pay_token,
      amount: rt.amount && /^\d+$/.test(rt.amount) ? rt.amount : r.amount,
      sizeUsd: rt.amount ? null : r.size_usd,
      tx: tx.toLowerCase(),
      at: now(),
    });
    await ensureVsDex(rec, deskOf(r).chainId).catch(() => {});
    return c.json({ ok: true, txHash: tx.toLowerCase() });
  });

  const Filled = z.object({ quoteId: z.string().min(1), txHash: z.string().refine(isHash, "invalid transaction hash"), sig: z.string().regex(/^0x[0-9a-fA-F]{130}$/).optional() });

  /**
   * A firm quote was filled (firm.ts): the poster's page or the maker's autopilot reports the transaction, and the
   * server reads the deal from the chain. The desk took that fill only with a signature of this request's fill key,
   * so it is this request's, whatever its status here says by now: a fill that happened is always recorded. The maker
   * also signs which quote it was (fillReportMessage) with the key that signed the filled one, so nobody else who
   * quoted this request can claim the fill.
   */
  app.post("/rfqs/:id/filled", async (c) => {
    const r = rfq(c.req.param("id"));
    if (!r) return c.json({ error: "not found" }, 404);
    const body = Filled.parse(await c.req.json());
    const q = db.prepare("SELECT * FROM quotes WHERE id = ? AND rfq_id = ?").get(body.quoteId, r.id) as unknown as QuoteRow | undefined;
    if (!q) return c.json({ error: "quote not found" }, 404);
    const byPoster = tokenMatches(bearer(c), r.manage_hash);
    if (!byPoster && !tokenMatches(bearer(c), q.quote_hash)) return c.json({ error: "unauthorized" }, 401);
    const desk = deskOf(r);
    let rec: DealReceipt;
    try {
      rec = await receiptFor(body.txHash as Hex, desk.chainId);
    } catch (e) {
      return c.json({ error: (e as Error).message }, 400);
    }
    if (!rec.fill || !r.fill_key || rec.fill.takerKey !== getAddress(r.fill_key)) return c.json({ error: "that transaction didn't fill a quote of this request" }, 400);
    if (getAddress(rec.terms.token) !== r.token || getAddress(rec.terms.payToken) !== r.pay_token || rec.fill.deskSells !== (r.side === "buy"))
      return c.json({ error: "that fill traded something else than this request" }, 400);
    if (!byPoster) {
      const by = body.sig ? await recoverMessageAddress({ message: fillReportMessage(r.id, q.id, body.txHash), signature: body.sig as Hex }).catch(() => null) : null;
      if (!by || by !== rec.fill.signer) return c.json({ error: "only the maker whose quote was filled can report it: sign the report with that desk's signer key" }, 403);
    }

    const tx = body.txHash.toLowerCase();
    const id = rec.dealId;
    // the maker and the poster both report it; the first one counts
    const known = db.prepare("SELECT id FROM quotes WHERE rfq_id = ? AND lower(deal_id) = ?").get(r.id, id.toLowerCase()) as { id: string } | undefined;
    if (known) return c.json({ ok: true, dealId: id, txHash: tx, quoteId: known.id });
    if (q.deal_id) return c.json({ error: "that quote already has another deal" }, 409);
    const termsJson = JSON.stringify(rec.terms);
    const fills = fillsOf(r);
    const first = !r.deal_id;
    const complete = !r.partial || (r.amount !== null && fills.sum + BigInt(rec.terms.amount) >= BigInt(r.amount));
    db.exec("BEGIN");
    try {
      db.prepare("UPDATE quotes SET status = 'accepted', deal_id = ?, terms_json = ?, escrow = ?, settle_tx = ?, fill_signer = ? WHERE id = ?").run(id, termsJson, desk.escrow, tx, rec.fill.signer ?? null, q.id);
      if (first) db.prepare("UPDATE rfqs SET accepted_quote_id = ?, deal_id = ?, terms_json = ?, escrow = ?, settle_tx = ? WHERE id = ?").run(q.id, id, termsJson, desk.escrow, tx, r.id);
      if (complete) {
        db.prepare("UPDATE rfqs SET status = 'accepted' WHERE id = ?").run(r.id);
        db.prepare("UPDATE quotes SET status = 'rejected' WHERE rfq_id = ? AND status = 'pending'").run(r.id);
      }
      db.exec("COMMIT");
    } catch (e) {
      db.exec("ROLLBACK");
      throw e;
    }
    activity.add({ kind: "settled", ref: id.toLowerCase(), rfqId: r.id, side: r.side, token: r.token, payToken: r.pay_token, amount: rec.terms.amount, sizeUsd: null, tx, at: now() });
    await ensureVsDex(rec, desk.chainId).catch(() => {});
    return c.json({ ok: true, dealId: id, txHash: tx, quoteId: q.id });
  });

  /** The responder checks on their quote; once accepted they get the exact terms to deposit against. */
  app.get("/quotes/:id", (c) => {
    const q = db.prepare("SELECT * FROM quotes WHERE id = ?").get(c.req.param("id")) as unknown as QuoteRow | undefined;
    if (!q) return c.json({ error: "not found" }, 404);
    if (!tokenMatches(bearer(c), q.quote_hash)) return c.json({ error: "unauthorized" }, 401);
    const r = rfq(q.rfq_id)!;
    const won = q.status === "accepted";
    return c.json({
      id: q.id,
      status: q.status,
      rfq: pub(r),
      dealId: won ? (q.deal_id ?? r.deal_id) : null,
      terms: won ? JSON.parse(q.terms_json ?? r.terms_json ?? "null") : null,
      escrow: won ? escrowOf(q.escrow ? q : r, deskOf(r)) : deskOf(r).escrow,
      chainId: deskOf(r).chainId,
      lock: won ? lockOf(q) : null,
    });
  });

  /**
   * A wallet's locked positions: deals made on this desk where it is the beneficiary, listed only once paid in
   * (the position then exists on LockedOtc, in public). Each is read from the contract, not from our database.
   */
  app.get("/locks", async (c) => {
    const who = c.req.query("beneficiary") ?? "";
    if (!isAddress(who)) return c.json({ error: "give ?beneficiary=0x…" }, 400);
    if (!cfg.lockedOtc || !deps.readLock) return c.json({ lockedOtc: null, positions: [] });
    const rows = db
      .prepare("SELECT deal_id, rfq_id, lock_json FROM quotes WHERE lock_json IS NOT NULL AND json_extract(lock_json, '$.beneficiary') = ? ORDER BY created_at DESC LIMIT 100")
      .all(getAddress(who)) as { deal_id: string; rfq_id: string; lock_json: string }[];
    const read = await Promise.all(rows.map((row) => deps.readLock!(row.deal_id as Hex).then((p) => (p ? { row, p } : null), () => null)));
    const positions = read
      // not paid in yet (no box), not readable, or handed to another wallet since: nothing to show for this one
      .filter((x): x is NonNullable<typeof x> => !!x && x.p.beneficiary.toLowerCase() === who.toLowerCase())
      .map(({ row, p }) => ({ ...p, dealId: row.deal_id, rfqId: row.rfq_id, amount: p.amount.toString(), claimed: p.claimed.toString(), claimable: p.claimable.toString() }));
    return c.json({ lockedOtc: cfg.lockedOtc, positions });
  });
}
