import assert from "node:assert/strict";
import { describe, it } from "node:test";
import nacl from "tweetnacl";
import { getAddress, keccak256, slice, type Address, type Hex } from "viem";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { describeLock, lockFromPlan, lockSalt, type DealLock } from "../src/locked.ts";

const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
const KNTQ = "0x00000000000000000000000000000000000000A1";
const ESCROW = "0x00000000000000000000000000000000000000E5";
const LOCKED = getAddress("0x00000000000000000000000000000000000010C4");
const TOKEN = "0x1111111111111111111111111111111111111111";
const BUYER = getAddress("0x2222222222222222222222222222222222222222");
const SELLER = "0x3333333333333333333333333333333333333333";
const PAYOUT = "0x4444444444444444444444444444444444444444";
const NONCE = `0x${"07".repeat(32)}` as Hex;
const PLAN = { cliffSeconds: 91 * 86400, endSeconds: 365 * 86400 };
/** a fake LockedOtc.boxAddress: one address per beneficiary, schedule and nonce */
const boxOf = (l: DealLock) => getAddress(slice(keccak256(lockSalt(l)), 12));
let lockedReadable = true;

let clock = 1_800_000_000;
const paid = new Map<string, DealLock>();

function setup(env: Record<string, string> = { LOCKED_OTC_ADDRESS: LOCKED }) {
  const cfg = loadConfig({ ESCROW_ADDRESS: ESCROW, KNTQ_ADDRESS: KNTQ, PUBLIC_URL: "https://otc.example", ...env });
  return createApp({
    cfg,
    db: openDb(":memory:"),
    now: () => clock,
    relayer: { info: () => ({ enabled: false, address: null, problem: null, minFee: { hype: "1", kntq: "1" }, sendMode: "direct" as const }), relayDeposit: async () => Promise.reject(new Error("unused")) },
    readPrice: async () => Promise.reject(new Error("n/a")),
    // a fake LockedOtc: a deal's box exists once `paid` has it
    readLock: async (id) => {
      const l = paid.get(id.toLowerCase());
      return l
        ? { box: boxOf(l), beneficiary: l.beneficiary, token: TOKEN as Address, amount: 10n ** 21n, start: l.start, cliff: l.cliff, end: l.end, claimed: 0n, claimable: 0n, reclaimed: false, settled: true }
        : null;
    },
    lockBoxAddress: async (l) => {
      if (!lockedReadable) throw new Error("rpc down");
      return boxOf(l);
    },
  });
}

async function call(app: ReturnType<typeof setup>, method: string, path: string, body?: unknown, token?: string) {
  const res = await app.request(path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as any };
}

async function lockedListing(app: ReturnType<typeof setup>, lock: unknown = PLAN) {
  const kp = nacl.box.keyPair();
  const r = await call(app, "POST", "/rfqs", { side: "sell", token: TOKEN, payToken: "KNTQ", amount: "1000000000000000000000", replySeconds: 3600, encPubKey: b64(kp.publicKey), lock });
  return r;
}

async function quoteOn(app: ReturnType<typeof setup>, id: string) {
  const kp = nacl.box.keyPair();
  const q = await call(app, "POST", `/rfqs/${id}/quotes`, { sellerEncPubKey: b64(kp.publicKey), nonce: b64(nacl.randomBytes(24)), ciphertext: b64(nacl.randomBytes(64)) });
  return q.json as { quoteId: string; quoteToken: string };
}

function lockedTerms(lock: DealLock, over: Record<string, string> = {}) {
  return {
    buyer: boxOf(lock),
    seller: SELLER,
    token: TOKEN,
    amount: "1000000000000000000000",
    payToken: KNTQ,
    price: "25000000000",
    sellerPayout: PAYOUT,
    referrer: "0x0000000000000000000000000000000000000000",
    relayerFee: "0",
    deadline: String(clock + 3600),
    salt: lockSalt(lock),
    ...over,
  };
}

const wire = (l: DealLock) => ({ ...l });

