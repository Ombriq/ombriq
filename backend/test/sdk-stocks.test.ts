/**
 * The SDK's stock trades (stockQuote / stockBuy / stockSell / stockWithdraw / stockBalances) through the real API
 * (createApp with a simulated HyperCore) and the simulated HyperEVM: in ghost mode, from the agent's own account,
 * and without a key.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getAddress, parseEther, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { GHOST_EVM_GAS } from "../src/hypercore/trader.ts";
import { MemoryStore, OtcAgent } from "../src/sdk/client.ts";
import { NVDA_EVM, world } from "./helpers/hypercore-world.ts";

function setup(key?: Hex) {
  const w = world();
  const app = createApp({
    cfg: loadConfig({ PUBLIC_URL: "https://otc.example" }),
    db: openDb(":memory:"),
    relayer: { info: () => ({ enabled: false, address: null, problem: null, minFee: { hype: "0", kntq: "0" }, sendMode: "direct" as const }), relayDeposit: async () => { throw new Error("unused"); } },
    readPrice: async () => { throw new Error("unused"); },
    hypercore: w.hc,
  });
  const store = new MemoryStore();
  const agent = new OtcAgent({
    apiUrl: "https://otc.example/api",
    privateKey: key,
    store,
    fetch: (async (u: string, init?: RequestInit) => {
      const url = new URL(u);
      return app.request(url.pathname.replace(/^\/api/, "") + url.search, init);
    }) as typeof fetch,
    hypercore: { hc: w.hc, ex: w.ex, evm: (account) => w.evmFor(account as never), sleep: async () => {}, pollMs: 0, timeoutMs: 5000 },
  });
  return { w, agent, store };
}

describe("SDK stock trades on HyperCore", () => {
  it("ghost mode: funds a one-time account (key saved first), buys, sells to the agent, moves the dust out", async () => {
    const key = generatePrivateKey();
    const main = privateKeyToAccount(key).address;
    const { w, agent, store } = setup(key);
    w.native.set(w.k(main), parseEther("1"));

    const buy = await agent.stockBuy({ symbol: "wnvdax", hype: "0.25", ghost: true });
    const ghostKey = store.load().hypercoreGhost!;
    assert.ok(ghostKey, "the ghost's key is in the agent's state");
    const ghost = privateKeyToAccount(ghostKey).address;
    assert.equal(buy.account, ghost);
    assert.notEqual(buy.account, main);
    assert.deepEqual(buy.trades.map((t) => `${t.pair} ${t.side}`), ["@107 sell", "@702 buy"]);
    // the agent funded the ghost once: 0.25 HYPE plus its HyperEVM gas, and paid its own gas for that
    assert.equal(w.native.get(w.k(main)), parseEther("1") - parseEther("0.25") - GHOST_EVM_GAS - 21_000n * 1_000_000_000n);
    // the trades are the ghost's, signed by the ghost: the agent's address never trades on HyperCore
    assert.ok(w.signers.every((s) => getAddress(s.signer) === ghost));
    const bal = await agent.stockBalances({ ghost: true });
    assert.equal(bal.address, ghost);
    assert.equal(bal.hyperCore.activated, true);
    assert.ok(bal.hyperCore.balances.some((b) => b.coin === "NVDAX" && Number(b.total) > 0));

    // a second buy reuses the same ghost (no second activation fee)
    w.native.set(w.k(main), (w.native.get(w.k(main)) ?? 0n) + parseEther("0.2"));
    await agent.stockBuy({ symbol: "wNVDAx", hype: "0.2", ghost: true });
    assert.equal(store.load().hypercoreGhost, ghostKey);

    const before = w.native.get(w.k(main))!;
    const sell = await agent.stockSell({ symbol: "wNVDAx", size: "all", ghost: true, to: main });
    assert.deepEqual(sell.trades.map((t) => `${t.pair} ${t.side}`), ["@702 sell", "@107 buy"]);
    assert.equal(sell.sentTo, main);
    assert.ok(w.native.get(w.k(main))! > before, "the HYPE came back to the agent");

    const dest = privateKeyToAccount(generatePrivateKey()).address;
    const out = await agent.stockWithdraw({ coin: "wNVDAx", amount: "all", ghost: true, to: dest });
    assert.equal(out.coin, "NVDAX");
    assert.ok(BigInt(w.erc20.get(`${w.k(NVDA_EVM)}:${w.k(dest)}`) ?? 0n) > 0n, "the dust is at the destination as the ERC-20");
  });

  it("without ghost the agent trades from its own account, bringing in only the HYPE it lacks", async () => {
    const key = generatePrivateKey();
    const me = privateKeyToAccount(key).address;
    const { w, agent, store } = setup(key);
    w.native.set(w.k(me), parseEther("1"));
    const r = await agent.stockBuy({ symbol: "wNVDAx", hype: "0.3" });
    assert.equal(r.account, me);
    assert.equal(store.load().hypercoreGhost, undefined, "no ghost made");
    assert.ok(w.signers.every((s) => getAddress(s.signer) === me));
  });

  it("quotes without a key; refuses trades without one, and unknown symbols", async () => {
    const { agent } = setup();
    const q = (await agent.stockQuote({ symbol: "wNVDAx", side: "buy", usd: 1000 })) as { pair: string; order: unknown };
    assert.equal(q.pair, "@702");
    assert.ok(q.order);
    await assert.rejects(agent.stockBuy({ symbol: "wNVDAx", hype: "1" }), /need OMBRIQ_PRIVATE_KEY/);
    const { agent: keyed } = setup(generatePrivateKey());
    await assert.rejects(keyed.stockBuy({ symbol: "TSLA", hype: "1" }), /isn't listed on HyperCore here/);
    await assert.rejects(keyed.stockSell({ symbol: "wNVDAx", size: "all" }), /no NVDAX to sell/);
  });
});
