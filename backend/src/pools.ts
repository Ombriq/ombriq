/**
 * The pool a token is quoted and swapped in on Elysium. Only two kinds, never a pool found by searching:
 *  - "launch": a Montra launch's own pool, read through Montra's LaunchLens (the lens address comes from Montra's
 *    registry). Its hook is Montra's, and the lens reports the fee each side pays now.
 *  - "v4": a plain Uniswap v4 pool pinned on the market list (markets.ts), for tokens that aren't launches but trade
 *    against native HYPE: no hook, a static fee, checked when this module loads and by a live test.
 * Anyone can create a v4 pool for any token (wNVDAx has well over a hundred, some with fees near 100% or a
 * hook that runs its own code on every swap), so the desk never picks one by liquidity or by searching events.
 */
import {
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  concat,
  encodeAbiParameters,
  getAddress,
  hexToBigInt,
  keccak256,
  pad,
  parseAbi,
  toHex,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { MontraLensAbi } from "./abi/Montra.ts";
import { MARKETS, type Market } from "./markets.ts";

export interface PoolKey {
  currency0: Address;
  currency1: Address;
  fee: number;
  tickSpacing: number;
  hooks: Address;
}

export interface Pool {
  kind: "launch" | "v4";
  /** the PoolManager's id for it: keccak256(abi.encode(key)) */
  id: Hex;
  key: PoolKey;
  token: Address;
  /** the other side (address(0) = native HYPE) */
  pair: Address;
  tokenIs0: boolean;
  sqrtPriceX96: bigint;
  /** total fee now in pips (1,000,000 = 100%): buy = pair -> token, sell = token -> pair */
  buyFeePips: number;
  sellFeePips: number;
}

/** No pool the desk quotes or swaps this token in. */
export class NoPool extends Error {}

const KEY_TUPLE = [
  {
    type: "tuple",
    components: [
      { name: "currency0", type: "address" },
      { name: "currency1", type: "address" },
      { name: "fee", type: "uint24" },
      { name: "tickSpacing", type: "int24" },
      { name: "hooks", type: "address" },
    ],
  },
] as const;

export function poolIdOf(key: PoolKey): Hex {
  return keccak256(encodeAbiParameters(KEY_TUPLE, [key]));
}

/** Uniswap v4's dynamic-fee flag in PoolKey.fee: the hook sets the fee per swap */
const DYNAMIC_FEE = 0x800000;
/** the highest static fee a pinned pool may have: 1% */
const MAX_PINNED_FEE = 10_000;

/** Why a pinned pool is unfit, or null. Pure; checked for every pinned market when this module loads. */
export function pinnedProblem(m: Pick<Market, "symbol" | "address"> & { pool?: PoolKey | null }): string | null {
  const k = m.pool;
  if (!k) return null;
  const token = getAddress(m.address);
  if (getAddress(k.currency0) !== zeroAddress) return `${m.symbol}: a pinned pool must be against native HYPE (currency0 = address(0))`;
  if (getAddress(k.currency1) !== token) return `${m.symbol}: the pinned pool isn't this token's`;
  if (getAddress(k.hooks) !== zeroAddress) return `${m.symbol}: a pinned pool must have no hook`;
  if ((k.fee & DYNAMIC_FEE) !== 0 || k.fee > MAX_PINNED_FEE) return `${m.symbol}: a pinned pool needs a static fee of at most 1%`;
  return null;
}
for (const m of MARKETS) {
  const p = pinnedProblem(m);
  if (p) throw new Error(`markets.ts: ${p}`);
}

// Uniswap v4 PoolManager storage (StateLibrary): pools mapping at slot 6, Pool.State.slot0 first, liquidity 3 slots on
const POOLS_SLOT = pad(toHex(6), { size: 32 });
const EXTSLOAD = parseAbi(["function extsload(bytes32 slot) view returns (bytes32)"]);

export interface Slot0 {
  sqrtPriceX96: bigint;
  tick: number;
  /** two 12-bit fees: bits 0-11 for zeroForOne swaps, 12-23 for oneForZero */
  protocolFee: number;
  lpFee: number;
}

/** Decode a v4 Slot0 word. Pure, for tests. */
export function decodeSlot0(word: Hex): Slot0 {
  const v = hexToBigInt(word);
  let tick = Number((v >> 160n) & 0xffffffn);
  if (tick >= 0x800000) tick -= 0x1000000;
  return { sqrtPriceX96: v & ((1n << 160n) - 1n), tick, protocolFee: Number((v >> 184n) & 0xffffffn), lpFee: Number((v >> 208n) & 0xffffffn) };
}

/** The fee a swap pays in one direction, as Uniswap v4 charges it (ProtocolFeeLibrary.calculateSwapFee). Pure. */
export function swapFeePips(s: Pick<Slot0, "protocolFee" | "lpFee">, zeroForOne: boolean): number {
  const pf = zeroForOne ? s.protocolFee & 0xfff : s.protocolFee >> 12;
  return pf === 0 ? s.lpFee : pf + s.lpFee - Math.floor((pf * s.lpFee) / 1_000_000);
}

const isRevert = (e: unknown) => e instanceof BaseError && !!e.walk((x) => x instanceof ContractFunctionRevertedError || x instanceof ContractFunctionZeroDataError);

export interface PoolDeps {
  client: PublicClient;
  /** Montra's LaunchLens and PoolManager, from its registry; null until known */
  lens: () => Address | null;
  poolManager: () => Address | null;
  markets?: () => (Pick<Market, "symbol" | "address"> & { pool?: PoolKey | null })[];
}

export function createPools(d: PoolDeps) {
  const pinned = () => {
    const out = new Map<string, PoolKey>();
    for (const m of d.markets?.() ?? MARKETS) if (m.pool && !pinnedProblem(m)) out.set(getAddress(m.address).toLowerCase(), m.pool);
    return out;
  };

  async function v4(token: Address, key: PoolKey): Promise<Pool> {
    const pm = d.poolManager();
    if (!pm) throw new Error("Montra's contracts aren't known yet");
    const id = poolIdOf(key);
    const word = await d.client.readContract({ address: pm, abi: EXTSLOAD, functionName: "extsload", args: [keccak256(concat([id, POOLS_SLOT]))] });
    const s = decodeSlot0(word);
    if (s.sqrtPriceX96 === 0n) throw new NoPool("the pinned pool isn't initialized");
    // pinned pools are HYPE (currency0) / token (currency1): a buy is zeroForOne
    return { kind: "v4", id, key, token, pair: zeroAddress, tokenIs0: false, sqrtPriceX96: s.sqrtPriceX96, buyFeePips: swapFeePips(s, true), sellFeePips: swapFeePips(s, false) };
  }

  async function launch(token: Address): Promise<Pool> {
    const lens = d.lens();
    if (!lens) throw new Error("Montra's contracts aren't known yet");
    let view;
    try {
      view = await d.client.readContract({ address: lens, abi: MontraLensAbi, functionName: "tokenView", args: [token] });
    } catch (e) {
      // the lens reverts for anything that isn't a launch; a network error is not an answer
      if (isRevert(e)) throw new NoPool("not a Montra launch or a listed market with a HYPE pool");
      throw e;
    }
    const key: PoolKey = { currency0: getAddress(view.key.currency0), currency1: getAddress(view.key.currency1), fee: view.key.fee, tickSpacing: view.key.tickSpacing, hooks: getAddress(view.key.hooks) };
    const tokenIs0 = key.currency0 === token;
    if (!tokenIs0 && key.currency1 !== token) throw new NoPool("not a Montra launch or a listed market with a HYPE pool");
    return {
      kind: "launch",
      id: poolIdOf(key),
      key,
      token,
      pair: tokenIs0 ? key.currency1 : key.currency0,
      tokenIs0,
      sqrtPriceX96: view.sqrtPriceX96,
      buyFeePips: Number(view.buyEffectiveTotalFee),
      sellFeePips: Number(view.effectiveTotalFee),
    };
  }

  return function pool(token: Address): Promise<Pool> {
    const t = getAddress(token);
    const key = pinned().get(t.toLowerCase());
    return key ? v4(t, key) : launch(t);
  };
}
export type PoolFn = ReturnType<typeof createPools>;
