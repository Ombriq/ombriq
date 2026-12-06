/**
 * Safe multisigs on Elysium, without a Safe app: Safe{Wallet} doesn't list Elysium, so the site does the three
 * things a team needs itself. Every step is a plain transaction to Safe's own audited contracts (v1.4.1, at their
 * canonical addresses, which Elysium has):
 *
 *   create   the proxy factory deploys a Safe with its owners and threshold
 *   approve  each signer calls approveHash(safeTxHash) on the Safe: the approval is stored on-chain, so nothing
 *            has to be collected or kept by our server, and anyone can check who approved
 *   execute  anyone sends execTransaction with the approvals ("pre-validated" signatures, v = 1)
 *
 * A Safe transaction is shared as a link that carries its full contents (to, value, data, operation, nonce): the
 * hash every signer approves is computed by the Safe itself from those, so a link can't be changed after the fact.
 */
import { decodeEventLog, encodeFunctionData, getAddress, keccak256, toHex, zeroAddress, type Address, type Hex } from "viem";
import { publicClient, sendOnElysium } from "./chain.ts";
import { FACTORY_ABI, PROPOSER_ROLE, ROLE_GRANTED_EVENT, SAFE, SAFE_ABI, TIMELOCK_ABI, timelockGrantProblems } from "./safe-calls.ts";

export * from "./safe-calls.ts";

/** A Safe transaction: a call (operation 0) or a delegatecall (1, only to MultiSendCallOnly here), at a nonce. */
export interface SafeTx {
  safe: Address;
  to: Address;
  value: bigint;
  data: Hex;
  operation: 0 | 1;
  nonce: bigint;
}

// ─────────────────────────── create ───────────────────────────

/** Deploy a Safe with these owners and threshold from the connected wallet (who needn't be an owner). */
export async function createSafe(owners: Address[], threshold: number): Promise<Address> {
  const set = [...new Set(owners.map((o) => getAddress(o)))];
  if (set.length !== owners.length) throw new Error("An owner is listed twice.");
  if (threshold < 1 || threshold > set.length) throw new Error(`The threshold must be between 1 and ${set.length}.`);
  const initializer = encodeFunctionData({
    abi: SAFE_ABI,
    functionName: "setup",
    args: [set, BigInt(threshold), zeroAddress, "0x", SAFE.fallbackHandler, zeroAddress, 0n, zeroAddress],
  });
  const data = encodeFunctionData({ abi: FACTORY_ABI, functionName: "createProxyWithNonce", args: [SAFE.singletonL2, initializer, BigInt(Date.now())] });
  const rc = await sendOnElysium({ to: SAFE.factory, data });
  for (const log of rc.logs) {
    if (log.address.toLowerCase() !== SAFE.factory.toLowerCase()) continue;
    try {
      const ev = decodeEventLog({ abi: FACTORY_ABI, data: log.data, topics: log.topics });
      if (ev.eventName === "ProxyCreation") return getAddress(ev.args.proxy);
    } catch {
      /* not the factory's event */
    }
  }
  throw new Error(`The Safe was created (${rc.transactionHash}) but its address wasn't in the logs: look it up on the explorer.`);
}

// ─────────────────────────── read ───────────────────────────

export interface SafeInfo {
  address: Address;
  owners: Address[];
  threshold: number;
  nonce: bigint;
  version: string | null;
  /** anything that lets someone act for the Safe without its signers (modules, a guard, another singleton) */
  problems: string[];
}

const SENTINEL = "0x0000000000000000000000000000000000000001" as Address;
const GUARD_SLOT = keccak256(toHex("guard_manager.guard.address"));
const HANDLER_SLOT = keccak256(toHex("fallback_manager.handler.address"));
const slotAddress = (v: Hex | undefined) => getAddress(`0x${(v ?? "0x").slice(2).padStart(64, "0").slice(24)}`);

export async function readSafe(safe: Address): Promise<SafeInfo> {
  const c = await publicClient();
  const [owners, threshold, nonce, version, [modules], singleton, guard, handler] = await Promise.all([
    c.readContract({ address: safe, abi: SAFE_ABI, functionName: "getOwners" }),
    c.readContract({ address: safe, abi: SAFE_ABI, functionName: "getThreshold" }),
    c.readContract({ address: safe, abi: SAFE_ABI, functionName: "nonce" }),
    c.readContract({ address: safe, abi: SAFE_ABI, functionName: "VERSION" }).catch(() => null),
    c.readContract({ address: safe, abi: SAFE_ABI, functionName: "getModulesPaginated", args: [SENTINEL, 10n] }),
    c.getStorageAt({ address: safe, slot: "0x0" }).then(slotAddress),
    c.getStorageAt({ address: safe, slot: GUARD_SLOT }).then(slotAddress),
    c.getStorageAt({ address: safe, slot: HANDLER_SLOT }).then(slotAddress),
  ]);
  const problems: string[] = [];
  if (singleton !== getAddress(SAFE.singletonL2)) problems.push(`it runs on ${singleton}, not Safe's own v1.4.1 contract`);
  if (modules.length) problems.push(`modules are enabled (${modules.join(", ")}): they can act without the signers`);
  if (guard !== zeroAddress) problems.push(`a guard is set (${guard})`);
  if (handler !== zeroAddress && handler !== getAddress(SAFE.fallbackHandler)) problems.push(`its fallback handler is ${handler}, not Safe's own`);
  return { address: getAddress(safe), owners: owners.map((o) => getAddress(o)), threshold: Number(threshold), nonce, version, problems };
}

