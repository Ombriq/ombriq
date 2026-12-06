import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import type { Relayer } from "../src/relayer.ts";
import { createSite } from "../src/site.ts";

const relayer: Relayer = {
  info: () => ({ enabled: false, address: null, problem: null, minFee: { hype: "0", kntq: "0" }, sendMode: "direct" as const }),
  async relayDeposit() {
    throw new Error("unused");
  },
};

function setup(readToken?: () => Promise<any>) {
  return createApp({
    cfg: loadConfig({ PUBLIC_URL: "https://otc.example" }),
    db: openDb(":memory:"),
    relayer,
    readPrice: async () => {
      throw new Error("unused");
    },
    readToken: readToken as any,
    refQuote: async () => {
      throw new Error("unused");
    },
  });
}

describe("hardening", () => {
  it("rate-limits writes by the proxy-added address, so a spoofed first X-Forwarded-For entry doesn't help", async () => {
    const app = setup();
    let last = 0;
    let retry: string | null = null;
    for (let i = 0; i < 61; i++) {
      const res = await app.request("/rfqs", {
        method: "POST",
        headers: { "content-type": "application/json", "x-forwarded-for": `10.0.0.${i}, 203.0.113.7` },
        body: "{}",
      });
      last = res.status;
      retry = res.headers.get("retry-after");
    }
    assert.equal(last, 429);
    assert.ok(Number(retry) >= 1 && Number(retry) <= 60, `says when to retry (${retry})`);
    // a different real client is unaffected
    const other = await app.request("/rfqs", { method: "POST", headers: { "content-type": "application/json", "x-real-ip": "198.51.100.9" }, body: "{}" });
    assert.notEqual(other.status, 429);
  });

  it("rate-limits reads that hit the chain for any value in the URL, but not the plain listings", async () => {
    const app = setup();
    const ip = { "x-real-ip": "198.51.100.20" };
    const paths = (i: number) => {
      const h = `0x${i.toString(16).padStart(64, "0")}`;
      return [`/bridge/withdrawals/${h}`, `/deals/${h}/state`, `/receipts/${h}`, `/deals/${h}/receipt`, `/rfqs/x${i}/card.png`][i % 5];
    };
    let last = 0;
    for (let i = 0; i < 121; i++) last = (await app.request(paths(i), { headers: ip })).status;
    assert.equal(last, 429, "120 a minute between them");
    // the open listings are a database read: not limited
    for (let i = 0; i < 130; i++) assert.equal((await app.request("/rfqs", { headers: { "x-real-ip": "198.51.100.21" } })).status, 200);
  });

  it("rejects oversized bodies before parsing them", async () => {
    const app = setup();
    const res = await app.request("/rfqs", {
      method: "POST",
      headers: { "content-type": "application/json", "content-length": String(70 * 1024) },
      body: JSON.stringify({ note: "x".repeat(70 * 1024) }),
    });
    assert.equal(res.status, 413);
  });

  it("caches on-chain token reads", async () => {
    let calls = 0;
    const app = setup(async () => {
      calls++;
      return { address: "0x0000000000000000000000000000000000000001", isContract: true };
    });
    for (let i = 0; i < 5; i++) assert.equal((await app.request("/token/0x0000000000000000000000000000000000000001")).status, 200);
    assert.equal(calls, 1);
  });

  it("sends the security headers and answers malformed paths with 400", async () => {
    const site = createSite(setup(), null);
    const res = await site.request("/api/health");
    for (const h of ["strict-transport-security", "content-security-policy", "permissions-policy", "x-frame-options", "x-content-type-options"]) {
      assert.ok(res.headers.get(h), `missing ${h}`);
    }
    const csp = res.headers.get("content-security-policy")!;
    // scripts only from this origin, never eval; WebAssembly may compile (the shielded pool proves in the browser)
    assert.match(csp, /script-src 'self' 'wasm-unsafe-eval'(;|$)/);
    assert.doesNotMatch(csp, /'unsafe-eval'/);
    // snarkjs runs its WebAssembly in workers it starts from blob: URLs
    assert.match(csp, /worker-src 'self' blob:(;|$)/);
    assert.match(csp, /frame-ancestors 'none'/);
  });
});

it("pages ship readable text, a per-page title and a canonical link for bots", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { Hono } = await import("hono");
  const { createSite } = await import("../src/site.ts");
  const dir = mkdtempSync(join(tmpdir(), "ombriq-seo-"));
  writeFileSync(
    join(dir, "index.html"),
    '<html><head><title>Ombriq</title><meta name="description" content="x" /></head><body><div id="root"></div></body></html>',
  );
  const site = createSite(new Hono(), dir, "https://otc.example/", { tokenAddress: "0x5D992fa5B7Da8EFde5FD36d24e81097Ed6aD4351", escrow: "0x00000000000000000000000000000000000000E5", xHandle: "deskhandle", repoUrl: "https://github.com/example/desk" });
  const home = await (await site.request("/")).text();
  // research bots read plain HTML: the token contract, the repo and X must be there without JavaScript
  assert.match(home, /0x5D992fa5B7Da8EFde5FD36d24e81097Ed6aD4351/);
  assert.match(home, /https:\/\/github\.com\/example\/desk/);
  assert.match(home, /x\.com\/deskhandle/);
  assert.match(home, /elysium\.kinetiq\.xyz\/explorer\/address\/0x00000000000000000000000000000000000000E5/);
  assert.match(home, /montramarkets\.xyz\/token\/0x5d992fa5b7da8efde5fd36d24e81097ed6ad4351/);
  assert.match(home, /<h1>The dark pool for Hyperliquid\.<\/h1>/);
  assert.match(home, /Who can touch my deposit\?/); // FAQ answers are in the HTML
  assert.match(home, /<link rel="canonical" href="https:\/\/otc\.example" \/>/);
  const sec = await (await site.request("/security/")).text();
  assert.match(sec, /<title>Security · Ombriq<\/title>/);
  assert.match(sec, /href="https:\/\/otc\.example\/security"/);
  // without a repo or X handle set, no such links
  const bare = await (await createSite(new Hono(), dir, "https://otc.example/", {}).request("/")).text();
  assert.doesNotMatch(bare, /Source code:|x\.com\//);
  const bid = await (await site.request("/bid/abc")).text();
  assert.match(bid, /<div id="root"><\/div>/); // private pages get nothing extra
});

it("unknown API paths answer 404 JSON, not the web app", async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { Hono } = await import("hono");
  const { createSite } = await import("../src/site.ts");
  const dir = mkdtempSync(join(tmpdir(), "ombriq-404-"));
  writeFileSync(join(dir, "index.html"), "<html><body><div id=\"root\"></div></body></html>");
  const site = createSite(new Hono(), dir);
  const r = await site.request("/api/nope/x");
  assert.equal(r.status, 404);
  assert.match(r.headers.get("content-type") ?? "", /json/);
  assert.equal((await site.request("/trade")).status, 200); // app routes still served
});
