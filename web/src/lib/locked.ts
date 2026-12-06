/**
 * Locked-token deals from the browser. Each locked deal's buyer on the escrow is its own LockBox, which LockedOtc
 * makes when the buyer pays: the box pays in for the buyer, receives the tokens when the deal settles and releases
 * them as they unlock. Before anything is signed the page checks, on its own, that LockedOtc is the contract this
 * site was built with, that it works for the desk's escrow, that the deal's buyer is the box LockedOtc makes for
 * the schedule shown (read from LockedOtc itself, never taken from the server or the other side), and that the
 * deal's salt is that schedule's, so neither the server nor the other side can swap the lock under the buyer.
 */
import { encodeFunctionData, getAddress, zeroAddress, type Address, type Hex } from "viem";
import { LOCK_BOX_ABI, LOCKED_OTC_ABI, lockArg, lockSalt, type DealLock } from "../../../backend/src/locked.ts";
import { api } from "./api.ts";
import { assertEscrow, connectWallet, ensureAllowance, publicClient, sendOnElysium, type Terms } from "./chain.ts";

export { describeLock, lockFromPlan, lockSalt, monthSeconds, START_SLACK, type DealLock, type LockPlan } from "../../../backend/src/locked.ts";

/**
 * LockedOtc as deployed on Elysium (DEPLOYMENTS.md). The site only ever pays into this address: a server that
 * named another contract would be refused here.
 */
export const LOCKED_OTC: Address | null = "0x9B1E1f1bC1a9997D9cC2CfC24AaF921d8c2eFe21";

/** The LockedOtc this desk uses, checked against the one built into the site, and its escrow against the desk's. */
export async function lockedOtc(): Promise<Address> {
  const cfg = await api.config();
  const named = cfg.lockedOtc ?? null;
  if (!named || !LOCKED_OTC) throw new Error("Locked sales aren't open on this desk yet.");
  if (getAddress(named) !== getAddress(LOCKED_OTC)) throw new Error(`Stopped: the server names ${named} as LockedOtc, not the contract this site was built with (${LOCKED_OTC}). Nothing was signed.`);
  if (!cfg.escrow) throw new Error("The desk has no escrow configured.");
  const c = await publicClient();
  const esc = await c.readContract({ address: LOCKED_OTC, abi: LOCKED_OTC_ABI, functionName: "escrow" });
  if (getAddress(esc) !== getAddress(cfg.escrow)) throw new Error(`Stopped: LockedOtc works with ${esc}, not this desk's escrow. Nothing was signed.`);
  await assertEscrow(cfg.escrow);
  return LOCKED_OTC;
}

/** Is locked selling open on this desk? (the site's contract and the server's agree) */
export async function lockedOpen(): Promise<boolean> {
  const cfg = await api.config();
  return !!LOCKED_OTC && !!cfg.lockedOtc && getAddress(cfg.lockedOtc) === getAddress(LOCKED_OTC);
}

const boxes = new Map<string, Address>();
/**
 * The box LockedOtc makes for this lock: the address a locked deal's buyer must be. Read from the site's own
 * LockedOtc (it is fixed by the beneficiary, the schedule and the nonce, so it is read once per lock).
 */
export async function boxFor(lock: DealLock): Promise<Address> {
  const key = `${getAddress(lock.beneficiary)}:${lockSalt(lock)}`;
  const known = boxes.get(key);
  if (known) return known;
  const lo = await lockedOtc();
  const c = await publicClient();
  const box = getAddress(await c.readContract({ address: lo, abi: LOCKED_OTC_ABI, functionName: "boxAddress", args: [lock.beneficiary, lockArg(lock), lock.nonce] }));
  boxes.set(key, box);
  return box;
}

/**
 * Everything wrong with a locked deal before anyone pays into it; empty when it is sound. `box` is boxFor(lock),
 * or null while it is still being read (which is itself a reason not to pay yet).
 */
export function lockedDealProblems(t: Terms, lock: DealLock, box: Address | null, buyer?: Address | null): string[] {
  const out: string[] = [];
  if (!box) out.push("the lock's contract hasn't been checked yet");
  else {
    if (getAddress(t.buyer) !== getAddress(box)) out.push("the deal doesn't pay into this lock");
    if (getAddress(t.sellerPayout) === getAddress(box) || getAddress(t.referrer) === getAddress(box)) out.push("the payout or referrer is the lock itself");
  }
  if (t.salt.toLowerCase() !== lockSalt(lock).toLowerCase()) out.push("the deal's salt isn't the schedule shown");
  if (!(lock.start <= lock.cliff && lock.cliff <= lock.end)) out.push("the schedule is out of order");
  if (buyer && getAddress(lock.beneficiary) !== getAddress(buyer)) out.push(`the tokens would go to ${lock.beneficiary}, not your wallet`);
  return out;
}