export interface SafeTxState {
  hash: Hex;
  /** owners who approved this hash on-chain */
  approved: Address[];
  /** the Safe's nonce moved past this one: it ran, or another transaction took its place */
  stale: boolean;
}

/** The hash the Safe computes for this transaction, and which owners have approved it. */
export async function safeTxState(tx: SafeTx, info: SafeInfo): Promise<SafeTxState> {
  const c = await publicClient();
  const hash = await c.readContract({
    address: tx.safe,
    abi: SAFE_ABI,
    functionName: "getTransactionHash",
    args: [tx.to, tx.value, tx.data, tx.operation, 0n, 0n, 0n, zeroAddress, zeroAddress, tx.nonce],
  });
  const marks = await Promise.all(info.owners.map((o) => c.readContract({ address: tx.safe, abi: SAFE_ABI, functionName: "approvedHashes", args: [o, hash] })));
  return { hash, approved: info.owners.filter((_, i) => marks[i] !== 0n), stale: info.nonce > tx.nonce };
}

// ─────────────────────────── approve / execute ───────────────────────────

export async function approveSafeTx(safe: Address, hash: Hex) {
  return sendOnElysium({ to: safe, data: encodeFunctionData({ abi: SAFE_ABI, functionName: "approveHash", args: [hash] }) });
}

export async function executeSafeTx(tx: SafeTx, signatures: Hex) {
  const data = encodeFunctionData({
    abi: SAFE_ABI,
    functionName: "execTransaction",
    args: [tx.to, tx.value, tx.data, tx.operation, 0n, 0n, 0n, zeroAddress, zeroAddress, signatures],
  });
  return sendOnElysium({ to: tx.safe, data });
}

// ─────────────────────────── links ───────────────────────────

export function safeTxLink(tx: SafeTx): string {
  const q = new URLSearchParams({ safe: tx.safe, to: tx.to, value: tx.value.toString(), data: tx.data, op: String(tx.operation), nonce: tx.nonce.toString() });
  return `${location.origin}/safe?${q}`;
}

export function safeTxFromQuery(q: URLSearchParams): SafeTx | null {
  const safe = q.get("safe");
  const to = q.get("to");
  const data = q.get("data");
  const nonce = q.get("nonce");
  if (!safe || !to || !data || nonce === null) return null;
  try {
    const op = q.get("op") === "1" ? 1 : 0;
    if (!/^0x([0-9a-fA-F]{2})*$/.test(data) || !/^\d+$/.test(nonce)) return null;
    return { safe: getAddress(safe), to: getAddress(to), value: BigInt(q.get("value") ?? "0"), data: data as Hex, operation: op, nonce: BigInt(nonce) };
  } catch {
    return null;
  }
}

// ─────────────────────────── the fee timelock ───────────────────────────

/**
 * FeeTimelock as deployed on Elysium (DEPLOYMENTS.md): its address, the block it was deployed in and the hash of
 * its code. The handover steps only go ahead for this contract.
 */
export const FEE_TIMELOCK: { address: Address; deployBlock: bigint; codeHash: Hex } | null = {
  address: "0xa6a22940945F1940Cab4E9AbE3a733735AC6e022",
  deployBlock: 18247822n,
  codeHash: "0xecb6ca67be45ff9f284493acebe1960f631b1156d91bf6bc7e9ccb86a9aef081",
};

/**
 * Everything that stops the handover to `timelock` with `safe` as its proposer; empty when it can go ahead. Checks,
 * on-chain: it is the FeeTimelock built into the site (address and code), its wait is still 0, and every role it
 * ever granted is one the handover expects (the Safe proposes and cancels, anyone executes, nobody else).
 */
export async function timelockProblems(timelock: Address, safe: Address): Promise<{ problems: string[]; minDelay: number }> {
  const pin = FEE_TIMELOCK;
  if (!pin) return { problems: ["the timelock isn't built into this site yet"], minDelay: -1 };
  if (getAddress(timelock) !== getAddress(pin.address)) return { problems: [`the server names ${timelock} as the timelock, not the one built into this site (${pin.address})`], minDelay: -1 };
  const c = await publicClient();
  const [code, minDelay, proposes, latest] = await Promise.all([
    c.getCode({ address: timelock }),
    c.readContract({ address: timelock, abi: TIMELOCK_ABI, functionName: "getMinDelay" }),
    c.readContract({ address: timelock, abi: TIMELOCK_ABI, functionName: "hasRole", args: [PROPOSER_ROLE, safe] }),
    c.getBlockNumber(),
  ]);
  const problems: string[] = [];
  if (!code || keccak256(code) !== pin.codeHash) problems.push("its code isn't FeeTimelock's");
  if (!proposes) problems.push("this Safe isn't its proposer");
  // every role it ever granted, from its deploy block on, in steps the RPC accepts
  const grants: { role: Hex; account: Address }[] = [];
  const STEP = 5_000n;
  for (let from = pin.deployBlock; from <= latest; from += STEP) {
    const to = from + STEP - 1n > latest ? latest : from + STEP - 1n;
    const logs = await c.getLogs({ address: timelock, event: ROLE_GRANTED_EVENT, fromBlock: from, toBlock: to });
    for (const l of logs) grants.push({ role: l.args.role as Hex, account: getAddress(l.args.account as Address) });
  }
  problems.push(...timelockGrantProblems(grants, timelock, safe));
  return { problems, minDelay: Number(minDelay) };
}
