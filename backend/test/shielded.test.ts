/** The shielded pool's pure parts (shielded.ts), its config and the RPC's rules for it. */
import assert from "node:assert/strict";
import { it } from "node:test";
import { encodeFunctionData, getAddress, parseAbi, parseEther, type Address, type Hex } from "viem";
import { loadConfig } from "../src/config.ts";
import { scopeOf } from "../src/rpcproxy.ts";
import {
  CIRCUITS,
  changeSecrets,
  cidOf,
  commitmentOf,
  depositSecrets,
  keyMessage,
  merkleProof,
  nullifierHashOf,
  poolKey,
  precommitmentOf,
  relayFeeFor,
  relayWithdrawal,
  decodeRelayData,
  rootOf,
  scanNotes,
  smallestWithdrawal,
  withdrawInput,
  type PoolEvents,
} from "../src/shielded.ts";
import { FILES } from "../../web/scripts/fetch-circuits.mjs";

const SIG = ("0x" + "11".repeat(32) + "22".repeat(32) + "1b") as Hex;
const key = poolKey(SIG);
const scope = 123456789n;
const A = getAddress("0x00000000000000000000000000000000000000a1");
const EP = getAddress("0x00000000000000000000000000000000000000e1");
const POOL = getAddress("0x00000000000000000000000000000000000000f1");

it("the pool key ignores how the wallet writes v, and refuses anything but a signature", () => {
  assert.deepEqual(poolKey(SIG), poolKey((SIG.slice(0, 130) + "00") as Hex));
  assert.deepEqual(poolKey(SIG), poolKey((SIG.slice(0, 130) + "1c") as Hex));
  assert.notDeepEqual(poolKey(SIG), poolKey(("0x" + "11".repeat(32) + "23".repeat(32) + "1b") as Hex));
  assert.throws(() => poolKey("0x1234"));
  assert.match(keyMessage(99901, EP), /Chain: 99901\nEntrypoint: 0x0+e1$/);
});

it("deposit and change secrets differ by index, scope and label", () => {
  const all = [depositSecrets(key, scope, 0), depositSecrets(key, scope, 1), depositSecrets(key, scope + 1n, 0), changeSecrets(key, 5n, 0), changeSecrets(key, 5n, 1)];
  assert.equal(new Set(all.map((s) => s.nullifier)).size, all.length);
  assert.equal(new Set(all.map((s) => s.secret)).size, all.length);
});

/** A pool history with this key's notes in it, built the way the pool records it. */
function history() {
  const ev: PoolEvents = { deposits: [], withdrawals: [], ragequits: [], leaves: [] };
  const deposit = (secrets: { nullifier: bigint; secret: bigint } | null, value: bigint, label: bigint) => {
    const pre = secrets ? precommitmentOf(secrets) : label * 7n;
    const commitment = commitmentOf(value, label, pre);
    ev.deposits.push({ depositor: A, commitment: String(commitment), label: String(label), value: String(value), precommitment: String(pre), block: 1, time: 1000 });
    ev.leaves.push(String(commitment));
    return commitment;
  };
  const spend = (nullifier: bigint, label: bigint, left: bigint, taken: bigint, next: { nullifier: bigint; secret: bigint }) => {
    const c = commitmentOf(left, label, precommitmentOf(next));
    ev.withdrawals.push({ spentNullifier: String(nullifierHashOf(nullifier)), newCommitment: String(c), value: String(taken), block: 2 });
    ev.leaves.push(String(c));
    return c;
  };
  return { ev, deposit, spend };
}

it("scanNotes follows each deposit through its spends to the note it has now", () => {
  const h = history();
  const d0 = depositSecrets(key, scope, 0);
  const d2 = depositSecrets(key, scope, 2);
  h.deposit(d0, parseEther("1"), 11n);
  h.deposit(null, parseEther("5"), 12n); // someone else's
  h.deposit(d2, parseEther("2"), 13n); // index 1 skipped: a deposit that never landed
  // note 0: 0.4 out, then 0.6 out (empty)
  h.spend(d0.nullifier, 11n, parseEther("0.6"), parseEther("0.4"), changeSecrets(key, 11n, 0));
  h.spend(changeSecrets(key, 11n, 0).nullifier, 11n, 0n, parseEther("0.6"), changeSecrets(key, 11n, 1));
  // note 2: ragequit
  h.ev.ragequits.push({ commitment: String(commitmentOf(parseEther("2"), 13n, precommitmentOf(d2))), label: "13", value: String(parseEther("2")), block: 3 });

  const { notes, nextDepositIndex } = scanNotes(key, scope, h.ev);
  assert.equal(nextDepositIndex, 3);
  assert.deepEqual(notes.map((n) => [n.depositIndex, n.value, n.changeIndex, n.status]), [
    [0, 0n, 2, "empty"],
    [2, parseEther("2"), 0, "exited"],
  ]);
  // another key sees none of them
  assert.equal(scanNotes(poolKey(("0x" + "33".repeat(64) + "1b") as Hex), scope, h.ev).notes.length, 0);
});

