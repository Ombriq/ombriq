/**
 * Withdrawals from Elysium to HyperEVM, and how to claim them.
 *
 * Leaving Elysium is `withdrawEth(destination)` on ArbSys, which emits `L2ToL1Tx` with the withdrawal's position in
 * Elysium's send tree. Elysium posts its state to its rollup contract on HyperEVM (BoLD assertions); once an
 * assertion is confirmed (after the challenge period, about a day), every withdrawal before its `sendCount` can be
 * claimed with `Outbox.executeTransaction(proof, position, …)` on HyperEVM, which pays the destination. Anyone may
 * send the claim; it only ever pays the destination.
 *
 * The proof comes from Elysium's NodeInterface (`constructOutboxProof(sendCount, position)`), for the send count of
 * the latest confirmed assertion's Elysium block. Checked on mainnet: the proof's root is the root the outbox
 * knows, and the claim simulates as succeeding.
 */
import { hexToBigInt, parseAbi, parseAbiItem, parseEventLogs, slice, type Address, type Hex, type PublicClient } from "viem";

const ARBSYS = "0x0000000000000000000000000000000000000064" as Address;
const NODE_INTERFACE = "0x00000000000000000000000000000000000000C8" as Address;

export const L2_TO_L1 = parseAbiItem(
  "event L2ToL1Tx(address caller, address indexed destination, uint256 indexed hash, uint256 indexed position, uint256 arbBlockNum, uint256 ethBlockNum, uint256 timestamp, uint256 callvalue, bytes data)",
);
const INBOX = parseAbi(["function bridge() view returns (address)"]);
const BRIDGE = parseAbi(["function rollup() view returns (address)"]);
const ROLLUP = parseAbi([
  "function outbox() view returns (address)",
  "function latestConfirmed() view returns (bytes32)",
  "function confirmPeriodBlocks() view returns (uint64)",
  "function getAssertion(bytes32) view returns ((uint64 firstChildBlock, uint64 secondChildBlock, uint64 createdAtBlock, bool isFirstChild, uint8 status, bytes32 configHash))",
]);
const ASSERTION_CREATED = parseAbiItem(
  "event AssertionCreated(bytes32 indexed assertionHash, bytes32 indexed parentAssertionHash, ((bytes32 prevPrevAssertionHash, bytes32 sequencerBatchAcc, (bytes32 wasmModuleRoot, uint256 requiredStake, address challengeManager, uint64 confirmPeriodBlocks, uint64 nextInboxPosition) configData) beforeStateData, ((bytes32[2] bytes32Vals, uint64[2] u64Vals) globalState, uint8 machineStatus, bytes32 endHistoryRoot) beforeState, ((bytes32[2] bytes32Vals, uint64[2] u64Vals) globalState, uint8 machineStatus, bytes32 endHistoryRoot) afterState) assertion, bytes32 afterInboxBatchAcc, uint256 inboxMaxCount, bytes32 wasmModuleRoot, uint256 requiredStake, address challengeManager, uint64 confirmPeriodBlocks)",
);
const NODE = parseAbi(["function constructOutboxProof(uint64 size, uint64 leaf) view returns (bytes32 send, bytes32 root, bytes32[] proof)"]);
export const OUTBOX_ABI = parseAbi([
  "function isSpent(uint256 index) view returns (bool)",
  "function executeTransaction(bytes32[] proof, uint256 index, address l2Sender, address to, uint256 l2Block, uint256 l1Block, uint256 l2Timestamp, uint256 value, bytes data)",
]);

export interface Withdrawal {
  position: string;
  caller: Address;
  destination: Address;
  /** wei of HYPE */
  value: string;
  l2Block: string;
  l1Block: string;
  /** unix seconds on Elysium */
  timestamp: number;
  /** waiting: not in a confirmed assertion yet; claimable: send `claim`; claimed: already paid out */
  status: "waiting" | "claimable" | "claimed";
  /** for a claimable one: the outbox call that pays it out on HyperEVM (chain id 999), from any wallet */
  claim: { outbox: Address; abi: "executeTransaction"; args: [Hex[], string, Address, Address, string, string, string, string, Hex] } | null;
}

export interface ConfirmedState {
  assertion: Hex;
  l2Block: string;
  sendCount: bigint;
  sendRoot: Hex;
}

