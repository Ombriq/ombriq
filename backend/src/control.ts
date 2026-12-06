/**
 * Who controls what, read live from the chain: the escrow (no owner), the fee vault's owner and keeper,
 * the Safe multisig's signers and threshold, the timelock in front of the vault (when there is one) and every
 * change it has queued, the burn route, and what the vault holds. Nothing here comes from our database.
 */
import { decodeEventLog, getAddress, keccak256, parseAbi, toHex, zeroAddress, type Address, type Hex, type PublicClient } from "viem";

const SCHEDULED_ABI = parseAbi(["event CallScheduled(bytes32 indexed id, uint256 indexed index, address target, uint256 value, bytes data, bytes32 predecessor, uint256 delay)"]);

const VAULT_ABI = parseAbi([
  "function owner() view returns (address)",
  "function keeper() view returns (address)",
  "function pendingOwner() view returns (address)",
  "function adapter() view returns (address)",
  "function pendingAdapter() view returns (address)",
  "function pendingAdapterEta() view returns (uint256)",
  "function totalBurned() view returns (uint256)",
  "function balances() view returns (uint256 hype, uint256 quote)",
]);
const SAFE_ABI = parseAbi(["function getThreshold() view returns (uint256)", "function getOwners() view returns (address[])", "function VERSION() view returns (string)"]);
const TL_ABI = parseAbi(["function hasRole(bytes32 role, address account) view returns (bool)", "function getMinDelay() view returns (uint256)", "function isOperationPending(bytes32) view returns (bool)", "function getTimestamp(bytes32) view returns (uint256)"]);
const ERC20 = parseAbi(["function balanceOf(address) view returns (uint256)"]);
const PROPOSER_ROLE = keccak256(toHex("PROPOSER_ROLE"));
const DEAD = "0x000000000000000000000000000000000000dEaD";

/** What each queued call does, for the known vault and timelock functions. */
const LABELS: Record<string, string> = {
  "0x748747e6": "change the keeper",
  "0xf2fde38b": "hand the vault to a new owner",
  "0x79ba5097": "accept vault ownership",
  "0x178cc54d": "queue a new burn route",
  "0x463e0edc": "switch on the queued burn route",
  "0x64d62353": "change the timelock delay",
  "0x2f2ff15d": "grant a timelock role",
  "0xd547741f": "revoke a timelock role",
};

export interface QueuedChange {
  id: Hex;
  target: Address;
  selector: string;
  label: string;
  /** unix seconds; executable from then, by anyone */
  readyAt: number;
}

export interface ControlReport {
  escrow: { address: Address | null; owner: null; note: string };
  vault: {
    address: Address;
    owner: Address;
    ownerKind: "safe" | "timelock" | "account" | "contract";
    keeper: Address;
    keeperKind: "safe" | "timelock" | "account" | "contract";
    pendingOwner: Address | null;
    route: { active: Address | null; pending: Address | null; pendingEta: number };
    holds: { hype: string; kntq: string };
    totalBurned: string;
  };
  safe: { address: Address; threshold: number; signers: { address: Address }[]; version: string | null } | null;
  timelock: { address: Address; minDelay: number; queued: QueuedChange[]; queuedKnown: boolean } | null;
  burnedAtDead: string | null;
  updatedAt: number;
}

export interface ControlDeps {
  client: PublicClient;
  vault: Address;
  escrow: Address | null;
  token: Address | null;
  /** the Safe multisig (TEAM_SAFE_ADDRESS): shown as the vault's Safe when it is the proposer of the timelock that owns the vault */
  teamSafe?: Address | null;
  /** CallScheduled ids of a timelock (e.g. from the explorer's logs); queued changes are checked on-chain */
  scheduledIds?: (timelock: Address) => Promise<{ id: Hex; target: Address; data: Hex }[]>;
  /** how long a page view waits for the timelock queue (default 8 s) */
  queueBudgetMs?: number;
  now: () => number;
}

