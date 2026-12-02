import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getAddress } from "viem";
import { MARKETS } from "../src/markets.ts";
import { createTrending, parseTrending } from "../src/trending.ts";

const tok = (o: Record<string, unknown>) => ({ address: "0x1111111111111111111111111111111111111111", symbol: "AAA", name: "Aaa", holders: 500, marketCapUsd: 100_000, priceUsd: 0.01, change24hPct: 3, imageUrl: "https://api.montramarkets.xyz/metadata/x/image", ...o });

describe("market list", () => {
  it("has crypto and stocks, every address checksummed", () => {
    for (const m of MARKETS) assert.equal(getAddress(m.address), m.address, m.symbol);
    assert.ok(MARKETS.filter((m) => m.kind === "crypto").length >= 5);
    assert.ok(MARKETS.filter((m) => m.kind !== "crypto").length >= 5);
  });
});

describe("trending crypto from Montra", () => {
  it("keeps busy, held launches and drops copies, dust and listed tokens", () => {
    const listed = "0x2222222222222222222222222222222222222222";
    const out = parseTrending({
      tokens: [
        tok({}),
        tok({ address: listed, symbol: "LISTED" }),
        tok({ address: "0x3333333333333333333333333333333333333333", symbol: "FEW", holders: 12 }),
        tok({ address: "0x4444444444444444444444444444444444444444", symbol: "TINY", marketCapUsd: 900 }),
        tok({ address: "not an address", symbol: "BAD" }),
        tok({ address: "0x5555555555555555555555555555555555555555", symbol: "<script>" }),
        tok({ address: "0x6666666666666666666666666666666666666666", symbol: "IMG", imageUrl: "javascript:alert(1)" }),
      ],
    }, undefined, new Set([listed]));
    assert.deepEqual(out.map((t) => t.symbol), ["AAA", "IMG"]);
    assert.equal(out[0].kind, "crypto");
    assert.equal(out[0].priceUsd, 0.01);
    assert.equal(out[1].imageUrl, null);
    assert.equal(out[0].imageUrl, "/api/logo/0x1111111111111111111111111111111111111111");
  });

  it("caps the list and caches Montra's answer", async () => {
    let calls = 0;
    const many = { tokens: Array.from({ length: 20 }, (_, i) => tok({ address: `0x${(i + 16).toString(16).padStart(40, "0")}`, symbol: `T${i}` })) };
    const t = createTrending(async () => (calls++, many));
    assert.equal((await t(new Set())).length, 6);
    await t(new Set());
    assert.equal(calls, 1);
  });
});
