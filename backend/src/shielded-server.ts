/**
 * The server side of the shielded pool (shielded.ts): it indexes the pool's public history, posts the association
 * set (the "postman": which deposits may leave privately) and relays withdrawals so the receiving wallet needs no
 * gas. It holds no one's notes and can't move deposits: every withdrawal is the depositor's own proof, and a
 * depositor can always take a deposit back publicly (ragequit) without this server.
 *
 * Association set policy: a deposit is approved once it is `approveAfterSeconds` old, unless its depositor is on
 * the deny list. The set lists approved labels in deposit order, so it only grows while the deny list holds still.
 */
import { decodeEventLog, encodeFunctionData, getAddress, isAddress, zeroAddress, type Address, type Hex, type Log, type PublicClient } from "viem";
import { z } from "zod";
import type { Sender } from "./chain.ts";
import { RelayError } from "./relayer.ts";
import {
  ENTRYPOINT_ABI,
  NATIVE_ASSET,
  POOL_ABI,
  aspDocument,
  cidOf,
  decodeRelayData,
  relayFeeFor,
  smallestWithdrawal,
  tree,
  withdrawSignals,
  withdrawalContext,
  type PoolEvents,
  type RelayTerms,
  type ShieldedInfo,
} from "./shielded.ts";
export type { ShieldedInfo } from "./shielded.ts";

export interface ShieldedSettings {
  entrypoint: Address;
  pool: Address;
  /** the block the Entrypoint was deployed in: history is read from here */
  fromBlock: bigint;
  /** the postman's key (ASP_POSTMAN role); null: this server doesn't post the association set */
  postmanKey: Hex | null;
  postmanKeyProblem: string | null;
  /** how old a deposit must be before the association set takes it */
  approveAfterSeconds: number;
  /** depositors whose deposits are never approved (lowercase; they can still ragequit) */
  deny: Set<string>;
  /** the relayer's fee: bps of each withdrawal, never under relayMinFee (wei) */
  relayFeeBps: number;
  relayMinFee: bigint;
  /** the most one deposit may be, through this site and its RPC (null: no cap) */
  maxDeposit: bigint | null;
}


const uint = z.string().regex(/^\d{1,78}$/);
export const RelayBodySchema = z.object({
  withdrawal: z.object({
    processooor: z.string().refine(isAddress, "invalid address"),
    data: z.string().regex(/^0x[0-9a-fA-F]*$/).max(2 + 2 * 1024),
  }),
  proof: z.object({
    pA: z.array(uint).length(2),
    pB: z.array(z.array(uint).length(2)).length(2),
    pC: z.array(uint).length(2),
    pubSignals: z.array(uint).length(8),
  }),
  scope: uint,
});
export type RelayBody = z.infer<typeof RelayBodySchema>;

type Dep = PoolEvents["deposits"][number];

function decode(abi: typeof POOL_ABI | typeof ENTRYPOINT_ABI, l: Log): { eventName: string; args: Record<string, unknown> } | null {
  try {
    return decodeEventLog({ abi: abi as never, data: l.data, topics: l.topics }) as unknown as { eventName: string; args: Record<string, unknown> };
  } catch {
    return null;
  }
}

