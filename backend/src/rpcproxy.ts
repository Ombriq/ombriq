/**
 * The desk's Elysium RPC, for wallets: POST /api/rpc.
 *
 * Reads go to the Elysium node as they are. Sends are the reason it exists: Elysium takes transactions
 * through its inbox on HyperEVM, so a signed transaction sent here is checked and then posted into that
 * inbox by the server, which pays the HyperEVM gas; Elysium runs it from the sender's own address seconds
 * later and gives it the same hash.
 *
 * It only carries what the desk's own pages send, so the server's HyperEVM gas can't be spent on anything else:
 *  - any call to the escrow (deposits, refunds, withdraw);
 *  - any call to the fee vault (its owner and keeper actions; the vault itself refuses everyone else);
 *  - `swapExactIn` on Montra's LaunchRouter (ghost swaps), with HYPE as value when that is the input;
 *  - `approve(escrow or router, amount)` on any token;
 *  - `transfer(to, amount)` on any token, with no value (funding a one-time wallet, moving tokens out of it);
 *  - `withdrawEth(destination)` on ArbSys (leaving Elysium for HyperEVM);
 *  - a plain HYPE transfer with no calldata, on at most 100,000 gas;
 *  - locked sales: `pay` on LockedOtc, `approve(LockedOtc, amount)` on any token, and a deal's own LockBox
 *    (claim, reclaim, setBeneficiary, sweep), checked on-chain to be a box LockedOtc made for that deal;
 *  - firm quotes (firm.ts): `fill` on a maker's desk and its maker's own calls, `approve(desk, amount)` on any token,
 *    and the creation of a desk. A desk is any contract with exactly the published MakerDesk code on this escrow,
 *    checked on-chain; the creation is exactly that code's;
 *  - the Safe multisig: `approveHash` and `execTransaction` on the desk's Safe, and `execute` on the fee
 *    vault's timelock (anyone may run a change once its wait is over).
 * Any other contract creation is refused. So is everything Elysium would drop without a word: a wrong chain, a sender
 * with code, a nonce out of turn, a fee cap the base fee could pass, too little HYPE, a call that
 * reverts. One send per sender at a time; a resent identical transaction answers with the same hash.
 */