describe("locked sales", () => {
  it("a sell request can carry a schedule, shown on the listing", async () => {
    const app = setup();
    const r = await lockedListing(app);
    assert.equal(r.status, 201);
    const pub = await call(app, "GET", `/rfqs/${r.json.id}`);
    assert.deepEqual(pub.json.lock, PLAN);
    const plain = await call(app, "POST", "/rfqs", { side: "sell", token: TOKEN, payToken: "KNTQ", amount: "1", replySeconds: 3600, encPubKey: b64(nacl.box.keyPair().publicKey) });
    assert.equal((await call(app, "GET", `/rfqs/${plain.json.id}`)).json.lock, null);
  });

  it("is refused without LockedOtc, on a buy request, or with a bad schedule", async () => {
    assert.equal((await lockedListing(setup({}))).status, 400, "no LockedOtc configured");
    const app = setup();
    const buy = await call(app, "POST", "/rfqs", { side: "buy", token: TOKEN, payToken: "KNTQ", amount: "1", replySeconds: 3600, encPubKey: b64(nacl.box.keyPair().publicKey), lock: PLAN });
    assert.equal(buy.status, 400);
    assert.equal((await lockedListing(app, { cliffSeconds: 400 * 86400, endSeconds: 360 * 86400 })).status, 400, "cliff after the end");
    assert.equal((await lockedListing(app, { cliffSeconds: 0, endSeconds: 3651 * 86400 })).status, 400, "longer than ten years");
    const split = await call(app, "POST", "/rfqs", { side: "sell", token: TOKEN, payToken: "KNTQ", amount: "1", replySeconds: 3600, encPubKey: b64(nacl.box.keyPair().publicKey), lock: PLAN, allowPartial: true });
    assert.equal(split.status, 400, "a locked sale is taken whole");
    assert.match(split.json.error, /taken whole/);
  });

  it("accepts a deal whose buyer is its lock's box, with its schedule's salt, and hands the lock to the buyer", async () => {
    const app = setup();
    const r = await lockedListing(app);
    const q = await quoteOn(app, r.json.id);
    const lock = lockFromPlan(PLAN, clock, BUYER, NONCE);
    const acc = await call(app, "POST", `/rfqs/${r.json.id}/accept`, { quoteId: q.quoteId, terms: lockedTerms(lock), lock: wire(lock) }, r.json.manageToken);
    assert.equal(acc.status, 200, JSON.stringify(acc.json));
    assert.equal(acc.json.lock.beneficiary, BUYER);

    // the buyer's page gets the lock it needs to pay
    const mine = await call(app, "GET", `/quotes/${q.quoteId}`, undefined, q.quoteToken);
    assert.deepEqual(mine.json.lock, lock);
    const deal = await call(app, "GET", `/rfqs/${r.json.id}/deal`, undefined, r.json.manageToken);
    assert.deepEqual(deal.json.lock, lock);
  });

  it("refuses locked deals that don't match their posting", async () => {
    const app = setup();
    const r = await lockedListing(app);
    const q = await quoteOn(app, r.json.id);
    const lock = lockFromPlan(PLAN, clock, BUYER, NONCE);
    const try_ = (terms: unknown, l: unknown) => call(app, "POST", `/rfqs/${r.json.id}/accept`, { quoteId: q.quoteId, terms, lock: l }, r.json.manageToken);

    assert.equal((await try_(lockedTerms(lock), undefined)).status, 400, "no lock given");
    assert.equal((await try_(lockedTerms(lock, { buyer: BUYER }), wire(lock))).status, 400, "the buyer isn't the box: tokens would skip the lock");
    assert.equal((await try_(lockedTerms(lock, { buyer: LOCKED }), wire(lock))).status, 400, "LockedOtc itself as the buyer");
    const other = lockFromPlan(PLAN, clock, BUYER, `0x${"08".repeat(32)}` as Hex);
    assert.equal((await try_(lockedTerms(lock, { buyer: boxOf(other) }), wire(lock))).status, 400, "another lock's box");
    assert.equal((await try_(lockedTerms(lock, { sellerPayout: boxOf(lock) }), wire(lock))).status, 400, "paying the seller into the box");
    assert.equal((await try_(lockedTerms(lock, { referrer: boxOf(lock) }), wire(lock))).status, 400, "the box as referrer");
    lockedReadable = false;
    assert.equal((await try_(lockedTerms(lock), wire(lock))).status, 400, "LockedOtc unreadable: refused, not waved through");
    lockedReadable = true;
    assert.equal((await try_(lockedTerms(lock, { salt: `0x${"01".repeat(32)}` }), wire(lock))).status, 400, "a salt that isn't the lock's");
    const shorter = { ...lock, end: lock.start + 86400 };
    assert.equal((await try_(lockedTerms(shorter), wire(shorter))).status, 400, "a shorter schedule than posted");
    const later = lockFromPlan(PLAN, clock + 3600, BUYER, NONCE);
    assert.equal((await try_(lockedTerms(later), wire(later))).status, 400, "starting an hour from now");
    const toSeller = lockFromPlan(PLAN, clock, getAddress(SELLER), NONCE);
    assert.equal((await try_(lockedTerms(toSeller), wire(toSeller))).status, 400, "the seller as beneficiary");
    const toNobody = lockFromPlan(PLAN, clock, "0x0000000000000000000000000000000000000000", NONCE);
    assert.equal((await try_(lockedTerms(toNobody), wire(toNobody))).status, 400, "the zero address as beneficiary");
    // terms the escrow itself would refuse are refused here too, so a request is never stuck as accepted
    for (const [what, over] of [
      ["price 0", { price: "0" }],
      ["seller 0x0", { seller: "0x0000000000000000000000000000000000000000" }],
      ["payout 0x0", { sellerPayout: "0x0000000000000000000000000000000000000000" }],
      ["relayer fee eats the price", { relayerFee: "25000000000" }],
    ] as const)
      assert.equal((await try_(lockedTerms(lock, over), wire(lock))).status, 400, what);
    // nothing was accepted along the way
    assert.equal((await try_(lockedTerms(lock), wire(lock))).status, 200);
  });

  it("an ordinary request can't carry a lock or make LockedOtc a party", async () => {
    const app = setup();
    const r = await call(app, "POST", "/rfqs", { side: "sell", token: TOKEN, payToken: "KNTQ", amount: "1000000000000000000000", replySeconds: 3600, encPubKey: b64(nacl.box.keyPair().publicKey) });
    const q = await quoteOn(app, r.json.id);
    const lock = lockFromPlan(PLAN, clock, BUYER, NONCE);
    for (const role of ["buyer", "sellerPayout", "referrer"]) {
      const viaLock = await call(app, "POST", `/rfqs/${r.json.id}/accept`, { quoteId: q.quoteId, terms: lockedTerms(lock, { buyer: BUYER, [role]: LOCKED }) }, r.json.manageToken);
      assert.equal(viaLock.status, 400, role);
    }
    const withLock = await call(app, "POST", `/rfqs/${r.json.id}/accept`, { quoteId: q.quoteId, terms: lockedTerms(lock, { buyer: BUYER }), lock: wire(lock) }, r.json.manageToken);
    assert.equal(withLock.status, 400);
  });

  it("lists a wallet's positions only once they are paid in", async () => {
    const app = setup();
    const r = await lockedListing(app);
    const q = await quoteOn(app, r.json.id);
    const lock = lockFromPlan(PLAN, clock, BUYER, NONCE);
    const acc = await call(app, "POST", `/rfqs/${r.json.id}/accept`, { quoteId: q.quoteId, terms: lockedTerms(lock), lock: wire(lock) }, r.json.manageToken);
    const none = await call(app, "GET", `/locks?beneficiary=${BUYER}`);
    assert.deepEqual(none.json.positions, [], "accepted but not paid: the terms stay private");
    paid.set(acc.json.dealId.toLowerCase(), lock);
    const some = await call(app, "GET", `/locks?beneficiary=${BUYER.toLowerCase()}`);
    assert.equal(some.json.positions.length, 1);
    assert.equal(some.json.positions[0].dealId, acc.json.dealId);
    assert.equal(some.json.positions[0].cliff, lock.cliff);
    assert.equal(some.json.positions[0].box, boxOf(lock));
    assert.equal((await call(app, "GET", `/locks?beneficiary=${SELLER}`)).json.positions.length, 0);
    assert.equal((await call(app, "GET", "/locks?beneficiary=nope")).status, 400);
  });

  it("describes schedules in words", () => {
    assert.equal(describeLock(PLAN), "nothing for 3 months, then 24% at once and the rest evenly until 1 year");
    assert.equal(describeLock({ cliffSeconds: 0, endSeconds: 183 * 86400 }), "unlocks evenly over 6 months");
    assert.equal(describeLock({ cliffSeconds: 0, endSeconds: 90 * 86400 }), "unlocks evenly over 90 days");
    assert.equal(describeLock({ cliffSeconds: 0, endSeconds: 365 * 86400 }), "unlocks evenly over 1 year");
    assert.equal(describeLock({ cliffSeconds: 183 * 86400, endSeconds: 183 * 86400 }), "all of it unlocks after 6 months");
  });
});
