/**
 * Withdrawal claims, read live from Elysium and HyperEVM mainnet (reads and simulations only; nothing is sent).
 * The fixture is a real withdrawal of 0.0001 HYPE made on 2026-11-26. Skips when either chain can't be reached.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createPublicClient, http, parseAbi, type PublicClient } from "viem";
import { createWithdrawals } from "../src/withdrawals.ts";

const l2 = createPublicClient({ transport: http("https://rpc.elysium.kinetiq.xyz", { timeout: 15_000 }) }) as PublicClient;
const l1 = createPublicClient({ transport: http("https://rpc.hyperliquid.xyz/evm", { timeout: 15_000 }) }) as PublicClient;
const INBOX = "0xce59f8B65ad41C9DAE4c07A0571a39824bD92cff";
const TX = "0x45f6d4a467cc966fba4d226b7641457c4a44178e884094f4816e1af0f0ac3c2c";
const OUTBOX = parseAbi(["function calculateItemHash(address,address,uint256,uint256,uint256,uint256,bytes) pure returns (bytes32)", "function calculateMerkleRoot(bytes32[],uint256,bytes32) pure returns (bytes32)", "function roots(bytes32) view returns (bytes32)"]);

describe("withdrawals to HyperEVM (live)", () => {
  it("finds a confirmed withdrawal and builds a claim the outbox accepts", async (t) => {
    const w = createWithdrawals({ l2, l1, inbox: INBOX });
    let state;
    try {
      state = await w.confirmedState();
    } catch {
      return t.skip("Elysium or HyperEVM unreachable");
    }
    assert.ok(state.sendCount > 7350n, "the confirmed state covers the fixture");
    const [x] = await w.forTx(TX);
    assert.equal(x.position, "7350");
    assert.equal(x.value, "100000000000000");
    assert.ok(x.status === "claimable" || x.status === "claimed");
    if (x.status === "claimable") {
      const [proof, index, sender, to, l2Block, l1Block, ts, value, data] = x.claim!.args;
      const item = await l1.readContract({ address: x.claim!.outbox, abi: OUTBOX, functionName: "calculateItemHash", args: [sender, to, BigInt(l2Block), BigInt(l1Block), BigInt(ts), BigInt(value), data] });
      const root = await l1.readContract({ address: x.claim!.outbox, abi: OUTBOX, functionName: "calculateMerkleRoot", args: [proof, BigInt(index), item] });
      assert.notEqual(await l1.readContract({ address: x.claim!.outbox, abi: OUTBOX, functionName: "roots", args: [root] }), `0x${"0".repeat(64)}`, "the outbox knows the proof's root");
    }
    assert.deepEqual(await w.forTx("0x494fac4a564e54f7d676352a310c32bae4704d5e4fa2c71994e7a1cae374a573").catch(() => "not found"), "not found");
  });
});

describe("withdrawal claims through the API and the SDK (live)", () => {
  it("serves the status and a claim transaction HyperEVM would accept", async (t) => {
    const { serve } = await import("@hono/node-server");
    const { createApp } = await import("../src/app.ts");
    const { loadConfig } = await import("../src/config.ts");
    const { openDb } = await import("../src/db.ts");
    const { OtcAgent } = await import("../src/sdk/client.ts");
    const w = createWithdrawals({ l2, l1, inbox: INBOX });
    try {
      await w.confirmedState();
    } catch {
      return t.skip("Elysium or HyperEVM unreachable");
    }
    const app = createApp({
      cfg: loadConfig({}),
      db: openDb(":memory:"),
      relayer: { info: () => ({ enabled: false, address: null, problem: null, minFee: { hype: "0", kntq: "0" }, sendMode: "inbox" as const }), relayDeposit: async () => Promise.reject(new Error("unused")) },
      readPrice: async () => Promise.reject(new Error("unused")),
      withdrawals: w,
    });
    const server = await new Promise<{ close: () => void; port: number }>((resolve) => {
      const s = serve({ fetch: app.fetch, port: 0 }, (info) => resolve({ close: () => s.close(), port: info.port }));
    });
    try {
      const bad = await fetch(`http://127.0.0.1:${server.port}/bridge/withdrawals/nope`);
      assert.equal(bad.status, 400);
      const agent = new OtcAgent({ apiUrl: `http://127.0.0.1:${server.port}` });
      const r = await agent.withdrawal(TX);
      assert.equal(r.withdrawals.length, 1);
      const x = r.withdrawals[0];
      assert.equal(x.hype, "0.0001");
      if (x.status === "claimable") {
        assert.equal(x.claimTx!.chainId, 999);
        // HyperEVM mainnet would run the claim (simulated from an arbitrary sender; nothing is sent)
        await l1.call({ account: "0x000000000000000000000000000000000000dEaD", to: x.claimTx!.to, data: x.claimTx!.data });
      } else assert.equal(x.status, "claimed");
    } finally {
      server.close();
    }
  });
});
