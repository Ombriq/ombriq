/**
 * The desk's chains. Each runs the same OtcEscrow code with its own escrow, pay tokens and fee wallet:
 *  - Elysium (99901): crypto and Montra launches. Pay in HYPE or KNTQ (2%), or the platform token (1.5%, its fee
 *    burned). Sends go through Elysium's inbox on HyperEVM.
 *  - HyperEVM (999): tokenized stocks, next to Hyperliquid's order book (HyperCore) where makers can hedge in
 *    seconds. Pay in HYPE or USDC (2%), or KNTQ (1.5%, the escrow's discounted slot). Sends go straight to HyperEVM.
 * A posting records the chain it was made for; its deals, deposits, receipts and relayed deposits all happen there.
 */
import { getAddress, zeroAddress, type Address } from "viem";
import type { Config } from "./config.ts";
import { ELYSIUM, HYPEREVM } from "./elysium.ts";

export interface PayToken {
  symbol: string;
  /** address(0) = native HYPE */
  address: Address;
  decimals: number;
  /** the flat protocol fee, before any holder discount */
  feeBps: number;
  native?: true;
  /** the escrow's discounted slot (its `burnToken`); on Elysium that fee is burned */
  discounted?: true;
  feeBurned?: true;
}

export interface Desk {
  key: "elysium" | "hyperevm";
  chainId: number;
  name: string;
  rpcUrl: string;
  explorerUrl: string;
  escrow: Address | null;
  /** the escrow's ERC-20 pay token at the full fee (its `quoteToken`) */
  quoteToken: Address | null;
  /** the escrow's discounted pay token (its `burnToken`): what it must have been deployed with */
  discountToken: Address | null;
  feeVault: Address | null;
  payTokens: PayToken[];
  /** what the relayer accepts as its fee for a ghost deposit, per pay token (base units) */
  relayerMinFee: Map<string, bigint>;
  send: "inbox" | "direct";
}

export function desksOf(cfg: Config): Desk[] {
  const sym = cfg.platformToken.symbol;
  const pt = cfg.platformToken.address;
  const elysium: Desk = {
    key: "elysium",
    chainId: cfg.chainId,
    name: cfg.chainId === ELYSIUM.chainId ? ELYSIUM.name : `Chain ${cfg.chainId}`,
    rpcUrl: cfg.rpcUrl,
    explorerUrl: cfg.explorerUrl,
    escrow: cfg.escrow,
    quoteToken: cfg.kntq,
    discountToken: pt,
    feeVault: cfg.feeVault,
    payTokens: [
      { symbol: "HYPE", address: zeroAddress, decimals: 18, feeBps: 200, native: true },
      ...(cfg.kntq ? [{ symbol: "KNTQ", address: cfg.kntq, decimals: 18, feeBps: 200 }] : []),
      ...(pt ? [{ symbol: sym, address: pt, decimals: 18, feeBps: 150, discounted: true as const, feeBurned: true as const }] : []),
    ],
    relayerMinFee: new Map<string, bigint>([[zeroAddress, cfg.relayerMinFee.hype], ...(cfg.kntq ? [[cfg.kntq.toLowerCase(), cfg.relayerMinFee.kntq] as [string, bigint]] : [])]),
    send: cfg.send.mode,
  };
  const h = cfg.hyperEvmDesk;
  if (!h) return [elysium];
  const hyperEvm: Desk = {
    key: "hyperevm",
    chainId: h.chainId,
    name: h.chainId === HYPEREVM.chainId ? HYPEREVM.name : `Chain ${h.chainId}`,
    rpcUrl: h.rpcUrl,
    explorerUrl: h.explorerUrl,
    escrow: h.escrow,
    quoteToken: h.usdc,
    discountToken: h.kntq,
    feeVault: h.feeVault,
    payTokens: [
      { symbol: "HYPE", address: zeroAddress, decimals: 18, feeBps: 200, native: true },
      { symbol: "USDC", address: h.usdc, decimals: 6, feeBps: 200 },
      { symbol: "KNTQ", address: h.kntq, decimals: 18, feeBps: 150, discounted: true },
    ],
    relayerMinFee: new Map<string, bigint>([
      [zeroAddress, h.relayerMinFee.hype],
      [h.usdc.toLowerCase(), h.relayerMinFee.usdc],
    ]),
    send: "direct",
  };
  return [elysium, hyperEvm];
}

/** The desk for a chain id, or null. */
export function deskById(desks: Desk[], chainId: number): Desk | null {
  return desks.find((d) => d.chainId === chainId) ?? null;
}

/** The desk whose escrow this is, or null. */
export function deskOfEscrow(desks: Desk[], escrow: string | null | undefined): Desk | null {
  if (!escrow) return null;
  const a = getAddress(escrow);
  return desks.find((d) => d.escrow && getAddress(d.escrow) === a) ?? null;
}

/**
 * A pay token by symbol ("HYPE", "KNTQ", "USDC", the platform symbol, or "PLATFORM" for it) or address, on a desk.
 * Returns its address, or a reason it isn't accepted there.
 */
export function payTokenOn(desk: Desk, v: string): { address: Address } | { problem: string } {
  const u = v.trim().toUpperCase();
  const listed = desk.payTokens.map((t) => t.symbol).join(", ");
  const bySymbol = desk.payTokens.find((t) => t.symbol.toUpperCase() === u || (u === "PLATFORM" && t.feeBurned));
  if (bySymbol) return { address: bySymbol.address };
  if (/^0X[0-9A-F]{40}$/.test(u)) {
    const a = getAddress(v.trim());
    const byAddr = desk.payTokens.find((t) => t.address === a);
    if (byAddr) return { address: a };
  }
  return { problem: `payToken must be one of ${listed} on ${desk.name}` };
}
