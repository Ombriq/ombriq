/**
 * Signing for Hyperliquid's exchange endpoint, as the official Python SDK does it (hyperliquid/utils/signing.py):
 *  - L1 actions (orders, cancels): keccak256(msgpack(action) ‖ nonce as 8 bytes ‖ vault flag [‖ 0x00 ‖ expiresAfter]),
 *    signed as an EIP-712 "Agent" {source: "a" on mainnet / "b" on testnet, connectionId: that hash} in the domain
 *    {name "Exchange", version "1", chainId 1337, verifyingContract 0x0}. An approved agent key signs these.
 *  - user-signed actions (approveAgent, spotSend, ...): EIP-712 of the action's own fields in the domain
 *    {name "HyperliquidSignTransaction", version "1", chainId = the action's signatureChainId}. The wallet signs these;
 *    signatureChainId may be the chain the wallet is on, so no network switch is needed.
 * Checked against the SDK's published signature vectors (test/hypercore.test.ts).
 */
import { concat, getAddress, hexToSignature, keccak256, numberToHex, toHex, zeroAddress, type Address, type Hex, type TypedDataDomain } from "viem";
import { packb, type Packable } from "./msgpack.ts";

export interface Signature {
  r: Hex;
  s: Hex;
  v: number;
}

/** Anything that signs EIP-712 typed data: a viem LocalAccount, or a wallet client bound to an account. */
export interface TypedSigner {
  signTypedData(p: { domain: TypedDataDomain; types: Record<string, { name: string; type: string }[]>; primaryType: string; message: Record<string, unknown> }): Promise<Hex>;
}

const split = (sig: Hex): Signature => {
  const { r, s, v, yParity } = hexToSignature(sig);
  return { r, s, v: Number(v ?? BigInt(27 + (yParity ?? 0))) };
};

/** The hash an L1 action is signed over. */
export function actionHash(action: Packable, vault: Address | null, nonce: number | bigint, expiresAfter?: number | bigint | null): Hex {
  const parts: Hex[] = [toHex(packb(action)), numberToHex(BigInt(nonce), { size: 8 })];
  parts.push(vault ? concat(["0x01", getAddress(vault).toLowerCase() as Hex]) : "0x00");
  if (expiresAfter !== undefined && expiresAfter !== null) parts.push("0x00", numberToHex(BigInt(expiresAfter), { size: 8 }));
  return keccak256(concat(parts));
}

const AGENT_TYPES = { Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] };
const EXCHANGE_DOMAIN = { name: "Exchange", version: "1", chainId: 1337, verifyingContract: zeroAddress } as const;

export async function signL1Action(
  signer: TypedSigner,
  action: Packable,
  nonce: number,
  o: { mainnet?: boolean; vault?: Address | null; expiresAfter?: number | null } = {},
): Promise<Signature> {
  const connectionId = actionHash(action, o.vault ?? null, nonce, o.expiresAfter);
  const sig = await signer.signTypedData({
    domain: EXCHANGE_DOMAIN,
    types: AGENT_TYPES,
    primaryType: "Agent",
    message: { source: o.mainnet === false ? "b" : "a", connectionId },
  });
  return split(sig);
}

/** The fields of each user-signed action, in the order Hyperliquid hashes them. */
export const USER_SIGNED_TYPES = {
  "HyperliquidTransaction:ApproveAgent": [
    { name: "hyperliquidChain", type: "string" },
    { name: "agentAddress", type: "address" },
    { name: "agentName", type: "string" },
    { name: "nonce", type: "uint64" },
  ],
  "HyperliquidTransaction:SpotSend": [
    { name: "hyperliquidChain", type: "string" },
    { name: "destination", type: "string" },
    { name: "token", type: "string" },
    { name: "amount", type: "string" },
    { name: "time", type: "uint64" },
  ],
  "HyperliquidTransaction:UsdSend": [
    { name: "hyperliquidChain", type: "string" },
    { name: "destination", type: "string" },
    { name: "amount", type: "string" },
    { name: "time", type: "uint64" },
  ],
} as const;
export type UserSignedType = keyof typeof USER_SIGNED_TYPES;

/** Sign a user-signed action. `action` must carry hyperliquidChain and signatureChainId (hex). */
export async function signUserAction(signer: TypedSigner, primaryType: UserSignedType, action: Record<string, unknown> & { signatureChainId: Hex }): Promise<Signature> {
  const fields = USER_SIGNED_TYPES[primaryType];
  const message: Record<string, unknown> = {};
  for (const f of fields) {
    if (action[f.name] === undefined) throw new Error(`${primaryType}: ${f.name} is missing`);
    message[f.name] = f.type === "uint64" ? BigInt(action[f.name] as number) : action[f.name];
  }
  const sig = await signer.signTypedData({
    domain: { name: "HyperliquidSignTransaction", version: "1", chainId: Number(BigInt(action.signatureChainId)), verifyingContract: zeroAddress },
    types: { [primaryType]: fields as unknown as { name: string; type: string }[] },
    primaryType,
    message,
  });
  return split(sig);
}
