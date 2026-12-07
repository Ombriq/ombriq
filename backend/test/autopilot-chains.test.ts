import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { zeroAddress, type Address } from "viem";
import { Autopilot, validateConfig, type AutopilotConfig, type AutopilotDeps } from "../src/sdk/autopilot.ts";
import type { OtcAgent } from "../src/sdk/client.ts";

// A HyperEVM rule answers only HyperEVM postings, prices USDC at a dollar and checks funds on HyperEVM.
const STOCK = "0xa8ddb5Cd96b5222AFe198316E9A57CAA642850D5" as Address;
const USDC = "0xb88339CB7199b77E23DB6E890353E22632Ba630f" as Address;
const HE_KNTQ = "0x000000000000780555bD0BCA3791f89f9542c2d6" as Address;
const L2_KNTQ = "0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0" as Address;
const ME = "0x00000000000000000000000000000000000000aa" as Address;
const NOW = 1_000_000;

const posting = (id: string, chainId: number, payToken: Address, sizeUsd: number) => ({
  id,
  chainId,
  side: "buy" as const,
  token: STOCK,
  payToken,
  amount: null,
  sizeUsd,
  status: "open",
  expiresAt: NOW + 3600,
});

function pilot(
  cfg: AutopilotConfig,
  balances: Record<string, bigint>,
  hyperEvm: AutopilotDeps["hyperEvm"] = { chainId: 999, usdc: USDC, kntq: HE_KNTQ },
  log?: (line: string) => void,
) {
  const seen: { balance: string[]; quote: (number | undefined)[] } = { balance: [], quote: [] };
  const agent = { address: ME } as unknown as OtcAgent;
  const p = new Autopilot(agent, cfg, {
    api: async <T,>() =>
      [
        posting("he-usdc", 999, USDC, 1500),
        posting("he-kntq", 999, HE_KNTQ, 1500),
        posting("l2", 99901, zeroAddress, 1500), // same address on Elysium: not this rule's chain
        // a sell listing of 5 whole tokens, paid in USDC
        { ...posting("he-sell", 999, USDC, 0), side: "sell" as const, amount: (5n * 10n ** 18n).toString(), sizeUsd: null },
      ] as T,
    quote: async (_t, chainId) => {
      seen.quote.push(chainId);
      return { usd: 150, hypeUsd: 30, kntqUsd: 0.5 };
    },
    balanceOf: async (asset, _who, chainId) => {
      seen.balance.push(`${chainId}:${asset}`);
      return balances[asset] ?? 0n;
    },
    decimals: async () => 18,
    kntq: L2_KNTQ,
    hyperEvm,
    now: () => NOW,
    log,
  });
  return { p, seen };
}

describe("autopilot on the HyperEVM stocks desk", () => {
  it("answers HyperEVM postings only, in USDC at a dollar, with funds checked on HyperEVM", async () => {
    const { p, seen } = pilot(
      { rules: [{ side: "sell", chain: "hyperevm", token: STOCK, payWith: "USDC", maxTotal: "100", maxPerDeal: "50", priceVsMarketPct: 1.5 }] },
      { [STOCK]: 10n ** 21n },
    );
    const r = await p.tick();
    assert.equal(r.actions.length, 1, JSON.stringify(r));
    // $1,500 at 150 × 1.015 = 9.852… tokens; paid 1,500 USDC
    assert.match(r.actions[0], /^\[dry run\] would offer 9\.85\d* for 1500\.000000 USDC .* on posting he-usdc \(HyperEVM\)$/);
    assert.deepEqual(seen.quote, [999]);
    assert.deepEqual(seen.balance, [`999:${STOCK}`]);
  });

  it("buys with USDC in its own decimals", async () => {
    const { p } = pilot(
      {
        rules: [{ side: "buy", chain: "hyperevm", token: STOCK, payWith: "USDC", maxTotal: "100", maxPerDeal: "50", priceVsMarketPct: -1.5 }],
      },
      { [USDC]: 2_000_000_000n }, // 2,000 USDC (6 decimals)
    );
    // 5 tokens at 150 × 0.985 = 738.75 USDC, checked against 738.75 × 10^6 base units, not 10^18
    const r = await p.tick();
    assert.deepEqual(r.actions, ["[dry run] would bid 5 for 738.750000 USDC (-1.5% vs market) on posting he-sell (HyperEVM)"]);
  });

  it("skips HyperEVM rules when the desk doesn't run HyperEVM", async () => {
    const { p } = pilot({ rules: [{ side: "sell", chain: "hyperevm", token: STOCK, maxTotal: "1", maxPerDeal: "1", priceVsMarketPct: 1 }] }, {}, null);
    const r = await p.tick();
    assert.equal(r.actions.length, 0);
    assert.match(r.skipped.join("\n"), /doesn't run the HyperEVM stocks desk/);
  });

  it("logs a skip when it appears, not again every tick while it stays (the report keeps them all)", async () => {
    const lines: string[] = [];
    const balances: Record<string, bigint> = {};
    const rule = { side: "sell" as const, chain: "hyperevm" as const, token: STOCK, payWith: "USDC" as const, maxTotal: "100", maxPerDeal: "50", priceVsMarketPct: 1.5 };
    const { p } = pilot({ rules: [rule] }, balances, undefined, (l) => lines.push(l));
    // how many times the log said the wallet can't cover posting he-usdc
    const short = () => lines.filter((l) => /he-usdc: wallet doesn't hold enough/.test(l)).length;
    const first = await p.tick();
    const second = await p.tick();
    assert.ok(first.skipped.some((s) => /he-usdc: wallet doesn't hold enough/.test(s)));
    assert.deepEqual(second.skipped, first.skipped);
    assert.equal(short(), 1, lines.join(" | "));
    // funded: it answers (and logs that); empty again: the skip is new again, so it is logged again
    balances[STOCK] = 10n ** 21n;
    const funded = await p.tick();
    assert.equal(funded.actions.length, 1);
    assert.ok(lines.includes(funded.actions[0]));
    delete balances[STOCK];
    await p.tick();
    assert.equal(short(), 2, lines.join(" | "));
  });

  it("keeps Elysium rules off HyperEVM postings", async () => {
    const { p } = pilot({ rules: [{ side: "sell", token: STOCK, payWith: "any", maxTotal: "100", maxPerDeal: "50", priceVsMarketPct: 1 }] }, { [STOCK]: 10n ** 21n });
    const r = await p.tick();
    assert.equal(r.actions.length, 1);
    assert.match(r.actions[0], /HYPE .* on posting l2$/);
  });

  it("checks chain and pay token combinations", () => {
    const base = { side: "sell" as const, token: STOCK, maxTotal: "1", maxPerDeal: "1", priceVsMarketPct: 1 };
    assert.deepEqual(validateConfig({ rules: [{ ...base, chain: "hyperevm", payWith: "USDC" }] }), []);
    assert.match(validateConfig({ rules: [{ ...base, payWith: "USDC" }] }).join(), /HyperEVM desk only/);
    assert.match(validateConfig({ rules: [{ ...base, chain: "hyperevm", payWith: "PLATFORM" }] }).join(), /Elysium only/);
    assert.match(validateConfig({ rules: [{ ...base, chain: "base" }] }).join(), /chain must be/);
  });
});
