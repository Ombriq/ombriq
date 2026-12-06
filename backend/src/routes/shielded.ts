/** The shielded pool (shielded-server.ts): its state, its public history, the association set and the relayer. */
import type { Hono } from "hono";
import { RelayBodySchema, type Shielded } from "../shielded-server.ts";

export function shieldedRoutes(app: Hono, s: Shielded | undefined) {
  const closed = { open: false, problem: "the shielded pool isn't open on this desk" };

  /** the pool, its limits, the relayer's terms and the association set now on-chain */
  app.get("/shielded", (c) => c.json(s ? s.info() : closed, 200, { "cache-control": "no-store" }));

  /** everything the pool has published: what a browser needs to find its notes and build its proofs */
  app.get("/shielded/events", (c) => {
    if (!s) return c.json(closed, 404);
    const i = s.info();
    return c.json({ syncedBlock: i.syncedBlock, asp: i.asp, ...s.events() }, 200, { "cache-control": "no-store" });
  });

  /** the association set document behind the on-chain root: the bytes its CID names */
  app.get("/shielded/asp", (c) => {
    const doc = s?.aspDocument() ?? null;
    if (!doc) return c.json({ error: "no association set posted yet" }, 404);
    return c.body(doc, 200, { "content-type": "application/json", "cache-control": "no-store" });
  });

  /** relay a withdrawal: the relayer pays the gas and takes its fee from the amount */
  app.post("/shielded/relay", async (c) => {
    if (!s) return c.json(closed, 404);
    const body = RelayBodySchema.parse(await c.req.json());
    return c.json(await s.relay(body));
  });
}