import {
  decodeFunctionData,
  formatEther,
  getAddress,
  keccak256,
  parseAbi,
  parseTransaction,
  recoverTransactionAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import type { PostSigned } from "./chain.ts";
import { MakerDeskAbi } from "./abi/MakerDesk.ts";
import { ELYSIUM_ADDRESSES } from "./elysium.ts";
import { checkMakerDesk, isMakerDeskCreation } from "./firm.ts";

const READS = new Set([
  "eth_chainId",
  "net_version",
  "web3_clientVersion",
  "eth_blockNumber",
  "eth_call",
  "eth_estimateGas",
  "eth_gasPrice",
  "eth_maxPriorityFeePerGas",
  "eth_feeHistory",
  "eth_getBalance",
  "eth_getCode",
  "eth_getStorageAt",
  "eth_getTransactionCount",
  "eth_getTransactionByHash",
  "eth_getTransactionReceipt",
  "eth_getBlockByNumber",
  "eth_getBlockByHash",
  "eth_getLogs",
]);

const ERC20 = parseAbi(["function approve(address spender, uint256 amount) returns (bool)", "function transfer(address to, uint256 amount) returns (bool)"]);
const ROUTER = parseAbi(["function swapExactIn(((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, bool zeroForOne, uint128 amountIn, uint128 minAmountOut, address recipient, uint256 deadline) s) payable returns (uint256 amountOut)"]);
const MAX_TOKEN_CALL_GAS = 200_000n;
const ARBSYS = parseAbi(["function withdrawEth(address destination) payable returns (uint256)"]);
const MAX_PLAIN_GAS = 100_000n;
const MAX_BATCH = 10;
const LOCKED_OTC = parseAbi(["function pay((address,address,address,uint256,address,uint256,address,address,uint256,uint64,bytes32) t, (uint64,uint64,uint64) l, bytes32 nonce) payable returns (address)"]);
const LOCK_BOX = parseAbi([
  "function claim() returns (uint256)",
  "function claimTo(address to) returns (uint256)",
  "function reclaim((address,address,address,uint256,address,uint256,address,address,uint256,uint64,bytes32) t)",
  "function reclaimTo((address,address,address,uint256,address,uint256,address,address,uint256,uint64,bytes32) t, address to)",
  "function setBeneficiary(address to)",
  "function sweep(address asset, address to)",
]);
const LOCK_BOX_READS = parseAbi(["function factory() view returns (address)", "function dealId() view returns (bytes32)"]);
const LOCKED_OTC_READS = parseAbi(["function boxOf(bytes32) view returns (address)"]);
const SAFE = parseAbi([
  "function approveHash(bytes32 hashToApprove)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)",
]);
const TIMELOCK = parseAbi(["function execute(address target, uint256 value, bytes payload, bytes32 predecessor, bytes32 salt) payable"]);

const SHIELDED_ENTRYPOINT = parseAbi(["function deposit(uint256 precommitment) payable returns (uint256)"]);
const SHIELDED_POOL = parseAbi(["function ragequit((uint256[2] pA, uint256[2][2] pB, uint256[2] pC, uint256[4] pubSignals) proof)"]);

/** The desk's other contracts a wallet may call through this RPC (each only for what the site sends it). */
export interface DeskContracts {
  lockedOtc?: Address | null;
  safe?: Address | null;
  timelock?: Address | null;
  /** the shielded pool: HYPE deposits (up to maxDeposit) on its Entrypoint, and ragequit on the pool */
  shielded?: { entrypoint: Address; pool: Address; maxDeposit: bigint | null } | null;
}

/** Is `data` one of a LockBox's own calls? (whether `to` is a real box is checked on-chain, see isLockBox) */
export function isLockBoxCall(data: Hex | undefined): boolean {
  if (!data || data === "0x") return false;
  try {
    decodeFunctionData({ abi: LOCK_BOX, data });
    return true;
  } catch {
    return false;
  }
}

/** A box LockedOtc made: its factory is LockedOtc, and LockedOtc's record for its deal is this very address. */
export async function isLockBox(client: Pick<PublicClient, "readContract">, box: Address, lockedOtc: Address): Promise<boolean> {
  try {
    const [factory, id] = await Promise.all([
      client.readContract({ address: box, abi: LOCK_BOX_READS, functionName: "factory" }),
      client.readContract({ address: box, abi: LOCK_BOX_READS, functionName: "dealId" }),
    ]);
    if (getAddress(factory) !== getAddress(lockedOtc)) return false;
    const recorded = await client.readContract({ address: lockedOtc, abi: LOCKED_OTC_READS, functionName: "boxOf", args: [id] });
    return getAddress(recorded) === getAddress(box);
  } catch {
    return false;
  }
}

/**
 * The contract a call makes sense for only if it is a MakerDesk: the one called, or the one a token is approved for.
 * null when the call has nothing to do with desks. Whether it is a real desk is checked on-chain (checkMakerDesk).
 */
export function deskInCall(tx: { to?: Address | null; data?: Hex; value?: bigint; gas?: bigint }): Address | null {
  if (!tx.to || !tx.data || tx.data === "0x") return null;
  try {
    const call = decodeFunctionData({ abi: ERC20, data: tx.data });
    if (call.functionName !== "approve" || (tx.value ?? 0n) !== 0n || (tx.gas ?? 0n) > MAX_TOKEN_CALL_GAS) return null;
    return getAddress(call.args[0]);
  } catch {
    /* not a token call */
  }
  try {
    const call = decodeFunctionData({ abi: MakerDeskAbi, data: tx.data });
    return MAKER_DESK_SENDS.has(call.functionName) ? getAddress(tx.to) : null;
  } catch {
    return null;
  }
}
const MAKER_DESK_SENDS = new Set<string>(["fill", "fillWithPermit", "cancel", "setSigner", "setLimit", "withdraw"]);

export class RpcError extends Error {
  code: number;
  data?: unknown;
  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.code = code;
    this.data = data;
  }
}

type JsonRpc = { jsonrpc?: string; id?: unknown; method?: unknown; params?: unknown };

export interface RpcProxyDeps {
  chainId: number;
  /** the Elysium node reads go to */
  upstream: (method: string, params: unknown[]) => Promise<unknown>;
  client: PublicClient;
  escrow: Address | null;
  /** false while the escrow hasn't passed its code check (escrow-check.ts): then nothing is carried to it */
  escrowUsable?: () => boolean;
  /** Montra's LaunchRouter (read from Montra's registry), for ghost swaps; null until known */
  router?: () => Address | null;
  /** the desk's fee vault, so its owner can accept ownership, apply a queued burn route or hand it to a Safe */
  feeVault?: Address | null;
  /** LockedOtc, the desk's Safe and the vault's timelock: what locked sales and the Safe page send */
  contracts?: DeskContracts;
  /** null: sends are refused (no relayer key) */
  post: PostSigned | null;
  nowMs?: () => number;
}

