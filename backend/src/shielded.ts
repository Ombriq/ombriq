/**
 * The shielded pool: Privacy Pools by 0xbow (contracts/shielded), deployed unchanged. Shared by the server (it
 * indexes the pool, posts the association set and relays withdrawals) and the site (it makes the notes and the
 * proofs in the browser). Pure: no network, no keys held here.
 *
 * A note is one deposit's claim on the pool: its value, its label (fixed at deposit), and a nullifier and secret
 * only its owner knows. commitment = Poseidon(value, label, Poseidon(nullifier, secret)). Spending a note reveals
 * Poseidon(nullifier) and inserts the change as a new note with the same label.
 *
 * Every secret comes from one wallet signature (the pool key), so a wallet that signs the same message the same way
 * every time (any ordinary wallet) can rebuild all its notes on any device by signing again: nothing to back up.
 */
import { LeanIMT } from "@zk-kit/lean-imt";
import { poseidon1, poseidon2, poseidon3 } from "poseidon-lite";
import { concat, decodeAbiParameters, encodeAbiParameters, getAddress, keccak256, parseAbi, sha256, toBytes, type Address, type Hex } from "viem";

export const SNARK_FIELD = 21888242871839275222246405745257275088548364400416034343698204186575808495617n;
export const NATIVE_ASSET: Address = "0xEeeeeEeeeEeEeeEeEeEeeEEEeeeeEeeeeeeeEEeE";
/** the circuits' Merkle depth: every sibling list is padded to this */
export const MAX_DEPTH = 32;

export const ENTRYPOINT_ABI = parseAbi([
  "function deposit(uint256 precommitment) payable returns (uint256)",
  "function relay((address processooor, bytes data) withdrawal, (uint256[2] pA, uint256[2][2] pB, uint256[2] pC, uint256[8] pubSignals) proof, uint256 scope)",
  "function updateRoot(uint256 root, string ipfsCID) returns (uint256)",
  "function latestRoot() view returns (uint256)",
  "function assetConfig(address asset) view returns (address pool, uint256 minimumDepositAmount, uint256 vettingFeeBPS, uint256 maxRelayFeeBPS)",
  "function scopeToPool(uint256 scope) view returns (address)",
  "function usedPrecommitments(uint256 precommitment) view returns (bool)",
  "event RootUpdated(uint256 _root, string _ipfsCID, uint256 _timestamp)",
]);

export const POOL_ABI = parseAbi([
  "function SCOPE() view returns (uint256)",
  "function ENTRYPOINT() view returns (address)",
  "function ASSET() view returns (address)",
  "function dead() view returns (bool)",
  "function currentRoot() view returns (uint256)",
  "function nullifierHashes(uint256 nullifierHash) view returns (bool)",
  "function depositors(uint256 label) view returns (address)",
  "function ragequit((uint256[2] pA, uint256[2][2] pB, uint256[2] pC, uint256[4] pubSignals) proof)",
  "event Deposited(address indexed _depositor, uint256 _commitment, uint256 _label, uint256 _value, uint256 _precommitmentHash)",
  "event Withdrawn(address indexed _processooor, uint256 _value, uint256 _spentNullifier, uint256 _newCommitment)",
  "event Ragequit(address indexed _ragequitter, uint256 _commitment, uint256 _label, uint256 _value)",
  "event LeafInserted(uint256 _index, uint256 _leaf, uint256 _root)",
]);

/* ------------------------------------------------------------------ keys and notes */

/** What the wallet signs to open its pool key. Changing it changes every key: never edit it. */
export function keyMessage(chainId: number, entrypoint: Address): string {
  return [
    "Ombriq shielded pool",
    "",
    "Sign to open your pool key on this device. This doesn't send anything and costs no gas.",
    "Only sign this on ombriq.com.",
    "",
    `Chain: ${chainId}`,
    `Entrypoint: ${entrypoint.toLowerCase()}`,
  ].join("\n");
}

export interface PoolKey {
  nullifier: bigint;
  secret: bigint;
}

/**
 * The pool key from a signature of keyMessage(). Only r and s count: wallets disagree on how they write v
 * (0/1 or 27/28), and r and s already fix the signature.
 */
export function poolKey(signature: Hex): PoolKey {
  if (!/^0x[0-9a-fA-F]{130}$/.test(signature)) throw new Error("expected a 65-byte wallet signature");
  const rs = signature.slice(0, 130) as Hex;
  const part = (tag: Hex) => BigInt(keccak256(concat([rs, tag]))) % SNARK_FIELD;
  return { nullifier: part("0x01"), secret: part("0x02") };
}

