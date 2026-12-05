/**
 * The stocks desk's fees into the $OMBR buy-and-burn. Its escrow on HyperEVM pays fees to a wallet this server
 * holds (FEE_FORWARDER_KEY), and this loop moves them to the fee vault on Elysium, where auto-burn spends them:
 *
 *   USDC on HyperEVM  -> HyperCore spot (Circle's CoreDepositWallet) -> HYPE on HyperCore's HYPE/USDC book
 *                     -> HYPE back to HyperEVM
 *   HYPE on HyperEVM  -> Elysium (its inbox's depositEth, credited to this same address) -> the fee vault
 *
 * KNTQ paid on that desk never reaches the wallet: it's the escrow's discounted slot, burned at settlement.
 * Each step reads balances and does what is due, so a restart or a failed step picks up where it left off.
 * The wallet keeps a little HYPE on both chains for its own gas.
 */
import { createPublicClient, createWalletClient, encodeFunctionData, erc20Abi, http, parseAbi, type Address, type Hex, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createSender, hyperEvmChain, inboxPoster, INBOX_ABI } from "./chain.ts";
import type { Config } from "./config.ts";
import { HYPEREVM } from "./elysium.ts";
import { HYPE_PAIR, createTrader, unitsToNumber } from "./hypercore/trader.ts";

export interface ForwardPolicy {
  /** USDC on HyperEVM worth moving to HyperCore (6 decimals) */
  minUsdc: bigint;
  /** USDC on HyperCore worth a trade, in dollars (HyperCore's minimum order is $10) */
  minCoreUsd: number;
  /** HYPE on HyperCore worth bringing back (8 decimals) */
  minCoreHype: bigint;
  /** HYPE left on HyperCore when bringing it back, in case the move to HyperEVM is charged there (8 decimals) */
  coreHypeKeep: bigint;
  /** HYPE the wallet keeps on HyperEVM for gas (wei) */
  evmReserve: bigint;
  /** HYPE above the reserve worth bridging to Elysium (wei) */
  minBridge: bigint;
  /** HYPE the wallet keeps on Elysium for gas (wei) */
  elysiumReserve: bigint;
  /** HYPE above the reserve worth sending to the vault (wei) */
  minToVault: bigint;
  /** IOC limit on the HYPE purchase */
  slippageBps: number;
}

export const DEFAULT_FORWARD_POLICY: ForwardPolicy = {
  minUsdc: 20_000_000n, // 20 USDC
  minCoreUsd: 11,
  minCoreHype: 1_000_000n, // 0.01 HYPE
  coreHypeKeep: 100_000n, // 0.001 HYPE
  evmReserve: 20_000_000_000_000_000n, // 0.02 HYPE
  minBridge: 100_000_000_000_000_000n, // 0.1 HYPE
  elysiumReserve: 2_000_000_000_000_000n, // 0.002 HYPE
  minToVault: 50_000_000_000_000_000n, // 0.05 HYPE: auto-burn's own minimum
  slippageBps: 100,
};

/** What the wallet holds, in each place's base units. */
export interface ForwardState {
  evmUsdc: bigint;
  evmHype: bigint;
  /** HyperCore spot, 8 decimals */
  coreUsdc: bigint;
  coreHype: bigint;
  elysiumHype: bigint;
}

export type ForwardStep =
  | { kind: "deposit-usdc"; amount: bigint }
  | { kind: "buy-hype"; usd: number }
  | { kind: "withdraw-hype"; amount: bigint }
  | { kind: "bridge"; value: bigint }
  | { kind: "to-vault"; value: bigint };

/** The next thing to do, furthest along the pipe first (so what's already moving lands before more is sent). Pure. */
export function nextStep(s: ForwardState, p: ForwardPolicy): ForwardStep | null {
  const toVault = s.elysiumHype - p.elysiumReserve;
  if (toVault >= p.minToVault) return { kind: "to-vault", value: toVault };
  const bridge = s.evmHype - p.evmReserve;
  if (bridge >= p.minBridge) return { kind: "bridge", value: bridge };
  const back = s.coreHype - p.coreHypeKeep;
  if (back >= p.minCoreHype) return { kind: "withdraw-hype", amount: back };
  const usd = unitsToNumber(s.coreUsdc, 8);
  // a hair under what's there, so rounding never asks for more
  if (usd >= p.minCoreUsd) return { kind: "buy-hype", usd: Math.floor(usd * 0.999 * 100) / 100 };
  // USDC moves only while the wallet can pay HyperEVM gas
  if (s.evmUsdc >= p.minUsdc && s.evmHype > 0n) return { kind: "deposit-usdc", amount: s.evmUsdc };
  return null;
}

export interface ForwardDeps {
  read(): Promise<ForwardState>;
  depositUsdc(amount: bigint): Promise<string>;
  buyHype(usd: number, slippageBps: number): Promise<string>;
  /** `amount` in HyperCore units (8 decimals) */
  withdrawHype(amount: bigint): Promise<string>;
  bridge(value: bigint): Promise<string>;
  toVault(value: bigint): Promise<string>;
}