async function kindOf(client: PublicClient, a: Address): Promise<"safe" | "timelock" | "account" | "contract"> {
  const code = await client.getCode({ address: a }).catch(() => undefined);
  if (!code || code === "0x") return "account";
  const isSafe = await client.readContract({ address: a, abi: SAFE_ABI, functionName: "getThreshold" }).then(() => true, () => false);
  if (isSafe) return "safe";
  const isTl = await client.readContract({ address: a, abi: TL_ABI, functionName: "getMinDelay" }).then(() => true, () => false);
  return isTl ? "timelock" : "contract";
}

async function readSafe(client: PublicClient, a: Address) {
  const [threshold, owners, version] = await Promise.all([
    client.readContract({ address: a, abi: SAFE_ABI, functionName: "getThreshold" }),
    client.readContract({ address: a, abi: SAFE_ABI, functionName: "getOwners" }),
    client.readContract({ address: a, abi: SAFE_ABI, functionName: "VERSION" }).catch(() => null),
  ]);
  return { address: a, threshold: Number(threshold), signers: owners.map((o) => ({ address: getAddress(o) })), version };
}

export async function readControl(d: ControlDeps): Promise<ControlReport> {
  const c = d.client;
  const v = d.vault;
  const [owner, keeper, pendingOwner, active, pending, eta, burned, [hype, kntq], dead] = await Promise.all([
    c.readContract({ address: v, abi: VAULT_ABI, functionName: "owner" }),
    c.readContract({ address: v, abi: VAULT_ABI, functionName: "keeper" }),
    c.readContract({ address: v, abi: VAULT_ABI, functionName: "pendingOwner" }),
    c.readContract({ address: v, abi: VAULT_ABI, functionName: "adapter" }),
    c.readContract({ address: v, abi: VAULT_ABI, functionName: "pendingAdapter" }),
    c.readContract({ address: v, abi: VAULT_ABI, functionName: "pendingAdapterEta" }),
    c.readContract({ address: v, abi: VAULT_ABI, functionName: "totalBurned" }),
    c.readContract({ address: v, abi: VAULT_ABI, functionName: "balances" }),
    d.token ? c.readContract({ address: d.token, abi: ERC20, functionName: "balanceOf", args: [DEAD] }) : Promise.resolve(null),
  ]);
  const [ownerKind, keeperKind] = await Promise.all([kindOf(c, owner), kindOf(c, keeper)]);

  // the Safe behind the vault: the owner itself, or the keeper when a timelock owns the vault
  let safeAddr = ownerKind === "safe" ? owner : keeperKind === "safe" ? keeper : null;
  // or the Safe that proposes to the timelock owning the vault (checked on the timelock, not taken on trust)
  if (!safeAddr && ownerKind === "timelock" && d.teamSafe) {
    const proposes = await c.readContract({ address: owner, abi: TL_ABI, functionName: "hasRole", args: [PROPOSER_ROLE, d.teamSafe] }).catch(() => false);
    if (proposes) safeAddr = d.teamSafe;
  }
  const safe = safeAddr ? await readSafe(c, safeAddr) : null;

  let timelock: ControlReport["timelock"] = null;
  if (ownerKind === "timelock") {
    const minDelay = Number(await c.readContract({ address: owner, abi: TL_ABI, functionName: "getMinDelay" }));
    let queued: QueuedChange[] = [];
    let queuedKnown = false;
    if (d.scheduledIds) {
      try {
        // a time budget: a slow explorer or RPC scan reports the queue as unknown instead of hanging the page
        const scheduled = await withTimeout(d.scheduledIds(owner), d.queueBudgetMs ?? 8_000);
        const seen = new Set<string>();
        for (const s of scheduled) {
          if (seen.has(s.id)) continue;
          seen.add(s.id);
          const [isPending, ts] = await Promise.all([
            c.readContract({ address: owner, abi: TL_ABI, functionName: "isOperationPending", args: [s.id] }),
            c.readContract({ address: owner, abi: TL_ABI, functionName: "getTimestamp", args: [s.id] }),
          ]);
          if (!isPending) continue;
          const selector = s.data.slice(0, 10).toLowerCase();
          queued.push({ id: s.id, target: getAddress(s.target), selector, label: LABELS[selector] ?? "other call", readyAt: Number(ts) });
        }
        queued = queued.sort((a, b) => a.readyAt - b.readyAt);
        queuedKnown = true;
      } catch {
        queuedKnown = false;
      }
    }
    timelock = { address: owner, minDelay, queued, queuedKnown };
  }

  return {
    escrow: { address: d.escrow, owner: null, note: "No owner, admin, pause or upgrade: there is no function to call." },
    vault: {
      address: v,
      owner,
      ownerKind,
      keeper,
      keeperKind,
      pendingOwner: pendingOwner === zeroAddress ? null : pendingOwner,
      route: { active: active === zeroAddress ? null : active, pending: pending === zeroAddress ? null : pending, pendingEta: Number(eta) },
      holds: { hype: hype.toString(), kntq: kntq.toString() },
      totalBurned: burned.toString(),
    },
    safe,
    timelock,
    burnedAtDead: dead === null ? null : dead.toString(),
    updatedAt: d.now(),
  };
}