/** Why a signed transaction can't be carried, or null when it can. Pure on its inputs; exported for tests. */
export function scopeOf(
  tx: { to?: Address | null; data?: Hex; gas?: bigint; value?: bigint },
  escrow: Address | null,
  router: Address | null = null,
  feeVault: Address | null = null,
  more: DeskContracts = {},
): string | null {
  if (!tx.to) return "contract creation is not carried";
  const to = getAddress(tx.to);
  const data = tx.data && tx.data !== "0x" ? tx.data : null;
  const value = tx.value ?? 0n;
  if (escrow && to === getAddress(escrow)) return null;
  if (feeVault && to === getAddress(feeVault)) return null;
  const only = (abi: readonly unknown[], what: string) => {
    try {
      decodeFunctionData({ abi: abi as never, data: data ?? "0x" });
      return null;
    } catch {
      return what;
    }
  };
  if (more.lockedOtc && to === getAddress(more.lockedOtc)) return only(LOCKED_OTC, "only pay on LockedOtc");
  if (more.safe && to === getAddress(more.safe)) return value === 0n ? only(SAFE, "only approveHash and execTransaction on the desk's Safe") : "calls to the Safe carry no HYPE";
  if (more.timelock && to === getAddress(more.timelock)) return value === 0n ? only(TIMELOCK, "only execute on the timelock") : "calls to the timelock carry no HYPE";
  if (more.shielded && to === getAddress(more.shielded.entrypoint)) {
    const max = more.shielded.maxDeposit;
    if (max !== null && value > max) return `one deposit into the shielded pool may be at most ${formatEther(max)} HYPE`;
    return only(SHIELDED_ENTRYPOINT, "only HYPE deposits on the shielded pool's Entrypoint");
  }
  if (more.shielded && to === getAddress(more.shielded.pool)) return value === 0n ? only(SHIELDED_POOL, "only ragequit on the shielded pool") : "calls to the pool carry no HYPE";
  if (!data) return (tx.gas ?? 0n) <= MAX_PLAIN_GAS ? null : "a plain transfer may use at most 100,000 gas";
  if (to === getAddress(ELYSIUM_ADDRESSES.arbSys)) {
    try {
      return decodeFunctionData({ abi: ARBSYS, data }).functionName === "withdrawEth" ? null : "only withdrawEth on ArbSys";
    } catch {
      return "only withdrawEth on ArbSys";
    }
  }
  if (router && to === getAddress(router)) {
    try {
      return decodeFunctionData({ abi: ROUTER, data }).functionName === "swapExactIn" ? null : "only swapExactIn on Montra's router";
    } catch {
      return "only swapExactIn on Montra's router";
    }
  }
  try {
    const call = decodeFunctionData({ abi: ERC20, data });
    if (value !== 0n) return "token calls carry no HYPE";
    if ((tx.gas ?? 0n) > MAX_TOKEN_CALL_GAS) return "a token call may use at most 200,000 gas";
    if (call.functionName === "transfer") return null;
    const spender = getAddress(call.args[0]);
    if ((escrow && spender === getAddress(escrow)) || (router && spender === getAddress(router)) || (more.lockedOtc && spender === getAddress(more.lockedOtc))) return null;
  } catch {
    /* not a token call */
  }
  return "this RPC only carries the desk's own transactions (escrow, fee vault, locked sales, Safe calls, the shielded pool, swaps on Montra, token approvals and transfers); switch your wallet to another Elysium RPC for anything else";
}

