/** Health and network facts, bridge withdrawals, the wallets' Elysium RPC, the veil-delivery relayer, OpenAPI and the SDK file. */
import type { Context, Hono } from "hono";
import { readFileSync } from "node:fs";
import { getAddress, isAddress, zeroAddress, type Hex } from "viem";
import { z } from "zod";
import { ELYSIUM, HYPEREVM } from "../elysium.ts";
import { openapi } from "../openapi.ts";
import { NO_PERMIT } from "../relayer.ts";
import { TermsSchema } from "../terms.ts";
import type { Ctx } from "./context.ts";

export function systemRoutes(app: Hono, x: Ctx) {
  const { cfg, deps, relayer, burnPay, sym, publicRpc, desks, relayerFor, deskOf } = x;
  app.get("/health", (c) =>
    c.json({
      ok: true,
      productName: cfg.productName,
      chainId: cfg.chainId,
      network: {
        name: cfg.chainId === ELYSIUM.chainId ? ELYSIUM.name : `Chain ${cfg.chainId}`,
        nativeCurrency: ELYSIUM.native,
        /** the RPC wallets should add: reads, and sends carried through Elysium's inbox */
        rpcUrl: deps.rpc ? publicRpc : cfg.rpcUrl,
        /** Elysium's own public node (reads; its sends may not get through) */
        nodeRpcUrl: cfg.rpcUrl,
        explorer: cfg.explorerUrl,
        sendMode: cfg.send.mode,
        hyperEvm: { chainId: HYPEREVM.chainId, rpcUrl: HYPEREVM.rpcUrl, explorer: HYPEREVM.explorer, inbox: cfg.send.inbox },
        /** Montra's contracts, read from its registry: ghost swaps quote and trade through the router */
        montra: deps.montra?.() ?? null,
      },
      escrow: cfg.escrow,
      kntq: cfg.kntq,
      feeVault: cfg.feeVault,
      timelock: cfg.timelock,
      teamSafe: cfg.teamSafe,
      /** LockedOtc: the buyer side of locked-token deals (null = locked sales are off) */
      lockedOtc: cfg.lockedOtc,
      walletConnectProjectId: cfg.walletConnectProjectId,
      links: cfg.links,
      platformToken: cfg.platformToken,
      /** What deals can be paid in, and the flat fee each pays (before the 0.5% holder discount). */
      payTokens: [
        { symbol: "HYPE", address: zeroAddress, decimals: 18, feeBps: 200, native: true },
        ...(cfg.kntq ? [{ symbol: "KNTQ", address: cfg.kntq, decimals: 18, feeBps: 200 }] : []),
        ...(burnPay ? [{ symbol: sym, address: burnPay, decimals: 18, feeBps: 150, feeBurned: true }] : []),
      ],
      relayer: relayer.info(),
      /** the private room: requests only makers holding this much of the platform token see (POST /room/pass) */
      privateRoom: x.room.info(),
      /**
       * Every chain this desk trades on (Elysium first): its escrow, pay tokens and fees, veil-delivery relayer and
       * explorer. A posting carries its chainId; its deals settle on that chain's escrow.
       */
      desks: desks.map((d) => ({
        key: d.key,
        chainId: d.chainId,
        name: d.name,
        rpcUrl: d.key === "elysium" && deps.rpc ? publicRpc : d.rpcUrl,
        explorer: d.explorerUrl,
        escrow: d.escrow,
        feeVault: d.feeVault,
        payTokens: d.payTokens,
        relayer: relayerFor(d.chainId)?.info() ?? null,
        escrowCheck: deps.escrowChecks?.()[d.chainId] ?? (d.key === "elysium" ? (deps.escrowCheck?.() ?? null) : null),
      })),
      ops: deps.ops?.() ?? null,
      backups: deps.backups?.() ?? null,
      /** is ESCROW_ADDRESS Ombriq's escrow, with this server's settings? Clients check it themselves too. */
      escrowCheck: deps.escrowCheck?.() ?? null,
    }),
  );

  // ─────────────────────────── bridge: withdrawals to HyperEVM ───────────────────────────

  /**
   * The withdrawals an Elysium transaction started: waiting for the challenge period, claimable (with the outbox
   * call that pays it out on HyperEVM, sendable from any wallet), or already claimed.
   */
  app.get("/bridge/withdrawals/:tx", async (c) => {
    const tx = c.req.param("tx");
    if (!/^0x[0-9a-fA-F]{64}$/.test(tx)) return c.json({ error: "invalid transaction hash" }, 400);
    if (!deps.withdrawals) return c.json({ error: "not configured" }, 503);
    try {
      const [list, state] = await Promise.all([deps.withdrawals.forTx(tx as Hex), deps.withdrawals.confirmedState()]);
      c.header("cache-control", "no-store");
      return c.json({ withdrawals: list, confirmed: { l2Block: state.l2Block, sendCount: state.sendCount.toString() } });
    } catch (e) {
      const msg = (e as Error).message.split(/\r?\n/)[0];
      // viem says "could not be found": the same test decides the message and the status
      const missing = /could not be found|not found/i.test(msg);
      return c.json({ error: missing ? "transaction not found on Elysium" : msg.slice(0, 200) }, missing ? 404 : 502);
    }
  });

  // ─────────────────────────── Elysium RPC for wallets ───────────────────────────
  app.post("/rpc", async (c) => {
    if (!deps.rpc) return c.json({ jsonrpc: "2.0", id: null, error: { code: -32003, message: "RPC not configured" } }, 503);
    const body = await c.req.json().catch(() => null);
    c.header("cache-control", "no-store");
    return c.json((await deps.rpc(body)) as object);
  });

  // ─────────────────────────── veil-delivery relayer ───────────────────────────

  app.get("/relay", (c) => c.json(relayer.info()));
  /** a desk's chain's relayer (?chainId=) */
  app.get("/relay/:chainId", (c) => {
    const r = relayerFor(Number(c.req.param("chainId")));
    return r ? c.json(r.info()) : c.json({ error: "no relayer on that chain" }, 404);
  });

  const hex32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((s) => s as Hex);
  const RelayBody = z.object({
    terms: TermsSchema,
    sellerSig: z.string().regex(/^0x[0-9a-fA-F]{130}$/, "65-byte hex signature").transform((s) => s as Hex),
    permit: z
      .object({
        deadline: z.union([z.string().regex(/^\d+$/), z.number().int()]).transform((v) => BigInt(v)),
        v: z.number().int().min(27).max(28),
        r: hex32,
        s: hex32,
      })
      .optional(),
    /** the escrow the deal is on; defaults to the current one */
    escrow: z
      .string()
      .refine((s) => isAddress(s), "invalid escrow address")
      .transform((s) => getAddress(s))
      .optional(),
  });

  app.post("/relay/deposit", async (c) => {
    const body = RelayBody.parse(await c.req.json());
    // the deal's escrow names its chain: the primary desk's when none is given
    const desk = body.escrow ? desks.find((d) => d.escrow && d.escrow.toLowerCase() === body.escrow!.toLowerCase()) : deskOf(null);
    const r = desk ? relayerFor(desk.chainId) : null;
    if (!r) return c.json({ error: "unknown escrow" }, 400);
    const res = await r.relayDeposit(body.terms, body.permit ?? NO_PERMIT, body.sellerSig, body.escrow);
    return c.json(res, 202);
  });

  // ─────────────────────────── docs & SDK ───────────────────────────

  app.get("/openapi.json", (c) => c.json(openapi));

  const sdk = (c: Context) => {
    try {
      const js = readFileSync(new URL("../../dist/sdk/ombriq.mjs", import.meta.url), "utf8");
      return c.body(js, 200, { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=300" });
    } catch {
      return c.json({ error: "SDK not built; run npm run build:sdk" }, 404);
    }
  };
  app.get("/sdk/ombriq.mjs", sdk);
}
