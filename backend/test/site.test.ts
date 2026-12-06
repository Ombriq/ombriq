import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { Hono } from "hono";
import { createSite } from "../src/site.ts";

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "web-"));
  const dist = join(dir, "dist");
  mkdirSync(join(dist, "assets"), { recursive: true });
  writeFileSync(join(dist, "index.html"), "<!doctype html><title>Ombriq</title>");
  writeFileSync(join(dist, "assets", "app-abc.js"), "console.log(1)");
  writeFileSync(join(dir, "secret.txt"), "do not serve");
  const api = new Hono();
  api.get("/health", (c) => c.json({ ok: true }));
  return createSite(api, dist);
}

it("serves the API under /api", async () => {
  const res = await setup().request("/api/health");
  assert.deepEqual(await res.json(), { ok: true });
});

it("serves built assets with long cache and the right type", async () => {
  const res = await setup().request("/assets/app-abc.js");
  assert.equal(res.headers.get("content-type"), "text/javascript; charset=utf-8");
  assert.match(res.headers.get("cache-control") ?? "", /immutable/);
});

it("falls back to index.html for client routes", async () => {
  const res = await setup().request("/bid/xyz");
  assert.match(await res.text(), /<title>Ombriq<\/title>/);
  assert.equal(res.headers.get("referrer-policy"), "no-referrer");
});

it("answers 404 for a path the app has no page for, and 200 for its pages", async () => {
  const site = setup();
  for (const p of ["/", "/otc", "/docs/", "/bid/xyz", "/rfq/AbC-123", `/receipt/0x${"ab".repeat(32)}`]) assert.equal((await site.request(p)).status, 200, p);
  for (const p of ["/nope", "/otc/extra", "/receipt/0x12", "/wp-admin"]) {
    const res = await site.request(p);
    assert.equal(res.status, 404, p);
    assert.match(await res.text(), /<title>Ombriq<\/title>/, `${p} still gets the app, which shows its own not-found page`);
  }
});

it("serves real robots.txt, sitemap.xml, security.txt and llms.txt, not the app's HTML", async () => {
  const dir = mkdtempSync(join(tmpdir(), "web-"));
  mkdirSync(join(dir, "dist"), { recursive: true });
  writeFileSync(join(dir, "dist", "index.html"), "<!doctype html><title>Ombriq</title>");
  const site = createSite(new Hono(), join(dir, "dist"), "https://otc.example", { repoUrl: "https://github.com/example/desk", xHandle: "deskhandle" });
  const robots = await site.request("/robots.txt");
  assert.match(robots.headers.get("content-type") ?? "", /text\/plain/);
  const r = await robots.text();
  assert.match(r, /Disallow: \/api\//);
  assert.match(r, /Allow: \/api\/openapi\.json/);
  assert.match(r, /Disallow: \/bid\//);
  assert.match(r, /Sitemap: https:\/\/otc\.example\/sitemap\.xml/);
  const map = await (await site.request("/sitemap.xml")).text();
  assert.match(map, /<loc>https:\/\/otc\.example\/how<\/loc>/);
  assert.doesNotMatch(map, /\/mine|\/bid\//);
  const sec = await (await site.request("/.well-known/security.txt")).text();
  assert.match(sec, /Contact: https:\/\/github\.com\/example\/desk\/security\/advisories\/new/);
  assert.match(sec, /Expires: \d{4}-\d\d-\d\dT/);
  const llms = await (await site.request("/llms.txt")).text();
  assert.match(llms, /^# Ombriq/);
  assert.match(llms, /https:\/\/otc\.example\/api\/openapi\.json/);
  for (const p of ["/robots.txt", "/sitemap.xml", "/llms.txt"]) assert.doesNotMatch(await (await site.request(p)).text(), /<!doctype html>/i, p);
});

it("never serves files outside the build folder", async () => {
  for (const p of ["/../secret.txt", "/%2e%2e/secret.txt", "/assets/..%2f..%2fsecret.txt"]) {
    const body = await (await setup().request(p)).text();
    assert.doesNotMatch(body, /do not serve/, p);
  }
});

it("previews a deal receipt with its own share card", async () => {
  const dir = mkdtempSync(join(tmpdir(), "web-"));
  const dist = join(dir, "dist");
  mkdirSync(dist, { recursive: true });
  writeFileSync(
    join(dist, "index.html"),
    '<!doctype html><title>Ombriq</title><meta property="og:image" content="/brand/og.png" /><meta name="twitter:image" content="/brand/og.png" />',
  );
  const site = createSite(new Hono(), dist, "https://otc.example");
  const tx = `0x${"ab".repeat(32)}`;
  const html = await (await site.request(`/receipt/${tx}`)).text();
  assert.match(html, new RegExp(`og:image" content="https://otc.example/api/receipts/${tx}/card.png`));
  assert.match(html, new RegExp(`twitter:image" content="https://otc.example/api/receipts/${tx}/card.png`));
  assert.match(html, /<title>Settled off the book on Ombriq<\/title>/);
  // a live request's public link previews with its own card
  const block = await (await site.request("/rfq/AbC-123_xyz")).text();
  assert.match(block, /og:image" content="https:\/\/otc.example\/api\/rfqs\/AbC-123_xyz\/card.png/);
  assert.match(block, /<title>Live OTC request on Ombriq<\/title>/);
  // other pages keep the site image
  assert.match(await (await site.request("/bid/x")).text(), /brand\/og.png/);
  // the site image is made absolute with the site's own origin
  assert.match(await (await site.request("/how")).text(), /og:image" content="https:\/\/otc.example\/brand\/og.png/);
});

it("serves every page the web app routes with a 200 (the page list stays in step with App.tsx)", async () => {
  const { readFileSync } = await import("node:fs");
  const { appPath } = await import("../src/site.ts");
  const app = readFileSync(new URL("../../web/src/App.tsx", import.meta.url), "utf8");
  // the titles map in App.tsx names every top-level page
  const pages = [...app.matchAll(/^\s+"(\/[a-z/]*)":/gm)].map((m) => m[1]);
  assert.ok(pages.length > 15, `found ${pages.length} pages in App.tsx`);
  for (const p of pages) assert.ok(appPath(p), `${p} is routed by the web app but the server would 404 it`);
});