it("a note spent into a change note this key didn't make is marked lost, not counted", () => {
  const h = history();
  const d0 = depositSecrets(key, scope, 0);
  h.deposit(d0, parseEther("1"), 11n);
  h.spend(d0.nullifier, 11n, parseEther("0.5"), parseEther("0.5"), { nullifier: 1n, secret: 2n });
  const [n] = scanNotes(key, scope, h.ev).notes;
  assert.equal(n.status, "lost");
});

it("a partly spent note is unspent with its change value, and its next withdrawal uses the next change secrets", () => {
  const h = history();
  const d0 = depositSecrets(key, scope, 0);
  h.deposit(d0, parseEther("1"), 11n);
  h.deposit(null, parseEther("3"), 12n);
  h.spend(d0.nullifier, 11n, parseEther("0.75"), parseEther("0.25"), changeSecrets(key, 11n, 0));
  const [n] = scanNotes(key, scope, h.ev).notes;
  assert.equal(n.status, "unspent");
  assert.equal(n.value, parseEther("0.75"));
  const leaves = h.ev.leaves.map(BigInt);
  const { input, change } = withdrawInput({ key, note: n, amount: parseEther("0.25"), context: 9n, stateLeaves: leaves, aspLabels: [11n, 12n] });
  assert.equal(change.value, parseEther("0.5"));
  assert.equal(change.nullifier, changeSecrets(key, 11n, 1).nullifier);
  assert.equal(input.existingNullifier, String(changeSecrets(key, 11n, 0).nullifier));
  assert.equal(input.stateRoot, String(rootOf(leaves)));
  assert.equal((input.stateSiblings as string[]).length, 32);
  assert.throws(() => withdrawInput({ key, note: n, amount: parseEther("0.8"), context: 9n, stateLeaves: leaves, aspLabels: [11n] }), /at most/);
  assert.throws(() => withdrawInput({ key, note: n, amount: 1n, context: 9n, stateLeaves: leaves, aspLabels: [12n] }), /isn't approved/);
});

it("merkle proofs pad to the circuit depth and refuse leaves that aren't there", () => {
  const p = merkleProof([1n, 2n, 3n], 3n);
  assert.equal(p.siblings.length, 32);
  assert.equal(p.root, rootOf([1n, 2n, 3n]));
  assert.throws(() => merkleProof([1n, 2n], 3n), /not in the tree/);
  assert.equal(rootOf([]), 0n);
  assert.equal(rootOf([7n]), 7n);
});

it("proves the only leaf of a one-leaf tree (the first deposit) at index 0", () => {
  const p = merkleProof([7n], 7n);
  assert.equal(p.index, 0n);
  assert.equal(p.depth, 0n);
  assert.equal(p.root, 7n);
  assert.equal(p.siblings.length, 32);
  assert.ok(p.siblings.every((s) => s === 0n));
});

it("the relay fee: the rate, the minimum, and the pool's cap", () => {
  const t = { feeBps: 50, minFee: parseEther("0.001").toString(), maxFeeBps: 100 };
  assert.equal(relayFeeFor(parseEther("1"), t), 50n);
  assert.equal(relayFeeFor(parseEther("0.2"), t), 50n); // 0.001 exactly
  assert.equal(relayFeeFor(parseEther("0.15"), t), 67n); // rounded up: 0.001005
  assert.equal(relayFeeFor(parseEther("0.1"), t), 100n);
  assert.equal(relayFeeFor(parseEther("0.09"), t), null);
  assert.equal(relayFeeFor(0n, t), null);
  assert.equal(smallestWithdrawal(t), parseEther("0.1"));
  for (const amount of [parseEther("0.1"), parseEther("0.13"), parseEther("0.15"), parseEther("7")]) {
    const bps = relayFeeFor(amount, t)!;
    assert.ok((amount * bps) / 10_000n >= parseEther("0.001"), `fee covers the minimum at ${amount}`);
  }
});

it("relay data round-trips", () => {
  const w = relayWithdrawal(EP, A, POOL, 50n);
  assert.deepEqual(decodeRelayData(w.data), { recipient: A, feeRecipient: POOL, relayFeeBPS: 50n });
});

it("cidOf gives the IPFS CIDv1 (raw, sha2-256) of the bytes", () => {
  assert.equal(cidOf(new Uint8Array()), "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku");
  const cid = cidOf(new TextEncoder().encode('{"version":1}'));
  assert.equal(cid.length, 59); // within the Entrypoint's 32..64
});

it("the circuit hashes the site checks are the ones the build fetches", () => {
  const fetched = Object.fromEntries((FILES as { name: string; sha256: string }[]).map((f) => [f.name, f.sha256]));
  for (const c of Object.values(CIRCUITS)) {
    assert.equal(fetched[c.wasm.file], c.wasm.sha256);
    assert.equal(fetched[c.zkey.file], c.zkey.sha256);
  }
});

it("the RPC carries HYPE deposits up to the cap and ragequits, and nothing else to the pool", () => {
  const more = { shielded: { entrypoint: EP, pool: POOL, maxDeposit: parseEther("100") } };
  const dep = encodeFunctionData({ abi: parseAbi(["function deposit(uint256)"]), args: [5n] });
  assert.equal(scopeOf({ to: EP, data: dep, value: parseEther("1") }, null, null, null, more), null);
  assert.match(scopeOf({ to: EP, data: dep, value: parseEther("101") }, null, null, null, more)!, /at most 100 HYPE/);
  const relay = encodeFunctionData({ abi: parseAbi(["function updateRoot(uint256,string)"]), args: [1n, "x"] });
  assert.match(scopeOf({ to: EP, data: relay }, null, null, null, more)!, /only HYPE deposits/);
  const rq = encodeFunctionData({
    abi: parseAbi(["function ragequit((uint256[2] pA, uint256[2][2] pB, uint256[2] pC, uint256[4] pubSignals) proof)"]),
    args: [{ pA: [1n, 2n], pB: [[1n, 2n], [3n, 4n]], pC: [1n, 2n], pubSignals: [1n, 2n, 3n, 4n] }],
  });
  assert.equal(scopeOf({ to: POOL, data: rq }, null, null, null, more), null);
  assert.match(scopeOf({ to: POOL, data: rq, value: 1n }, null, null, null, more)!, /carry no HYPE/);
  assert.match(scopeOf({ to: POOL, data: dep }, null, null, null, more)!, /only ragequit/);
  // with no cap, any deposit
  assert.equal(scopeOf({ to: EP, data: dep, value: parseEther("5000") }, null, null, null, { shielded: { ...more.shielded, maxDeposit: null } }), null);
});

it("config: the pool is on with both addresses, with its defaults; a bad postman key only stops the posting", () => {
  assert.equal(loadConfig({} as never).shielded, null);
  const c = loadConfig({ SHIELDED_ENTRYPOINT: EP, SHIELDED_POOL: POOL, SHIELDED_FROM_BLOCK: "1_234", ASP_POSTMAN_KEY: "abc", SHIELDED_DENY: `${A}, nope` } as never).shielded!;
  assert.equal(c.fromBlock, 1234n);
  assert.equal(c.approveAfterSeconds, 3600);
  assert.equal(c.relayFeeBps, 50);
  assert.equal(c.relayMinFee, parseEther("0.001"));
  assert.equal(c.maxDeposit, parseEther("100"));
  assert.equal(c.postmanKey, null);
  assert.match(c.postmanKeyProblem!, /ASP_POSTMAN_KEY is not 64 hex/);
  assert.doesNotMatch(c.postmanKeyProblem!, /abc/);
  assert.deepEqual([...c.deny], [A.toLowerCase()]);
  assert.equal(loadConfig({ SHIELDED_ENTRYPOINT: EP, SHIELDED_POOL: POOL, SHIELDED_MAX_DEPOSIT: "0" } as never).shielded!.maxDeposit, null);
  assert.equal(loadConfig({ SHIELDED_ENTRYPOINT: "nope", SHIELDED_POOL: POOL } as never).shielded, null);
});