/** A short public fingerprint of a key, to notice a wallet that signs differently each time. */
export const keyFingerprint = (k: PoolKey): string => keccak256(toBytes(poseidon2([k.nullifier, k.secret]))).slice(2, 18);

export interface NoteSecrets {
  nullifier: bigint;
  secret: bigint;
}

/** the secrets of this key's `index`-th deposit into the pool with this scope */
export const depositSecrets = (k: PoolKey, scope: bigint, index: number): NoteSecrets => ({
  nullifier: poseidon3([k.nullifier, scope, BigInt(index)]),
  secret: poseidon3([k.secret, scope, BigInt(index)]),
});

/** the secrets of the change note made by the `index`-th spend of the notes with this label */
export const changeSecrets = (k: PoolKey, label: bigint, index: number): NoteSecrets => ({
  nullifier: poseidon3([k.nullifier, label, BigInt(index)]),
  secret: poseidon3([k.secret, label, BigInt(index)]),
});

export const precommitmentOf = (s: NoteSecrets): bigint => poseidon2([s.nullifier, s.secret]);
export const commitmentOf = (value: bigint, label: bigint, precommitment: bigint): bigint => poseidon3([value, label, precommitment]);
export const nullifierHashOf = (nullifier: bigint): bigint => poseidon1([nullifier]);

/* ------------------------------------------------------------------ the pool's public history */

/** Everything the pool and the association set have published, as the server serves it (numbers as strings). */
export interface PoolEvents {
  deposits: { depositor: Address; commitment: string; label: string; value: string; precommitment: string; block: number; time: number }[];
  withdrawals: { spentNullifier: string; newCommitment: string; value: string; block: number }[];
  ragequits: { commitment: string; label: string; value: string; block: number }[];
  /** the state tree's leaves in insertion order (deposits and change notes) */
  leaves: string[];
}

export type NoteStatus = "unspent" | "empty" | "exited" | "lost";

export interface Note extends NoteSecrets {
  value: bigint;
  label: bigint;
  commitment: bigint;
  /** which of this key's deposits it came from */
  depositIndex: number;
  /** how many spends are behind it: the next change note uses changeSecrets(key, label, changeIndex) */
  changeIndex: number;
  /** the depositor's address (only it can ragequit) and when the deposit was made */
  depositor: Address;
  depositTime: number;
  status: NoteStatus;
}

/** How many deposit indices in a row may be missing before a scan stops looking. */
const SCAN_GAP = 20;

/**
 * This key's notes, rebuilt from the pool's history: each deposit found by its precommitment, then followed through
 * every spend (the change note each spend made must be the one this key would have made). `nextDepositIndex` is the
 * index the next deposit should use.
 */
export function scanNotes(k: PoolKey, scope: bigint, ev: PoolEvents): { notes: Note[]; nextDepositIndex: number } {
  const byPre = new Map(ev.deposits.map((d) => [BigInt(d.precommitment), d]));
  const spends = new Map(ev.withdrawals.map((w) => [BigInt(w.spentNullifier), w]));
  const exits = new Set(ev.ragequits.map((r) => BigInt(r.commitment)));
  const notes: Note[] = [];
  let next = 0;
  for (let i = 0, misses = 0; misses < SCAN_GAP; i++) {
    const s = depositSecrets(k, scope, i);
    const d = byPre.get(precommitmentOf(s));
    if (!d) {
      misses++;
      continue;
    }
    misses = 0;
    next = i + 1;
    const label = BigInt(d.label);
    let note: Note = {
      ...s,
      value: BigInt(d.value),
      label,
      commitment: BigInt(d.commitment),
      depositIndex: i,
      changeIndex: 0,
      depositor: getAddress(d.depositor),
      depositTime: d.time,
      status: "unspent",
    };
    for (;;) {
      const w = spends.get(nullifierHashOf(note.nullifier));
      if (!w) break;
      const c = changeSecrets(k, label, note.changeIndex);
      const value = note.value - BigInt(w.value);
      const commitment = commitmentOf(value, label, precommitmentOf(c));
      if (value < 0n || commitment !== BigInt(w.newCommitment)) {
        // spent, but not into a change note this key made: someone else holds this note's secrets
        note = { ...note, status: "lost" };
        break;
      }
      note = { ...note, ...c, value, commitment, changeIndex: note.changeIndex + 1 };
    }
    if (note.status === "unspent") {
      if (exits.has(note.commitment)) note.status = "exited";
      else if (note.value === 0n) note.status = "empty";
    }
    notes.push(note);
  }
  return { notes, nextDepositIndex: next };
}

/* ------------------------------------------------------------------ Merkle trees */

