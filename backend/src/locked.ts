/**
 * Locked-token deals (contracts/src/LockedOtc.sol). A sell request can carry an unlock schedule: the buyer gets
 * the tokens on that schedule instead of at settlement. On-chain each locked deal's buyer is its own LockBox, made
 * by LockedOtc when the buyer pays: it pays in for the real buyer (the beneficiary), receives the tokens when the
 * deal settles and releases them as they unlock. The box's address (LockedOtc.boxAddress) and the deal's salt
 * (lockSalt) both commit to the beneficiary and the schedule, so the deal both sides deposit into does too.
 *
 * Shared by the server (it checks every accepted locked deal) and the site (it builds and re-checks them).
 */
import { encodeAbiParameters, getAddress, isAddress, keccak256, parseAbi, zeroAddress, type Address, type Hex } from "viem";
import { z } from "zod";

export const LOCKED_OTC_ABI = parseAbi([
  "struct Terms { address buyer; address seller; address token; uint256 amount; address payToken; uint256 price; address sellerPayout; address referrer; uint256 relayerFee; uint64 deadline; bytes32 salt; }",
  "struct Lock { uint64 start; uint64 cliff; uint64 end; }",
  "function pay(Terms t, Lock l, bytes32 nonce) payable returns (address box)",
  "function lockSalt(address beneficiary, Lock l, bytes32 nonce) pure returns (bytes32)",
  "function boxAddress(address beneficiary, Lock l, bytes32 nonce) view returns (address)",
  "function boxOf(bytes32 dealId) view returns (address)",
  "function escrow() view returns (address)",
  "function MAX_LOCK() view returns (uint256)",
]);

/** One locked deal's box: the deal's buyer on the escrow, holding and releasing its tokens. */
export const LOCK_BOX_ABI = parseAbi([
  "struct Terms { address buyer; address seller; address token; uint256 amount; address payToken; uint256 price; address sellerPayout; address referrer; uint256 relayerFee; uint64 deadline; bytes32 salt; }",
  "function claim() returns (uint256)",
  "function claimTo(address to) returns (uint256)",
  "function reclaim(Terms t)",
  "function reclaimTo(Terms t, address to)",
  "function setBeneficiary(address to)",
  "function claimable() view returns (uint256)",
  "function unlocked(uint256 at) view returns (uint256)",
  "function settled() view returns (bool)",
  "function beneficiary() view returns (address)",
  "function dealId() view returns (bytes32)",
  "function token() view returns (address)",
  "function amount() view returns (uint256)",
  "function claimed() view returns (uint256)",
  "function reclaimed() view returns (bool)",
  "function start() view returns (uint64)",
  "function cliff() view returns (uint64)",
  "function end() view returns (uint64)",
  "function factory() view returns (address)",
]);

/** The lock as LockedOtc's functions take it. */
export const lockArg = (l: Pick<DealLock, "start" | "cliff" | "end">) => ({ start: BigInt(l.start), cliff: BigInt(l.cliff), end: BigInt(l.end) });

/** Longest schedule the contract accepts (MAX_LOCK). */
export const MAX_LOCK_SECONDS = 3650 * 86400;

/** A posting's schedule, relative to the moment its deal is made: nothing before `cliffSeconds`, all by `endSeconds`. */
export const LockPlanSchema = z
  .object({
    cliffSeconds: z.number().int().min(0).max(MAX_LOCK_SECONDS),
    endSeconds: z.number().int().min(86400, "the unlock must run at least a day").max(MAX_LOCK_SECONDS),
  })
  .refine((l) => l.cliffSeconds <= l.endSeconds, "the cliff can't be after the end of the unlock");
export type LockPlan = z.infer<typeof LockPlanSchema>;

/** A deal's schedule, in absolute unix seconds, with its beneficiary and nonce (what pay() needs). */
export interface DealLock {
  beneficiary: Address;
  start: number;
  cliff: number;
  end: number;
  nonce: Hex;
}

export const DealLockSchema = z.object({
  beneficiary: z.string().refine(isAddress, "invalid beneficiary").transform((a) => getAddress(a)),
  start: z.number().int().nonnegative(),
  cliff: z.number().int().nonnegative(),
  end: z.number().int().nonnegative(),
  nonce: z.string().regex(/^0x[0-9a-fA-F]{64}$/).transform((s) => s.toLowerCase() as Hex),
});

