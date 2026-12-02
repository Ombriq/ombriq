/**
 * Trading stocks on HyperCore from one account's own key: an agent's wallet, or a one-time "ghost" account made on
 * the user's side so the trade never sits on their main address (HyperCore is a public ledger: every order, fill
 * and balance of an address can be read by anyone). The account signs its orders itself, so no agent approval is
 * needed. Money comes in from HyperEVM (HYPE to 0x2222..., a stock's ERC-20 to its system address) and goes back
 * the same way; stocks trade against USDC, so buying with HYPE is two IOC orders (HYPE -> USDC -> stock).
 *
 * Amounts are kept in each token's base units (bigint) while counting; only the order book walk uses floats, and
 * every order is still bounded by its IOC limit price. Every wait has a deadline.
 */
import { createPublicClient, createWalletClient, encodeFunctionData, erc20Abi, http, type Address, type Hex, type PublicClient, type WalletClient } from "viem";
import type { LocalAccount } from "viem/accounts";
import { hyperEvmChain } from "../chain.ts";
import { createExchange, nextNonce, type Exchange, type Fill } from "./exchange.ts";
import { createHyperCore, iocOrder, sizeString, walk, type HyperCore, type SpotToken } from "./market.ts";
import { coreSendAction, coreToEvmAction, evmToCoreTx, HYPE_SYSTEM_ADDRESS, hypeToCoreTx, NOT_MOVABLE_BETWEEN_EVM_AND_CORE } from "./transfers.ts";

/** HYPE's spot pair against USDC */
export const HYPE_PAIR = "@107";
/** HyperEVM gas a ghost account keeps for its own transactions there (a deposit, a token transfer out) */
export const GHOST_EVM_GAS = 3_000_000_000_000_000n; // 0.003 HYPE

/** A decimal string as base units, cut (never rounded up) to `decimals`. Pure. */
export function toUnits(amount: string, decimals: number): bigint {
  if (!/^\d+(\.\d+)?$/.test(amount)) throw new Error(`not an amount: ${amount}`);
  const [i, f = ""] = amount.split(".");
  return BigInt(i + f.slice(0, decimals).padEnd(decimals, "0"));
}
/** Base units as a number, for the order book walk and display only. */
export const unitsToNumber = (u: bigint, decimals: number) => Number(u) / 10 ** decimals;

export interface TraderOptions {
  /** the HyperCore account: it signs orders (L1 actions) and transfers (user-signed) itself */
  account: LocalAccount;
  hc?: HyperCore;
  ex?: Exchange;
  /** HyperEVM clients for deposits and moving tokens on; default: the public RPC */
  evm?: { public: PublicClient; wallet: WalletClient };
  /** the chain id user-signed actions are signed for; HyperEVM's by default */
  signatureChainId?: Hex;
  pollMs?: number;
  timeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
}

export interface Trade {
  side: "buy" | "sell";
  pair: string;
  fill: Fill;
  limitPx: string;
  expectedAvgPx: number;
}

