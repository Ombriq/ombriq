/** CORS, the body size cap, per-client rate limits and the error answers, for every API route. */
import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { z } from "zod";
import { RelayError } from "../relayer.ts";
import { BadRequest, type Ctx } from "./context.ts";

export function useMiddleware(app: Hono, x: Ctx) {
  const { now } = x;
  // Open CORS is safe here: there are no cookies or ambient credentials, every privileged
  // call carries its own bearer capability. It lets the SDK run on any site.
  app.use("*", cors({ origin: "*", allowHeaders: ["content-type", "authorization", "x-room-pass"], maxAge: 600 }));

  // Requests are capped in size before anything parses them (the largest valid body, a sealed
  // answer, is well under this).
  app.use("*", bodyLimit({ maxSize: 64 * 1024, onError: (c) => c.json({ error: "request too large" }, 413) }));

  // ── tiny per-client rate limits: writes, and the routes that cost an RPC call ──
  // The client IP comes from the proxy: X-Real-IP, else the LAST X-Forwarded-For entry (the one the
  // proxy appended). The first entry is whatever the client sent, so it can't be trusted.
  const clientIp = (c: Context) =>
    c.req.header("x-real-ip")?.trim() || c.req.header("x-forwarded-for")?.split(",").pop()?.trim() || "local";
  const hits = new Map<string, { n: number; reset: number }>();
  let lastPrune = 0;
  /** Seconds until a client's window resets (sent as Retry-After so well-behaved clients wait, not hammer). */
  const retryAfter = (key: string) => String(Math.max(1, (hits.get(key)?.reset ?? now() + 1) - now()));
  const limited = (key: string, max: number) => {
    const t = now();
    if (t - lastPrune > 60) {
      // forget expired windows so the map can't grow without bound
      for (const [k, v] of hits) if (v.reset <= t) hits.delete(k);
      lastPrune = t;
    }
    const h = hits.get(key);
    if (!h || h.reset <= t) {
      hits.set(key, { n: 1, reset: t + 60 });
      return false;
    }
    return ++h.n > max;
  };
  app.use("*", async (c, next) => {
    const ip = clientIp(c);
    // wallets poll the RPC (balances, receipts) many times a minute: it has its own, larger budget
    if (c.req.path.replace(/^\/api/, "") === "/rpc") {
      if (limited(`rpc:${ip}`, 900)) return c.json({ jsonrpc: "2.0", id: null, error: { code: -32005, message: "rate limited" } }, 429, { "retry-after": retryAfter(`rpc:${ip}`) });
      return next();
    }
    if (c.req.method === "POST" && limited(`w:${ip}`, 60)) return c.json({ error: "rate limited" }, 429, { "retry-after": retryAfter(`w:${ip}`) });
    // GETs that cost an RPC call or a render for any value in the URL (token reads, prices, a withdrawal, a
    // deal's state, a receipt, a share card) share one budget, so random values can't spend the node's
    if (c.req.method === "GET" && /^\/(api\/)?(token|price|stats|referrals|bridge|deals|receipts|hypercore|explore|rfqs\/[^/]+\/card)\b/.test(c.req.path) && limited(`r:${ip}`, 120)) {
      return c.json({ error: "rate limited" }, 429, { "retry-after": retryAfter(`r:${ip}`) });
    }
    await next();
  });

  app.onError((err, c) => {
    if (err instanceof z.ZodError) return c.json({ error: "invalid request", issues: err.issues }, 400);
    if (err instanceof BadRequest) return c.json({ error: err.message }, 400);
    if (err instanceof RelayError) return c.json({ error: err.message }, err.status);
    if (err instanceof SyntaxError) return c.json({ error: "invalid JSON" }, 400);
    console.error(err);
    return c.json({ error: "internal error" }, 500);
  });
}