export function createRpcProxy(d: RpcProxyDeps) {
  const now = d.nowMs ?? (() => Date.now());
  /** hash -> when it was posted, so a wallet re-broadcasting the same transaction isn't posted twice */
  const posted = new Map<string, number>();
  /** sender -> in-flight hash (one at a time) */
  const inFlight = new Map<string, { hash: Hex; at: number; nonce: number }>();
  /** contracts that passed the desk check; code never changes, so one pass is enough */
  const desks = new Set<Address>();
  const isDesk = async (a: Address) => {
    if (desks.has(a)) return true;
    if (!d.escrow || !(await checkMakerDesk(d.client, a, d.escrow).catch(() => null))?.ok) return false;
    if (desks.size > 5000) desks.clear();
    desks.add(a);
    return true;
  };

  const prune = () => {
    const t = now();
    for (const [k, at] of posted) if (t - at > 15 * 60_000) posted.delete(k);
    for (const [k, v] of inFlight) if (t - v.at > 5 * 60_000) inFlight.delete(k);
  };

  async function send(raw: Hex): Promise<Hex> {
    if (!d.post) throw new RpcError(-32003, "sends are not enabled on this server");
    if (!/^0x[0-9a-fA-F]+$/.test(raw) || raw.length > 2 + 2 * 32_768) throw new RpcError(-32602, "not a signed transaction");
    const hash = keccak256(raw);
    prune();
    if (posted.has(hash)) return hash;

    let tx: ReturnType<typeof parseTransaction>;
    let from: Address;
    try {
      tx = parseTransaction(raw);
      from = await recoverTransactionAddress({ serializedTransaction: raw as never });
    } catch {
      throw new RpcError(-32602, "not a signed transaction this RPC can read");
    }
    if (tx.chainId !== d.chainId) throw new RpcError(-32602, `wrong chain: sign for chain id ${d.chainId}`);
    if (tx.type === "eip7702") throw new RpcError(-32602, "authorization lists are not carried");
    const escrowOk = !d.escrowUsable || d.escrowUsable();
    if (!escrowOk && d.escrow && tx.to && tx.to.toLowerCase() === d.escrow.toLowerCase())
      throw new RpcError(-32601, "the desk's escrow hasn't passed its code check, so nothing is carried to it right now", { reason: "escrow" });
    let scope = scopeOf({ to: tx.to, data: tx.data, gas: tx.gas, value: tx.value }, escrowOk ? d.escrow : null, d.router?.() ?? null, d.feeVault ?? null, d.contracts ?? {});
    // a deal's LockBox: carried once LockedOtc confirms the box is its own (no HYPE goes along)
    const lo = d.contracts?.lockedOtc ?? null;
    if (scope && lo && tx.to && (tx.value ?? 0n) === 0n && isLockBoxCall(tx.data) && (await isLockBox(d.client, getAddress(tx.to), lo))) scope = null;
    // firm quotes: a real desk on this escrow, or the creation of one
    if (scope && escrowOk && d.escrow) {
      if (!tx.to) {
        if ((tx.value ?? 0n) === 0n && isMakerDeskCreation(tx.data, d.escrow)) scope = null;
      } else {
        const desk = deskInCall(tx);
        if (desk && (await isDesk(desk))) scope = null;
      }
    }
    if (scope) throw new RpcError(-32601, scope, { reason: "scope" });

    const busy = inFlight.get(from.toLowerCase());
    if (busy) {
      const rc = await d.client.getTransactionReceipt({ hash: busy.hash }).catch(() => null);
      if (!rc) throw new RpcError(-32000, "your last transaction is still on its way; send the next one after it lands", { pending: busy.hash });
      inFlight.delete(from.toLowerCase());
    }

    const [code, nonce, balance, block] = await Promise.all([
      d.client.getCode({ address: from }),
      d.client.getTransactionCount({ address: from, blockTag: "latest" }),
      d.client.getBalance({ address: from }),
      d.client.getBlock({ blockTag: "latest" }),
    ]);
    if (code && code !== "0x") throw new RpcError(-32000, "the sender is a contract or a delegated account; send from a plain wallet");
    if (tx.nonce !== nonce) throw new RpcError(-32000, tx.nonce! < nonce ? "nonce already used" : `nonce out of turn: the next one is ${nonce}`);
    const gas = tx.gas ?? 0n;
    const feeCap = tx.maxFeePerGas ?? tx.gasPrice ?? 0n;
    const baseFee = block.baseFeePerGas ?? 0n;
    // the transaction runs seconds after it is posted: leave room for the base fee to move
    if (feeCap < (baseFee * 11n) / 10n) throw new RpcError(-32000, "fee cap too low: allow at least 1.1x the base fee (2x is usual)");
    if (balance < gas * feeCap + (tx.value ?? 0n)) throw new RpcError(-32000, "not enough HYPE on Elysium for gas and value");

    try {
      await d.client.call({ account: from, to: tx.to ?? undefined, data: tx.data, value: tx.value, gas });
    } catch (e) {
      const msg = ((e as { shortMessage?: string }).shortMessage ?? (e as Error).message ?? "reverted").split("\n")[0];
      throw new RpcError(3, `the transaction would revert: ${msg}`);
    }

    posted.set(hash, now());
    inFlight.set(from.toLowerCase(), { hash, at: now(), nonce: tx.nonce! });
    try {
      const r = await d.post(raw);
      return r.hash;
    } catch (e) {
      posted.delete(hash);
      inFlight.delete(from.toLowerCase());
      const msg = ((e as { shortMessage?: string }).shortMessage ?? (e as Error).message ?? "post failed").split("\n")[0];
      throw new RpcError(-32005, `couldn't post to Elysium's inbox: ${msg}`);
    }
  }

  async function one(req: JsonRpc): Promise<Record<string, unknown>> {
    const id = req.id ?? null;
    try {
      if (typeof req.method !== "string") throw new RpcError(-32600, "invalid request");
      const params = Array.isArray(req.params) ? req.params : [];
      if (req.method === "eth_sendRawTransaction") {
        return { jsonrpc: "2.0", id, result: await send(params[0] as Hex) };
      }
      if (req.method === "eth_sendTransaction") throw new RpcError(-32601, "sign in your wallet; this RPC holds no keys");
      if (!READS.has(req.method)) throw new RpcError(-32601, `unsupported method ${req.method}`);
      const result = await d.upstream(req.method, params);
      // A transaction waiting in the inbox isn't in Elysium's pending pool, so the node's "pending" nonce would
      // tell a wallet to reuse it. Count the one this RPC is carrying for that sender.
      if (req.method === "eth_getTransactionCount" && params[1] === "pending" && typeof params[0] === "string" && typeof result === "string") {
        const f = inFlight.get(params[0].toLowerCase());
        if (f && f.nonce + 1 > Number(BigInt(result))) return { jsonrpc: "2.0", id, result: `0x${(f.nonce + 1).toString(16)}` };
      }
      return { jsonrpc: "2.0", id, result };
    } catch (e) {
      if (e instanceof RpcError) return { jsonrpc: "2.0", id, error: { code: e.code, message: e.message, ...(e.data ? { data: e.data } : {}) } };
      const u = e as { code?: number; message?: string; data?: unknown };
      return { jsonrpc: "2.0", id, error: { code: typeof u.code === "number" ? u.code : -32603, message: (u.message ?? "upstream error").split("\n")[0].slice(0, 300), ...(u.data ? { data: u.data } : {}) } };
    }
  }

  /** Handle one JSON-RPC request or a batch of up to 10. */
  return async function handle(body: unknown): Promise<unknown> {
    if (Array.isArray(body)) {
      if (body.length === 0 || body.length > MAX_BATCH) return { jsonrpc: "2.0", id: null, error: { code: -32600, message: `batches of 1 to ${MAX_BATCH}` } };
      return Promise.all(body.map((r) => one(r as JsonRpc)));
    }
    if (!body || typeof body !== "object") return { jsonrpc: "2.0", id: null, error: { code: -32700, message: "parse error" } };
    return one(body as JsonRpc);
  };
}

