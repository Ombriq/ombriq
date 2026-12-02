import assert from "node:assert/strict";
import { describe, it } from "node:test";
import nacl from "tweetnacl";
import { getAddress } from "viem";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { createExplore, parseRow } from "../src/explore.ts";

const KLASH = {
  address: "0x13d3fdfb6ff58c79bc8821ab9a7700b78a319373",
  name: "Klash\u0007",
  symbol: "KLASH",
  imageUrl: "https://api.montramarkets.xyz/metadata/abc/image",
  quote: { address: "0x0000000000000000000000000000000000000000", symbol: "HYPE", decimals: 18 },
  priceUsd: 0.000113,
  marketCapUsd: 113037.3,
  volume24hUsd: 117847.8,
  volume1hUsd: 1234.5,
  change24hPct: null,
  holders: 202,
  swaps: 782,
  traders1h: 224,
  launchedAt: 1795789541000,
  lastTradeAt: 1795791423000,
  totalFeePips: 30000,
  recipientKind: "creator",
  graduation: { stage: "graduated", progressBps: 10000, graduatedAt: 1795789679000 },
};

describe("explore", () => {
  it("reads a Montra token into a row: checksummed, bounded, control characters dropped, images served from our origin", () => {
    const r = parseRow(KLASH)!;
    assert.equal(r.address, getAddress(KLASH.address));
    assert.equal(r.name, "Klash");
    // browsers get our own URL; the creator's image host is only ever fetched by the server
    assert.equal(r.imageUrl, `/api/logo/${getAddress(KLASH.address)}`);
    assert.equal(r.feePct, 3);
    assert.deepEqual(r.graduation, { stage: "graduated", progressPct: 100, graduatedAt: 1795789679000 });
    assert.equal(r.quote.symbol, "HYPE");
    assert.equal(parseRow({ ...KLASH, imageUrl: "javascript:alert(1)" })!.imageUrl, null);
    assert.equal(parseRow({ ...KLASH, imageUrl: "http://api.montramarkets.xyz/x.png" })!.imageUrl, null);
    assert.equal(parseRow({ ...KLASH, address: "nope" }), null);
    assert.equal(parseRow({ ...KLASH, name: "x".repeat(200) })!.name.length, 48);
  });

  it("serves a tab with this desk's open blocks on each token, and checks tab and page", async () => {
    const urls: string[] = [];
    const explore = createExplore(async (u) => {
      urls.push(u);
      return { tokens: [KLASH, { address: "bad" }], total: 176, pages: 6 };
    });
    const app = createApp({
      cfg: loadConfig({ PUBLIC_URL: "https://otc.example" }),
      db: openDb(":memory:"),
      relayer: { info: () => ({ enabled: false, address: null, problem: null, minFee: { hype: "0" }, sendMode: "direct" as const }), relayDeposit: async () => { throw new Error("unused"); } },
      readPrice: async () => { throw new Error("unused"); },
      explore,
    });
    // a sell listing for KLASH is open on the desk
    const post = await app.request("/rfqs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ side: "sell", token: KLASH.address, payToken: "HYPE", amount: "1000", replySeconds: 3600, encPubKey: Buffer.from(nacl.box.keyPair().publicKey).toString("base64") }),
    });
    assert.equal(post.status, 201);
    const r = await app.request("/explore?tab=graduated&page=2");
    assert.equal(r.status, 200);
    const j = (await r.json()) as any;
    assert.equal(j.tab, "graduated");
    assert.equal(j.pages, 6);
    assert.equal(j.rows.length, 1, "the unreadable row is dropped");
    assert.deepEqual(j.rows[0].desk, { open: 1, buy: 0, sell: 1 });
    assert.match(urls[0], /stage=graduated&sort=graduated&limit=30&page=2$/);
    assert.equal((await app.request("/explore?tab=hot")).status, 400);
    assert.equal((await app.request("/explore?page=51")).status, 400);
    assert.equal((await app.request("/explore?page=1.5")).status, 400);
  });

  it("reads every tab from Montra live", async (t) => {
    const explore = createExplore();
    let first;
    try {
      first = await explore("trending", 1);
    } catch {
      return t.skip("Montra unreachable");
    }
    assert.ok(first.rows.length > 5);
    for (const tab of ["new", "graduating", "graduated"] as const) {
      const r = await explore(tab, 1);
      assert.ok(r.total >= 0, tab);
      if (tab === "graduated") assert.ok(r.rows.every((x) => x.graduation?.stage === "graduated"), "graduated tab holds graduated tokens");
    }
  });
});