export function createShielded(o: {
  settings: ShieldedSettings;
  chainId: number;
  client: PublicClient;
  /** pays the gas of relayed withdrawals and receives their fees */
  relaySender: Sender | null;
  /** signs updateRoot (holds the ASP_POSTMAN role) */
  postman: Sender | null;
  now?: () => number;
  log?: (line: string) => void;
  /** blocks per getLogs call */
  chunk?: bigint;
}) {
  const s = o.settings;
  const now = o.now ?? (() => Math.floor(Date.now() / 1000));
  const log = o.log ?? ((l: string) => console.log(l));
  const c = o.client;
  const pool = getAddress(s.pool);
  const entrypoint = getAddress(s.entrypoint);

  let scope: bigint | null = null;
  let config: { minDeposit: bigint; vettingFeeBps: number; maxRelayFeeBps: number } | null = null;
  let problem: string | null = "reading the pool";
  let synced: bigint | null = null;
  const ev: PoolEvents = { deposits: [], withdrawals: [], ragequits: [], leaves: [] };
  let onchainRoot: bigint | null = null;
  let onchainCid: string | null = null;
  let aspLabels: bigint[] | null = null;
  /** the association set post on its way, and when it was sent */
  let posting: { hash: Hex; at: number } | null = null;
  const blockTimes = new Map<bigint, number>();
  const relaying = new Set<string>();

  /** one reader at a time: history is applied in order, exactly once */
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn);
    queue = run.catch(() => {});
    return run;
  };

  async function init() {
    const [sc, entry, asset, cfg] = await Promise.all([
      c.readContract({ address: pool, abi: POOL_ABI, functionName: "SCOPE" }),
      c.readContract({ address: pool, abi: POOL_ABI, functionName: "ENTRYPOINT" }),
      c.readContract({ address: pool, abi: POOL_ABI, functionName: "ASSET" }),
      c.readContract({ address: entrypoint, abi: ENTRYPOINT_ABI, functionName: "assetConfig", args: [NATIVE_ASSET] }),
    ]);
    const problems: string[] = [];
    if (getAddress(entry) !== entrypoint) problems.push("the pool belongs to another Entrypoint");
    if (getAddress(asset) !== getAddress(NATIVE_ASSET)) problems.push("the pool isn't a HYPE pool");
    if (getAddress(cfg[0]) !== pool) problems.push("the Entrypoint's HYPE pool is another contract");
    if (problems.length) throw new Error(problems.join("; "));
    scope = sc;
    config = { minDeposit: cfg[1], vettingFeeBps: Number(cfg[2]), maxRelayFeeBps: Number(cfg[3]) };
  }

  async function timeOf(block: bigint): Promise<number> {
    let t = blockTimes.get(block);
    if (t === undefined) {
      t = Number((await c.getBlock({ blockNumber: block })).timestamp);
      blockTimes.set(block, t);
    }
    return t;
  }

  async function logs(from: bigint, to: bigint): Promise<Log[]> {
    const [a, b] = await Promise.all([c.getLogs({ address: pool, fromBlock: from, toBlock: to }), c.getLogs({ address: entrypoint, fromBlock: from, toBlock: to })]);
    return [...a, ...b].sort((x, y) => (x.blockNumber! === y.blockNumber! ? x.logIndex! - y.logIndex! : x.blockNumber! < y.blockNumber! ? -1 : 1));
  }

  /** Read new history up to the latest block. Each range is applied whole or not at all. */
  async function syncNow() {
    if (scope === null) await init();
    const head = await c.getBlockNumber({ cacheTime: 0 });
    let from = synced === null ? s.fromBlock : synced + 1n;
    let step = o.chunk ?? 10_000n;
    while (from <= head) {
      const to = from + step - 1n > head ? head : from + step - 1n;
      let got: Log[];
      try {
        got = await logs(from, to);
      } catch (e) {
        if (step > 100n) {
          step /= 4n; // the node refused the range: ask for less
          continue;
        }
        throw e;
      }
      const deps: Dep[] = [];
      const add: Pick<PoolEvents, "withdrawals" | "ragequits" | "leaves"> = { withdrawals: [], ragequits: [], leaves: [] };
      let root: { root: bigint; cid: string } | null = null;
      for (const l of got) {
        const block = l.blockNumber!;
        if (getAddress(l.address) === pool) {
          const d = decode(POOL_ABI, l);
          if (d?.eventName === "Deposited") {
            const a = d.args as { _depositor: Address; _commitment: bigint; _label: bigint; _value: bigint; _precommitmentHash: bigint };
            deps.push({
              depositor: getAddress(a._depositor),
              commitment: a._commitment.toString(),
              label: a._label.toString(),
              value: a._value.toString(),
              precommitment: a._precommitmentHash.toString(),
              block: Number(block),
              time: await timeOf(block),
            });
          } else if (d?.eventName === "Withdrawn") {
            const a = d.args as { _value: bigint; _spentNullifier: bigint; _newCommitment: bigint };
            add.withdrawals.push({ spentNullifier: a._spentNullifier.toString(), newCommitment: a._newCommitment.toString(), value: a._value.toString(), block: Number(block) });
          } else if (d?.eventName === "Ragequit") {
            const a = d.args as { _commitment: bigint; _label: bigint; _value: bigint };
            add.ragequits.push({ commitment: a._commitment.toString(), label: a._label.toString(), value: a._value.toString(), block: Number(block) });
          } else if (d?.eventName === "LeafInserted") {
            // State.sol emits the tree's size after the insert: the first leaf comes with 1
            const a = d.args as { _index: bigint; _leaf: bigint };
            if (Number(a._index) !== ev.leaves.length + add.leaves.length + 1) throw new Error(`the state tree's leaf ${a._index} arrived out of order`);
            add.leaves.push(a._leaf.toString());
          }
        } else {
          const d = decode(ENTRYPOINT_ABI, l);
          if (d?.eventName === "RootUpdated") root = { root: d.args._root as bigint, cid: d.args._ipfsCID as string };
        }
      }
      ev.deposits.push(...deps);
      ev.withdrawals.push(...add.withdrawals);
      ev.ragequits.push(...add.ragequits);
      ev.leaves.push(...add.leaves);
      if (root) [onchainRoot, onchainCid] = [root.root, root.cid];
      synced = to;
      from = to + 1n;
    }
    aspLabels = explain(onchainRoot);
    problem = null;
  }

  /** the deposits the policy approves now, in deposit order */
  function approved(): bigint[] {
    const t = now();
    return ev.deposits.filter((d) => t - d.time >= s.approveAfterSeconds && !s.deny.has(d.depositor.toLowerCase())).map((d) => BigInt(d.label));
  }

  /** The labels behind an on-chain root: the approved list as it was when that root was posted (a prefix of today's). */
  function explain(root: bigint | null): bigint[] | null {
    if (root === null) return null;
    const all = approved();
    const t = tree([]);
    for (let i = 0; i < all.length; i++) {
      t.insert(all[i]);
      if (t.root === root) return all.slice(0, i + 1);
    }
    return null;
  }

  /** Post the association set if it changed; one post at a time. Doesn't wait for it to land. */
  async function postNow() {
    if (!o.postman || scope === null) return;
    if (posting) {
      const rc = await c.getTransactionReceipt({ hash: posting.hash }).catch(() => null);
      if (rc) {
        if (rc.status !== "success") log(`shielded pool: the association set post reverted (${posting.hash})`);
        posting = null;
      } else if (now() - posting.at < 300) return;
      else posting = null; // dropped: post again
    }
    const labels = approved();
    if (!labels.length) return;
    const root = tree(labels).root;
    if (root === onchainRoot) return;
    const cid = cidOf(new TextEncoder().encode(aspDocument(scope, labels)));
    const hash = await o.postman.send({ to: entrypoint, data: encodeFunctionData({ abi: ENTRYPOINT_ABI, functionName: "updateRoot", args: [root, cid] }) });
    posting = { hash, at: now() };
    log(`shielded pool: posted the association set (${labels.length} deposits, root ${root.toString().slice(0, 10)}…) in ${hash}`);
  }

  /** Read new history, then post the association set if it changed. */
  const tick = () =>
    serial(async () => {
      try {
        await syncNow();
        await postNow();
      } catch (e) {
        problem = `couldn't read the pool: ${(e as Error).message.split("\n")[0]}`;
        log(`shielded pool: ${problem}`);
      }
    });

  function terms(): RelayTerms | null {
    if (!config) return null;
    return { feeBps: Math.min(s.relayFeeBps, config.maxRelayFeeBps), minFee: s.relayMinFee.toString(), maxFeeBps: config.maxRelayFeeBps };
  }

  return {
    tick,
    /** read new history (no post) */
    sync: () => serial(syncNow),
    events: (): PoolEvents => ev,
    info(): ShieldedInfo {
      const t = terms();
      return {
        // once read, the pool stays open through a failed refresh (the problem still shows)
        open: scope !== null && synced !== null,
        problem,
        chainId: o.chainId,
        entrypoint,
        pool,
        scope: scope?.toString() ?? null,
        minDeposit: config?.minDeposit.toString() ?? null,
        maxDeposit: s.maxDeposit?.toString() ?? null,
        vettingFeeBps: config?.vettingFeeBps ?? null,
        approveAfterSeconds: s.approveAfterSeconds,
        relay: o.relaySender && t ? { ...t, address: o.relaySender.address, smallest: smallestWithdrawal(t).toString() } : null,
        asp: onchainRoot === null ? null : { root: onchainRoot.toString(), cid: onchainCid, labels: aspLabels?.map(String) ?? null },
        syncedBlock: synced?.toString() ?? null,
      };
    },
    /** the association set document behind the on-chain root, byte for byte what its CID names */
    aspDocument(): string | null {
      return scope !== null && aspLabels ? aspDocument(scope, aspLabels) : null;
    },

    /** Check a withdrawal and send it through the Entrypoint. The proof itself is checked by a simulation first. */
    async relay(b: RelayBody): Promise<{ txHash: Hex }> {
      const sender = o.relaySender;
      const t = terms();
      if (!sender || !t || scope === null) throw new RelayError(503, "the shielded pool's relayer is not running");
      if (BigInt(b.scope) !== scope) throw new RelayError(400, "wrong pool");
      const w = { processooor: getAddress(b.withdrawal.processooor), data: b.withdrawal.data as Hex };
      if (w.processooor !== entrypoint) throw new RelayError(400, "withdrawals here go through the Entrypoint");
      let d: ReturnType<typeof decodeRelayData>;
      try {
        d = decodeRelayData(w.data);
      } catch {
        throw new RelayError(400, "unreadable withdrawal data");
      }
      if (d.feeRecipient !== getAddress(sender.address)) throw new RelayError(400, `the fee goes to this relayer, ${sender.address}`);
      if (d.recipient === zeroAddress || d.recipient === entrypoint || d.recipient === pool) throw new RelayError(400, "pick a wallet to receive the HYPE");
      const p = withdrawSignals(b.proof.pubSignals.map(BigInt));
      if (p.context !== withdrawalContext(w, scope)) throw new RelayError(400, "the proof is for another withdrawal");
      const need = relayFeeFor(p.value, t);
      if (need === null) throw new RelayError(400, `withdraw at least ${smallestWithdrawal(t)} wei at a time`);
      if (d.relayFeeBPS < need || d.relayFeeBPS > BigInt(t.maxFeeBps)) throw new RelayError(400, `the relay fee for this amount is ${need} bps`);
      const key = p.spentNullifier.toString();
      if (relaying.has(key)) throw new RelayError(409, "this note is already being withdrawn");
      relaying.add(key);
      try {
        const [latest, spent] = await Promise.all([
          c.readContract({ address: entrypoint, abi: ENTRYPOINT_ABI, functionName: "latestRoot" }).catch(() => null),
          c.readContract({ address: pool, abi: POOL_ABI, functionName: "nullifierHashes", args: [p.spentNullifier] }),
        ]);
        if (spent) throw new RelayError(409, "this note was already spent");
        if (latest === null || p.aspRoot !== latest) throw new RelayError(409, "the association set changed: make the proof again");
        const proof = {
          pA: b.proof.pA.map(BigInt) as [bigint, bigint],
          pB: b.proof.pB.map((r) => r.map(BigInt)) as [[bigint, bigint], [bigint, bigint]],
          pC: b.proof.pC.map(BigInt) as [bigint, bigint],
          pubSignals: b.proof.pubSignals.map(BigInt) as [bigint, bigint, bigint, bigint, bigint, bigint, bigint, bigint],
        };
        const args = [w, proof, scope] as const;
        try {
          await c.simulateContract({ account: sender.address, address: entrypoint, abi: ENTRYPOINT_ABI, functionName: "relay", args });
        } catch (e) {
          const why = ((e as { shortMessage?: string }).shortMessage ?? (e as Error).message).split("\n")[0];
          throw new RelayError(400, `the pool refuses this withdrawal: ${why}`);
        }
        const txHash = await sender.send({ to: entrypoint, data: encodeFunctionData({ abi: ENTRYPOINT_ABI, functionName: "relay", args }) });
        // the note stays marked until the withdrawal has landed (or clearly won't), then the index catches up
        void c
          .waitForTransactionReceipt({ hash: txHash, timeout: 300_000, pollingInterval: 2_000 })
          .catch(() => {})
          .finally(() => {
            relaying.delete(key);
            void tick();
          });
        return { txHash };
      } catch (e) {
        relaying.delete(key);
        throw e;
      }
    },

    /** Keep the index (and the association set) current: a tick every `everyMs`. */
    start(everyMs = 15_000) {
      const loop = () => void tick().finally(() => setTimeout(loop, everyMs).unref());
      loop();
    },
  };
}
export type Shielded = ReturnType<typeof createShielded>;
