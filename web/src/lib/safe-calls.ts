/** Safe v1.4.1 on Elysium: addresses, ABIs and the calldata the Safe multisig page builds. Pure: no wallet, no network. */
import { decodeFunctionData, encodeAbiParameters, encodeFunctionData, encodePacked, formatEther, getAddress, keccak256, parseAbi, toHex, type Address, type Hex } from "viem";

export const SAFE = {
  factory: "0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67" as Address,
  singletonL2: "0x29fcB43b46531BcA003ddC8FCB67FFE91900C762" as Address,
  fallbackHandler: "0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99" as Address,
  multiSendCallOnly: "0x9641d764fc13c8B624c04430C7356C1C7C8102e2" as Address,
};

export const SAFE_ABI = parseAbi([
  "function setup(address[] _owners, uint256 _threshold, address to, bytes data, address fallbackHandler, address paymentToken, uint256 payment, address paymentReceiver)",
  "function getOwners() view returns (address[])",
  "function getThreshold() view returns (uint256)",
  "function nonce() view returns (uint256)",
  "function VERSION() view returns (string)",
  "function getModulesPaginated(address start, uint256 pageSize) view returns (address[] array, address next)",
  "function approvedHashes(address, bytes32) view returns (uint256)",
  "function approveHash(bytes32 hashToApprove)",
  "function getTransactionHash(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, uint256 _nonce) view returns (bytes32)",
  "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)",
]);
export const FACTORY_ABI = parseAbi([
  "function createProxyWithNonce(address _singleton, bytes initializer, uint256 saltNonce) returns (address proxy)",
  "event ProxyCreation(address indexed proxy, address singleton)",
]);
const MULTISEND_ABI = parseAbi(["function multiSend(bytes transactions) payable"]);
export const TIMELOCK_ABI = parseAbi([
  "function schedule(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt, uint256 delay)",
  "function execute(address target, uint256 value, bytes payload, bytes32 predecessor, bytes32 salt) payable",
  "function updateDelay(uint256 newDelay)",
  "function getMinDelay() view returns (uint256)",
  "function hashOperation(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt) view returns (bytes32)",
  "function hasRole(bytes32 role, address account) view returns (bool)",
  "function isOperationPending(bytes32 id) view returns (bool)",
  "function isOperationReady(bytes32 id) view returns (bool)",
  "function isOperationDone(bytes32 id) view returns (bool)",
  "function getTimestamp(bytes32 id) view returns (uint256)",
]);
export const PROPOSER_ROLE = keccak256(toHex("PROPOSER_ROLE"));
const ZERO32 = `0x${"0".repeat(64)}` as Hex;

/**
 * The signatures for execTransaction: one pre-validated entry (r = owner, s = 0, v = 1) per approving owner, in
 * ascending address order as the Safe requires, `threshold` of them. The sender counts as approved without a
 * transaction of their own when they are an owner.
 */
export function approvalSignatures(approved: Address[], threshold: number, sender?: Address | null): Hex {
  const set = new Map(approved.map((a) => [a.toLowerCase(), a]));
  if (sender && !set.has(sender.toLowerCase())) set.set(sender.toLowerCase(), sender);
  const sorted = [...set.keys()].sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1)).slice(0, threshold);
  if (sorted.length < threshold) throw new Error(`${sorted.length} of ${threshold} approvals so far.`);
  return `0x${sorted.map((a) => encodeAbiParameters([{ type: "address" }, { type: "bytes32" }], [getAddress(a), ZERO32]).slice(2) + "01").join("")}` as Hex;
}

// ─────────────────────────── batches and the timelock ───────────────────────────

/** Several calls as one Safe transaction: a delegatecall to MultiSendCallOnly (which refuses nested delegatecalls). */
export function batch(calls: { to: Address; value?: bigint; data: Hex }[]): { to: Address; data: Hex; operation: 1 } {
  const packed = calls.map((c) => {
    const len = BigInt((c.data.length - 2) / 2);
    return encodePacked(["uint8", "address", "uint256", "uint256", "bytes"], [0, c.to, c.value ?? 0n, len, c.data]).slice(2);
  });
  return { to: SAFE.multiSendCallOnly, data: encodeFunctionData({ abi: MULTISEND_ABI, functionName: "multiSend", args: [`0x${packed.join("")}`] }), operation: 1 };
}

