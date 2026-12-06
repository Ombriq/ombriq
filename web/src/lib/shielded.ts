/**
 * The shielded pool in the browser: the pool key (one wallet signature), deposits from the connected wallet,
 * private withdrawals through the desk's relayer, and ragequit. Notes and proofs are made here, with the same code
 * the server's tests run (backend/src/shielded.ts); the key never leaves this tab and is never stored.
 */
import { encodeFunctionData, getAddress, type Address, type Hex } from "viem";
import {
  CIRCUITS,
  ENTRYPOINT_ABI,
  POOL_ABI,
  depositSecrets,
  keyFingerprint,
  keyMessage,
  poolKey,
  precommitmentOf,
  prepareRagequit,
  prepareWithdrawal,
  scanNotes,
  type Note,
  type PoolEvents,
  type PoolKey,
  type Prover,
  type ShieldedInfo,
} from "../../../backend/src/shielded.ts";
import { connectWallet, publicClient, sendOnElysium, waitLanded } from "./chain.ts";

export { relayFeeFor, smallestWithdrawal, type Note, type PoolKey, type ShieldedInfo } from "../../../backend/src/shielded.ts";

export type PoolHistory = PoolEvents & { syncedBlock: string | null; asp: ShieldedInfo["asp"] };

async function json<T>(res: Response): Promise<T> {
  const body = (await res.json().catch(() => null)) as (T & { error?: string }) | null;
  if (!res.ok) throw new Error(body?.error ?? `the desk answered ${res.status}`);
  return body as T;
}

export const shieldedInfo = () => fetch("/api/shielded", { cache: "no-store" }).then((r) => json<ShieldedInfo>(r));
export const shieldedHistory = () => fetch("/api/shielded/events", { cache: "no-store" }).then((r) => json<PoolHistory>(r));

/* ------------------------------------------------------------------ proving */

const files = new Map<string, Promise<Uint8Array>>();
/** A proving file from this site, checked against its published hash before use. */
function circuitFile(f: { file: string; sha256: string }): Promise<Uint8Array> {
  let p = files.get(f.file);
  if (!p) {
    p = (async () => {
      const res = await fetch(`/circuits/${f.file}`);
      if (!res.ok) throw new Error(`couldn't load ${f.file} (${res.status})`);
      const buf = new Uint8Array(await res.arrayBuffer());
      const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", buf));
      const hex = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
      if (hex !== f.sha256) throw new Error(`${f.file} isn't the published file (hash ${hex.slice(0, 12)}…); nothing was proved`);
      return buf;
    })();
    p.catch(() => files.delete(f.file));
    files.set(f.file, p);
  }
  return p;
}

export const prove: Prover = async (circuit, input) => {
  const c = CIRCUITS[circuit];
  const [snarkjs, wasm, zkey] = await Promise.all([import("snarkjs"), circuitFile(c.wasm), circuitFile(c.zkey)]);
  return snarkjs.groth16.fullProve(input, wasm, zkey);
};

/** Start fetching the withdraw files early (about 20 MB), so the proof doesn't wait for them. */
export function warmUp() {
  void circuitFile(CIRCUITS.withdraw.wasm).catch(() => {});
  void circuitFile(CIRCUITS.withdraw.zkey).catch(() => {});
}

/* ------------------------------------------------------------------ the pool key */

const fpKey = (entrypoint: Address, who: Address) => `ombriq.shielded.key.${entrypoint.toLowerCase()}.${who.toLowerCase()}`;

/**
 * Open the connected wallet's pool key: it signs one message. The first time on a device it signs twice, to make
 * sure the wallet gives the same signature every time (a wallet that doesn't could never find its notes again).
 * Only a short fingerprint is kept, to notice a wallet that later signs differently.
 */
export async function openPoolKey(info: ShieldedInfo): Promise<{ key: PoolKey; owner: Address }> {
  const { wallet } = await connectWallet();
  const owner = getAddress(wallet.account.address);
  const message = keyMessage(info.chainId, info.entrypoint);
  const sign = async () => {
    const sig = (await wallet.signMessage({ account: wallet.account, message })) as Hex;
    if (!/^0x[0-9a-fA-F]{130}$/.test(sig)) throw new Error("This wallet signs as a contract (a smart wallet), so it can't hold a pool key. Use an ordinary wallet.");
    return poolKey(sig);
  };
  const key = await sign();
  const fp = keyFingerprint(key);
  const known = localStorage.getItem(fpKey(info.entrypoint, owner));
  if (known && known !== fp) {
    throw new Error("This wallet signed differently than before, so it would open a different pool key. Nothing changed: your notes are still under the key you used before. Try the same wallet app or hardware device you deposited with.");
  }
  if (!known) {
    if (keyFingerprint(await sign()) !== fp) {
      throw new Error("This wallet gives a different signature each time, so deposits made with it couldn't be found again. Use an ordinary wallet (MetaMask, Rabby, a Ledger or Trezor).");
    }
    localStorage.setItem(fpKey(info.entrypoint, owner), fp);
  }
  return { key, owner };
}