/**
 * CallScheduled events of a timelock from Blockscout's API (no log-range limits). Topic0 is
 * keccak256("CallScheduled(bytes32,uint256,address,uint256,bytes,bytes32,uint256)").
 */
type Scheduled = { id: Hex; target: Address; data: Hex };

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p, new Promise<T>((_, rej) => (t = setTimeout(() => rej(new Error(`timed out after ${ms} ms`)), ms)))]).finally(() => clearTimeout(t));
}
type LogsClient = Pick<PublicClient, "getBlockNumber" | "getLogs">;

/** Where an incremental log scan got to, so a restart doesn't rescan from the start. */
export interface ScanStore {
  get(key: string): { scanned: string; found: Scheduled[] } | null;
  set(key: string, v: { scanned: string; found: Scheduled[] }): void;
}
export const memoryScanStore = (): ScanStore => {
  const m = new Map<string, { scanned: string; found: Scheduled[] }>();
  return { get: (k) => m.get(k) ?? null, set: (k, v) => void m.set(k, v) };
};

/**
 * CallScheduled events read straight from RPC nodes (no explorer needed), from `fromBlock` onward, in
 * small block ranges (public nodes cap eth_getLogs at about 1,000 blocks). Incremental: each call only
 * reads blocks not yet scanned, at most `maxChunks` ranges; until it has caught up with the chain head
 * it throws, so the caller reports the queue as unknown instead of showing a partial one.
 */
/**
 * The block a contract was created in: a binary search on its code at past blocks (the node must serve historical
 * state, as Elysium's does). Scanning a contract's logs from here instead of block 0 saves millions of blocks.
 */
export async function creationBlock(c: { getCode(a: { address: Address; blockNumber?: bigint }): Promise<Hex | undefined>; getBlockNumber(): Promise<bigint> }, address: Address): Promise<bigint> {
  let hi = await c.getBlockNumber();
  if (!(await c.getCode({ address, blockNumber: hi }))) throw new Error(`no contract at ${address}`);
  let lo = 0n;
  // invariant: no code at lo - 1 (or lo is 0), code at hi
  while (lo < hi) {
    const mid = (lo + hi) / 2n;
    if (await c.getCode({ address, blockNumber: mid })) hi = mid;
    else lo = mid + 1n;
  }
  return hi;
}