/** schedule() and execute() of one call through the timelock, with no wait (only while its delay is still 0). */
function throughTimelockNow(timelock: Address, target: Address, data: Hex) {
  return [
    { to: timelock, data: encodeFunctionData({ abi: TIMELOCK_ABI, functionName: "schedule", args: [target, 0n, data, ZERO32, ZERO32, 0n] }) },
    { to: timelock, data: encodeFunctionData({ abi: TIMELOCK_ABI, functionName: "execute", args: [target, 0n, data, ZERO32, ZERO32] }) },
  ];
}

/**
 * The handover, in one Safe transaction: the timelock accepts the vault (its owner has already offered it), then
 * raises its own delay. Until this runs the timelock's delay is 0 and only the Safe can propose; after it, every
 * change to the vault waits `delaySeconds` in public.
 */
export function handoverBatch(timelock: Address, vault: Address, delaySeconds: number) {
  const accept = encodeFunctionData({ abi: parseAbi(["function acceptOwnership()"]), functionName: "acceptOwnership" });
  const delay = encodeFunctionData({ abi: TIMELOCK_ABI, functionName: "updateDelay", args: [BigInt(delaySeconds)] });
  return batch([...throughTimelockNow(timelock, vault, accept), ...throughTimelockNow(timelock, timelock, delay)]);
}

/** Queue one call to `target` through the timelock: it can run (by anyone) once `delay` has passed. */
export function scheduleCall(timelock: Address, target: Address, data: Hex, delay: bigint, salt: Hex = ZERO32) {
  return { to: timelock, data: encodeFunctionData({ abi: TIMELOCK_ABI, functionName: "schedule", args: [target, 0n, data, ZERO32, salt, delay] }), operation: 0 as const };
}


// ─────────────────────────── reading a Safe transaction ───────────────────────────

const VAULT_ABI = parseAbi([
  "function setKeeper(address k)",
  "function queueAdapter(address a)",
  "function applyAdapter()",
  "function transferOwnership(address o)",
  "function acceptOwnership()",
]);
const SAFE_ADMIN_ABI = parseAbi([
  "function addOwnerWithThreshold(address owner, uint256 _threshold)",
  "function removeOwner(address prevOwner, address owner, uint256 _threshold)",
  "function changeThreshold(uint256 _threshold)",
]);
const TIMELOCK_WRITE_ABI = parseAbi([
  "function schedule(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt, uint256 delay)",
  "function execute(address target, uint256 value, bytes payload, bytes32 predecessor, bytes32 salt) payable",
  "function updateDelay(uint256 newDelay)",
  "function cancel(bytes32 id)",
]);

/** The addresses a description names: each call is read only against the contract it is actually sent to. */
export interface Named {
  vault?: Address | null;
  timelock?: Address | null;
  safe?: Address | null;
  owners?: readonly Address[];
}
export interface Call {
  to: Address;
  value: bigint;
  data: Hex;
}
/**
 * One call in words. `ok`: a call this page builds, read in full. `unknown`: not one of ours; the signer has to
 * check the target and calldata themselves. `danger`: never approve (it could hand over the Safe, the timelock or
 * their funds).
 */
export interface CallLine {
  text: string;
  call: Call;
  level: "ok" | "unknown" | "danger";
}

const same = (a?: string | null, b?: string | null) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const hype = (wei: bigint) => `${formatEther(wei)} HYPE`;
const hours = (s: bigint) => (s === 0n ? "no wait" : s % 86400n === 0n ? `${s / 86400n} days` : `${Number(s) / 3600} h`);

/** An address in full (checksummed), with what it is when it's one of the Safe's own. */
export function label(a: Address, n: Named): string {
  const full = getAddress(a);
  if (same(a, n.vault)) return `the fee vault ${full}`;
  if (same(a, n.timelock)) return `the timelock ${full}`;
  if (same(a, n.safe)) return `this Safe ${full}`;
  if (n.owners?.some((o) => same(o, a))) return `signer ${full}`;
  if (same(a, SAFE.multiSendCallOnly)) return `MultiSendCallOnly ${full}`;
  return full;
}