/** This key's notes, from the pool's history. */
export function notesOf(key: PoolKey, info: ShieldedInfo, h: PoolHistory) {
  return scanNotes(key, BigInt(info.scope!), h);
}

/* ------------------------------------------------------------------ actions */

/** Deposit `amount` of HYPE from the connected wallet as this key's next note. */
export async function deposit(key: PoolKey, owner: Address, info: ShieldedInfo, amount: bigint) {
  const { wallet } = await connectWallet();
  if (getAddress(wallet.account.address) !== owner) throw new Error("Switch back to the wallet that opened this pool key: only it can take a deposit back.");
  const scope = BigInt(info.scope!);
  let index = notesOf(key, info, await shieldedHistory()).nextDepositIndex;
  // the desk's history may be a few seconds behind: never reuse a precommitment that is already on-chain
  const c = await publicClient();
  for (;;) {
    const pre = precommitmentOf(depositSecrets(key, scope, index));
    const used = await c.readContract({ address: info.entrypoint, abi: ENTRYPOINT_ABI, functionName: "usedPrecommitments", args: [pre] });
    if (!used) {
      return sendOnElysium({ to: info.entrypoint, data: encodeFunctionData({ abi: ENTRYPOINT_ABI, functionName: "deposit", args: [pre] }), value: amount });
    }
    index++;
  }
}

export type WithdrawStep = "proof" | "relay" | "landing";

/**
 * Withdraw `amount` of a note to `recipient`, privately: the proof is made here, the desk's relayer sends it and
 * pays the gas, and takes its fee from the amount. If the association set changes meanwhile, the proof is made
 * again once.
 */
export async function withdraw(a: { key: PoolKey; info: ShieldedInfo; note: Note; amount: bigint; recipient: Address; onStep?: (s: WithdrawStep) => void }) {
  const { info } = a;
  if (!info.relay) throw new Error("The desk's relayer isn't running, so private withdrawals are paused. Your notes are safe; you can also take a deposit back publicly.");
  const scope = BigInt(info.scope!);
  for (let attempt = 0; ; attempt++) {
    const h = await shieldedHistory();
    if (!h.asp?.labels) throw new Error("The association set isn't posted yet. Try again in a minute.");
    const note = notesOf(a.key, info, h).notes.find((n) => n.label === a.note.label);
    if (!note || note.status !== "unspent") throw new Error("This note has changed since the page loaded. Reload to see it as it is now.");
    a.onStep?.("proof");
    const prep = await prepareWithdrawal({
      key: a.key,
      note,
      amount: a.amount,
      recipient: a.recipient,
      entrypoint: info.entrypoint,
      scope,
      relay: info.relay,
      events: h,
      aspLabels: h.asp.labels.map(BigInt),
      prove,
    });
    a.onStep?.("relay");
    const res = await fetch("/api/shielded/relay", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(prep.request) });
    if (res.status === 409 && attempt === 0) {
      const body = (await res.clone().json().catch(() => null)) as { error?: string } | null;
      if (body?.error && /association set changed/.test(body.error)) continue;
    }
    const { txHash } = await json<{ txHash: Hex }>(res);
    a.onStep?.("landing");
    const rc = await waitLanded(await publicClient(), txHash);
    if (rc.status !== "success") throw new Error(`The withdrawal reverted on Elysium (${txHash}). Your note wasn't spent.`);
    return { txHash, receive: prep.receive, fee: prep.fee };
  }
}

/** Take a note back publicly to the wallet that deposited it (ragequit). No association set needed. */
export async function ragequit(info: ShieldedInfo, note: Note) {
  const { wallet } = await connectWallet();
  if (getAddress(wallet.account.address) !== note.depositor) throw new Error(`Only the wallet that deposited this note (${note.depositor}) can take it back.`);
  const proof = await prepareRagequit(note, prove);
  return sendOnElysium({ to: info.pool, data: encodeFunctionData({ abi: POOL_ABI, functionName: "ragequit", args: [proof] }) });
}
