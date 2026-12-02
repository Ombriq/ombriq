import {
  concat,
  createPublicClient,
  defineChain,
  encodeFunctionData,
  fallback,
  http,
  keccak256,
  parseAbi,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import type { Config } from "./config.ts";
import { ELYSIUM, HYPEREVM } from "./elysium.ts";

export function elysiumChain(cfg: Pick<Config, "chainId" | "rpcUrl" | "explorerUrl">): Chain {
  return defineChain({
    id: cfg.chainId,
    name: cfg.chainId === ELYSIUM.chainId ? "Elysium" : `Local ${cfg.chainId}`,
    nativeCurrency: ELYSIUM.native,
    rpcUrls: { default: { http: [cfg.rpcUrl] } },
    blockExplorers: { default: { name: "Elysium explorer", url: cfg.explorerUrl } },
    // Elysium makes a block for every message it runs: poll for receipts every 500 ms (viem's default is 4 s)
    blockTime: 1_000,
  });
}

export function hyperEvmChain(rpcUrl: string = HYPEREVM.rpcUrl): Chain {
  return defineChain({
    id: HYPEREVM.chainId,
    name: HYPEREVM.name,
    nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
    blockExplorers: { default: { name: "HyperEVMScan", url: HYPEREVM.explorer } },
    // HyperEVM's small blocks come about every second: poll every 500 ms (viem's default is 4 s)
    blockTime: 1_000,
  });
}

export const INBOX_ABI = parseAbi(["function sendL2Message(bytes messageData) returns (uint256)", "function depositEth() payable returns (uint256)"]);
/** Arbitrum's L2 message kind for a signed transaction */
const L2_SIGNED_TX = "0x04" as const;

/** What the server sends on Elysium: one call from the relayer key. */
export interface TxRequest {
  to: Address;
  data: Hex;
  value?: bigint;
}

/** Posts a transaction someone already signed for Elysium into its inbox on HyperEVM; returns the Elysium hash. */
export type PostSigned = (signed: Hex) => Promise<{ hash: Hex; l1Hash: Hex | null }>;

export interface Sender {
  address: Address;
  /** Sign `req` for Elysium and get it there (inbox or direct). Calls run one at a time, in nonce order. */
  send(req: TxRequest): Promise<Hex>;
}

/**
 * The relayer key's way onto Elysium. Each call is simulated, signed with a fee cap of twice the base fee
 * (only the base fee is charged, the rest covers the seconds in the inbox), then posted. Sends are
 * serialized: the next one waits until the last has landed (or 3 minutes have passed), so nonces never race.
 */
export function createSender(cfg: Config, publicClient: PublicClient, account: PrivateKeyAccount, post: PostSigned, chainId: number = cfg.chainId): Sender {
  let chain: Promise<unknown> = Promise.resolve();
  let nextNonce: number | null = null;

  const sendOne = async (req: TxRequest): Promise<Hex> => {
    const [chainNonce, block, gas] = await Promise.all([
      publicClient.getTransactionCount({ address: account.address, blockTag: "latest" }),
      publicClient.getBlock({ blockTag: "latest" }),
      publicClient.estimateGas({ account: account.address, to: req.to, data: req.data, value: req.value ?? 0n }),
    ]);
    const nonce = nextNonce !== null && nextNonce > chainNonce ? nextNonce : chainNonce;
    const baseFee = block.baseFeePerGas ?? 100_000_000n;
    const signed = await account.signTransaction({
      chainId,
      type: "eip1559",
      to: req.to,
      data: req.data,
      value: req.value ?? 0n,
      nonce,
      gas: (gas * 13n) / 10n,
      maxFeePerGas: baseFee * 2n,
      maxPriorityFeePerGas: 0n,
    });
    const { hash } = await post(signed);
    nextNonce = nonce + 1;
    // hold the queue until it lands, so the next send sees the right nonce (inbox posts run seconds later)
    const landed = publicClient.waitForTransactionReceipt({ hash, timeout: 180_000, pollingInterval: 1_000 }).catch(() => {
      nextNonce = null; // dropped or slow: read the nonce from the chain again next time
    });
    chain = landed;
    return hash;
  };

  return {
    address: account.address,
    send(req) {
      const run = chain.then(() => sendOne(req));
      chain = run.catch(() => {});
      return run;
    },
  };
}

/** Arbitrum's L2 message kind for several messages in one: each one prefixed by its length (uint64, big-endian). */
const L2_BATCH = 0x03;
/** Most signed transactions in one post, and most bytes (well under the inbox's message limit). */
const BATCH_MAX_TXS = 25;
const BATCH_MAX_BYTES = 96 * 1024;

/**
 * The inbox message for some signed Elysium transactions: one alone is `0x04 ‖ tx`; several are a batch,
 * `0x03 ‖ (len ‖ 0x04 ‖ tx)…` with each length a big-endian uint64, the format Montra's own posts use on
 * Elysium mainnet. Elysium runs each transaction from its own sender and drops only one that fails, so one bad
 * transaction can't sink the others. Pure, for tests.
 */
export function inboxMessage(signed: Hex[]): Hex {
  if (signed.length === 0) throw new Error("nothing to post");
  if (signed.length === 1) return concat([L2_SIGNED_TX, signed[0]]);
  const parts: Hex[] = [`0x${L2_BATCH.toString(16).padStart(2, "0")}`];
  for (const tx of signed) {
    const inner = concat([L2_SIGNED_TX, tx]);
    const len = (inner.length - 2) / 2;
    parts.push(`0x${len.toString(16).padStart(16, "0")}`, inner);
  }
  return concat(parts);
}

/**
 * Post signed Elysium transactions into the inbox on HyperEVM from `poster` (who pays the HyperEVM gas).
 * Transactions that arrive together, or while a post is waiting for HyperEVM, go out in one message, so a busy
 * minute costs one post (and one HyperEVM transaction) instead of one per send. `windowMs` is how long the
 * first transaction waits for company; 0 posts at once.
 */
export function inboxPoster(cfg: Config, poster: PrivateKeyAccount, windowMs = cfg.send.batchWindowMs ?? 800): PostSigned {
  const chain = hyperEvmChain(cfg.send.hyperEvmRpcUrl);
  const l1Public = createPublicClient({ chain, transport: http(cfg.send.hyperEvmRpcUrl, { timeout: 15_000 }) });
  type Waiting = { signed: Hex; resolve: (r: { hash: Hex; l1Hash: Hex | null }) => void; reject: (e: unknown) => void };
  let waiting: Waiting[] = [];
  let busy = false;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const take = (): Waiting[] => {
    const out: Waiting[] = [];
    let bytes = 0;
    while (waiting.length && out.length < BATCH_MAX_TXS) {
      const size = (waiting[0].signed.length - 2) / 2 + 9;
      if (out.length && bytes + size > BATCH_MAX_BYTES) break;
      bytes += size;
      out.push(waiting.shift()!);
    }
    return out;
  };

  const flush = async () => {
    timer = null;
    if (busy || !waiting.length) return;
    busy = true;
    const batch = take();
    try {
      const data = encodeFunctionData({ abi: INBOX_ABI, functionName: "sendL2Message", args: [inboxMessage(batch.map((b) => b.signed))] });
      // one round of reads, in parallel: the gas estimate runs the post like a simulation and fails if it would
      // revert; then sign here and send (viem's writeContract makes these calls one after another)
      const [gas, nonce, fees] = await Promise.all([
        l1Public.estimateGas({ account: poster.address, to: cfg.send.inbox, data }),
        l1Public.getTransactionCount({ address: poster.address, blockTag: "pending" }),
        l1Public.estimateFeesPerGas(),
      ]);
      const l1Hash = await l1Public.sendRawTransaction({
        serializedTransaction: await poster.signTransaction({
          chainId: chain.id,
          type: "eip1559",
          to: cfg.send.inbox,
          data,
          nonce,
          // a little headroom over the estimate; HyperEVM charges only what is used
          gas: (gas * 12n) / 10n,
          maxFeePerGas: fees.maxFeePerGas,
          maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
        }),
      });
      // wait for HyperEVM to include the post before the next one (HyperEVM nonces are the poster's)
      const rc = await l1Public.waitForTransactionReceipt({ hash: l1Hash, timeout: 60_000, pollingInterval: 500 });
      // a post that reverted carries nothing to Elysium: every send in it failed
      if (rc.status !== "success") throw new Error(`the inbox post ${l1Hash} reverted on HyperEVM`);
      for (const b of batch) b.resolve({ hash: keccak256(b.signed), l1Hash });
    } catch (e) {
      for (const b of batch) b.reject(e);
    } finally {
      busy = false;
      // whatever arrived while this post was out goes next, together
      if (waiting.length) void flush();
    }
  };

  return (signed) =>
    new Promise((resolve, reject) => {
      waiting.push({ signed, resolve, reject });
      if (busy || timer) return;
      if (windowMs <= 0) void flush();
      else timer = setTimeout(() => void flush(), windowMs);
    });
}

/** Send a signed transaction straight to the Elysium RPC (local chains, or an RPC that accepts sends). */
export function directPoster(publicClient: PublicClient): PostSigned {
  return async (signed) => ({ hash: await publicClient.sendRawTransaction({ serializedTransaction: signed }), l1Hash: null });
}

export function clients(cfg: Config) {
  const chain = elysiumChain(cfg);
  // reads fall back to other Elysium nodes when the main one fails; sends never go through these
  const urls = [cfg.rpcUrl, ...(cfg.rpcFallbacks ?? [])];
  const transport = urls.length > 1 ? fallback(urls.map((u) => http(u, { timeout: 10_000, retryCount: 1 }))) : http(cfg.rpcUrl, { timeout: 10_000 });
  const publicClient = createPublicClient({ chain, transport }) as PublicClient;
  const account = cfg.relayerKey ? privateKeyToAccount(cfg.relayerKey) : null;
  const post: PostSigned | null = account ? (cfg.send.mode === "inbox" ? inboxPoster(cfg, account) : directPoster(publicClient)) : null;
  const sender = account && post ? createSender(cfg, publicClient, account, post) : null;
  return { chain, publicClient, sender, post, relayerAddress: (account?.address ?? null) as Address | null };
}
