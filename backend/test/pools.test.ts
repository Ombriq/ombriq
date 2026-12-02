/**
 * Pools the desk quotes and ghost-swaps in (pools.ts): pure checks, then the pinned pools read live from Elysium
 * mainnet (reads and eth_calls only; nothing is sent). The live part skips when Elysium can't be reached.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  ContractFunctionRevertedError,
  concat,
  createPublicClient,
  hexToBigInt,
  http,
  keccak256,
  pad,
  parseAbi,
  parseAbiItem,
  parseEther,
  stringToHex,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { MontraLensAbi, MontraRegistryAbi, MontraRouterAbi } from "../src/abi/Montra.ts";
import { MARKETS } from "../src/markets.ts";
import { createPools, decodeSlot0, NoPool, pinnedProblem, poolIdOf, swapFeePips, type PoolKey } from "../src/pools.ts";

const NVDA = MARKETS.find((m) => m.symbol === "wNVDAx")!;
const TSLA = MARKETS.find((m) => m.symbol === "EQTSLA")!;
const LIQUIDV: Address = "0xd12609Ddb1CD18280C7C14fB2CB5091CFEa37f2D";
const KNTQ: Address = "0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0";
const HOOK: Address = "0x6b1216a40b65c83e9c9e18a562c446697b8cf8ec";

/** a Slot0 word: sqrtPriceX96 | tick << 160 | protocolFee << 184 | lpFee << 208 */
const slot0Word = (sqrt: bigint, tick: number, protocolFee: number, lpFee: number): Hex =>
  toHex(sqrt | (BigInt(tick < 0 ? tick + 0x1000000 : tick) << 160n) | (BigInt(protocolFee) << 184n) | (BigInt(lpFee) << 208n), { size: 32 });

describe("pools: pure checks", () => {
  it("computes the PoolManager's pool id", () => {
    // the id DexScreener and the PoolManager's Initialize event give for wNVDAx/HYPE
    assert.equal(poolIdOf(NVDA.pool!), "0x3c916432c8fe3ad1faaee2223e8d1e3fb3a3894ce93218a86e69884efcc229dc");
    assert.equal(poolIdOf(TSLA.pool!), "0x4f7b165032c4fdea9759c96f8f667fed87e8cf0f17d9cf7046ef5918920b18bd");
  });

  it("decodes Slot0, negative ticks included", () => {
    const s = decodeSlot0(slot0Word(51977653889829090744133314455n, -8431, (7 << 12) | 3, 3000));
    assert.deepEqual(s, { sqrtPriceX96: 51977653889829090744133314455n, tick: -8431, protocolFee: (7 << 12) | 3, lpFee: 3000 });
    assert.equal(decodeSlot0(slot0Word(1n, 887271, 0, 500)).tick, 887271);
  });

  it("charges the fee Uniswap v4 charges, per direction", () => {
    assert.equal(swapFeePips({ protocolFee: 0, lpFee: 3000 }, true), 3000);
    // protocol fee 100 pips one way, 200 the other: pf + lp - pf*lp/1e6
    const s = { protocolFee: (200 << 12) | 100, lpFee: 3000 };
    assert.equal(swapFeePips(s, true), 100 + 3000 - 0); // floor(100*3000/1e6) = 0
    assert.equal(swapFeePips(s, false), 200 + 3000 - 0);
    assert.equal(swapFeePips({ protocolFee: 1000, lpFee: 1_000_000 }, true), 1_000_000);
  });

  it("only pins plain HYPE pools with a static fee of at most 1%", () => {
    for (const m of MARKETS) assert.equal(pinnedProblem(m), null, m.symbol);
    const base = { symbol: "X", address: NVDA.address, pool: { ...NVDA.pool! } };
    assert.match(pinnedProblem({ ...base, pool: { ...base.pool, hooks: HOOK } })!, /no hook/);
    assert.match(pinnedProblem({ ...base, pool: { ...base.pool, fee: 0x800000 } })!, /static fee/);
    assert.match(pinnedProblem({ ...base, pool: { ...base.pool, fee: 890_000 } })!, /static fee/);
    assert.match(pinnedProblem({ ...base, pool: { ...base.pool, currency0: KNTQ } })!, /native HYPE/);
    assert.match(pinnedProblem({ ...base, address: TSLA.address })!, /isn't this token's/);
    // the markets with a pinned pool are exactly the ones whose main pool is plain HYPE
    assert.deepEqual(MARKETS.filter((m) => m.pool).map((m) => m.symbol), ["wNVDAx", "EQTSLA"]);
  });

  it("reads a pinned pool's Slot0 from the PoolManager; a launch through the lens; tells a revert from a network error", async () => {
    const PM: Address = "0x00000000000000000000000000000000000000AA";
    const LENS: Address = "0x00000000000000000000000000000000000000BB";
    let lens: "launch" | "revert" | "down" = "launch";
    const reads: { address: string; fn: string; args: unknown[] }[] = [];
    const client = {
      async readContract(r: { address: Address; functionName: string; args: unknown[] }) {
        reads.push({ address: r.address, fn: r.functionName, args: r.args });
        if (r.functionName === "extsload") return slot0Word(79228162514264337593543950336n, 0, 0, 3000); // price 1
        if (lens === "revert") throw new ContractFunctionRevertedError({ abi: MontraLensAbi, functionName: "tokenView", data: "0x" });
        if (lens === "down") throw new Error("fetch failed");
        return {
          key: { currency0: zeroAddress, currency1: LIQUIDV, fee: 0x800000, tickSpacing: 200, hooks: HOOK },
          sqrtPriceX96: 123n,
          buyEffectiveTotalFee: 25_000,
          effectiveTotalFee: 10_000,
        };
      },
    } as unknown as PublicClient;
    const pool = createPools({ client, lens: () => LENS, poolManager: () => PM });

    const p = await pool(NVDA.address);
    assert.equal(p.kind, "v4");
    assert.equal(p.id, poolIdOf(NVDA.pool!));
    assert.equal(p.pair, zeroAddress);
    assert.equal(p.tokenIs0, false);
    assert.equal(p.buyFeePips, 3000);
    assert.equal(p.sellFeePips, 3000);
    // slot0 of the pool: keccak256(poolId . 6)
    assert.deepEqual(reads[0], { address: PM, fn: "extsload", args: [keccak256(concat([p.id, pad(toHex(6), { size: 32 })]))] });

    const l = await pool(LIQUIDV);
    assert.equal(l.kind, "launch");
    assert.equal(l.pair, zeroAddress);
    assert.equal(l.buyFeePips, 25_000);
    assert.equal(l.sellFeePips, 10_000);

    lens = "revert";
    await assert.rejects(pool(KNTQ), (e) => e instanceof NoPool);
    // an RPC outage is an error, never "this token has no pool"
    lens = "down";
    await assert.rejects(pool(KNTQ), (e) => !(e instanceof NoPool) && /fetch failed/.test((e as Error).message));
  });
});