/** The salt LockedOtc requires: keccak256(abi.encode("ombriq.locked.v1", beneficiary, start, cliff, end, nonce)). */
export function lockSalt(l: Pick<DealLock, "beneficiary" | "start" | "cliff" | "end" | "nonce">): Hex {
  return keccak256(
    encodeAbiParameters(
      [{ type: "string" }, { type: "address" }, { type: "uint64" }, { type: "uint64" }, { type: "uint64" }, { type: "bytes32" }],
      ["ombriq.locked.v1", getAddress(l.beneficiary), BigInt(l.start), BigInt(l.cliff), BigInt(l.end), l.nonce],
    ),
  );
}

/** The schedule a posting's plan gives a deal made at `start`. */
export function lockFromPlan(plan: LockPlan, start: number, beneficiary: Address, nonce: Hex): DealLock {
  return { beneficiary: getAddress(beneficiary), start, cliff: start + plan.cliffSeconds, end: start + plan.endSeconds, nonce };
}

/** How far a deal's start may sit from the server's clock when it is accepted. */
export const START_SLACK = 10 * 60;

/**
 * Everything wrong with a locked deal, for a posting with `plan`: the deal's buyer must be the box LockedOtc makes
 * for this lock (`box`, from LockedOtc.boxAddress), carry the salt of its schedule, follow the posting's plan and
 * start about now. Empty when it's sound.
 */
export function lockProblems(
  plan: LockPlan,
  lock: DealLock,
  terms: { buyer: Address; seller: Address; sellerPayout: Address; referrer: Address; salt: Hex; deadline: bigint },
  box: Address,
  now: number,
): string[] {
  const out: string[] = [];
  if (getAddress(terms.buyer) !== getAddress(box)) out.push("a locked deal's buyer must be its LockBox");
  // anything else sent to the box would only be recoverable by the buyer
  if (getAddress(terms.sellerPayout) === getAddress(box) || getAddress(terms.referrer) === getAddress(box)) out.push("the payout and referrer can't be the LockBox");
  if (terms.salt.toLowerCase() !== lockSalt(lock).toLowerCase()) out.push("terms.salt isn't this deal's lock");
  if (lock.cliff - lock.start !== plan.cliffSeconds || lock.end - lock.start !== plan.endSeconds) out.push("the lock doesn't follow the posting's schedule");
  if (Math.abs(lock.start - now) > START_SLACK) out.push("the lock must start now");
  const b = getAddress(lock.beneficiary);
  if (b === zeroAddress || b === getAddress(box) || b === getAddress(terms.seller) || b === getAddress(terms.sellerPayout)) out.push("the beneficiary must be the buyer's own wallet");
  return out;
}

/** Whole days in `m` calendar months: a year is 365 days, a month a twelfth of it (3 months = 91 days). */
export const monthDays = (m: number) => Math.round((m * 365) / 12);
/** `m` calendar months in seconds, as a lock's cliff or end. */
export const monthSeconds = (m: number) => monthDays(m) * 86400;

/** "nothing for 3 months, then 24% at once and the rest evenly until 1 year" */
export function describeLock(plan: LockPlan): string {
  const d = (s: number) => {
    const days = Math.round(s / 86400);
    if (days % 365 === 0 && days >= 365) return `${days / 365} year${days === 365 ? "" : "s"}`;
    const m = Array.from({ length: 11 }, (_, i) => i + 1).find((k) => monthDays(k) === days);
    if (m) return `${m} month${m === 1 ? "" : "s"}`;
    return `${days} day${days === 1 ? "" : "s"}`;
  };
  if (plan.cliffSeconds === plan.endSeconds) return `all of it unlocks after ${d(plan.endSeconds)}`;
  if (plan.cliffSeconds === 0) return `unlocks evenly over ${d(plan.endSeconds)}`;
  // what accrued since the start comes free at the cliff
  const atCliff = Math.floor((plan.cliffSeconds * 100) / plan.endSeconds);
  return `nothing for ${d(plan.cliffSeconds)}, then ${atCliff}% at once and the rest evenly until ${d(plan.endSeconds)}`;
}