/** Describe one call, against the contract it is sent to; `prefix` says how it gets there (e.g. through the timelock). */
export function describeCall(c: Call, n: Named, prefix = ""): CallLine[] {
  const valueNote = c.value > 0n ? `, sending ${hype(c.value)}` : "";
  const one = (text: string, level: CallLine["level"]): CallLine[] => [{ text: `${prefix}${text}${valueNote}`, call: c, level: c.value > 0n ? "danger" : level }];
  if (c.data === "0x" || c.data.length < 10) return one(`a plain call to ${label(c.to, n)}`, "danger");

  if (same(c.to, n.timelock)) {
    try {
      const d = decodeFunctionData({ abi: TIMELOCK_WRITE_ABI, data: c.data });
      switch (d.functionName) {
        case "schedule": {
          const [target, value, inner, , , delay] = d.args;
          return describeCall({ to: target, value, data: inner }, n, `${prefix}queue in the timelock (${delay === 0n ? "no wait" : `runs after ${hours(delay)}`}): `).map((l) => (c.value > 0n ? { ...l, level: "danger" as const } : l));
        }
        case "execute": {
          const [target, value, inner] = d.args;
          return describeCall({ to: target, value, data: inner }, n, `${prefix}run through the timelock: `).map((l) => (c.value > 0n ? { ...l, level: "danger" as const } : l));
        }
        case "updateDelay":
          return one(`set the timelock's wait to ${hours(d.args[0])}`, d.args[0] < 86400n ? "unknown" : "ok");
        case "cancel":
          return one(`cancel the queued timelock operation ${d.args[0]}`, "ok");
      }
    } catch {
      /* not one of ours */
    }
    return one(`a call to the timelock that this page never makes (${c.data.slice(0, 10)}): it could change who controls the timelock`, "danger");
  }

  if (same(c.to, n.safe)) {
    try {
      const d = decodeFunctionData({ abi: SAFE_ADMIN_ABI, data: c.data });
      switch (d.functionName) {
        case "addOwnerWithThreshold":
          return one(`add signer ${getAddress(d.args[0])}, then ${d.args[1]} signatures needed`, "ok");
        case "removeOwner":
          return one(`remove signer ${getAddress(d.args[1])}, then ${d.args[2]} signatures needed`, "ok");
        case "changeThreshold":
          return one(`need ${d.args[0]} signatures from now on`, "ok");
      }
    } catch {
      /* not one of ours */
    }
    return one(`a change to this Safe's own settings that this page never makes (${c.data.slice(0, 10)}): modules, guards, handlers or swapped signers can hand the Safe to someone else`, "danger");
  }

  if (same(c.to, n.vault)) {
    try {
      const d = decodeFunctionData({ abi: VAULT_ABI, data: c.data });
      switch (d.functionName) {
        case "setKeeper":
          return one(`make ${getAddress(d.args[0])} the keeper of the fee vault`, "ok");
        case "queueAdapter":
          return one(`queue ${getAddress(d.args[0])} as the fee vault's burn route (it waits 2 days)`, "ok");
        case "applyAdapter":
          return one("switch on the fee vault's queued burn route", "ok");
        case "transferOwnership": {
          const to = d.args[0];
          return one(`offer the fee vault to ${label(to, n)}`, same(to, n.timelock) || same(to, n.safe) ? "ok" : "unknown");
        }
        case "acceptOwnership":
          return one("take ownership of the fee vault", "ok");
      }
    } catch {
      /* not one of ours */
    }
  }
  return one(`call ${c.data.slice(0, 10)} on ${label(c.to, n)}: not a call this page builds`, "unknown");
}

