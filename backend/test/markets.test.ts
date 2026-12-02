import assert from "node:assert/strict";
import { describe, it } from "node:test";
import nacl from "tweetnacl";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { createReferencePrices, MARKETS, parseCandles, parseSpotCtx, type RefQuote, type Range } from "../src/markets.ts";
import type { Relayer } from "../src/relayer.ts";

const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
const KNTQ = "0x00000000000000000000000000000000000000A1";
const TSLA = MARKETS.find((m) => m.symbol === "EQTSLA")!.address;
const quotePrices = { all: async () => new Map([[TSLA.toLowerCase(), { address: TSLA, symbol: "EQTSLA", decimals: 8, usd: 389.5, source: "hypercore" }]]), usd: async () => null, hype: async () => 66 };
const clock = 1_800_000_000;

// a spotMetaAndAssetCtxs answer: [meta, ctxs]
const ctxBody = (coin: string, mid: string | null, prev: string, mark = mid ?? "0") => [
  { universe: [], tokens: [] },
  [{ coin: "@1", midPx: "1", markPx: "1", prevDayPx: "1", dayNtlVlm: "5" }, { coin, midPx: mid, markPx: mark, prevDayPx: prev, dayNtlVlm: "12345.5" }],
];
const candleBody = [
  { t: (clock - 120) * 1000, T: 0, s: "@1156", i: "5m", o: "80", c: "90", h: "95", l: "79", v: "10", n: 3 },
  { t: (clock - 60) * 1000, o: "bad", c: "1", h: "1", l: "1", v: "0" },
  { t: clock * 1000, o: "90", c: "100", h: "101", l: "89", v: "30", n: 5 },
];
/** a reference quote as the HyperCore reader builds it */
const refOf = (ticker: string, price: number, prev: number): RefQuote => ({
  source: "hypercore", ticker, exchange: "Hyperliquid", currency: "USD", price, prevClose: prev,
  changePct: ((price - prev) / prev) * 100, rangeChangePct: 150, volume24hUsd: 1000, time: clock,
  candles: [{ t: clock - 60, o: 1, h: 2, l: 0.5, c: 1.5, v: 10 }, { t: clock, o: 3, h: 4, l: 2.5, c: 3.5, v: 30 }],
});

const relayer: Relayer = {
  info: () => ({ enabled: false, address: null, problem: null, minFee: { hype: "0", kntq: "0" }, sendMode: "direct" as const }),
  async relayDeposit() {
    throw new Error("unused");
  },
};

function setup(refQuote: (t: string, r: Range) => Promise<any>) {
  return createApp({
    cfg: loadConfig({ KNTQ_ADDRESS: KNTQ, PUBLIC_URL: "https://otc.example" }),
    db: openDb(":memory:"),
    relayer,
    readPrice: async () => {
      throw new Error("unused");
    },
    refQuote,
    quotePrices,
    trending: async () => [{ symbol: "HOT", name: "Hot", address: "0x7777777777777777777777777777777777777777", kind: "crypto", ref: null, decimals: 18, imageUrl: null, priceUsd: 0.5, change24h: 12, trending: true }],
    now: () => clock,
  });
}

async function get(app: ReturnType<typeof setup>, path: string) {
  const res = await app.request(path);
  return { status: res.status, json: (await res.json()) as any };
}