export function rpcScheduled(nodes: LogsClient[], fromBlock: bigint | ((tl: Address) => Promise<bigint>), opts: { span?: bigint; maxChunks?: number; store?: ScanStore; callMs?: number; budgetMs?: number } = {}) {
  const span = opts.span ?? 1_000n;
  const maxChunks = opts.maxChunks ?? 50;
  const store = opts.store ?? memoryScanStore();
  const running = new Map<string, Promise<Scheduled[]>>();
  const scan = async (tl: Address): Promise<Scheduled[]> => {
    const key = tl.toLowerCase();
    const deadline = Date.now() + (opts.budgetMs ?? 60_000);
    // each call is bounded; on failure the same call goes to the next node, so one slow node can't stall the scan
    const ask = async <T>(what: string, f: (c: LogsClient) => Promise<T>): Promise<T> => {
      const errs: string[] = [];
      for (const c of nodes) {
        try {
          return await withTimeout(f(c), opts.callMs ?? 8_000);
        } catch (e) {
          const msg = e instanceof Error ? e.message : String(e);
          errs.push(msg.split(/\r?\n/)[0].slice(0, 120));
        }
      }
      throw new Error(`${what} failed on every node: ${errs.join(" | ")}`);
    };
    const head = await ask("eth_blockNumber", (c) => c.getBlockNumber());
    const saved = store.get(key);
    let from = saved ? BigInt(saved.scanned) + 1n : typeof fromBlock === "function" ? await fromBlock(tl) : fromBlock;
    const got = [...(saved?.found ?? [])];
    for (let i = 0; from <= head; i++) {
      if (i >= maxChunks || Date.now() > deadline) throw new Error(`still indexing the timelock queue (block ${from} of ${head})`);
      const to = from + span - 1n < head ? from + span - 1n : head;
      const a = from;
      const logs = await ask(`eth_getLogs ${a}-${to}`, (c) => c.getLogs({ address: tl, event: SCHEDULED_ABI[0], fromBlock: a, toBlock: to }));
      for (const l of logs) if (l.args.id && l.args.target && l.args.data) got.push({ id: l.args.id, target: getAddress(l.args.target), data: l.args.data });
      store.set(key, { scanned: to.toString(), found: got });
      from = to + 1n;
    }
    return got;
  };
  // one scan at a time: a page view and the background catch-up never read the same ranges twice
  return (tl: Address): Promise<Scheduled[]> => {
    const k = tl.toLowerCase();
    let p = running.get(k);
    if (!p) {
      p = scan(tl).finally(() => running.delete(k));
      running.set(k, p);
    }
    return p;
  };
}

/** The first reader that answers (e.g. the explorer, then RPC logs). */
export function firstScheduled(...readers: ((tl: Address) => Promise<Scheduled[]>)[]) {
  return async (tl: Address): Promise<Scheduled[]> => {
    let lastErr: unknown = new Error("no reader");
    for (const r of readers) {
      try {
        return await r(tl);
      } catch (e) {
        lastErr = e;
      }
    }
    throw lastErr;
  };
}

export function blockscoutScheduled(explorerApi: string, fetchJson: (url: string) => Promise<unknown> = (u) => fetch(u, { signal: AbortSignal.timeout(6_000) }).then((r) => r.json())) {
  const TOPIC = "0x4cf4410cc57040e44862ef0f45f3dd5a5e02db8eb8add648d4b0e236f1d07dca";
  return async (tl: Address) => {
    const out: { id: Hex; target: Address; data: Hex }[] = [];
    let url: string | null = `${explorerApi}/api/v2/addresses/${tl}/logs`;
    // (a bot-check page instead of JSON throws in fetchJson, so the caller falls back to RPC logs)
    for (let page = 0; url && page < 10; page++) {
      const j = (await fetchJson(url)) as { items?: { topics?: (string | null)[]; data?: string }[]; next_page_params?: Record<string, string> | null };
      for (const it of j.items ?? []) {
        if ((it.topics?.[0] ?? "").toLowerCase() !== TOPIC) continue;
        // the raw log is the source of truth; the explorer's decoding is not always there
        try {
          const ev = decodeEventLog({ abi: SCHEDULED_ABI, data: it.data as Hex, topics: it.topics!.filter((t): t is string => !!t) as [Hex, ...Hex[]] });
          out.push({ id: ev.args.id, target: getAddress(ev.args.target), data: ev.args.data });
        } catch {
          /* not a well-formed CallScheduled: skip it */
        }
      }
      url = j.next_page_params ? `${explorerApi}/api/v2/addresses/${tl}/logs?${new URLSearchParams(j.next_page_params)}` : null;
    }
    return out;
  };
}
