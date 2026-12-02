/**
 * Moving tokens between HyperEVM and HyperCore, and the user-signed actions a wallet signs for HyperCore.
 *  - HyperEVM -> HyperCore: an ERC-20 `transfer` of the linked token to its system address (0x20, zeros, then the
 *    token index big-endian); native HYPE: send it to 0x2222...2222. Credited on HyperCore at the next HyperEVM block.
 *  - HyperCore -> HyperEVM: a spotSend of the token to that same system address; the linked contract then pays the
 *    sender on HyperEVM.
 * The two sides can have different decimals (`evm_extra_wei_decimals`): an amount that isn't a whole number of the
 * smaller unit loses the remainder, so amounts are rounded down to whole units here before anything is sent.
 */
import { encodeFunctionData, erc20Abi, getAddress, type Address, type Hex } from "viem";
import type { SpotToken } from "./market.ts";
import { trimEnd } from "../text.ts";

export const HYPE_SYSTEM_ADDRESS = "0x2222222222222222222222222222222222222222" as Address;

/**
 * Tokens whose HyperEVM link is not a plain ERC-20 moved through a system address. USDC's linked contract on
 * HyperEVM (0x6b9e...0a24) answers neither symbol() nor balanceOf(): USDC crosses through Circle's own contracts,
 * not this path, so it is refused here instead of being sent somewhere it can't come back from (checked on
 * mainnet, 27 Nov 2026). USDC stays on HyperCore: trade it, or send it to another HyperCore account.
 */
export const NOT_MOVABLE_BETWEEN_EVM_AND_CORE = new Set(["USDC"]);
const refuse = (name: string) => {
  if (NOT_MOVABLE_BETWEEN_EVM_AND_CORE.has(name)) throw new Error(`${name} doesn't move between HyperEVM and HyperCore this way; keep it on HyperCore (trade it, or send it to another HyperCore account)`);
};

/** A HyperCore token's system address on HyperEVM. */
export function systemAddress(tokenIndex: number): Address {
  if (!Number.isInteger(tokenIndex) || tokenIndex < 0 || tokenIndex >= 2 ** 64) throw new Error("bad token index");
  return getAddress(`0x20${tokenIndex.toString(16).padStart(38, "0")}`);
}

/** The largest amount <= `evmAmount` that moves to HyperCore with nothing lost (whole HyperCore units). */
export function evmAmountMovable(token: Pick<SpotToken, "evm">, evmAmount: bigint): bigint {
  if (!token.evm) throw new Error("this token has no HyperEVM contract");
  const extra = token.evm.extraWeiDecimals;
  if (extra <= 0) return evmAmount;
  const unit = 10n ** BigInt(extra);
  return (evmAmount / unit) * unit;
}

/** HyperCore base units (weiDecimals) for an amount of the ERC-20 on HyperEVM, and back. */
export function evmToCoreWei(token: Pick<SpotToken, "evm">, evmAmount: bigint): bigint {
  const extra = token.evm!.extraWeiDecimals;
  return extra >= 0 ? evmAmount / 10n ** BigInt(extra) : evmAmount * 10n ** BigInt(-extra);
}
export function coreWeiToEvm(token: Pick<SpotToken, "evm">, coreWei: bigint): bigint {
  const extra = token.evm!.extraWeiDecimals;
  return extra >= 0 ? coreWei * 10n ** BigInt(extra) : coreWei / 10n ** BigInt(-extra);
}

/** The HyperEVM transaction that moves `evmAmount` (rounded down to whole HyperCore units) of a linked token to HyperCore. */
export function evmToCoreTx(token: SpotToken, evmAmount: bigint): { to: Address; data: Hex; value: 0n; amount: bigint } {
  refuse(token.name);
  if (!token.evm) throw new Error(`${token.name} has no HyperEVM contract`);
  const amount = evmAmountMovable(token, evmAmount);
  if (amount <= 0n) throw new Error("amount is below one HyperCore unit");
  return { to: token.evm.address, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [systemAddress(token.index), amount] }), value: 0n, amount };
}

/** HYPE from HyperEVM to HyperCore: plain value to the HYPE system address (HyperCore keeps 8 decimals of it). */
export function hypeToCoreTx(evmWei: bigint): { to: Address; value: bigint; data: "0x" } {
  const unit = 10n ** 10n; // 18 decimals on HyperEVM, 8 on HyperCore
  const value = (evmWei / unit) * unit;
  if (value <= 0n) throw new Error("amount is below one HyperCore unit");
  return { to: HYPE_SYSTEM_ADDRESS, value, data: "0x" };
}

/** A HyperCore amount as the decimal string spotSend takes, rounded down to the token's weiDecimals. */
export function coreAmountString(token: Pick<SpotToken, "weiDecimals">, wei: bigint): string {
  const d = token.weiDecimals;
  const s = wei.toString().padStart(d + 1, "0");
  const frac = trimEnd(s.slice(s.length - d), "0");
  return `${s.slice(0, s.length - d)}${frac ? `.${frac}` : ""}`;
}

/** The spotSend that moves a token from HyperCore back to HyperEVM (to the sender's own address there). */
export function coreToEvmAction(token: SpotToken, wei: bigint, time: number, signatureChainId: Hex) {
  refuse(token.name);
  if (token.name !== "HYPE" && !token.evm) throw new Error(`${token.name} has no HyperEVM contract`);
  return {
    type: "spotSend",
    signatureChainId,
    hyperliquidChain: "Mainnet",
    destination: (token.name === "HYPE" ? HYPE_SYSTEM_ADDRESS : systemAddress(token.index)).toLowerCase(),
    token: `${token.name}:${token.tokenId}`,
    amount: coreAmountString(token, wei),
    time,
  };
}

/** A spotSend of a coin to another account on HyperCore itself (not a system address). Sending to an account that
 * doesn't exist yet makes the sender pay its activation, so this is meant for accounts that already exist. */
export function coreSendAction(token: SpotToken, wei: bigint, to: Address, time: number, signatureChainId: Hex) {
  const dest = to.toLowerCase();
  if (dest === HYPE_SYSTEM_ADDRESS.toLowerCase() || dest.startsWith("0x20000000000000000000000000000000")) throw new Error("that's a system address: use coreToEvmAction to move to HyperEVM");
  return {
    type: "spotSend",
    signatureChainId,
    hyperliquidChain: "Mainnet",
    destination: dest,
    token: `${token.name}:${token.tokenId}`,
    amount: coreAmountString(token, wei),
    time,
  };
}

/**
 * Approve a browser-held agent key to trade for the wallet. Named, so it never replaces the wallet's own unnamed
 * agent (another app's); it expires by itself (`valid_until`, at most 180 days). Agents can trade, never withdraw.
 */
export function approveAgentAction(agent: Address, nonce: number, signatureChainId: Hex, validUntilMs: number, name = "ombriq") {
  if (validUntilMs <= nonce || validUntilMs - nonce > 180 * 86_400_000) throw new Error("an agent can be valid for at most 180 days");
  return {
    type: "approveAgent",
    signatureChainId,
    hyperliquidChain: "Mainnet",
    agentAddress: agent.toLowerCase(),
    agentName: `${name} valid_until ${validUntilMs}`,
    nonce,
  };
}