describe("market board", () => {
  it("reads a HyperCore spot market and its candles", () => {
    assert.deepEqual(parseSpotCtx(ctxBody("@1156", "390", "400"), "@1156"), { price: 390, prevDay: 400, volume24hUsd: 12345.5 });
    // a one-sided book has no mid: the mark price stands in
    assert.equal(parseSpotCtx(ctxBody("@1156", null, "400", "391"), "@1156").price, 391);
    assert.throws(() => parseSpotCtx(ctxBody("@1156", "390", "400"), "@9"), /no HyperCore market @9/);
    assert.throws(() => parseSpotCtx(ctxBody("@1156", null, "400", "0"), "@1156"), /no price/);
    assert.throws(() => parseSpotCtx({ error: "x" }, "@1156"), /unexpected/);
    const k = parseCandles(candleBody);
    assert.equal(k.length, 2); // the malformed row is dropped
    assert.deepEqual(k[1], { t: clock, o: 90, h: 101, l: 89, c: 100, v: 30 });
  });

  it("builds quotes: 24h change, range change from the first candle, caches, keeps no failures", async () => {
    const calls: string[] = [];
    let fail = true;
    let candlesDown = false;
    let t = clock * 1000;
    const quote = createReferencePrices(async (body: any) => {
      calls.push(body.type === "candleSnapshot" ? `candles:${body.req.coin}:${body.req.interval}:${body.req.endTime - body.req.startTime}` : body.type);
      if (fail) throw new Error("down");
      if (body.type === "candleSnapshot") {
        if (candlesDown) throw new Error("candles down");
        return candleBody;
      }
      return ctxBody("@1156", "100", "80");
    }, () => t);
    await assert.rejects(quote("@1156", "5d"), /down/);
    fail = false;
    const q = await quote("@1156", "5d"); // the failure was not cached
    assert.equal(q.source, "hypercore");
    assert.equal(q.price, 100);
    assert.equal(q.prevClose, 80);
    assert.equal(q.changePct, 25);
    assert.equal(q.rangeChangePct, 25); // 80 (first candle's open) -> 100
    assert.equal(q.volume24hUsd, 12345.5);
    assert.equal(q.candles.length, 2);
    assert.ok(calls.includes(`candles:@1156:1h:${5 * 86_400_000}`), "5 days of 1h candles");
    const before = calls.length;
    await quote("@1156", "5d");
    assert.equal(calls.length, before, "served from cache");
    // candles failing still gives the price, without a chart
    t += 61_000;
    candlesDown = true;
    const p = await quote("@1156", "5d");
    assert.equal(p.price, 100);
    assert.deepEqual(p.candles, []);
    assert.equal(p.rangeChangePct, null);
    await assert.rejects(quote("NVDA", "5d"), /not a HyperCore spot market/);
  });

  it("lists every market with reference prices and open desk blocks", async () => {
    const app = setup(async (ticker) => {
      if (ticker === "@702") throw new Error("source down");
      return refOf(ticker, 100, 80);
    });
    const keys = nacl.box.keyPair();
    const post = await app.request("/rfqs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ side: "sell", token: TSLA, payToken: "KNTQ", amount: "100000000", replySeconds: 3600, encPubKey: b64(keys.publicKey) }),
    });
    assert.equal(post.status, 201);

    const { status, json } = await get(app, "/markets");
    assert.equal(status, 200);
    assert.equal(json.length, MARKETS.length + 1);
    // a trending Montra launch joins the board, priced on-chain
    const hot = json.find((m: any) => m.symbol === "HOT");
    assert.equal(hot.trending, true);
    assert.equal(hot.onchainUsd, 0.5);
    const tsla = json.find((m: any) => m.symbol === "EQTSLA");
    assert.equal(tsla.ref.price, 100);
    assert.equal(tsla.ref.changePct, 25);
    assert.equal(tsla.ref.weekChangePct, 150);
    assert.deepEqual(tsla.ref.spark, [1.5, 3.5]);
    assert.equal(tsla.ref.ticker, "@1156");
    assert.equal(tsla.ref.source, "hypercore");
    assert.equal(tsla.ref.volume24hUsd, 1000);
    // KNTQ is priced from its own HyperCore market too
    assert.equal(json.find((m: any) => m.symbol === "KNTQ").ref.ticker, "@334");
    assert.deepEqual(tsla.desk, { open: 1, buy: 0, sell: 1 });
    // its own on-chain price, from Elysium's quote prices
    assert.equal(tsla.onchainUsd, 389.5);
    assert.equal(tsla.decimals, 8);
    // one source failure leaves that market without a price, not the whole board
    assert.equal(json.find((m: any) => m.symbol === "wNVDAx").ref, null);
    // MONTRA has no HyperCore market (a Montra launch: priced on chain)
    assert.equal(json.find((m: any) => m.symbol === "MONTRA").ref, null);
  });

  it("serves candles and validates symbol and range", async () => {
    const app = setup(async (ticker) => refOf(ticker, 5, 4));
    const ok = await get(app, "/markets/eqtsla/chart?range=1mo");
    assert.equal(ok.status, 200);
    assert.equal(ok.json.symbol, "EQTSLA");
    assert.equal(ok.json.candles.length, 2);
    assert.equal((await get(app, "/markets/NOPE/chart")).status, 404);
    assert.equal((await get(app, "/markets/MONTRA/chart")).status, 404);
    assert.equal((await get(app, "/markets/EQTSLA/chart?range=10y")).status, 400);
  });
});

describe("market references (live)", () => {
  it("each market's HyperCore ref is the market Montra prices that token from", async (t) => {
    type Quote = { address: string; usdMarket?: string; usdSource?: string };
    const read = async () => {
      const r = await fetch("https://api.montramarkets.xyz/api/config", { signal: AbortSignal.timeout(15_000) });
      return ((await r.json()) as { quotes: Quote[] }).quotes;
    };
    const has = (qs: Quote[], m: { address: string }) => qs.some((x) => x.address.toLowerCase() === m.address.toLowerCase() && x.usdSource === "hypercore");
    let quotes: Quote[];
    try {
      quotes = await read();
      // Montra's config now and then answers without some of its quote assets: ask again before calling it a mismatch
      for (let i = 0; i < 2 && MARKETS.some((m) => m.ref && !has(quotes, m)); i++) {
        await new Promise((r) => setTimeout(r, 2_000));
        quotes = await read();
      }
    } catch {
      return t.skip("Montra's API unreachable");
    }
    for (const m of MARKETS) {
      const q = quotes.find((x) => x.address.toLowerCase() === m.address.toLowerCase());
      if (q?.usdSource === "hypercore") assert.equal(m.ref, q.usdMarket, `${m.symbol}: ours ${m.ref}, Montra's ${q.usdMarket}`);
      else assert.equal(m.ref, null, `${m.symbol} has no HyperCore market on Montra`);
    }
  });

  it("reads live prices and candles for every market with a ref", async (t) => {
    const quote = createReferencePrices();
    try {
      await quote("@702", "1d");
    } catch {
      return t.skip("Hyperliquid unreachable");
    }
    for (const m of MARKETS.filter((x) => x.ref)) {
      const q = await quote(m.ref!, "5d");
      assert.ok(q.price > 0, m.symbol);
      assert.ok(q.candles.length > 50, `${m.symbol}: ${q.candles.length} candles`);
      // the chart ends near the price now
      assert.ok(Math.abs(q.candles.at(-1)!.c / q.price - 1) < 0.05, `${m.symbol}: last close ${q.candles.at(-1)!.c} vs ${q.price}`);
    }
  });
});
