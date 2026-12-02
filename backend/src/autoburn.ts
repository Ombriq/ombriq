/**
 * Automatic buy-and-burn on Elysium. When the relayer key is the fee vault's keeper, this loop spends what the
 * vault holds (HYPE, then KNTQ) on the platform token through the vault's swap adapter (Montra's LaunchRouter,
 * the token's own pool) and sends it to the burn address.
 *
 * Every burn is priced first: the adapter's fixed route is quoted hop by hop with LaunchRouter.quoteExactIn
 * (exactly what the trade pays out, after every fee), and the burn is sent with that quote less `slippageBps`
 * as its minimum. Elysium's inbox makes a transaction public for a few seconds before it runs, so the minimum
 * is what protects the vault: a sandwich can only make the burn revert, and the vault checks the burn address
 * received it. Burns are capped in size and spaced out.
 */
import { encodeFunctionData, erc20Abi, parseAbi, zeroAddress, type Address, type PublicClient } from "viem";
import { MontraRouterAbi } from "./abi/Montra.ts";
import type { Sender } from "./chain.ts";

export const VAULT_ABI = parseAbi([
  "function keeper() view returns (address)",
  "function owner() view returns (address)",
  "function token() view returns (address)",
  "function quoteToken() view returns (address)",
  "function adapter() view returns (address)",
  "function balances() view returns (uint256 hype, uint256 quote)",
  "function burnViaAdapter(address asset, uint256 amountIn, uint256 minOut)",
]);

const ADAPTER_ABI = [
  { type: "function", name: "router", stateMutability: "view", inputs: [], outputs: [{ type: "address" }] },
  ...(["hypeRoute", "quoteRoute"] as const).map((name) => ({
    type: "function" as const,
    name,
    stateMutability: "view" as const,
    inputs: [],
    outputs: [
      {
        type: "tuple[]",
        components: [
          {
            name: "key",
            type: "tuple",
            components: [
              { name: "currency0", type: "address" },
              { name: "currency1", type: "address" },
              { name: "fee", type: "uint24" },
              { name: "tickSpacing", type: "int24" },
              { name: "hooks", type: "address" },
            ],
          },
          { name: "zeroForOne", type: "bool" },
        ],
      },
    ],
  })),
] as const;

export interface BurnPolicy {
  /** smallest amount worth a burn, per asset (wei) */
  minHype: bigint;
  minKntq: bigint;
  /** largest single burn, per asset (wei) */
  maxHype: bigint;
  maxKntq: bigint;
  /** minimum accepted = quote x (1 - slippageBps / 10,000) */
  slippageBps: bigint;
  /** least time between two burns (seconds) */
  cooldown: number;
}

export const DEFAULT_POLICY: BurnPolicy = {
  minHype: 50_000_000_000_000_000n, // 0.05 HYPE
  minKntq: 50_000_000_000_000_000_000n, // 50 KNTQ
  maxHype: 5_000_000_000_000_000_000n, // 5 HYPE
  maxKntq: 10_000_000_000_000_000_000_000n, // 10,000 KNTQ
  slippageBps: 200n,
  cooldown: 30 * 60,
};

export type BurnPlan = { kind: "wait"; why: string } | { kind: "burn"; asset: Address; amountIn: bigint };

/** What to burn now, if anything. Pure, so it can be tested without a chain. */
export function plan(
  s: { isKeeper: boolean; tokenSet: boolean; hasAdapter: boolean; hype: bigint; kntq: bigint; kntqAddress: Address; lastBurnAt: number; hypeRoute: boolean; kntqRoute: boolean },
  p: BurnPolicy,
  now: number,
): BurnPlan {
  if (!s.isKeeper) return { kind: "wait", why: "the relayer key is not the vault's keeper" };
  if (!s.tokenSet) return { kind: "wait", why: "platform token not set on the vault" };
  if (!s.hasAdapter) return { kind: "wait", why: "no burn route yet" };
  if (s.lastBurnAt && now < s.lastBurnAt + p.cooldown) return { kind: "wait", why: "cooldown" };
  if (s.hypeRoute && s.hype >= p.minHype) return { kind: "burn", asset: zeroAddress, amountIn: s.hype < p.maxHype ? s.hype : p.maxHype };
  if (s.kntqRoute && s.kntq >= p.minKntq) return { kind: "burn", asset: s.kntqAddress, amountIn: s.kntq < p.maxKntq ? s.kntq : p.maxKntq };
  return { kind: "wait", why: "nothing to burn" };
}