/**
 * Plain JSON-RPC passthrough to Elysium nodes, errors kept as the node gave them. A node that can't be reached,
 * answers with an HTTP error or with something that isn't JSON-RPC is skipped for the next one; a JSON-RPC error
 * (a revert, a bad parameter) is a real answer and is returned as it is. A node that failed is tried last for a
 * minute, so one outage doesn't slow every request.
 */
export function upstreamRpc(urls: string | string[], fetchFn: typeof fetch = fetch, nowMs = () => Date.now()) {
  const list = Array.isArray(urls) ? urls : [urls];
  const downUntil = new Map<string, number>();
  let n = 0;
  return async (method: string, params: unknown[]) => {
    const order = [...list].sort((a, b) => Number((downUntil.get(a) ?? 0) > nowMs()) - Number((downUntil.get(b) ?? 0) > nowMs()));
    let last: unknown = new Error("no Elysium node answered");
    for (const url of order) {
      let j: { result?: unknown; error?: { code: number; message: string; data?: unknown } };
      try {
        const r = await fetchFn(url, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method, params }),
          signal: AbortSignal.timeout(10_000),
        });
        if (!r.ok) throw new Error(`node answered HTTP ${r.status}`);
        j = (await r.json()) as typeof j;
        if (!j || typeof j !== "object" || (!("result" in j) && !j.error)) throw new Error("not a JSON-RPC answer");
      } catch (e) {
        downUntil.set(url, nowMs() + 60_000);
        last = e;
        continue;
      }
      downUntil.delete(url);
      if (j.error) throw Object.assign(new Error(j.error.message), { code: j.error.code, data: j.error.data });
      return j.result;
    }
    throw last;
  };
}