const hash2 = (a: bigint, b: bigint) => poseidon2([a, b]);

/** A LeanIMT over `leaves`, as the pool and the circuits build it. */
export function tree(leaves: bigint[]): LeanIMT<bigint> {
  const t = new LeanIMT<bigint>(hash2);
  if (leaves.length) t.insertMany(leaves);
  return t;
}

/** Root of a LeanIMT over `leaves` (0 for none). */
export const rootOf = (leaves: bigint[]): bigint => (leaves.length ? tree(leaves).root : 0n);

export interface MerkleProof {
  root: bigint;
  depth: bigint;
  index: bigint;
  siblings: bigint[];
}

/** The inclusion proof of `leaf`, padded to the circuits' depth. */
export function merkleProof(leaves: bigint[], leaf: bigint): MerkleProof {
  const t = tree(leaves);
  const at = t.indexOf(leaf);
  if (at < 0) throw new Error("not in the tree");
  const p = t.generateProof(at);
  // LeanIMT reads the index from the path bits, and a tree of one leaf has none: NaN, where the leaf is at 0
  const index = Number.isNaN(p.index) ? 0 : p.index;
  return { root: t.root, depth: BigInt(t.depth), index: BigInt(index), siblings: [...p.siblings, ...Array(MAX_DEPTH - p.siblings.length).fill(0n)] };
}

/* ------------------------------------------------------------------ withdrawals */

export interface Withdrawal {
  processooor: Address;
  data: Hex;
}

const RELAY_DATA = [{ type: "tuple", components: [{ name: "recipient", type: "address" }, { name: "feeRecipient", type: "address" }, { name: "relayFeeBPS", type: "uint256" }] }] as const;
const WITHDRAWAL = [{ type: "tuple", components: [{ name: "processooor", type: "address" }, { name: "data", type: "bytes" }] }, { type: "uint256" }] as const;

/** A withdrawal through the Entrypoint's relay: who gets the HYPE, and the relayer's cut. */
export function relayWithdrawal(entrypoint: Address, recipient: Address, feeRecipient: Address, feeBps: bigint): Withdrawal {
  return { processooor: entrypoint, data: encodeAbiParameters(RELAY_DATA, [{ recipient, feeRecipient, relayFeeBPS: feeBps }]) };
}

export function decodeRelayData(data: Hex): { recipient: Address; feeRecipient: Address; relayFeeBPS: bigint } {
  const [d] = decodeAbiParameters(RELAY_DATA, data);
  return { recipient: getAddress(d.recipient), feeRecipient: getAddress(d.feeRecipient), relayFeeBPS: d.relayFeeBPS };
}

/** The context the withdraw proof commits to: keccak256(abi.encode(withdrawal, scope)) mod the field. */
export const withdrawalContext = (w: Withdrawal, scope: bigint): bigint => BigInt(keccak256(encodeAbiParameters(WITHDRAWAL, [w, scope]))) % SNARK_FIELD;

/** The relayer's terms, as the server publishes them. */
export interface RelayTerms {
  /** fee taken from each withdrawal, in basis points... */
  feeBps: number;
  /** ...but never less than this (wei), so small withdrawals still cover the gas */
  minFee: string;
  /** the most the pool lets a relayer take */
  maxFeeBps: number;
}

/** The pool as GET /api/shielded describes it. */
export interface ShieldedInfo {
  open: boolean;
  problem: string | null;
  chainId: number;
  entrypoint: Address;
  pool: Address;
  scope: string | null;
  minDeposit: string | null;
  maxDeposit: string | null;
  vettingFeeBps: number | null;
  approveAfterSeconds: number;
  relay: (RelayTerms & { address: Address; smallest: string }) | null;
  /** the association set root on-chain now, and its labels (null while no root this server can explain is posted) */
  asp: { root: string; cid: string | null; labels: string[] | null } | null;
  syncedBlock: string | null;
}

/** The fee (bps) a withdrawal of `amount` pays, or null when the minimum fee would be above the pool's cap. */
export function relayFeeFor(amount: bigint, t: RelayTerms): bigint | null {
  if (amount <= 0n) return null;
  const min = BigInt(t.minFee);
  let bps = BigInt(t.feeBps);
  if ((amount * bps) / 10_000n < min) bps = (min * 10_000n + amount - 1n) / amount; // round up
  return bps <= BigInt(t.maxFeeBps) ? bps : null;
}

/** The smallest withdrawal the relayer takes: where the minimum fee is the pool's cap. */
export const smallestWithdrawal = (t: RelayTerms): bigint => (BigInt(t.minFee) * 10_000n + BigInt(t.maxFeeBps) - 1n) / BigInt(t.maxFeeBps);

