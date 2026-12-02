/**
 * Price impact from Montra's own quote, read live from Elysium mainnet (reads and eth_calls only; nothing is
 * sent). Skips when Elysium's RPC or Montra's API can't be reached.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createPublicClient, http, stringToHex, type Address, type PublicClient } from "viem";
import { MontraRegistryAbi } from "../src/abi/Montra.ts";
import { createImpact, NoPool } from "../src/impact.ts";
import { createPools } from "../src/pools.ts";
import { createQuotePrices } from "../src/quoteprices.ts";

const client = createPublicClient({ transport: http(process.env.ELYSIUM_RPC ?? "https://rpc.elysium.kinetiq.xyz", { timeout: 10_000 }) }) as PublicClient;
const REGISTRY = "0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7";
const LIQUIDV = "0xd12609Ddb1CD18280C7C14fB2CB5091CFEa37f2D";
const KNTQ = "0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0";

async function setup() {
  try {
    const get = (k: string) => client.readContract({ address: REGISTRY, abi: MontraRegistryAbi, functionName: "get", args: [stringToHex(k, { size: 32 })] });
    const [router, lens, poolManager] = await Promise.all([get("router"), get("lens"), get("poolManager")]);
    const prices = createQuotePrices();
    await prices.hype();
    const pool = createPools({ client, lens: () => lens as Address, poolManager: () => poolManager as Address });
    return createImpact({ client, pool, router: () => router as Address, usd: (a) => prices.usd(a) });
  } catch {
    return null;
  }
}

describe("price impact from Montra's quote (live Elysium)", () => {
  it("costs more for a bigger order, never less than the pool's fee, on both sides", async (t) => {
    const impact = await setup();
    if (!impact) return t.skip("Elysium or Montra unreachable");
    const small = await impact(LIQUIDV, "buy", 10);
    const big = await impact(LIQUIDV, "buy", 20_000);
    assert.equal(small.source, "montra-quote");
    assert.equal(small.pool.kind, "launch");
    assert.ok(small.spot > 0 && small.effective > small.spot, "a buy pays above the pool price");
    assert.ok(small.costPct >= small.feePct - 0.01, `cost ${small.costPct}% covers the fee ${small.feePct}%`);
    assert.ok(big.costPct > small.costPct, `bigger costs more: ${big.costPct}% vs ${small.costPct}%`);
    assert.ok(big.priceImpactPct > small.priceImpactPct);
    const sell = await impact(LIQUIDV, "sell", 1_000);
    assert.ok(sell.effective < sell.spot && sell.costPct > 0, "a sell gets below the pool price");
  });

  it("quotes a tokenized stock in its pinned HYPE pool: the 0.3% fee plus the move", async (t) => {
    const impact = await setup();
    if (!impact) return t.skip("Elysium or Montra unreachable");
    const NVDA = "0x11265018bF2d5a99fb71EFaE73aD670203C1dF44";
    const small = await impact(NVDA, "buy", 10);
    assert.equal(small.pool.kind, "v4");
    assert.equal(small.pool.id, "0x3c916432c8fe3ad1faaee2223e8d1e3fb3a3894ce93218a86e69884efcc229dc");
    assert.equal(small.pair, "0x0000000000000000000000000000000000000000");
    assert.equal(small.feePct, 0.3);
    // the fee at least; these pools are thin and can sit between two positions, so even $10 may cross a gap: what
    // is checked is that the quote is real and bounded, not that someone else's pool is healthy today
    assert.ok(small.costPct >= 0.29 && small.costPct < 25, `a $10 buy costs ${small.costPct}%`);
    const sell = await impact(NVDA, "sell", 10);
    assert.equal(sell.feePct, 0.3);
    assert.ok(sell.effective < sell.spot, "a sell gets below the pool price");
    const big = await impact(NVDA, "buy", 5_000);
    assert.ok(big.costPct > small.costPct, `$5k costs more: ${big.costPct}% vs ${small.costPct}%`);
  });

  it("refuses a token with no pool the desk uses", async (t) => {
    const impact = await setup();
    if (!impact) return t.skip("Elysium or Montra unreachable");
    // KNTQ's main pool runs a hook of its own: never quoted or routed
    await assert.rejects(impact(KNTQ, "buy", 100), (e) => e instanceof NoPool);
  });
});