export function createWithdrawals(o: { l2: PublicClient; l1: PublicClient; inbox: Address; ttlMs?: number; nowMs?: () => number }) {
  const ttl = o.ttlMs ?? 300_000;
  const now = o.nowMs ?? (() => Date.now());
  let addrs: Promise<{ rollup: Address; outbox: Address }> | null = null;
  const contracts = () =>
    (addrs ??= (async () => {
      const bridge = await o.l1.readContract({ address: o.inbox, abi: INBOX, functionName: "bridge" });
      const rollup = await o.l1.readContract({ address: bridge, abi: BRIDGE, functionName: "rollup" });
      const outbox = await o.l1.readContract({ address: rollup, abi: ROLLUP, functionName: "outbox" });
      return { rollup, outbox };
    })().catch((e) => {
      addrs = null;
      throw e;
    }));

  let confirmed: { at: number; p: Promise<ConfirmedState> } | null = null;
  /** The latest confirmed assertion, its Elysium block, and that block's send count (cached a few minutes). */
  function confirmedState(): Promise<ConfirmedState> {
    if (!confirmed || now() - confirmed.at >= ttl) {
      const p = (async () => {
        const { rollup } = await contracts();
        const assertion = await o.l1.readContract({ address: rollup, abi: ROLLUP, functionName: "latestConfirmed" });
        const node = await o.l1.readContract({ address: rollup, abi: ROLLUP, functionName: "getAssertion", args: [assertion] });
        const logs = await o.l1.getLogs({ address: rollup, event: ASSERTION_CREATED, args: { assertionHash: assertion }, fromBlock: node.createdAtBlock, toBlock: node.createdAtBlock });
        if (!logs.length) throw new Error("the confirmed assertion's creation wasn't found");
        const [blockHash, sendRoot] = logs[0].args.assertion!.afterState.globalState.bytes32Vals;
        const block = await o.l2.getBlock({ blockHash });
        // Nitro keeps the block's send count in the first 8 bytes of mixHash
        const sendCount = hexToBigInt(slice(block.mixHash, 0, 8));
        return { assertion, l2Block: block.number.toString(), sendCount, sendRoot };
      })();
      confirmed = { at: now(), p };
      p.catch(() => {
        if (confirmed?.p === p) confirmed = null;
      });
    }
    return confirmed.p;
  }

  /** Every withdrawal a transaction on Elysium started, with its status and, when claimable, the claim call. */
  async function forTx(txHash: Hex): Promise<Withdrawal[]> {
    const receipt = await o.l2.getTransactionReceipt({ hash: txHash });
    const events = parseEventLogs({ abi: [L2_TO_L1], logs: receipt.logs.filter((l) => l.address.toLowerCase() === ARBSYS) });
    if (!events.length) return [];
    const [{ outbox }, state] = await Promise.all([contracts(), confirmedState()]);
    return Promise.all(
      events.map(async (e) => {
        const a = e.args;
        const base = {
          position: a.position.toString(),
          caller: a.caller,
          destination: a.destination,
          value: a.callvalue.toString(),
          l2Block: a.arbBlockNum.toString(),
          l1Block: a.ethBlockNum.toString(),
          timestamp: Number(a.timestamp),
        };
        if (a.position >= state.sendCount) return { ...base, status: "waiting" as const, claim: null };
        if (await o.l1.readContract({ address: outbox, abi: OUTBOX_ABI, functionName: "isSpent", args: [a.position] })) return { ...base, status: "claimed" as const, claim: null };
        const [, root, proof] = await o.l2.readContract({ address: NODE_INTERFACE, abi: NODE, functionName: "constructOutboxProof", args: [state.sendCount, a.position] });
        if (root !== state.sendRoot) throw new Error("the proof doesn't match the confirmed state");
        return {
          ...base,
          status: "claimable" as const,
          claim: {
            outbox,
            abi: "executeTransaction" as const,
            args: [
              [...proof],
              a.position.toString(),
              a.caller,
              a.destination,
              a.arbBlockNum.toString(),
              a.ethBlockNum.toString(),
              a.timestamp.toString(),
              a.callvalue.toString(),
              a.data,
            ],
          } satisfies NonNullable<Withdrawal["claim"]>,
        };
      }),
    );
  }

  return { forTx, confirmedState, contracts };
}
export type Withdrawals = ReturnType<typeof createWithdrawals>;