/** One pass: do what is due, step after step, until nothing is (at most `maxSteps`). Returns a line per step. */
export function createFeeForward(deps: ForwardDeps, policy: ForwardPolicy = DEFAULT_FORWARD_POLICY, maxSteps = 6) {
  return async function step(): Promise<string[]> {
    const done: string[] = [];
    for (let i = 0; i < maxSteps; i++) {
      const s = await deps.read();
      const next = nextStep(s, policy);
      if (!next) break;
      switch (next.kind) {
        case "to-vault":
          done.push(`to the fee vault ${next.value} wei: ${await deps.toVault(next.value)}`);
          break;
        case "bridge":
          done.push(`bridged ${next.value} wei to Elysium: ${await deps.bridge(next.value)}`);
          break;
        case "withdraw-hype":
          done.push(`HYPE from HyperCore to HyperEVM: ${await deps.withdrawHype(next.amount)}`);
          break;
        case "buy-hype":
          done.push(`bought HYPE with $${next.usd} USDC: ${await deps.buyHype(next.usd, policy.slippageBps)}`);
          break;
        case "deposit-usdc":
          done.push(`USDC ${next.amount} to HyperCore: ${await deps.depositUsdc(next.amount)}`);
          break;
      }
      // a bridge lands on Elysium minutes later: the vault send waits for a later pass
      if (next.kind === "bridge") break;
    }
    return done;
  };
}

const CORE_DEPOSIT_ABI = parseAbi(["function deposit(uint256 amount, uint32 destinationDex)", "function token() view returns (address)"]);
/** CoreDepositWallet's destination for the HyperCore spot balance */
const SPOT_DEX = 4294967295;

/** The real thing: the fee wallet's key, both chains, HyperCore. */
export function feeForwardDeps(cfg: Config, key: Hex, elysium: PublicClient, vault: Address, rpcUrl: string = HYPEREVM.rpcUrl): { address: Address; deps: ForwardDeps } {
  const account = privateKeyToAccount(key);
  const me = account.address;
  const chain = hyperEvmChain(rpcUrl);
  const evm = createPublicClient({ chain, transport: http(rpcUrl, { timeout: 15_000 }) }) as PublicClient;
  const wallet = createWalletClient({ chain, account, transport: http(rpcUrl, { timeout: 15_000 }) });
  const trader = createTrader({ account, evm: { public: evm, wallet } });
  // its own way onto Elysium, through the inbox, paying the post from its HyperEVM HYPE
  const sender = createSender(cfg, elysium, account, inboxPoster(cfg, account, 0));

  const sendEvm = async (to: Address, data: Hex, value = 0n) => {
    const hash = await wallet.sendTransaction({ account, chain, to, data, value });
    const rc = await evm.waitForTransactionReceipt({ hash, timeout: 120_000, pollingInterval: 1_000 });
    if (rc.status !== "success") throw new Error(`HyperEVM transaction ${hash} reverted`);
    return hash;
  };
  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

  return {
    address: me,
    deps: {
      async read() {
        const [evmUsdc, evmHype, coreUsdc, coreHype, elysiumHype] = await Promise.all([
          evm.readContract({ address: HYPEREVM.usdc, abi: erc20Abi, functionName: "balanceOf", args: [me] }),
          evm.getBalance({ address: me }),
          trader.available("USDC"),
          trader.available("HYPE"),
          elysium.getBalance({ address: me }),
        ]);
        return { evmUsdc, evmHype, coreUsdc, coreHype, elysiumHype };
      },

      async depositUsdc(amount) {
        // the deposit contract must be the one for this USDC: anything sent to the wrong place is gone
        const token = await evm.readContract({ address: HYPEREVM.usdcCoreDeposit, abi: CORE_DEPOSIT_ABI, functionName: "token" });
        if (token.toLowerCase() !== HYPEREVM.usdc.toLowerCase()) throw new Error(`CoreDepositWallet's token is ${token}, not USDC; not depositing`);
        const allowance = await evm.readContract({ address: HYPEREVM.usdc, abi: erc20Abi, functionName: "allowance", args: [me, HYPEREVM.usdcCoreDeposit] });
        if (allowance < amount) {
          await sendEvm(HYPEREVM.usdc, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [HYPEREVM.usdcCoreDeposit, amount] }));
        }
        const before = await trader.available("USDC");
        const hash = await sendEvm(HYPEREVM.usdcCoreDeposit, encodeFunctionData({ abi: CORE_DEPOSIT_ABI, functionName: "deposit", args: [amount, SPOT_DEX] }));
        // credited on HyperCore a block or two later
        for (let i = 0; i < 60 && (await trader.available("USDC")) <= before; i++) await sleep(2_000);
        return hash;
      },

      async buyHype(usd, slippageBps) {
        const t = await trader.trade(HYPE_PAIR, "buy", { usd }, slippageBps);
        return `${t.fill.totalSz} HYPE at ${t.fill.avgPx}`;
      },

      async withdrawHype(amount) {
        const r = await trader.withdraw("HYPE", amount);
        return `${r.arrived} wei arrived`;
      },

      async bridge(value) {
        // depositEth credits the sender's own address on Elysium (an EOA, so no aliasing)
        return sendEvm(HYPEREVM.inbox, encodeFunctionData({ abi: INBOX_ABI, functionName: "depositEth" }), value);
      },

      async toVault(value) {
        const hash = await sender.send({ to: vault, data: "0x", value });
        // wait for it, so the next read doesn't see the same HYPE again
        await elysium.waitForTransactionReceipt({ hash, timeout: 180_000, pollingInterval: 2_000 });
        return hash;
      },
    },
  };
}