const client = createPublicClient({ transport: http(process.env.ELYSIUM_RPC ?? "https://rpc.elysium.kinetiq.xyz", { timeout: 15_000 }) }) as PublicClient;
const REGISTRY: Address = "0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7";
const initialize = parseAbiItem("event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)");
const EXTSLOAD = parseAbi(["function extsload(bytes32 slot) view returns (bytes32)"]);

async function montra() {
  try {
    const get = (k: string) => client.readContract({ address: REGISTRY, abi: MontraRegistryAbi, functionName: "get", args: [stringToHex(k, { size: 32 })] });
    const [router, lens, poolManager] = (await Promise.all([get("router"), get("lens"), get("poolManager")])) as Address[];
    return { router, lens, poolManager };
  } catch {
    return null;
  }
}

describe("pinned pools (live Elysium)", () => {
  it("each pinned pool is the one the PoolManager initialized, priced, liquid and quotable", async (t) => {
    const m: { router: Address; lens: Address; poolManager: Address } | null = await montra();
    if (!m) return t.skip("Elysium unreachable");
    for (const market of MARKETS.filter((x) => x.pool)) {
      const key = market.pool as PoolKey;
      const id = poolIdOf(key);
      const logs = (await client.getLogs({ address: m.poolManager, event: initialize, args: { id }, fromBlock: 0n })) as unknown as { args: PoolKey }[];
      const log: { args: PoolKey } | undefined = logs[0];
      assert.ok(log, `${market.symbol}: the PoolManager initialized ${id}`);
      assert.deepEqual(
        { currency0: log.args.currency0, currency1: log.args.currency1, fee: log.args.fee, tickSpacing: log.args.tickSpacing, hooks: log.args.hooks },
        key,
        `${market.symbol}: the event's key is the pinned key`,
      );
      const state = hexToBigInt(keccak256(concat([id, pad(toHex(6), { size: 32 })])));
      const s = decodeSlot0(await client.readContract({ address: m.poolManager, abi: EXTSLOAD, functionName: "extsload", args: [toHex(state, { size: 32 })] }));
      assert.ok(s.sqrtPriceX96 > 0n, `${market.symbol}: initialized`);
      assert.equal(s.lpFee, key.fee, `${market.symbol}: the static fee`);
      // (the liquidity active at the current tick can be 0 when the price sits between two positions: a swap then
      // runs into the nearest one. What matters is that an order fills near the pool price, checked next.)
      // a small buy through Montra's router gets about the pool price, less the fee
      const spot = (Number(s.sqrtPriceX96) / 2 ** 96) ** 2 * 10 ** (18 - market.decimals); // tokens per HYPE
      const quoted = await client.simulateContract({ address: m.router, abi: MontraRouterAbi, functionName: "quoteExactIn", args: [key, true, parseEther("0.01")] });
      const got: number = Number(quoted.result as bigint) / 10 ** market.decimals / 0.01;
      // below the pool price (fee and move), and not absurdly so: a thin pool between positions can cost a few percent
      assert.ok(got < spot && got > spot * 0.8, `${market.symbol}: ${got} per HYPE vs pool price ${spot}`);
    }
  });

  it("resolves pinned pools, launches, and nothing else", async (t) => {
    const m = await montra();
    if (!m) return t.skip("Elysium unreachable");
    const pool = createPools({ client, lens: () => m.lens, poolManager: () => m.poolManager });
    const nvda = await pool(NVDA.address);
    assert.equal(nvda.kind, "v4");
    assert.equal(nvda.buyFeePips, 3000);
    const lv = await pool(LIQUIDV);
    assert.equal(lv.kind, "launch");
    assert.equal(lv.token, LIQUIDV);
    // KNTQ's main pool has a hook of its own, and a random address has no pool: neither is used
    await assert.rejects(pool(KNTQ), (e) => e instanceof NoPool);
    await assert.rejects(pool("0x000000000000000000000000000000000000dEaD"), (e) => e instanceof NoPool);
  });
});

