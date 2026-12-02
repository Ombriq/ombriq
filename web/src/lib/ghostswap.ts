/**
 * Ghost swap: buy or sell a Montra launch from a one-time wallet, so the trade and the tokens it buys never sit
 * on your main wallet.
 *
 *   1. a one-time ("ghost") wallet is made in this browser; its key never leaves it unless you export it;
 *   2. your main wallet sends it what it will spend, plus a little HYPE for its gas;
 *   3. the ghost wallet trades on the token's own Montra pool (Uniswap v4, through Montra's LaunchRouter),
 *      quoted first and sent with a minimum, through the desk's RPC (Elysium's inbox);
 *   4. what it bought stays on the ghost wallet, to swap again, send anywhere, or import into a wallet app.
 *
 * What it hides: your main wallet never touches the pool, and the tokens never appear in its history or
 * holdings. What it does not hide: the funding transfer from your main wallet to the ghost wallet is public.
 *
 * Pure viem with injected clients, so it runs the same in the browser and in tests.
 */
import { erc20Abi, maxUint256, zeroAddress, type Account, type Address, type Chain, type Hex, type PublicClient, type Transport, type WalletClient } from "viem";
import { MontraLensAbi, MontraRouterAbi } from "../abi/Montra.ts";

export type PoolKey = { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address };

/** A Montra launch's own pool: the token and the asset it is paired with (address(0) = HYPE). */
export interface LaunchPool {
  token: Address;
  pair: Address;
  key: PoolKey;
  /** the swap direction that buys the token (pair in, token out) */
  buyZeroForOne: boolean;
}

export type Side = "buy" | "sell";

/** HYPE left on a ghost wallet for its own gas: an approval, a swap, and a transfer out later. */
export const GHOST_GAS = 5_000_000_000_000_000n; // 0.005 HYPE

/** Read a launch's pool from Montra's LaunchLens. Throws for a token that isn't a Montra launch. */
export async function launchPool(client: PublicClient, lens: Address, token: Address): Promise<LaunchPool> {
  let view;
  try {
    view = await client.readContract({ address: lens, abi: MontraLensAbi, functionName: "tokenView", args: [token] });
  } catch {
    throw new Error("Not a Montra launch: ghost swaps trade a token on its own Montra pool.");
  }
  const key = view.key as PoolKey;
  const t = token.toLowerCase();
  if (key.currency0.toLowerCase() !== t && key.currency1.toLowerCase() !== t) throw new Error("Montra returned a pool without this token.");
  const pair = key.currency0.toLowerCase() === t ? key.currency1 : key.currency0;
  return { token, pair, key, buyZeroForOne: key.currency0.toLowerCase() === pair.toLowerCase() };
}

/** What goes in and what comes out for a side. */
export const legs = (p: LaunchPool, side: Side) => (side === "buy" ? { tokenIn: p.pair, tokenOut: p.token, zeroForOne: p.buyZeroForOne } : { tokenIn: p.token, tokenOut: p.pair, zeroForOne: !p.buyZeroForOne });

/** Exactly what the trade pays out after every fee (LaunchRouter.quoteExactIn runs the swap and undoes it). */
export async function quote(client: PublicClient, router: Address, p: LaunchPool, side: Side, amountIn: bigint): Promise<bigint> {
  if (amountIn <= 0n) return 0n;
  const { result } = await client.simulateContract({ address: router, abi: MontraRouterAbi, functionName: "quoteExactIn", args: [p.key, legs(p, side).zeroForOne, amountIn] });
  return result as bigint;
}

export const minOutOf = (quoted: bigint, slippageBps: number) => (quoted * BigInt(10_000 - Math.round(slippageBps))) / 10_000n;

type Ghost = WalletClient<Transport, Chain, Account>;
type Wait = (hash: Hex) => Promise<{ status: "success" | "reverted" }>;

/**
 * The swap, signed by the ghost wallet: an approval for the router when it spends an ERC-20 (once), then
 * swapExactIn with the minimum. Each transaction is waited for before the next (Elysium's inbox takes one
 * at a time per sender). Returns the swap's transaction hash.
 */
export async function ghostSwap(o: {
  client: PublicClient;
  ghost: Ghost;
  router: Address;
  pool: LaunchPool;
  side: Side;
  amountIn: bigint;
  minOut: bigint;
  recipient?: Address;
  wait: Wait;
  onStep?: (s: string) => void;
}): Promise<Hex> {
  const { client, ghost, router, pool, side, amountIn, minOut, wait } = o;
  const me = ghost.account.address;
  const { tokenIn, zeroForOne } = legs(pool, side);
  if (amountIn <= 0n || amountIn >= 2n ** 128n) throw new Error("Enter an amount to swap.");
  if (tokenIn !== zeroAddress) {
    const allowance = await client.readContract({ address: tokenIn, abi: erc20Abi, functionName: "allowance", args: [me, router] });
    if (allowance < amountIn) {
      o.onStep?.("approving the router");
      const h = await ghost.writeContract({ address: tokenIn, abi: erc20Abi, functionName: "approve", args: [router, maxUint256] });
      if ((await wait(h)).status !== "success") throw new Error("The approval failed.");
    }
  }
  o.onStep?.("swapping on Montra");
  const block = await client.getBlock({ blockTag: "latest" });
  const hash = await ghost.writeContract({
    address: router,
    abi: MontraRouterAbi,
    functionName: "swapExactIn",
    // the deadline leaves room for the seconds (sometimes minutes) a transaction waits in Elysium's inbox
    args: [{ key: pool.key, zeroForOne, amountIn, minAmountOut: minOut, recipient: o.recipient ?? me, deadline: block.timestamp + 900n }],
    value: tokenIn === zeroAddress ? amountIn : 0n,
  });
  if ((await wait(hash)).status !== "success") throw new Error("The swap failed (the price may have moved past your minimum).");
  return hash;
}

/** Balance of HYPE (address(0)) or an ERC-20. */
export function balanceOf(client: PublicClient, asset: Address, who: Address): Promise<bigint> {
  return asset === zeroAddress ? client.getBalance({ address: who }) : client.readContract({ address: asset, abi: erc20Abi, functionName: "balanceOf", args: [who] });
}

/** Move HYPE or a token out of the ghost wallet. For HYPE, the gas is kept back unless `all` is false. */
export async function ghostSend(o: { client: PublicClient; ghost: Ghost; asset: Address; to: Address; amount: bigint; wait: Wait }): Promise<Hex> {
  const { ghost, asset, to, amount, wait } = o;
  const hash =
    asset === zeroAddress
      ? await ghost.sendTransaction({ to, value: amount })
      : await ghost.writeContract({ address: asset, abi: erc20Abi, functionName: "transfer", args: [to, amount] });
  if ((await wait(hash)).status !== "success") throw new Error("The transfer failed.");
  return hash;
}
