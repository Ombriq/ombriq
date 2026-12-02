/**
 * What a market order of a given dollar size really costs in a token's pool on Elysium, from Montra's own quote:
 * LaunchRouter.quoteExactIn runs the swap inside the PoolManager and undoes it, so its answer is exactly what
 * the trade would pay out, after the pool's fee and the price's move. Compared with the pool's price now, that
 * gives the true cost of the size, which the desk shows next to an OTC block (one price, no slippage).
 * The pool is a Montra launch's or a market's pinned HYPE pool (pools.ts); anything else is NoPool.
 */
import { erc20Abi, getAddress, parseUnits, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { MontraRouterAbi } from "./abi/Montra.ts";
import { NoPool, type Pool } from "./pools.ts";

export interface Impact {
  token: Address;
  side: "buy" | "sell";
  sizeUsd: number;
  /** the asset the token is paired with (address(0) = HYPE) */
  pair: Address;
  /** pool price now, in pair units per whole token */
  spot: number;
  /** what the trade pays per whole token, in pair units, after fee and price move */
  effective: number;
  /** total cost against the pool price now, percent (fee included) */
  costPct: number;
  /** the pool's fee on this side now, percent (an anti-snipe window shows here) */
  feePct: number;
  /** the price move alone, percent (cost minus the fee) */
  priceImpactPct: number;
  amountIn: string;
  amountOut: string;
  /** the pool quoted: a Montra launch's, or a market's pinned HYPE pool */
  pool: { kind: Pool["kind"]; id: Hex };
  source: "montra-quote";
}

export { NoPool };

export interface ImpactDeps {
  client: PublicClient;
  /** the token's pool (pools.ts); rejects with NoPool when there is none the desk uses */
  pool: (token: Address) => Promise<Pool>;
  router: () => Address | null;
  /** dollars per whole unit of an asset (address(0) = HYPE), or null */
  usd: (asset: Address) => Promise<number | null>;
}

const r4 = (n: number) => Math.round(n * 10_000) / 10_000;

export function createImpact(d: ImpactDeps, ttlMs = 15_000, nowMs = () => Date.now()) {
  const decimals = new Map<string, Promise<number>>();
  const dec = (a: Address) => {
    if (a === zeroAddress) return Promise.resolve(18);
    let p = decimals.get(a.toLowerCase());
    if (!p) {
      p = d.client.readContract({ address: a, abi: erc20Abi, functionName: "decimals" });
      decimals.set(a.toLowerCase(), p);
      p.catch(() => decimals.delete(a.toLowerCase()));
    }
    return p;
  };
  const cache = new Map<string, { at: number; p: Promise<Impact> }>();

  async function compute(token: Address, side: "buy" | "sell", sizeUsd: number): Promise<Impact> {
    const router = d.router();
    if (!router) throw new Error("Montra's contracts aren't known yet");
    const pool = await d.pool(token);
    const { key, tokenIs0, pair } = pool;
    const [dt, dp, pairUsd] = await Promise.all([dec(token), dec(pair), d.usd(pair)]);
    if (!pairUsd) throw new Error("no dollar price for the pool's pair asset");

    // pool price: currency0 in currency1, from sqrtPriceX96
    const sqrt = Number(pool.sqrtPriceX96) / 2 ** 96;
    const p01 = sqrt * sqrt * 10 ** ((tokenIs0 ? dt : dp) - (tokenIs0 ? dp : dt));
    const spot = tokenIs0 ? p01 : 1 / p01; // pair units per token
    if (!Number.isFinite(spot) || spot <= 0) throw new Error("the pool has no price");

    const buy = side === "buy";
    const inDec = buy ? dp : dt;
    const outDec = buy ? dt : dp;
    const amountInWhole = buy ? sizeUsd / pairUsd : sizeUsd / (spot * pairUsd);
    const amountIn = parseUnits(amountInWhole.toFixed(Math.min(inDec, 12)), inDec);
    if (amountIn <= 0n || amountIn >= 2n ** 128n) throw new Error("size out of range");
    // buying spends the pair: the direction is pair -> token
    const zeroForOne = buy ? !tokenIs0 : tokenIs0;
    const { result } = await d.client.simulateContract({ address: router, abi: MontraRouterAbi, functionName: "quoteExactIn", args: [key, zeroForOne, amountIn] });
    const out = result as bigint;
    if (out <= 0n) throw new Error("the pool can't fill this size");

    const inW = Number(amountIn) / 10 ** inDec;
    const outW = Number(out) / 10 ** outDec;
    const effective = buy ? inW / outW : outW / inW;
    const costPct = buy ? (effective / spot - 1) * 100 : (1 - effective / spot) * 100;
    const feePips = buy ? pool.buyFeePips : pool.sellFeePips;
    const feePct = feePips / 10_000;
    return {
      token,
      side,
      sizeUsd,
      pair,
      spot,
      effective,
      costPct: r4(costPct),
      feePct: r4(feePct),
      priceImpactPct: r4(Math.max(0, costPct - feePct)),
      amountIn: amountIn.toString(),
      amountOut: out.toString(),
      pool: { kind: pool.kind, id: pool.id },
      source: "montra-quote",
    };
  }

  return function impact(token: Address, side: "buy" | "sell", sizeUsd: number): Promise<Impact> {
    const k = `${token.toLowerCase()}:${side}:${Math.round(sizeUsd)}`;
    const hit = cache.get(k);
    if (hit && nowMs() - hit.at < ttlMs) return hit.p;
    if (cache.size > 2000) cache.clear();
    const p = compute(getAddress(token), side, sizeUsd);
    cache.set(k, { at: nowMs(), p });
    p.catch(() => cache.delete(k));
    return p;
  };
}
export type ImpactFn = ReturnType<typeof createImpact>;
