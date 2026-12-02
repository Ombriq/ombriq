import { checkEscrow, checkReader, type EscrowCheck } from "../../../backend/src/escrow-check.ts";
import {
  BaseError,
  ContractFunctionRevertedError,
  ContractFunctionZeroDataError,
  createPublicClient,
  createWalletClient,
  custom,
  defineChain,
  erc20Abi,
  fallback,
  getAddress,
  http,
  parseAbi,
  zeroAddress,
  type Address,
  type Chain,
  type EIP1193Provider,
  type Hex,
  type PublicClient,
  verifyMessage,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { OtcEscrowAbi } from "../abi/OtcEscrow.ts";
import { api, type ServerConfig, type TermsJson } from "./api.ts";

// window.ethereum is typed by the wallet SDKs RainbowKit pulls in; narrow it where we use it.
const injected = (): EIP1193Provider | undefined => (window as { ethereum?: EIP1193Provider }).ethereum;

export interface Terms {
  buyer: Address;
  seller: Address;
  token: Address;
  amount: bigint;
  payToken: Address;
  price: bigint;
  sellerPayout: Address;
  referrer: Address;
  relayerFee: bigint;
  deadline: bigint;
  salt: Hex;
}

export const termsFromJson = (j: TermsJson): Terms => ({
  buyer: getAddress(j.buyer),
  seller: getAddress(j.seller),
  token: getAddress(j.token),
  amount: BigInt(j.amount),
  payToken: getAddress(j.payToken),
  price: BigInt(j.price),
  sellerPayout: getAddress(j.sellerPayout),
  referrer: getAddress(j.referrer),
  relayerFee: BigInt(j.relayerFee),
  deadline: BigInt(j.deadline),
  salt: j.salt as Hex,
});

export const termsToJson = (t: Terms): TermsJson =>
  Object.fromEntries(Object.entries(t).map(([k, v]) => [k, String(v)])) as TermsJson;

export const EXPLORER = "https://elysium.kinetiq.xyz/explorer";

/** The desk's RPC as an absolute URL (wallets need one; the server may report a path). */
const absolute = (u: string) => (/^https?:\/\//.test(u) ? u : new URL(u, location.origin).href);

/**
 * Elysium as wallets see it. Its RPC is the desk's own /api/rpc: Elysium takes transactions through its inbox
 * on HyperEVM, and that RPC posts the desk's transactions there (paying the HyperEVM gas). Other RPCs may not
 * get a send through.
 */
export function chainFor(cfg: ServerConfig): Chain {
  return defineChain({
    id: cfg.chainId,
    name: cfg.network?.name ?? "Elysium",
    nativeCurrency: cfg.network?.nativeCurrency ?? { name: "HYPE", symbol: "HYPE", decimals: 18 },
    rpcUrls: { default: { http: [absolute(cfg.network?.rpcUrl ?? "/api/rpc")] } },
    blockExplorers: { default: { name: "Elysium explorer", url: cfg.network?.explorer ?? EXPLORER } },
  });
}

/** HyperEVM (Hyperliquid's EVM), where Elysium's inbox and bridge live. */
export function hyperEvmFor(cfg: ServerConfig): Chain {
  const h = cfg.network?.hyperEvm;
  return defineChain({
    id: h?.chainId ?? 999,
    name: "HyperEVM",
    nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
    rpcUrls: { default: { http: [h?.rpcUrl ?? "https://rpc.hyperliquid.xyz/evm"] } },
    blockExplorers: { default: { name: "HyperEVMScan", url: h?.explorer ?? "https://hyperevmscan.io" } },
  });
}

let l1Reader: PublicClient | null = null;
/** Reads on HyperEVM (bridge balances and deposits). */
export async function hyperEvmClient(): Promise<PublicClient> {
  if (l1Reader) return l1Reader;
  const chain = hyperEvmFor(await api.config());
  l1Reader = createPublicClient({ chain, transport: http(chain.rpcUrls.default.http[0], { timeout: 10_000 }) }) as PublicClient;
  return l1Reader;
}

let reader: PublicClient | null = null;

/**
 * Reads always go to Elysium over HTTP, never through the visitor's wallet: a wallet sitting on another network
 * would read the wrong chain ("returned no data"). Elysium's own node first, then the desk's RPC.
 */
export async function publicClient(): Promise<PublicClient> {
  if (reader) return reader;
  const cfg = await api.config();
  const urls = [...new Set([cfg.network?.nodeRpcUrl, absolute(cfg.network?.rpcUrl ?? "/api/rpc")].filter((u): u is string => !!u))];
  reader = createPublicClient({
    chain: chainFor(cfg),
    transport: urls.length > 1 ? fallback(urls.map((u) => http(u, { timeout: 10_000 }))) : http(urls[0]),
  }) as PublicClient;
  return reader;
}

const escrowChecks = new Map<string, Promise<EscrowCheck>>();
/**
 * Is `escrow` Ombriq's escrow, deployed with this desk's settings? Its code is read from Elysium's public nodes,
 * not through this site's server, and compared with the published build's fingerprint (see escrow-check.ts). A
 * verdict is kept per address; a failed read is tried again next time.
 */
export function verifyEscrow(escrow: Address): Promise<EscrowCheck> {
  const k = escrow.toLowerCase();
  let p = escrowChecks.get(k);
  if (!p) {
    p = (async () => {
      const [cfg, local] = await Promise.all([api.config(), publicClient()]);
      return checkEscrow(checkReader(cfg.chainId, local), escrow, {
        chainId: cfg.chainId,
        productName: cfg.productName ?? "Ombriq",
        quoteToken: cfg.kntq ?? undefined,
        burnToken: cfg.platformToken?.address ?? undefined,
        feeRecipient: cfg.feeVault ?? undefined,
      });
    })();
    escrowChecks.set(k, p);
    p.catch(() => escrowChecks.delete(k));
  }
  return p;
}

/** Throws unless the escrow passes verifyEscrow: nothing is approved, signed or sent to anything else. */
export async function assertEscrow(escrow: Address) {
  const r = await verifyEscrow(escrow);
  if (!r.ok) throw new Error(`Stopped: ${r.address} ${r.code ? "has the escrow's code but not this desk's settings" : "is not Ombriq's escrow"} (${r.problems.join("; ")}). Nothing was signed.`);
  return r;
}

/** Connect through the RainbowKit modal (see lib/wallet.tsx); returns a wallet client on the desk's chain (or `chainId`). */
export async function connectWallet(chainId?: number) {
  const { connectWithKit } = await import("./wallet.tsx");
  return connectWithKit(chainId);
}

export interface TokenInfo {
  address: Address;
  symbol: string;
  name: string;
  decimals: number;
}

const tokenCache = new Map<string, Promise<TokenInfo>>();

export function tokenInfo(address: Address): Promise<TokenInfo> {
  if (address === zeroAddress) return Promise.resolve({ address, symbol: "HYPE", name: "HYPE", decimals: 18 });
  let p = tokenCache.get(address);
  if (!p) {
    p = (async () => {
      // Ask our server first: it reads the chain for us, so this works even when the
      // visitor's own RPC is blocked.
      // our server first (retry once: a fresh read can hit a lagging RPC node)
      const viaServer = () => api.token(address);
      try {
        const t = await viaServer().catch(() => new Promise<Awaited<ReturnType<typeof viaServer>>>((r, j) => setTimeout(() => viaServer().then(r, j), 800)));
        if (t.isContract && t.symbol && t.decimals !== null) return { address, symbol: t.symbol, name: t.name ?? t.symbol, decimals: t.decimals };
        if (!t.isContract) throw new Error("No token contract at this address on Elysium.");
      } catch (e) {
        if ((e as Error).message.startsWith("No token contract")) throw e;
      }
      const c = await publicClient();
      const [symbol, name, decimals] = await Promise.all([
        c.readContract({ address, abi: erc20Abi, functionName: "symbol" }),
        c.readContract({ address, abi: erc20Abi, functionName: "name" }).catch(() => ""),
        c.readContract({ address, abi: erc20Abi, functionName: "decimals" }),
      ]);
      return { address, symbol, name: name || symbol, decimals };
    })();
    p.catch(() => tokenCache.delete(address));
    tokenCache.set(address, p);
  }
  return p;
}

/**
 * Wait for a transaction to run on Elysium. Sends reach it through its inbox on HyperEVM, so a transaction
 * usually lands within 30 seconds, sometimes a few minutes: wait up to 5 minutes before giving up.
 */
export function waitLanded(c: PublicClient, hash: Hex) {
  return c.waitForTransactionReceipt({ hash, timeout: 300_000, pollingInterval: 2_000 });
}

export type DealState = { status: "none" | "open" | "settled" | "refunded"; buyerFunded: boolean; sellerFunded: boolean };

/** A deal's state: read by our server first (works whatever network the wallet is on), else straight from the chain. */
export async function dealState(escrow: Address, id: Hex): Promise<DealState> {
  const toState = (s: number, buyerFunded: boolean, sellerFunded: boolean): DealState => ({ status: (["none", "open", "settled", "refunded"] as const)[s] ?? "none", buyerFunded, sellerFunded });
  try {
    const r = await api.dealState(escrow, id);
    return toState(r.status, r.buyerFunded, r.sellerFunded);
  } catch {
    const c = await publicClient();
    const [s, buyerFunded, sellerFunded] = await c.readContract({ address: escrow, abi: OtcEscrowAbi, functionName: "deals", args: [id] });
    return toState(s, buyerFunded, sellerFunded);
  }
}

async function ensureAllowance(wallet: Awaited<ReturnType<typeof connectWallet>>["wallet"], token: Address, spender: Address, amount: bigint) {
  const c = await publicClient();
  const owner = wallet.account.address;
  const current = await c.readContract({ address: token, abi: erc20Abi, functionName: "allowance", args: [owner, spender] });
  if (current >= amount) return;
  const hash = await wallet.writeContract({ address: token, abi: erc20Abi, functionName: "approve", args: [spender, amount] });
  await waitLanded(c, hash);
}

export async function buyerDeposit(escrow: Address, t: Terms) {
  await assertEscrow(escrow);
  const { wallet, account } = await connectWallet();
  if (account !== t.buyer) throw new Error(`Connect the buyer wallet ${t.buyer}`);
  const c = await publicClient();
  if (t.payToken !== zeroAddress) await ensureAllowance(wallet, t.payToken, escrow, t.price);
  const hash = await wallet.writeContract({
    address: escrow,
    abi: OtcEscrowAbi,
    functionName: "depositPayment",
    args: [t],
    value: t.payToken === zeroAddress ? t.price : 0n,
  });
  return waitLanded(c, hash);
}

export async function sellerDeposit(escrow: Address, t: Terms) {
  await assertEscrow(escrow);
  const { wallet, account } = await connectWallet();
  if (account !== t.seller) throw new Error(`Connect the seller wallet ${t.seller}`);
  const c = await publicClient();
  await ensureAllowance(wallet, t.token, escrow, t.amount);
  const hash = await wallet.writeContract({ address: escrow, abi: OtcEscrowAbi, functionName: "depositTokens", args: [t] });
  return waitLanded(c, hash);
}

export async function refund(escrow: Address, t: Terms) {
  const { wallet } = await connectWallet();
  const c = await publicClient();
  const hash = await wallet.writeContract({ address: escrow, abi: OtcEscrowAbi, functionName: "refund", args: [t] });
  return waitLanded(c, hash);
}

/** The fee vault's owner actions, sent from the connected wallet (the vault refuses anyone but its owner-to-be or owner). */
const VaultOwnerAbi = parseAbi(["function acceptOwnership()", "function applyAdapter()"]);
export async function vaultOwnerAction(vault: Address, action: "acceptOwnership" | "applyAdapter") {
  const { wallet } = await connectWallet();
  const c = await publicClient();
  const send = () => wallet.writeContract({ address: vault, abi: VaultOwnerAbi, functionName: action, args: [] } as never);
  let hash: Hex;
  try {
    hash = await send();
  } catch (e) {
    // MetaMask grants a site its accounts per network: on a network the site wasn't granted yet (Elysium, added
    // later) it refuses with 4100. Ask for the permission again (the wallet shows its prompt), then try once more.
    if (!unauthorized(e)) throw e;
    try {
      await wallet.request({ method: "wallet_requestPermissions", params: [{ eth_accounts: {} }] } as never);
    } catch {
      throw new Error("Your wallet hasn't allowed this site on Elysium. In the wallet, open the connected sites, allow ombriq.com on the Elysium network (or disconnect and connect again), then try once more.");
    }
    hash = await send();
  }
  return waitLanded(c, hash);
}

/** EIP-1193 4100: the wallet hasn't authorised this site for the account or network. */
function unauthorized(e: unknown): boolean {
  for (let x = e as { code?: number; cause?: unknown; message?: string } | undefined; x; x = x.cause as typeof x) {
    if (x.code === 4100 || /not been authori[sz]ed by the user/i.test(x.message ?? "")) return true;
  }
  return false;
}

/** Main wallet sends the tokens to the one-time ghost wallet. */
export async function fundGhost(token: Address, ghost: Address, amount: bigint) {
  const { wallet } = await connectWallet();
  const c = await publicClient();
  const hash = await wallet.writeContract({ address: token, abi: erc20Abi, functionName: "transfer", args: [ghost, amount] });
  return waitLanded(c, hash);
}

export async function balanceOf(token: Address, who: Address) {
  const c = await publicClient();
  return c.readContract({ address: token, abi: erc20Abi, functionName: "balanceOf", args: [who] });
}

const permitAbi = parseAbi([
  "function nonces(address) view returns (uint256)",
  "function name() view returns (string)",
  "function eip712Domain() view returns (bytes1, string name, string version, uint256 chainId, address verifyingContract, bytes32, uint256[])",
]);

/**
 * Ghost deposit: the one-time wallet (key held in this browser) signs an EIP-2612 permit and
 * the escrow's Deposit authorization. The relayer submits both and pays the gas, so the
 * ghost wallet never needs HYPE.
 */
export async function ghostDeposit(escrow: Address, t: Terms, ghostKey: Hex) {
  // the permit below lets the escrow take the ghost's tokens: only ever for Ombriq's escrow
  await assertEscrow(escrow);
  const cfg = await api.config();
  const relayer = cfg.relayer.address;
  if (!cfg.relayer.enabled || !relayer) throw new Error("The relayer is offline. Deposit from a normal wallet instead.");
  const ghost = privateKeyToAccount(ghostKey);
  if (ghost.address !== t.seller) throw new Error("This ghost key doesn't match the deal's seller address.");
  const c = await publicClient();

  let name: string;
  let version = "1";
  try {
    const d = await c.readContract({ address: t.token, abi: permitAbi, functionName: "eip712Domain" });
    name = d[1];
    version = d[2];
  } catch {
    name = await c.readContract({ address: t.token, abi: permitAbi, functionName: "name" });
  }
  let nonce: bigint;
  try {
    nonce = await c.readContract({ address: t.token, abi: permitAbi, functionName: "nonces", args: [ghost.address] });
  } catch (e) {
    // A revert means the token has no permit; anything else is the connection, so say so and let them retry.
    const reverted = e instanceof BaseError && !!e.walk((x) => x instanceof ContractFunctionRevertedError || x instanceof ContractFunctionZeroDataError);
    throw new Error(
      reverted
        ? "This token doesn't support gasless permits (EIP-2612). Use a normal deposit."
        : "Couldn't reach Elysium to prepare the gasless deposit. Check your connection and try again.",
    );
  }

  const permitDeadline = t.deadline;
  const permitSig = await ghost.signTypedData({
    domain: { name, version, chainId: cfg.chainId, verifyingContract: t.token },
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
    message: { owner: ghost.address, spender: escrow, value: t.amount, nonce, deadline: permitDeadline },
  });
  const id = await c.readContract({ address: escrow, abi: OtcEscrowAbi, functionName: "dealId", args: [t] });
  const sellerSig = await ghost.signTypedData({
    // the escrow's EIP-712 name is the product name it was deployed with
    domain: { name: cfg.productName ?? "Ombriq", version: "1", chainId: cfg.chainId, verifyingContract: escrow },
    types: { Deposit: [{ name: "dealId", type: "bytes32" }, { name: "relayer", type: "address" }] },
    primaryType: "Deposit",
    message: { dealId: id, relayer },
  });

  const { txHash } = await api.relayDeposit({
    terms: termsToJson(t),
    escrow,
    sellerSig,
    permit: {
      deadline: permitDeadline.toString(),
      r: `0x${permitSig.slice(2, 66)}`,
      s: `0x${permitSig.slice(66, 130)}`,
      v: Number.parseInt(permitSig.slice(130, 132), 16),
    },
  });
  return waitLanded(c, txHash);
}

/**
 * Can this token do veil delivery (EIP-2612 gasless approvals)? Asked through our server so it
 * works when the visitor's RPC is blocked. null = couldn't tell right now.
 */
const permitCache = new Map<string, Promise<boolean | null>>();
export function ghostSupported(token: Address): Promise<boolean | null> {
  let p = permitCache.get(token);
  if (!p) {
    p = api.token(token).then(
      (t) => (t.isContract ? t.permit : null),
      () => null,
    );
    void p.then((v) => v === null && permitCache.delete(token));
    permitCache.set(token, p);
  }
  return p;
}

export const NO_GHOST = (symbol: string) =>
  `Veil delivery needs gasless approvals (EIP-2612), and ${symbol} doesn't have them. Deliver from your wallet instead.`;

export const explorerTx = (h: Hex) => `${EXPLORER}/tx/${h}`;
export const explorerAddr = (a: Address) => `${EXPLORER}/address/${a}`;

/** Is this answer signed by the wallet it names? Plain wallets offline, smart wallets on-chain. */
export async function verifyAnswerSig(address: Address, message: string, sig: unknown): Promise<boolean> {
  if (typeof sig !== "string" || !/^0x[0-9a-fA-F]+$/.test(sig)) return false;
  try {
    if (await verifyMessage({ address, message, signature: sig as Hex })) return true;
  } catch {
    /* fall through */
  }
  try {
    return await (await publicClient()).verifyMessage({ address, message, signature: sig as Hex });
  } catch {
    return false;
  }
}

/** Balance of HYPE (address(0)) or an ERC-20. */
export async function balanceOfAsset(asset: Address, who: Address): Promise<bigint> {
  const c = await publicClient();
  return asset === zeroAddress ? c.getBalance({ address: who }) : c.readContract({ address: asset, abi: erc20Abi, functionName: "balanceOf", args: [who] });
}