describe("GET /token/{address}/pool", () => {
  it("serves the pool a ghost swap trades in, 404 for none, 502 for a failed read", async () => {
    const { createApp } = await import("../src/app.ts");
    const { loadConfig } = await import("../src/config.ts");
    const { openDb } = await import("../src/db.ts");
    let mode: "ok" | "none" | "down" = "ok";
    const app = createApp({
      cfg: loadConfig({ PUBLIC_URL: "https://otc.example" }),
      db: openDb(":memory:"),
      relayer: { info: () => ({ enabled: false, address: null, problem: null, minFee: { hype: "0", kntq: "0" }, sendMode: "direct" as const }), relayDeposit: async () => { throw new Error("unused"); } },
      readPrice: async () => { throw new Error("unused"); },
      pool: async (token) => {
        if (mode === "none") throw new NoPool("not a Montra launch or a listed market with a HYPE pool");
        if (mode === "down") throw new Error("fetch failed\nmore detail");
        return { kind: "v4", id: poolIdOf(NVDA.pool!), key: NVDA.pool!, token, pair: zeroAddress, tokenIs0: false, sqrtPriceX96: 2n ** 96n, buyFeePips: 3000, sellFeePips: 3000 };
      },
    });
    const res = await app.request(`/token/${NVDA.address}/pool`);
    assert.equal(res.status, 200);
    const j = (await res.json()) as any;
    assert.equal(j.kind, "v4");
    assert.equal(j.poolId, poolIdOf(NVDA.pool!));
    assert.deepEqual(j.key, NVDA.pool);
    assert.deepEqual(j.zeroForOne, { buy: true, sell: false });
    assert.deepEqual(j.feePct, { buy: 0.3, sell: 0.3 });
    assert.equal(j.sqrtPriceX96, (2n ** 96n).toString());
    assert.equal((await app.request("/token/0x123/pool")).status, 400);
    mode = "none";
    assert.equal((await app.request(`/token/${KNTQ}/pool`)).status, 404);
    mode = "down";
    const down = await app.request(`/token/${KNTQ}/pool`);
    assert.equal(down.status, 502);
    assert.equal(((await down.json()) as any).error, "fetch failed");
  });
});