/** Quote a route hop by hop through Montra's LaunchRouter (an eth_call; the router undoes the swap). */
export async function quoteRoute(c: PublicClient, router: Address, hops: readonly { key: { currency0: Address; currency1: Address; fee: number; tickSpacing: number; hooks: Address }; zeroForOne: boolean }[], amountIn: bigint): Promise<bigint> {
  let amount = amountIn;
  for (const h of hops) {
    const { result } = await c.simulateContract({ address: router, abi: MontraRouterAbi, functionName: "quoteExactIn", args: [h.key, h.zeroForOne, amount] });
    amount = result as bigint;
  }
  return amount;
}

export function createAutoBurn(c: PublicClient, sender: Sender, vault: Address, policy: BurnPolicy = DEFAULT_POLICY) {
  let lastBurnAt = 0;
  return async function step(now = Math.floor(Date.now() / 1000)): Promise<string> {
    const read = <T>(functionName: "keeper" | "token" | "quoteToken" | "adapter" | "balances") => c.readContract({ address: vault, abi: VAULT_ABI, functionName }) as Promise<T>;
    const [keeper, token, kntq, adapter, [hype, kntqBal]] = await Promise.all([
      read<Address>("keeper"),
      read<Address>("token"),
      read<Address>("quoteToken"),
      read<Address>("adapter"),
      read<readonly [bigint, bigint]>("balances"),
    ]);
    const hasAdapter = adapter !== zeroAddress;
    const [router, hypeRoute, kntqRoute] = hasAdapter
      ? await Promise.all([
          c.readContract({ address: adapter, abi: ADAPTER_ABI, functionName: "router" }) as Promise<Address>,
          c.readContract({ address: adapter, abi: ADAPTER_ABI, functionName: "hypeRoute" }),
          c.readContract({ address: adapter, abi: ADAPTER_ABI, functionName: "quoteRoute" }),
        ])
      : [zeroAddress, [], []];
    const p = plan(
      {
        isKeeper: keeper.toLowerCase() === sender.address.toLowerCase(),
        tokenSet: token !== zeroAddress,
        hasAdapter,
        hype,
        kntq: kntqBal,
        kntqAddress: kntq,
        lastBurnAt,
        hypeRoute: hypeRoute.length > 0,
        kntqRoute: kntqRoute.length > 0,
      },
      policy,
      now,
    );
    if (p.kind === "wait") return `wait: ${p.why}`;
    const hops = p.asset === zeroAddress ? hypeRoute : kntqRoute;
    const quoted = await quoteRoute(c, router as Address, hops, p.amountIn);
    const minOut = (quoted * (10_000n - policy.slippageBps)) / 10_000n;
    if (minOut === 0n) return "wait: quote is zero";
    // simulate from the keeper: if anything moved since the quote, nothing is sent and no gas is spent
    await c.simulateContract({ account: sender.address, address: vault, abi: VAULT_ABI, functionName: "burnViaAdapter", args: [p.asset, p.amountIn, minOut] });
    const before = await c.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: ["0x000000000000000000000000000000000000dEaD"] });
    const hash = await sender.send({ to: vault, data: encodeFunctionData({ abi: VAULT_ABI, functionName: "burnViaAdapter", args: [p.asset, p.amountIn, minOut] }) });
    lastBurnAt = now;
    return `burn ${p.asset === zeroAddress ? "HYPE" : "KNTQ"} ${p.amountIn} (min ${minOut} tokens, dead held ${before}): ${hash}`;
  };
}