/** The withdraw circuit's input, and the change note it makes. */
export function withdrawInput(a: {
  key: PoolKey;
  note: Note;
  amount: bigint;
  context: bigint;
  stateLeaves: bigint[];
  aspLabels: bigint[];
}): { input: Record<string, string | string[]>; change: NoteSecrets & { value: bigint; commitment: bigint }; stateRoot: bigint; aspRoot: bigint } {
  const { key, note, amount } = a;
  if (amount <= 0n || amount > note.value) throw new Error("amount must be above 0 and at most the note's value");
  const state = merkleProof(a.stateLeaves, note.commitment);
  if (!a.aspLabels.includes(note.label)) throw new Error("this deposit isn't approved for private withdrawal yet");
  const asp = merkleProof(a.aspLabels, note.label);
  const c = changeSecrets(key, note.label, note.changeIndex);
  const value = note.value - amount;
  const s = (v: bigint) => v.toString();
  return {
    input: {
      withdrawnValue: s(amount),
      stateRoot: s(state.root),
      stateTreeDepth: s(state.depth),
      ASPRoot: s(asp.root),
      ASPTreeDepth: s(asp.depth),
      context: s(a.context),
      label: s(note.label),
      existingValue: s(note.value),
      existingNullifier: s(note.nullifier),
      existingSecret: s(note.secret),
      newNullifier: s(c.nullifier),
      newSecret: s(c.secret),
      stateSiblings: state.siblings.map(s),
      stateIndex: s(state.index),
      ASPSiblings: asp.siblings.map(s),
      ASPIndex: s(asp.index),
    },
    change: { ...c, value, commitment: commitmentOf(value, note.label, precommitmentOf(c)) },
    stateRoot: state.root,
    aspRoot: asp.root,
  };
}

/** The ragequit (commitment) circuit's input: proves the note is this depositor's, to take it back publicly. */
export const ragequitInput = (note: Note): Record<string, string> => ({
  value: note.value.toString(),
  label: note.label.toString(),
  nullifier: note.nullifier.toString(),
  secret: note.secret.toString(),
});

/** A snarkjs Groth16 proof as the verifiers take it (pi_b's pairs swapped). */
export interface SnarkProof {
  pi_a: string[];
  pi_b: string[][];
  pi_c: string[];
}
export function proofArgs(proof: SnarkProof, publicSignals: string[]) {
  return {
    pA: [BigInt(proof.pi_a[0]), BigInt(proof.pi_a[1])] as const,
    pB: [
      [BigInt(proof.pi_b[0][1]), BigInt(proof.pi_b[0][0])],
      [BigInt(proof.pi_b[1][1]), BigInt(proof.pi_b[1][0])],
    ] as const,
    pC: [BigInt(proof.pi_c[0]), BigInt(proof.pi_c[1])] as const,
    pubSignals: publicSignals.map(BigInt),
  };
}

/** The withdraw proof's public signals, by name (ProofLib order). */
export function withdrawSignals(p: readonly bigint[]) {
  return { newCommitment: p[0], spentNullifier: p[1], value: p[2], stateRoot: p[3], stateDepth: p[4], aspRoot: p[5], aspDepth: p[6], context: p[7] };
}

/* ------------------------------------------------------------------ circuits */

/**
 * The proving files: 0xbow's circuits and the keys from their trusted-setup ceremony (privacy-pools-core df4bf73),
 * served from the site and checked against these hashes before they are used.
 */
export const CIRCUITS = {
  withdraw: {
    wasm: { file: "withdraw.wasm", sha256: "36cda22791def3d520a55c0fc808369cd5849532a75fab65686e666ed3d55c10" },
    zkey: { file: "withdraw.zkey", sha256: "2a893b42174c813566e5c40c715a8b90cd49fc4ecf384e3a6024158c3d6de677" },
  },
  commitment: {
    wasm: { file: "commitment.wasm", sha256: "254d2130607182fd6fd1aee67971526b13cfe178c88e360da96dce92663828d8" },
    zkey: { file: "commitment.zkey", sha256: "494ae92d64098fda2a5649690ddc5821fcd7449ca5fe8ef99ee7447544d7e1f3" },
  },
} as const;
export type CircuitName = keyof typeof CIRCUITS;

/** Makes a Groth16 proof with one of the circuits (snarkjs in the browser or in tests). */
export type Prover = (circuit: CircuitName, input: Record<string, string | string[]>) => Promise<{ proof: SnarkProof; publicSignals: string[] }>;