/** The buyer pays a locked deal: LockedOtc makes the deal's box and pays into the escrow from it. */
export async function payLocked(t: Terms, lock: DealLock) {
  const lo = await lockedOtc();
  const box = await boxFor(lock);
  const { wallet, account } = await connectWallet();
  const problems = lockedDealProblems(t, lock, box, account);
  if (problems.length) throw new Error(`Stopped: ${problems.join("; ")}. Nothing was signed.`);
  const c = await publicClient();
  // LockedOtc moves the payment from this wallet into the box, so the allowance is to LockedOtc
  if (t.payToken !== zeroAddress) await ensureAllowance(wallet, c, t.payToken, lo, t.price);
  const data = encodeFunctionData({ abi: LOCKED_OTC_ABI, functionName: "pay", args: [t, lockArg(lock), lock.nonce] });
  return sendOnElysium({ to: lo, data, value: t.payToken === zeroAddress ? t.price : 0n });
}

/** The box LockedOtc made for a deal, or null before the deal is paid in. Always from LockedOtc itself. */
export async function boxOfDeal(dealId: Hex): Promise<Address | null> {
  const lo = await lockedOtc();
  const c = await publicClient();
  const box = await c.readContract({ address: lo, abi: LOCKED_OTC_ABI, functionName: "boxOf", args: [dealId] });
  return box === zeroAddress ? null : getAddress(box);
}

async function dealBox(dealId: Hex): Promise<Address> {
  const box = await boxOfDeal(dealId);
  if (!box) throw new Error("This deal hasn't been paid in yet, so it has no lock.");
  return box;
}

/** Send the beneficiary what has unlocked (anyone may trigger it; the tokens only go to the beneficiary). */
export async function claimLocked(dealId: Hex) {
  const box = await dealBox(dealId);
  return sendOnElysium({ to: box, data: encodeFunctionData({ abi: LOCK_BOX_ABI, functionName: "claim" }) });
}

/** The beneficiary takes what has unlocked to another wallet of theirs. */
export async function claimLockedTo(dealId: Hex, to: Address) {
  const box = await dealBox(dealId);
  return sendOnElysium({ to: box, data: encodeFunctionData({ abi: LOCK_BOX_ABI, functionName: "claimTo", args: [getAddress(to)] }) });
}

/** The deal expired unsettled: refund it on the escrow and send the payment back to the beneficiary. */
export async function reclaimLocked(dealId: Hex, t: Terms) {
  const box = await dealBox(dealId);
  return sendOnElysium({ to: box, data: encodeFunctionData({ abi: LOCK_BOX_ABI, functionName: "reclaim", args: [t] }) });
}

/** A locked deal as its box has it, and what can be claimed now; `paid` is false (and the rest empty) before payment. */
export async function readPosition(dealId: Hex) {
  const box = await boxOfDeal(dealId);
  if (!box) return { box: null, paid: false as const, beneficiary: zeroAddress, start: 0, cliff: 0, end: 0, token: zeroAddress, amount: 0n, claimed: 0n, reclaimed: false, claimable: 0n, settled: false };
  const c = await publicClient();
  const read = <F extends "beneficiary" | "start" | "cliff" | "end" | "token" | "amount" | "claimed" | "reclaimed" | "claimable" | "settled">(f: F) =>
    c.readContract({ address: box, abi: LOCK_BOX_ABI, functionName: f } as never) as Promise<unknown>;
  const [beneficiary, start, cliff, end, token, amount, claimed, reclaimed, claimable, settled] = await Promise.all(
    (["beneficiary", "start", "cliff", "end", "token", "amount", "claimed", "reclaimed", "claimable", "settled"] as const).map(read),
  );
  return {
    box,
    paid: true as const,
    beneficiary: beneficiary as Address,
    start: Number(start),
    cliff: Number(cliff),
    end: Number(end),
    token: token as Address,
    amount: amount as bigint,
    claimed: claimed as bigint,
    reclaimed: reclaimed as boolean,
    claimable: claimable as bigint,
    settled: settled as boolean,
  };
}

/** Share of a schedule unlocked at `at` (0..1), as the contract computes it. */
export function unlockedShare(lock: Pick<DealLock, "start" | "cliff" | "end">, at: number): number {
  if (at < lock.cliff) return 0;
  if (at >= lock.end) return 1;
  return (at - lock.start) / (lock.end - lock.start);
}
