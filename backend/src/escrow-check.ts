/**
 * Is the contract at an address really Ombriq's OtcEscrow? Its runtime bytecode, with the immutable slots
 * zeroed, must hash to the fingerprint of the published build (escrow-fingerprint.ts), so it runs exactly the
 * public source anyone can read: no owner, no admin, funds only move by the deal's terms. Then its immutables (the
 * values fixed at deploy) must be the ones expected: the EIP-712 name every veil-delivery signature commits to, the
 * domain separator for this chain and address, KNTQ, the platform token and the fee vault.
 * The web app, the SDK and the server all run this before anything is deposited. Imports only viem.
 */
import { createPublicClient, encodeAbiParameters, fallback, getAddress, http, keccak256, parseAbi, toBytes, zeroAddress, type Address, type Hex, type PublicClient } from "viem";
import { ESCROW_FINGERPRINT } from "./escrow-fingerprint.ts";

/**
 * Elysium's public nodes (Kinetiq's and Montra's; both answer browsers). On mainnet the check reads only from public nodes,
 * never from the desk's own /api/rpc or any address the desk's server gives: a compromised server could otherwise
 * answer "the code matches" for a contract that doesn't.
 */
export const ELYSIUM_PUBLIC_NODES = ["https://rpc.elysium.kinetiq.xyz", "https://rpc.montramarkets.xyz"] as const;
/** HyperEVM's public node (Hyperliquid's own; answers browsers): the same rule for the HyperEVM desk's escrow */
export const HYPEREVM_PUBLIC_NODES = ["https://rpc.hyperliquid.xyz/evm"] as const;
const PUBLIC_NODES: Record<number, readonly string[]> = { 99901: ELYSIUM_PUBLIC_NODES, 999: HYPEREVM_PUBLIC_NODES };

type Reader = Pick<PublicClient, "getCode" | "readContract">;
const mainnetReaders = new Map<number, Reader>();
/** The client the check reads with: the chain's public nodes on Elysium (99901) and HyperEVM (999); elsewhere (a local chain) `local`. */
export function checkReader(chainId: number, local: Reader): Reader {
  const nodes = PUBLIC_NODES[chainId];
  if (!nodes) return local;
  let r = mainnetReaders.get(chainId);
  if (!r) {
    r = createPublicClient({ transport: fallback(nodes.map((u) => http(u, { timeout: 10_000, retryCount: 1 }))) }) as unknown as Reader;
    mainnetReaders.set(chainId, r);
  }
  return r;
}

export interface Fingerprint {
  length: number;
  maskedCodeHash: Hex;
  immutables: readonly (readonly [number, number])[];
}

/** keccak256 of runtime code with the given [start, length] ranges zeroed; null when the length differs. Pure. */
export function maskedCodeHash(code: Hex, fp: Fingerprint = ESCROW_FINGERPRINT): Hex | null {
  const b = toBytes(code);
  if (b.length !== fp.length) return null;
  for (const [start, length] of fp.immutables) b.fill(0, start, start + length);
  return keccak256(b);
}

const READS = parseAbi([
  "function nameHash() view returns (bytes32)",
  "function DOMAIN_SEPARATOR() view returns (bytes32)",
  "function quoteToken() view returns (address)",
  "function burnToken() view returns (address)",
  "function feeRecipient() view returns (address)",
]);
const DOMAIN_TYPEHASH = keccak256(toBytes("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"));

export interface EscrowExpect {
  chainId: number;
  /** the EIP-712 name it was deployed with (PRODUCT_NAME) */
  productName: string;
  /** checked when given */
  quoteToken?: Address | null;
  burnToken?: Address | null;
  feeRecipient?: Address | null;
}

export interface EscrowCheck {
  address: Address;
  /** the code is the published OtcEscrow build */
  code: boolean;
  /** everything matched */
  ok: boolean;
  problems: string[];
}

export async function checkEscrow(client: Pick<PublicClient, "getCode" | "readContract">, address: Address, expect: EscrowExpect, fp: Fingerprint = ESCROW_FINGERPRINT): Promise<EscrowCheck> {
  const a = getAddress(address);
  const problems: string[] = [];
  const code = await client.getCode({ address: a });
  if (!code || code === "0x") return { address: a, code: false, ok: false, problems: ["there is no contract at this address"] };
  const h = maskedCodeHash(code, fp);
  if (h !== fp.maskedCodeHash) return { address: a, code: false, ok: false, problems: [h === null ? "the contract is not Ombriq's escrow (its code has a different length)" : "the contract is not Ombriq's escrow (its code differs from the published build)"] };

  const read = <T>(functionName: "nameHash" | "DOMAIN_SEPARATOR" | "quoteToken" | "burnToken" | "feeRecipient") => client.readContract({ address: a, abi: READS, functionName }) as Promise<T>;
  const [nameHash, domain, quote, burn, fee] = await Promise.all([read<Hex>("nameHash"), read<Hex>("DOMAIN_SEPARATOR"), read<Address>("quoteToken"), read<Address>("burnToken"), read<Address>("feeRecipient")]);
  const wantName = keccak256(toBytes(expect.productName));
  if (nameHash !== wantName) problems.push(`it was deployed for a different product name than "${expect.productName}"`);
  const wantDomain = keccak256(encodeAbiParameters([{ type: "bytes32" }, { type: "bytes32" }, { type: "bytes32" }, { type: "uint256" }, { type: "address" }], [DOMAIN_TYPEHASH, wantName, keccak256(toBytes("1")), BigInt(expect.chainId), a]));
  if (domain !== wantDomain) problems.push("its signing domain is for another chain or name");
  const same = (x: Address, y: Address | null | undefined) => getAddress(x) === getAddress(y ?? zeroAddress);
  if (expect.quoteToken !== undefined && !same(quote, expect.quoteToken)) problems.push(`its quote token is ${quote}, not ${expect.quoteToken}`);
  if (expect.burnToken !== undefined && !same(burn, expect.burnToken)) problems.push(`its platform token is ${burn}, not ${expect.burnToken ?? zeroAddress}`);
  if (expect.feeRecipient !== undefined && expect.feeRecipient !== null && !same(fee, expect.feeRecipient)) problems.push(`its fees go to ${fee}, not the fee vault ${expect.feeRecipient}`);
  return { address: a, code: true, ok: problems.length === 0, problems };
}