/** A relay request as POST /api/shielded/relay takes it (numbers as decimal strings). */
export interface RelayRequest {
  withdrawal: { processooor: Address; data: Hex };
  proof: { pA: string[]; pB: string[][]; pC: string[]; pubSignals: string[] };
  scope: string;
}

/**
 * Everything a private withdrawal needs, checked: the fee, the proof, and the change note it leaves (rebuilt later
 * from the key alone). Throws before proving when something can't work.
 */
export async function prepareWithdrawal(a: {
  key: PoolKey;
  note: Note;
  amount: bigint;
  recipient: Address;
  entrypoint: Address;
  scope: bigint;
  relay: RelayTerms & { address: Address };
  events: PoolEvents;
  aspLabels: bigint[];
  prove: Prover;
}): Promise<{ request: RelayRequest; fee: bigint; feeBps: bigint; receive: bigint; change: bigint }> {
  if (a.note.status !== "unspent") throw new Error("this note can't be spent");
  const feeBps = relayFeeFor(a.amount, a.relay);
  if (feeBps === null) throw new Error("too small: the relayer's minimum fee would be above the pool's cap");
  const recipient = getAddress(a.recipient);
  if (recipient === getAddress(a.entrypoint)) throw new Error("pick a wallet to receive the HYPE");
  const withdrawal = relayWithdrawal(getAddress(a.entrypoint), recipient, getAddress(a.relay.address), feeBps);
  const context = withdrawalContext(withdrawal, a.scope);
  const { input, change, stateRoot, aspRoot } = withdrawInput({
    key: a.key,
    note: a.note,
    amount: a.amount,
    context,
    stateLeaves: a.events.leaves.map(BigInt),
    aspLabels: a.aspLabels,
  });
  const { proof, publicSignals } = await a.prove("withdraw", input);
  const args = proofArgs(proof, publicSignals);
  // the proof must say what we asked for: a wrong circuit file would show here, before anything is sent
  const sig = withdrawSignals(args.pubSignals);
  if (sig.value !== a.amount || sig.context !== context || sig.stateRoot !== stateRoot || sig.aspRoot !== aspRoot || sig.newCommitment !== change.commitment || sig.spentNullifier !== nullifierHashOf(a.note.nullifier)) {
    throw new Error("the proof doesn't match this withdrawal; nothing was sent");
  }
  const fee = (a.amount * feeBps) / 10_000n;
  const str = (v: bigint) => v.toString();
  return {
    request: {
      withdrawal,
      proof: { pA: args.pA.map(str), pB: args.pB.map((r) => r.map(str)), pC: args.pC.map(str), pubSignals: args.pubSignals.map(str) },
      scope: a.scope.toString(),
    },
    fee,
    feeBps,
    receive: a.amount - fee,
    change: change.value,
  };
}

/** The ragequit proof for a note: the depositor's wallet sends it to the pool to take the note's HYPE back publicly. */
export async function prepareRagequit(note: Note, prove: Prover) {
  if (note.status !== "unspent" || note.value === 0n) throw new Error("this note has nothing to take back");
  const { proof, publicSignals } = await prove("commitment", ragequitInput(note));
  const args = proofArgs(proof, publicSignals);
  if (args.pubSignals[0] !== note.commitment || args.pubSignals[2] !== note.value || args.pubSignals[3] !== note.label) {
    throw new Error("the proof doesn't match this note; nothing was sent");
  }
  return {
    pA: args.pA as unknown as readonly [bigint, bigint],
    pB: args.pB as unknown as readonly [readonly [bigint, bigint], readonly [bigint, bigint]],
    pC: args.pC as unknown as readonly [bigint, bigint],
    pubSignals: args.pubSignals as unknown as readonly [bigint, bigint, bigint, bigint],
  };
}

/* ------------------------------------------------------------------ the association set */

/** The association set as published: the approved labels in order, and their root. */
export function aspDocument(scope: bigint, labels: bigint[]): string {
  return JSON.stringify({ version: 1, scope: scope.toString(), root: rootOf(labels).toString(), labels: labels.map(String) });
}

const B32 = "abcdefghijklmnopqrstuvwxyz234567";
/** CIDv1 (raw, sha2-256) of `bytes`, base32: the IPFS address of exactly these bytes. */
export function cidOf(bytes: Uint8Array): string {
  const digest = toBytes(sha256(bytes));
  const cid = new Uint8Array([0x01, 0x55, 0x12, 0x20, ...digest]);
  let out = "b";
  let buf = 0;
  let bits = 0;
  for (const byte of cid) {
    buf = (buf << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += B32[(buf >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(buf << (5 - bits)) & 31];
  return out;
}
