import assert from "node:assert/strict";
import { describe, it } from "node:test";
import nacl from "tweetnacl";
import { getAddress, parseEther, verifyMessage } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import type { Relayer } from "../src/relayer.ts";
import { createRoom, roomMessage } from "../src/room.ts";
import { OtcAgent } from "../src/sdk/client.ts";

const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
const OMBR = getAddress("0x6e50368e79439d13dEcc03206736FEB89f4436C9");
const TOKEN = getAddress("0x1111111111111111111111111111111111111111");
const WHALE_KEY = generatePrivateKey();
const whale = privateKeyToAccount(WHALE_KEY);
const shrimp = privateKeyToAccount(generatePrivateKey());
const NOW = 1_800_000_000;

function setup(now: () => number = () => NOW) {
  const relayer: Relayer = { info: () => ({ enabled: false, address: null, problem: null, minFee: { hype: "1", kntq: "1" }, sendMode: "direct" as const }), relayDeposit: async () => Promise.reject(new Error("unused")) };
  const activity: string[] = [];
  const app = createApp({
    cfg: loadConfig({ ESCROW_ADDRESS: "0x00000000000000000000000000000000000000E5", KNTQ_ADDRESS: "0x00000000000000000000000000000000000000A1", PLATFORM_TOKEN_ADDRESS: OMBR, PLATFORM_TOKEN_DISCOUNT_MIN: "1000000" }),
    db: openDb(":memory:"),
    relayer,
    readPrice: async () => Promise.reject(new Error("n/a")),
    readToken: async (address) => ({ address, isContract: true, name: "Token", symbol: "TKN", decimals: 18, totalSupply: null, permit: false, blockNumber: "1" }),
    roomBalance: async (h) => (h === whale.address ? parseEther("2000000") : parseEther("999999")),
    verifySig: (address, message, signature) => verifyMessage({ address, message, signature }),
    now,
  });
  const call = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const res = await app.request(path, { method, headers: { "content-type": "application/json", ...headers }, body: body === undefined ? undefined : JSON.stringify(body) });
    return { status: res.status, json: (await res.json().catch(() => null)) as any };
  };
  const pass = async (who: typeof whale, issuedAt = NOW) =>
    call("POST", "/room/pass", { address: who.address, issuedAt, signature: await who.signMessage({ message: roomMessage(who.address, issuedAt) }) });
  /** an SDK agent talking to this app */
  const agent = (privateKey?: `0x${string}`) =>
    new OtcAgent({ apiUrl: "http://desk", privateKey, fetch: ((url: string, init?: RequestInit) => app.request(url.replace("http://desk", ""), init)) as typeof fetch });
  return { call, pass, activity, agent };
}

const post = (priv: boolean) => ({ side: "buy", token: TOKEN, payToken: "HYPE", sizeUsd: 250_000, replySeconds: 3600, encPubKey: b64(nacl.box.keyPair().publicKey), private: priv });
const quote = () => ({ sellerEncPubKey: b64(nacl.box.keyPair().publicKey), nonce: b64(nacl.randomBytes(24)), ciphertext: b64(nacl.randomBytes(80)) });

describe("private room", () => {
  it("hides a private request from everyone without a pass, and from the public activity", async () => {
    const { call } = setup();
    const pub = await call("POST", "/rfqs", post(false));
    const priv = await call("POST", "/rfqs", post(true));
    assert.equal(priv.status, 201);
    const list = await call("GET", "/rfqs");
    assert.deepEqual(list.json.map((r: any) => r.id), [pub.json.id]);
    const one = await call("GET", `/rfqs/${priv.json.id}`);
    assert.equal(one.status, 403);
    assert.equal(one.json.error, "private");
    assert.match(one.json.message, /at least 1000000 OMBR/);
    assert.equal((await call("POST", `/rfqs/${priv.json.id}/quotes`, quote())).status, 403);
    assert.equal((await call("GET", `/rfqs/${priv.json.id}/card.png`)).status, 404);
    // the poster still reads it with their manage token
    const own = await call("GET", `/rfqs/${priv.json.id}`, undefined, { authorization: `Bearer ${priv.json.manageToken}` });
    assert.equal(own.status, 200);
    assert.equal(own.json.private, true);
    const act = await call("GET", "/activity?after=0");
    assert.deepEqual(act.json.events.map((e: any) => e.rfqId), [pub.json.id]);
  });

  it("gives a holder a pass that shows and quotes private requests", async () => {
    const { call, pass } = setup();
    const priv = await call("POST", "/rfqs", post(true));
    const p = await pass(whale);
    assert.equal(p.status, 200, JSON.stringify(p.json));
    const h = { "x-room-pass": p.json.pass };
    assert.deepEqual((await call("GET", "/rfqs", undefined, h)).json.map((r: any) => r.id), [priv.json.id]);
    assert.equal((await call("GET", `/rfqs/${priv.json.id}`, undefined, h)).status, 200);
    assert.equal((await call("POST", `/rfqs/${priv.json.id}/quotes`, quote(), h)).status, 201);
    // the quote on a private request stays out of the activity too
    assert.deepEqual((await call("GET", "/activity?after=0")).json.events, []);
  });

  it("refuses wallets under the bar, someone else's signature, stale signatures and forged passes", async () => {
    const { call, pass } = setup();
    const small = await pass(shrimp);
    assert.equal(small.status, 403);
    assert.match(small.json.error, /at least 1000000/);
    const issuedAt = NOW;
    const forged = await call("POST", "/room/pass", { address: whale.address, issuedAt, signature: await shrimp.signMessage({ message: roomMessage(whale.address, issuedAt) }) });
    assert.equal(forged.status, 403);
    assert.equal((await pass(whale, NOW - 3600)).status, 400);
    const good = (await pass(whale)).json.pass as string;
    const tampered = good.replace(whale.address.slice(2, 6).toLowerCase(), "dead");
    assert.equal((await call("GET", "/rfqs", undefined, { "x-room-pass": tampered })).json.length, 0);
  });

  it("is off without the platform token, and passes expire", async () => {
    const off = createRoom({ token: null, minWhole: "1000000", balanceOf: async () => 0n, verify: async () => true, now: () => NOW });
    assert.equal(off.enabled, false);
    await assert.rejects(off.issue({}), /isn't open/);
    let t = NOW;
    const room = createRoom({ token: OMBR, minWhole: "1", balanceOf: async () => parseEther("5"), verify: async () => true, now: () => t, ttl: 60 });
    const { pass } = await room.issue({ address: whale.address, issuedAt: t, signature: "0x01" });
    assert.equal(room.check(pass), whale.address);
    t += 61;
    assert.equal(room.check(pass), null);
  });
});

describe("private room through the SDK", () => {
  it("lets a holder agent see and read private requests on its own; others and keyless agents see none", async () => {
    const { agent } = setup(() => Math.floor(Date.now() / 1000));
    const poster = agent();
    const bid = await poster.createBid({ token: TOKEN, sizeUsd: 100_000, payWith: "HYPE", replyMinutes: 60, private: true });
    // no key: no pass, so nothing private is listed
    assert.equal((await poster.listBids()).length, 0);
    const small = agent(generatePrivateKey());
    assert.equal((await small.listBids()).length, 0);
    assert.equal(await small.enterRoom(), null);
    const maker = agent(WHALE_KEY);
    const seen = await maker.listBids();
    assert.deepEqual(seen.map((b) => [b.bidId, b.private]), [[bid.bidId, true]]);
  });
});