/** The calls packed in a MultiSendCallOnly batch (each must be a plain call: the contract refuses delegatecalls). */
export function unpackBatch(data: Hex): (Call & { operation: number })[] {
  const { args } = decodeFunctionData({ abi: MULTISEND_ABI, data });
  const b = (args[0] as Hex).slice(2);
  const out: (Call & { operation: number })[] = [];
  let i = 0;
  while (i < b.length) {
    if (b.length - i < 170) throw new Error("truncated batch");
    const operation = Number.parseInt(b.slice(i, i + 2), 16);
    const to = getAddress(`0x${b.slice(i + 2, i + 42)}`);
    const value = BigInt(`0x${b.slice(i + 42, i + 106)}`);
    const len = Number(BigInt(`0x${b.slice(i + 106, i + 170)}`)) * 2;
    if (b.length - i - 170 < len) throw new Error("truncated batch");
    out.push({ operation, to, value, data: `0x${b.slice(i + 170, i + 170 + len)}` as Hex });
    i += 170 + len;
  }
  return out;
}

/** Everything a Safe transaction does, call by call, with the worst level it reaches. */
export function describeSafeTx(tx: { to: Address; value: bigint; data: Hex; operation: 0 | 1 }, n: Named): { lines: CallLine[]; level: CallLine["level"]; problem: string | null } {
  const worst = (lines: CallLine[]) => (lines.some((l) => l.level === "danger") ? "danger" : lines.some((l) => l.level === "unknown") ? "unknown" : "ok");
  if (tx.operation === 1) {
    if (!same(tx.to, SAFE.multiSendCallOnly))
      return { lines: [], level: "danger", problem: `A delegatecall to ${getAddress(tx.to)}: that contract would run with the Safe's full power. Don't approve this.` };
    if (tx.value > 0n) return { lines: [], level: "danger", problem: `A batch that also sends ${hype(tx.value)}. Don't approve it.` };
    let calls: (Call & { operation: number })[];
    try {
      calls = unpackBatch(tx.data);
    } catch {
      return { lines: [], level: "danger", problem: "A batch that couldn't be read. Don't approve it." };
    }
    if (!calls.length) return { lines: [], level: "danger", problem: "An empty batch. Don't approve it." };
    if (calls.some((c) => c.operation !== 0)) return { lines: [], level: "danger", problem: "A batch with a delegatecall inside. Don't approve it." };
    const lines = calls.flatMap((c) => describeCall(c, n));
    return { lines, level: worst(lines), problem: null };
  }
  const lines = describeCall(tx, n);
  return { lines, level: worst(lines), problem: null };
}

// ─────────────────────────── checking the timelock ───────────────────────────

export const TIMELOCK_ROLES = {
  admin: ZERO32,
  proposer: PROPOSER_ROLE,
  executor: keccak256(toHex("EXECUTOR_ROLE")),
  canceller: keccak256(toHex("CANCELLER_ROLE")),
} as const;
export const ROLE_GRANTED_EVENT = parseAbi(["event RoleGranted(bytes32 indexed role, address indexed account, address indexed sender)"])[0];

/**
 * Is this the timelock the handover expects? Given every RoleGranted it has emitted since it was deployed: the
 * timelock administers itself, the Safe is its only proposer and canceller, anyone may execute, and nobody else
 * was ever given a role. Empty when it is.
 */
export function timelockGrantProblems(grants: { role: Hex; account: Address }[], timelock: Address, safe: Address): string[] {
  const expected = [
    { role: TIMELOCK_ROLES.admin, account: timelock, what: "the timelock administers itself" },
    { role: TIMELOCK_ROLES.proposer, account: safe, what: "the Safe proposes" },
    { role: TIMELOCK_ROLES.canceller, account: safe, what: "the Safe can cancel" },
    { role: TIMELOCK_ROLES.executor, account: "0x0000000000000000000000000000000000000000" as Address, what: "anyone can execute" },
  ];
  const key = (r: string, a: string) => `${r.toLowerCase()}:${a.toLowerCase()}`;
  const want = new Set(expected.map((e) => key(e.role, e.account)));
  const got = new Set(grants.map((g) => key(g.role, g.account)));
  const out: string[] = [];
  for (const e of expected) if (!got.has(key(e.role, e.account))) out.push(`missing: ${e.what}`);
  const roleName = (r: Hex) => Object.entries(TIMELOCK_ROLES).find(([, v]) => v.toLowerCase() === r.toLowerCase())?.[0] ?? r;
  for (const g of grants) if (!want.has(key(g.role, g.account))) out.push(`${getAddress(g.account)} was given the ${roleName(g.role)} role`);
  return out;
}