export function createTrader(o: TraderOptions) {
  const account = o.account;
  const me = account.address;
  const hc = o.hc ?? createHyperCore();
  const ex = o.ex ?? createExchange();
  const sigChain = o.signatureChainId ?? "0x3e7";
  const chain = hyperEvmChain();
  const evmPublic = o.evm?.public ?? (createPublicClient({ chain, transport: http() }) as PublicClient);
  const evmWallet = (o.evm?.wallet ?? createWalletClient({ chain, account, transport: http() })) as WalletClient;
  const sleep = o.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
  const pollMs = o.pollMs ?? 1500;
  const timeoutMs = o.timeoutMs ?? 120_000;

  const token = async (name: string): Promise<SpotToken> => {
    const t = (await hc.spotMeta()).tokens.get(name);
    if (!t) throw new Error(`no HyperCore token ${name}`);
    return t;
  };
  /** what the account can use of a coin on HyperCore (total less what open orders hold), in base units */
  const available = async (name: string): Promise<bigint> => {
    const t = await token(name);
    const b = (await hc.account(me)).balances.find((x) => x.coin === name);
    return b ? toUnits(b.total, t.weiDecimals) - toUnits(b.hold, t.weiDecimals) : 0n;
  };
  const waitFor = async (what: string, f: () => Promise<boolean>) => {
    const end = Date.now() + timeoutMs;
    for (;;) {
      if (await f()) return;
      if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
      await sleep(pollMs);
    }
  };
  const sendEvm = async (tx: { to: Address; data?: Hex; value?: bigint }) => {
    const hash = await evmWallet.sendTransaction({ account, chain, to: tx.to, data: tx.data, value: tx.value ?? 0n } as never);
    const rc = await evmPublic.waitForTransactionReceipt({ hash, timeout: 120_000, pollingInterval: 500 });
    if (rc.status !== "success") throw new Error(`HyperEVM transaction ${hash} reverted`);
    return hash;
  };
  const evmBalanceOf = (t: SpotToken | "HYPE") =>
    t === "HYPE" ? evmPublic.getBalance({ address: me }) : evmPublic.readContract({ address: t.evm!.address, abi: erc20Abi, functionName: "balanceOf", args: [me] });

  async function trade(pair: string, side: "buy" | "sell", want: { usd?: number; size?: number }, slippageBps = 100): Promise<Trade> {
    const p = await hc.pair(pair);
    const w = walk(await hc.book(pair), side, want);
    if (!w.complete) throw new Error(`the ${p.base.name} book is too thin for this size`);
    const order = iocOrder(p, w, slippageBps, side === "buy" ? want.usd : undefined);
    const fill = await ex.ioc(account, order.action);
    return { side, pair, fill, limitPx: order.limitPx, expectedAvgPx: w.avgPx };
  }

  return {
    address: me,
    /** spot balances on HyperCore, and whether the account exists yet (a new one pays about $1 once) */
    account: () => hc.account(me),
    available,
    /** this account's balance on HyperEVM: native HYPE, or a HyperCore token's linked ERC-20, by name */
    evmBalance: async (name: string) => evmBalanceOf(name === "HYPE" ? "HYPE" : await token(name)),

    /** HYPE from this account's HyperEVM balance onto HyperCore; resolves once HyperCore shows it */
    async depositHype(evmWei: bigint) {
      const before = await available("HYPE");
      const tx = hypeToCoreTx(evmWei);
      const hash = await sendEvm(tx);
      await waitFor("the HYPE on HyperCore", async () => (await available("HYPE")) > before);
      return { hash, credited: (await available("HYPE")) - before };
    },

    /** a stock's ERC-20 from this account's HyperEVM balance onto HyperCore */
    async depositToken(name: string, evmAmount: bigint) {
      const t = await token(name);
      const before = await available(name);
      const tx = evmToCoreTx(t, evmAmount);
      const hash = await sendEvm(tx);
      await waitFor(`the ${name} on HyperCore`, async () => (await available(name)) > before);
      return { hash, credited: (await available(name)) - before };
    },

    trade,

    /** spend `hype` (base units, 8 decimals on HyperCore) of this account's HyperCore HYPE on a stock: HYPE -> USDC -> stock */
    async buyWithHype(pair: string, hype: bigint, slippageBps = 100) {
      const hypeTok = await token("HYPE");
      const size = Number(sizeString(unitsToNumber(hype, hypeTok.weiDecimals), hypeTok.szDecimals));
      const usdcBefore = await available("USDC");
      const leg1 = await trade(HYPE_PAIR, "sell", { size }, slippageBps);
      const usdc = (await available("USDC")) - usdcBefore;
      // spend what the first leg brought (a hair under, so rounding never asks for more than there is)
      const leg2 = await trade(pair, "buy", { usd: unitsToNumber(usdc, (await token("USDC")).weiDecimals) * 0.999 }, slippageBps);
      return { legs: [leg1, leg2] };
    },

    /** sell `size` of a stock (or all of it, down to whole lots) and buy HYPE with the USDC: stock -> USDC -> HYPE */
    async sellToHype(pair: string, size: number | "all", slippageBps = 100) {
      const p = await hc.pair(pair);
      const have = unitsToNumber(await available(p.base.name), p.base.weiDecimals);
      const s = Number(sizeString(size === "all" ? have : Math.min(size, have), p.base.szDecimals));
      if (s <= 0) throw new Error(`no ${p.base.name} to sell on HyperCore`);
      const usdcBefore = await available("USDC");
      const leg1 = await trade(pair, "sell", { size: s }, slippageBps);
      const usdc = (await available("USDC")) - usdcBefore;
      const leg2 = await trade(HYPE_PAIR, "buy", { usd: unitsToNumber(usdc, (await token("USDC")).weiDecimals) * 0.999 }, slippageBps);
      return { legs: [leg1, leg2] };
    },

    /**
     * A coin from HyperCore back to HyperEVM (it arrives at this account's own address there), then on to `to` if
     * given. `amount` in HyperCore base units, or "all". Resolves once it has arrived.
     */
    async withdraw(name: string, amount: bigint | "all", to?: Address) {
      if (NOT_MOVABLE_BETWEEN_EVM_AND_CORE.has(name)) throw new Error(`${name} doesn't move to HyperEVM this way; keep it on HyperCore (trade it, or sendOnCore it to another HyperCore account)`);
      const t = await token(name);
      if (name !== "HYPE" && !t.evm) throw new Error(`${name} has no HyperEVM contract`);
      const have = await available(name);
      const wei = amount === "all" ? have : amount;
      if (wei <= 0n || wei > have) throw new Error(`can't move ${wei} of ${name}; ${have} is available`);
      const evmBefore = await evmBalanceOf(name === "HYPE" ? "HYPE" : t);
      const time = nextNonce();
      await ex.user(account, "HyperliquidTransaction:SpotSend", coreToEvmAction(t, wei, time, sigChain), time);
      await waitFor(`the ${name} on HyperEVM`, async () => (await evmBalanceOf(name === "HYPE" ? "HYPE" : t)) > evmBefore);
      const arrived = (await evmBalanceOf(name === "HYPE" ? "HYPE" : t)) - evmBefore;
      let forwardHash: Hex | null = null;
      if (to && to.toLowerCase() !== me.toLowerCase()) {
        if (name === "HYPE") {
          // what arrived goes on, less the gas of the transfer itself
          const gas = 21_000n * (await evmPublic.getGasPrice()) * 2n;
          if (arrived <= gas) throw new Error("too little HYPE arrived to send it on");
          forwardHash = await sendEvm({ to, value: arrived - gas });
        } else {
          forwardHash = await sendEvm({ to: t.evm!.address, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [to, arrived] }) });
        }
      }
      return { arrived, forwardHash, systemAddress: name === "HYPE" ? HYPE_SYSTEM_ADDRESS : null };
    },

    /** Send a coin to another (existing) account on HyperCore; for what can't or needn't go to HyperEVM, like USDC. */
    async sendOnCore(name: string, amount: bigint | "all", to: Address) {
      const t = await token(name);
      const have = await available(name);
      const wei = amount === "all" ? have : amount;
      if (wei <= 0n || wei > have) throw new Error(`can't send ${wei} of ${name}; ${have} is available`);
      const time = nextNonce();
      await ex.user(account, "HyperliquidTransaction:SpotSend", coreSendAction(t, wei, to, time, sigChain), time);
      return { sent: wei };
    },
  };
}
export type Trader = ReturnType<typeof createTrader>;

/** The HyperEVM transaction a main wallet sends to fund a ghost account: what it will trade plus its own gas there. */
export function fundGhostTx(ghost: Address, hypeWei: bigint): { to: Address; value: bigint } {
  if (hypeWei <= 0n) throw new Error("nothing to fund");
  return { to: ghost, value: hypeWei + GHOST_EVM_GAS };
}
