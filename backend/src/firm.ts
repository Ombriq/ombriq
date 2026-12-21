/**
 * Firm quotes: a price a maker has already signed for, which the poster fills with one transaction ("Fill now").
 *
 * An ordinary quote is a promise: the poster accepts it, then each side deposits. A firm quote is backed by a
 * MakerDesk contract (contracts/src/MakerDesk.sol) that already holds what the maker gives, so filling it either
 * settles the whole deal through Ombriq's escrow or changes nothing.
 *
 * A firm quote travels like any other: encrypted to the poster. It is made for one request only. The request
 * publishes the address of a one-time fill key, which only the poster can derive (from the request's box key, so
 * their key link is enough); the desk takes no fill that key hasn't signed.
 *
 * Shared by the web app, the SDK and the server. Imports only viem.
 */
import {
  concat,
  encodeAbiParameters,
  getAddress,
  hashTypedData,
  isAddress,
  keccak256,
  pad,
  parseAbi,
  parseSignature,
  recoverAddress,
  size,
  slice,
  toBytes,
  toFunctionSelector,
  zeroAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { MakerDeskAbi } from "./abi/MakerDesk.ts";
import { maskedCodeHash } from "./escrow-check.ts";
import { MAKER_DESK_FINGERPRINT } from "./maker-desk-fingerprint.ts";
import type { Terms } from "./terms.ts";

export interface FirmQuote {
  /** the request's one-time fill key, which must sign the fill */
  takerKey: Address;
  /** true: the poster buys the token from the desk; false: sells it to the desk */
  deskSells: boolean;
  token: Address;
  amount: bigint;
  payToken: Address;
  /** the whole payment; the escrow's fee comes out of it, on the seller's side */
  price: bigint;
  /** unix seconds: fillable before this */
  deadline: bigint;
  nonce: Hex;
}

/** A firm quote with the desk that stands behind it and its signature. */
export interface SignedFirm {
  desk: Address;
  quote: FirmQuote;
  sig: Hex;
}

// ─────────────────────────── the request's one-time fill key ───────────────────────────

/** The fill key of a request, derived from its box secret key (32 bytes): whoever holds the key link can fill. */
export function fillKeyOf(boxSecret: Uint8Array): Hex {
  if (boxSecret.length !== 32) throw new Error("not a request's secret key");
  return keccak256(concat([toBytes("ombriq fill key v1"), boxSecret]));
}
/** Its address, published with the request. */
export const fillKeyAddress = (boxSecret: Uint8Array): Address => privateKeyToAccount(fillKeyOf(boxSecret)).address;

// ─────────────────────────── signing ───────────────────────────

const domain = (chainId: number, desk: Address) => ({ name: "MakerDesk", version: "1", chainId, verifyingContract: desk }) as const;
const QUOTE_TYPES = {
  Quote: [
    { name: "takerKey", type: "address" },
    { name: "deskSells", type: "bool" },
    { name: "token", type: "address" },
    { name: "amount", type: "uint256" },
    { name: "payToken", type: "address" },
    { name: "price", type: "uint256" },
    { name: "deadline", type: "uint64" },
    { name: "nonce", type: "bytes32" },
  ],
} as const;
const TAKE_TYPES = {
  Take: [
    { name: "quote", type: "bytes32" },
    { name: "taker", type: "address" },
    { name: "to", type: "address" },
    { name: "referrer", type: "address" },
  ],
} as const;

/** What the desk's signer signs. */
export const quoteTypedData = (chainId: number, desk: Address, q: FirmQuote) =>
  ({ domain: domain(chainId, desk), types: QUOTE_TYPES, primaryType: "Quote", message: q }) as const;
export const quoteDigest = (chainId: number, desk: Address, q: FirmQuote): Hex => hashTypedData(quoteTypedData(chainId, desk, q));

/** The request's key signs who fills this quote and who is paid, so a copy of a pending fill is worth nothing. */
export const signTake = (fillKey: Hex, chainId: number, desk: Address, t: { quote: Hex; taker: Address; to: Address; referrer: Address }): Promise<Hex> =>
  privateKeyToAccount(fillKey).signTypedData({ domain: domain(chainId, desk), types: TAKE_TYPES, primaryType: "Take", message: t });

/** Who signed a quote, or null when the signature isn't one. */
export const quoteSigner = (chainId: number, f: SignedFirm): Promise<Address | null> =>
  recoverAddress({ hash: quoteDigest(chainId, f.desk, f.quote), signature: f.sig }).catch(() => null);

/** The escrow deal a fill makes: the same terms MakerDesk.terms() builds. */
export function deskTerms(chainId: number, desk: Address, q: FirmQuote, to: Address, referrer: Address): Terms {
  return {
    buyer: desk,
    seller: desk,
    token: q.token,
    amount: q.amount,
    payToken: q.payToken,
    price: q.price,
    sellerPayout: q.deskSells ? desk : to,
    referrer,
    relayerFee: 0n,
    deadline: q.deadline,
    salt: quoteDigest(chainId, desk, q),
  };
}

/**
 * One nonce per desk and request: however often the price is refreshed (or the maker's process restarted), only one
 * quote for that request can ever be filled.
 */
export const firmNonce = (chainId: number, desk: Address, rfqId: string): Hex =>
  keccak256(encodeAbiParameters([{ type: "string" }, { type: "uint256" }, { type: "address" }, { type: "string" }], ["ombriq firm quote v1", BigInt(chainId), desk, rfqId]));

/**
 * What a maker signs, with its desk's signer key, to report a fill of its own quote: only the signer of the quote that
 * was filled can say which of the request's quotes that was.
 */
export const fillReportMessage = (rfqId: string, quoteId: string, txHash: string) => `Ombriq fill\nRequest: ${rfqId}\nQuote: ${quoteId}\nTransaction: ${txHash.toLowerCase()}`;

// ─────────────────────────── inside the encrypted quote ───────────────────────────

export const firmToJson = (f: SignedFirm) => ({
  desk: f.desk,
  takerKey: f.quote.takerKey,
  deskSells: f.quote.deskSells,
  token: f.quote.token,
  amount: f.quote.amount.toString(),
  payToken: f.quote.payToken,
  price: f.quote.price.toString(),
  deadline: Number(f.quote.deadline),
  nonce: f.quote.nonce,
  sig: f.sig,
});

const isUint = (v: unknown): v is string => typeof v === "string" && /^\d{1,78}$/.test(v);

/** Read a firm quote out of a decrypted payload. Anyone can post one, so nothing in it is trusted: null when malformed. */
export function parseFirm(raw: unknown): SignedFirm | null {
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const addr = (v: unknown) => (typeof v === "string" && isAddress(v, { strict: false }) ? getAddress(v) : null);
  const desk = addr(o.desk);
  const takerKey = addr(o.takerKey);
  const token = addr(o.token);
  const payToken = addr(o.payToken);
  if (!desk || desk === zeroAddress || !takerKey || !token || !payToken || typeof o.deskSells !== "boolean") return null;
  if (!isUint(o.amount) || !isUint(o.price) || BigInt(o.amount) === 0n || BigInt(o.price) === 0n) return null;
  if (typeof o.deadline !== "number" || !Number.isSafeInteger(o.deadline) || o.deadline <= 0) return null;
  if (typeof o.nonce !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(o.nonce)) return null;
  if (typeof o.sig !== "string" || !/^0x[0-9a-fA-F]{130}$/.test(o.sig)) return null;
  return {
    desk,
    quote: { takerKey, deskSells: o.deskSells, token, amount: BigInt(o.amount), payToken, price: BigInt(o.price), deadline: BigInt(o.deadline), nonce: o.nonce.toLowerCase() as Hex },
    sig: o.sig as Hex,
  };
}

/** What a firm quote is checked against: the request it answers. */
export interface FirmRequest {
  side: "buy" | "sell";
  token: string;
  payToken: string;
  /** a fixed size in base units, or null when the request is sized in USD */
  amount: string | null;
  partial?: boolean;
  filledAmount?: string | null;
  fillKey?: string | null;
  /** a locked sale: paid through LockedOtc, so a desk can't fill it */
  lock?: unknown;
}

/** Why this quote doesn't answer this request, or null when it does. */
export function firmMismatch(f: SignedFirm, r: FirmRequest): string | null {
  const q = f.quote;
  if (r.lock) return "a locked sale can't be filled this way";
  if (!r.fillKey || q.takerKey !== getAddress(r.fillKey)) return "it was made for another request";
  if (q.deskSells !== (r.side === "buy")) return "it trades the wrong way round";
  if (q.token !== getAddress(r.token) || q.payToken !== getAddress(r.payToken)) return "it is for another pair";
  if (r.amount) {
    const left = BigInt(r.amount) - (r.partial ? BigInt(r.filledAmount ?? "0") : 0n);
    if (r.partial ? q.amount > left : q.amount !== left) return "it is for another size";
  }
  return null;
}

// ─────────────────────────── the desk contract ───────────────────────────

type Reader = Pick<PublicClient, "getCode">;

export interface MakerDeskCheck {
  address: Address;
  ok: boolean;
  problem: string | null;
}

/**
 * Is the contract at `address` a MakerDesk running exactly the published code, on this desk's escrow? A taker sends
 * it a payment or an allowance, so this passes before anything is signed for it. Read through the chain's public
 * nodes on mainnet (escrow-check.ts checkReader).
 *
 * The compiler writes an immutable into the code at every place that uses it, and the hash skips those places. So
 * each one is read here: code made by hand could name Ombriq's escrow in the getter and pay another one.
 */
export async function checkMakerDesk(client: Reader, address: Address, escrow: Address): Promise<MakerDeskCheck> {
  const a = getAddress(address);
  const code = await client.getCode({ address: a });
  if (!code || code === "0x") return { address: a, ok: false, problem: "there is no contract at this address" };
  if (maskedCodeHash(code, MAKER_DESK_FINGERPRINT) !== MAKER_DESK_FINGERPRINT.maskedCodeHash) return { address: a, ok: false, problem: "its code isn't the published MakerDesk" };
  const word = (at: number) => slice(code, at, at + 32);
  const { escrow: escrows, owner: owners } = MAKER_DESK_FINGERPRINT.slots;
  if (escrows.some((at) => word(at) !== pad(getAddress(escrow).toLowerCase() as Hex))) return { address: a, ok: false, problem: "it settles on another escrow" };
  if (owners.some((at) => word(at) !== word(owners[0]))) return { address: a, ok: false, problem: "its code names more than one owner" };
  return { address: a, ok: true, problem: null };
}

const PROBLEMS: Record<Hex, string> = {
  [toFunctionSelector("Expired()")]: "this price has expired",
  [toFunctionSelector("QuoteUsed()")]: "this quote was already filled or taken back",
  [toFunctionSelector("BadSignature()")]: "the maker no longer stands behind this price",
  [toFunctionSelector("OverLimit()")]: "the maker's desk has reached its limit for today",
  [toFunctionSelector("NoInventory()")]: "the maker's desk doesn't hold enough for this right now",
};

/** Why the desk wouldn't fill this quote right now, in words; null when it would. */
export async function firmProblem(client: Pick<PublicClient, "readContract">, f: SignedFirm): Promise<string | null> {
  const p = await client.readContract({ address: f.desk, abi: MakerDeskAbi, functionName: "problem", args: [f.quote, f.sig] });
  if (p === "0x00000000") return null;
  return PROBLEMS[p] ?? "the maker's desk can't fill this right now";
}

/** Is this the creation of a MakerDesk on `escrow` and nothing else: the published creation code with its three arguments? */
export function isMakerDeskCreation(data: Hex | undefined, escrow: Address): boolean {
  if (!data || size(data) !== MAKER_DESK_FINGERPRINT.creationLength + 96) return false;
  if (keccak256(slice(data, 0, MAKER_DESK_FINGERPRINT.creationLength)) !== MAKER_DESK_FINGERPRINT.creationHash) return false;
  return slice(data, MAKER_DESK_FINGERPRINT.creationLength, MAKER_DESK_FINGERPRINT.creationLength + 32) === encodeAbiParameters([{ type: "address" }], [escrow]);
}

// ─────────────────────────── paying in with a permit ───────────────────────────

const PERMIT_ABI = parseAbi([
  "function nonces(address) view returns (uint256)",
  "function name() view returns (string)",
  "function eip712Domain() view returns (bytes1, string name, string version, uint256 chainId, address verifyingContract, bytes32, uint256[])",
]);

/** The EIP-2612 message that lets the desk take `value` of `token`, or null when the token has no permit. */
export async function permitTypedData(client: Pick<PublicClient, "readContract">, a: { chainId: number; token: Address; owner: Address; spender: Address; value: bigint; deadline: bigint }) {
  const nonce = await client.readContract({ address: a.token, abi: PERMIT_ABI, functionName: "nonces", args: [a.owner] }).catch(() => null);
  if (nonce === null) return null;
  let name: string;
  let version = "1";
  try {
    const d = await client.readContract({ address: a.token, abi: PERMIT_ABI, functionName: "eip712Domain" });
    name = d[1];
    version = d[2];
  } catch {
    name = await client.readContract({ address: a.token, abi: PERMIT_ABI, functionName: "name" });
  }
  return {
    domain: { name, version, chainId: a.chainId, verifyingContract: a.token },
    types: {
      Permit: [
        { name: "owner", type: "address" },
        { name: "spender", type: "address" },
        { name: "value", type: "uint256" },
        { name: "nonce", type: "uint256" },
        { name: "deadline", type: "uint256" },
      ],
    },
    primaryType: "Permit",
    message: { owner: a.owner, spender: a.spender, value: a.value, nonce, deadline: a.deadline },
  } as const;
}

/** A 65-byte signature in the shape MakerDesk's permit argument takes. */
export function permitArg(sig: Hex, deadline: bigint) {
  const { r, s, v, yParity } = parseSignature(sig);
  return { deadline, v: Number(v ?? BigInt(27 + yParity)), r, s };
}
