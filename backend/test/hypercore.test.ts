/**
 * HyperCore (Hyperliquid's own chain) support: the signing algorithm against the official Python SDK's published
 * vectors (tests/signing_test.py), msgpack details, and the market/transfer helpers.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { privateKeyToAccount } from "viem/accounts";
import { packb, type Packable } from "../src/hypercore/msgpack.ts";
import { actionHash, signL1Action, signUserAction, type Signature } from "../src/hypercore/signing.ts";

const KEY = "0x0123456789012345678901234567890123456789012345678901234567890123";
const wallet = privateKeyToAccount(KEY);
const same = (got: Signature, want: { r: string; s: string; v: number }) => {
  assert.equal(BigInt(got.r), BigInt(want.r), "r");
  assert.equal(BigInt(got.s), BigInt(want.s), "s");
  assert.equal(got.v, want.v, "v");
};
const order = (asset: number, sz: string, px: string, t: Packable, cloid?: string): Packable => ({
  type: "order",
  orders: [{ a: asset, b: true, p: px, s: sz, r: false, t, ...(cloid ? { c: cloid } : {}) }],
  grouping: "na",
});

describe("HyperCore msgpack", () => {
  it("encodes like Python's msgpack.packb: smallest forms, keys in order, no floats", () => {
    assert.deepEqual([...packb({ a: 1 })], [0x81, 0xa1, 0x61, 0x01]);
    assert.deepEqual([...packb(100000000000)], [0xcf, 0, 0, 0, 0x17, 0x48, 0x76, 0xe8, 0]);
    assert.deepEqual([...packb(255)], [0xcc, 0xff]);
    assert.deepEqual([...packb(256)], [0xcd, 1, 0]);
    assert.deepEqual([...packb(-1)], [0xff]);
    assert.deepEqual([...packb(-33)], [0xd0, 0xdf]);
    assert.deepEqual([...packb("x".repeat(32)).slice(0, 2)], [0xd9, 32], "str8 above 31 bytes");
    assert.deepEqual([...packb([true, false, null])], [0x93, 0xc3, 0xc2, 0xc0]);
    assert.throws(() => packb(1.5), /safe integer/);
    assert.throws(() => packb({ a: undefined as never }), /undefined/);
  });
});

describe("HyperCore signing (the Python SDK's vectors)", () => {
  it("hashes an order action to the phantom agent's connectionId seen in production", () => {
    const a = order(4, "0.0147", "1670.1", { limit: { tif: "Ioc" } });
    assert.equal(actionHash(a, null, 1677777606040), "0x0fcbeda5ae3c4950a548021552a4fea2226858c4453571bf3f24ba017eac2908");
  });

  it("signs L1 actions: dummy, orders (Gtc, cloid, trigger), vault, sub-accounts, schedule cancel", async () => {
    const dummy = { type: "dummy", num: 100000000000 };
    same(await signL1Action(wallet, dummy, 0), { r: "0x53749d5b30552aeb2fca34b530185976545bb22d0b3ce6f62e31be961a59298", s: "0x755c40ba9bf05223521753995abb2f73ab3229be8ec921f350cb447e384d8ed8", v: 27 });
    same(await signL1Action(wallet, dummy, 0, { mainnet: false }), { r: "0x542af61ef1f429707e3c76c5293c80d01f74ef853e34b76efffcb57e574f9510", s: "0x17b8b32f086e8cdede991f1e2c529f5dd5297cbe8128500e00cbaf766204a613", v: 28 });

    const gtc = order(1, "100", "100", { limit: { tif: "Gtc" } });
    same(await signL1Action(wallet, gtc, 0), { r: "0xd65369825a9df5d80099e513cce430311d7d26ddf477f5b3a33d2806b100d78e", s: "0x2b54116ff64054968aa237c20ca9ff68000f977c93289157748a3162b6ea940e", v: 28 });
    same(await signL1Action(wallet, gtc, 0, { mainnet: false }), { r: "0x82b2ba28e76b3d761093aaded1b1cdad4960b3af30212b343fb2e6cdfa4e3d54", s: "0x6b53878fc99d26047f4d7e8c90eb98955a109f44209163f52d8dc4278cbbd9f5", v: 27 });

    const cloid = order(1, "100", "100", { limit: { tif: "Gtc" } }, "0x00000000000000000000000000000001");
    same(await signL1Action(wallet, cloid, 0), { r: "0x41ae18e8239a56cacbc5dad94d45d0b747e5da11ad564077fcac71277a946e3", s: "0x3c61f667e747404fe7eea8f90ab0e76cc12ce60270438b2058324681a00116da", v: 27 });
    same(await signL1Action(wallet, cloid, 0, { mainnet: false }), { r: "0xeba0664bed2676fc4e5a743bf89e5c7501aa6d870bdb9446e122c9466c5cd16d", s: "0x7f3e74825c9114bc59086f1eebea2928c190fdfbfde144827cb02b85bbe90988", v: 28 });

    const tpsl = order(1, "100", "100", { trigger: { isMarket: true, triggerPx: "103", tpsl: "sl" } });
    same(await signL1Action(wallet, tpsl, 0), { r: "0x98343f2b5ae8e26bb2587daad3863bc70d8792b09af1841b6fdd530a2065a3f9", s: "0x6b5bb6bb0633b710aa22b721dd9dee6d083646a5f8e581a20b545be6c1feb405", v: 27 });
    same(await signL1Action(wallet, tpsl, 0, { mainnet: false }), { r: "0x971c554d917c44e0e1b6cc45d8f9404f32172a9d3b3566262347d0302896a2e4", s: "0x206257b104788f80450f8e786c329daa589aa0b32ba96948201ae556d5637eac", v: 28 });

    const vault = "0x1719884eb866cb12b2287399b15f7db5e7d775ea";
    same(await signL1Action(wallet, dummy, 0, { vault }), { r: "0x3c548db75e479f8012acf3000ca3a6b05606bc2ec0c29c50c515066a326239", s: "0x4d402be7396ce74fbba3795769cda45aec00dc3125a984f2a9f23177b190da2c", v: 28 });
    same(await signL1Action(wallet, dummy, 0, { vault, mainnet: false }), { r: "0xe281d2fb5c6e25ca01601f878e4d69c965bb598b88fac58e475dd1f5e56c362b", s: "0x7ddad27e9a238d045c035bc606349d075d5c5cd00a6cd1da23ab5c39d4ef0f60", v: 27 });

    const sub = { type: "createSubAccount", name: "example" };
    same(await signL1Action(wallet, sub, 0), { r: "0x51096fe3239421d16b671e192f574ae24ae14329099b6db28e479b86cdd6caa7", s: "0xb71f7d293af92d3772572afb8b102d167a7cef7473388286bc01f52a5c5b423", v: 27 });
    const transfer = { type: "subAccountTransfer", subAccountUser: "0x1d9470d4b963f552e6f671a81619d395877bf409", isDeposit: true, usd: 10 };
    same(await signL1Action(wallet, transfer, 0), { r: "0x43592d7c6c7d816ece2e206f174be61249d651944932b13343f4d13f306ae602", s: "0x71a926cb5c9a7c01c3359ec4c4c34c16ff8107d610994d4de0e6430e5cc0f4c9", v: 28 });

    same(await signL1Action(wallet, { type: "scheduleCancel" }, 0), { r: "0x6cdfb286702f5917e76cd9b3b8bf678fcc49aec194c02a73e6d4f16891195df9", s: "0x6557ac307fa05d25b8d61f21fb8a938e703b3d9bf575f6717ba21ec61261b2a0", v: 27 });
    same(await signL1Action(wallet, { type: "scheduleCancel", time: 123456789 }, 0), { r: "0x609cb20c737945d070716dcc696ba030e9976fcf5edad87afa7d877493109d55", s: "0x16c685d63b5c7a04512d73f183b3d7a00da5406ff1f8aad33f8ae2163bab758b", v: 28 });
  });

  it("signs a user-signed action (usdSend on testnet, signatureChainId 0x66eee)", async () => {
    const sig = await signUserAction(wallet, "HyperliquidTransaction:UsdSend", {
      type: "usdSend",
      signatureChainId: "0x66eee",
      hyperliquidChain: "Testnet",
      destination: "0x5e9ee1089755c3435139848e47e6635505d5a13a",
      amount: "1",
      time: 1687816341423,
    });
    same(sig, { r: "0x637b37dd731507cdd24f46532ca8ba6eec616952c56218baeff04144e4a77073", s: "0x11a6a24900e6e314136d2592e2f8d502cd89b7c15b198e1bee043c9589f9fad7", v: 27 });
  });
});

import { iocOrder, parseBook, parseSpotMeta, priceString, sizeString, walk, type SpotPair } from "../src/hypercore/market.ts";
import { approveAgentAction, coreAmountString, coreSendAction, coreToEvmAction, coreWeiToEvm, evmAmountMovable, evmToCoreTx, evmToCoreWei, hypeToCoreTx, systemAddress } from "../src/hypercore/transfers.ts";
import { HyperliquidError, nextNonce, readFills } from "../src/hypercore/exchange.ts";
import { decodeFunctionData, erc20Abi } from "viem";

const META = {
  tokens: [
    { name: "USDC", index: 0, tokenId: "0x6d1e7cde53ba9467b783cb7c530ce054", szDecimals: 8, weiDecimals: 8, evmContract: { address: "0x6b9e773128f453f5c2c60935ee2de2cbc5390a24", evm_extra_wei_decimals: -2 } },
    { name: "HYPE", index: 150, tokenId: "0x0d01dc56dcaaca66ad901c959b4011ec", szDecimals: 2, weiDecimals: 8, evmContract: null },
    { name: "NVDAX", index: 845, tokenId: "0x8e3a7531199e3f0d6e616a1f9edae9a3", szDecimals: 2, weiDecimals: 8, evmContract: { address: "0xa8ddb5cd96b5222afe198316e9a57caa642850d5", evm_extra_wei_decimals: 10 } },
  ],
  universe: [
    { tokens: [150, 0], name: "@107", index: 107 },
    { tokens: [845, 0], name: "@702", index: 702 },
  ],
};
const book = parseBook({
  time: 1,
  levels: [
    [{ px: "153.2", sz: "10", n: 1 }, { px: "153.0", sz: "20", n: 1 }, { px: "152.0", sz: "100", n: 2 }],
    [{ px: "153.4", sz: "10", n: 1 }, { px: "153.6", sz: "20", n: 1 }, { px: "155.0", sz: "100", n: 2 }],
  ],
});

describe("HyperCore markets", () => {
  it("reads spot metadata: asset id 10000 + pair index, tokens with their HyperEVM link", () => {
    const { pairs, tokens } = parseSpotMeta(META);
    const nvda = pairs.get("@702")!;
    assert.equal(nvda.asset, 10702);
    assert.equal(nvda.base.name, "NVDAX");
    assert.equal(nvda.quote.name, "USDC");
    assert.equal(nvda.base.evm!.address.toLowerCase(), "0xa8ddb5cd96b5222afe198316e9a57caa642850d5");
    assert.equal(nvda.base.evm!.extraWeiDecimals, 10);
    assert.equal(tokens.get("HYPE")!.evm, null);
    assert.equal(pairs.get("@107")!.asset, 10107);
    assert.throws(() => parseSpotMeta({}), /unexpected/);
  });

  it("formats prices: 5 significant figures, at most 8 - szDecimals decimals, rounded the safe way", () => {
    assert.equal(priceString(153.24, 2, "down"), "153.24");
    assert.equal(priceString(153.2449, 2, "down"), "153.24");
    assert.equal(priceString(153.2449, 2, "up"), "153.25");
    assert.equal(priceString(0.216045, 2, "down"), "0.21604");
    assert.equal(priceString(0.0001234567, 0, "down"), "0.00012345");
    assert.equal(priceString(0.0001234567, 2, "down"), "0.000123", "only 6 decimals when szDecimals is 2");
    assert.equal(priceString(123456.7, 2, "down"), "123456", "integers are always allowed");
    assert.equal(priceString(12345.67, 2, "up"), "12346");
    assert.equal(priceString(65.77, 2, "up"), "65.77", "float noise (65.77 * 1000) doesn't round it up");
    assert.equal(priceString(1.1, 2, "down"), "1.1");
    assert.throws(() => priceString(0, 2, "down"));
  });

  it("formats sizes down to szDecimals, never up", () => {
    assert.equal(sizeString(0.29, 2), "0.29", "float noise (0.29 * 100 = 28.999...) is not a lost cent");
    assert.equal(sizeString(1.239, 2), "1.23");
    assert.equal(sizeString(5, 2), "5");
    assert.equal(sizeString(0.004, 2), "0");
  });

  it("walks the book level by level for a dollar budget or a size", () => {
    const b = walk(book, "buy", { usd: 3000 });
    // 10 @ 153.4 = 1534, then 1466 / 153.6 = 9.5443 @ 153.6
    assert.ok(Math.abs(b.size - (10 + 1466 / 153.6)) < 1e-9);
    assert.ok(Math.abs(b.notional - 3000) < 1e-9);
    assert.equal(b.worstPx, 153.6);
    assert.equal(b.mid, 153.3);
    assert.ok(b.complete);
    const s = walk(book, "sell", { size: 35 });
    assert.equal(s.size, 35);
    assert.equal(s.worstPx, 152);
    assert.ok(Math.abs(s.notional - (10 * 153.2 + 20 * 153 + 5 * 152)) < 1e-9);
    assert.ok(s.impactPct > 0);
    assert.equal(walk(book, "buy", { size: 1000 }).complete, false, "deeper than the book");
    assert.throws(() => walk(book, "buy", {}), /usd or size/);
    assert.throws(() => walk(parseBook({ levels: [[], []] }), "buy", { usd: 10 }), /empty/);
  });

  it("builds an IOC order inside the slippage limit and the budget, refusing less than $10", () => {
    const pair = parseSpotMeta(META).pairs.get("@702")! as SpotPair;
    const w = walk(book, "buy", { usd: 3000 });
    const o = iocOrder(pair, w, 50, 3000);
    // limit: 153.6 * 1.005 = 154.368 -> rounded down to 154.36; size so that size * limit <= $3000
    assert.equal(o.limitPx, "154.36");
    assert.ok(Number(o.size) * 154.36 <= 3000);
    assert.equal(o.size, "19.43");
    assert.deepEqual(o.action, { type: "order", orders: [{ a: 10702, b: true, p: "154.36", s: "19.43", r: false, t: { limit: { tif: "Ioc" } } }], grouping: "na" });
    const sell = iocOrder(pair, walk(book, "sell", { size: 35 }), 50);
    assert.equal(sell.limitPx, "151.24"); // 152 * 0.995 = 151.24
    assert.equal(sell.action.orders[0].b, false);
    assert.throws(() => iocOrder(pair, walk(book, "buy", { usd: 9 }), 50, 9), /smallest order is \$10/);
    assert.throws(() => iocOrder(pair, w, 5000), /slippage/);
  });

  it("reads order answers strictly: a fill, or an error", () => {
    const ok = { status: "ok", response: { type: "order", data: { statuses: [{ filled: { totalSz: "0.07", avgPx: "153.41", oid: 1 } }] } } };
    assert.deepEqual(readFills(ok), [{ totalSz: "0.07", avgPx: "153.41", oid: 1 }]);
    const minimum = { status: "ok", response: { type: "order", data: { statuses: [{ error: "Order must have minimum value of $10." }] } } };
    assert.throws(() => readFills(minimum), (e) => e instanceof HyperliquidError && /minimum value/.test(e.message));
    assert.throws(() => readFills({ status: "ok", response: { type: "order", data: { statuses: [{ resting: { oid: 2 } }] } } }), /rested/);
    assert.throws(() => readFills({ status: "err", response: "User or API Wallet 0x... does not exist." }), /does not exist/);
    const a = nextNonce(1000);
    assert.ok(nextNonce(1000) > a, "nonces never repeat");
  });
});

describe("HyperEVM <-> HyperCore transfers", () => {
  const { tokens } = parseSpotMeta(META);
  const nvda = tokens.get("NVDAX")!;
  const usdc = tokens.get("USDC")!;
  it("finds system addresses: 0x20, zeros, the token index", () => {
    assert.equal(systemAddress(200).toLowerCase(), "0x20000000000000000000000000000000000000c8"); // the docs' example
    assert.equal(systemAddress(845).toLowerCase(), "0x200000000000000000000000000000000000034d");
    assert.throws(() => systemAddress(-1));
  });

  it("never sends a remainder that would be burned: whole HyperCore units only", () => {
    // NVDAX: 18 decimals on HyperEVM, 8 on HyperCore
    assert.equal(evmAmountMovable(nvda, 1_234_567_890_123_456_789n), 1_234_567_890_000_000_000n);
    assert.equal(evmToCoreWei(nvda, 1_234_567_890_000_000_000n), 123_456_789n);
    assert.equal(coreWeiToEvm(nvda, 123_456_789n), 1_234_567_890_000_000_000n);
    // USDC: 6 on HyperEVM, 8 on HyperCore (extra -2): any amount moves
    assert.equal(evmAmountMovable(usdc, 1_000_001n), 1_000_001n);
    assert.equal(evmToCoreWei(usdc, 1_000_001n), 100_000_100n);
    assert.equal(coreWeiToEvm(usdc, 100_000_199n), 1_000_001n);
    const tx = evmToCoreTx(nvda, 1_234_567_890_123_456_789n);
    const call = decodeFunctionData({ abi: erc20Abi, data: tx.data });
    assert.equal(call.functionName, "transfer");
    assert.equal(String(call.args[0]).toLowerCase(), "0x200000000000000000000000000000000000034d");
    assert.equal(call.args[1], 1_234_567_890_000_000_000n);
    assert.equal(tx.to, nvda.evm!.address);
    assert.throws(() => evmToCoreTx(nvda, 5n), /below one HyperCore unit/);
    assert.deepEqual(hypeToCoreTx(123_456_789_012_345_678n), { to: "0x2222222222222222222222222222222222222222", value: 123_456_780_000_000_000n, data: "0x" }, "0.123456789012 HYPE moves as 0.12345678 (8 decimals on HyperCore)");
  });

  it("refuses to move USDC between HyperEVM and HyperCore (its link isn't an ERC-20), and sends on HyperCore only to accounts", () => {
    assert.throws(() => evmToCoreTx(usdc, 1_000_000n), /USDC doesn't move between HyperEVM and HyperCore/);
    assert.throws(() => coreToEvmAction(usdc, 100n, 1, "0x3e7"), /USDC doesn't move between HyperEVM and HyperCore/);
    const to = "0xdA3892fDbC3E93e6703865bed84192631f548bD1";
    assert.deepEqual(coreSendAction(usdc, 174_183_153n, to, 7, "0x3e7"), { type: "spotSend", signatureChainId: "0x3e7", hyperliquidChain: "Mainnet", destination: to.toLowerCase(), token: "USDC:0x6d1e7cde53ba9467b783cb7c530ce054", amount: "1.74183153", time: 7 });
    assert.throws(() => coreSendAction(usdc, 1n, "0x2222222222222222222222222222222222222222", 7, "0x3e7"), /system address/);
    assert.throws(() => coreSendAction(usdc, 1n, systemAddress(845), 7, "0x3e7"), /system address/);
  });

  it("builds the spotSend back to HyperEVM and a named, expiring agent approval", () => {
    assert.equal(coreAmountString(nvda, 123_456_789n), "1.23456789");
    assert.equal(coreAmountString(nvda, 100_000_000n), "1");
    assert.equal(coreAmountString(nvda, 5n), "0.00000005");
    const a = coreToEvmAction(nvda, 150_000_000n, 1700000000000, "0x3e7");
    assert.deepEqual(a, { type: "spotSend", signatureChainId: "0x3e7", hyperliquidChain: "Mainnet", destination: "0x200000000000000000000000000000000000034d", token: "NVDAX:0x8e3a7531199e3f0d6e616a1f9edae9a3", amount: "1.5", time: 1700000000000 });
    assert.equal(coreToEvmAction(tokens.get("HYPE")!, 1n, 1, "0x3e7").destination, "0x2222222222222222222222222222222222222222");
    const ap = approveAgentAction("0xAbCdEf0123456789aBcDeF0123456789AbCdEf01", 1700000000000, "0x3e7", 1700000000000 + 30 * 86_400_000);
    assert.equal(ap.agentAddress, "0xabcdef0123456789abcdef0123456789abcdef01");
    assert.equal(ap.agentName, `ombriq valid_until ${1700000000000 + 30 * 86_400_000}`);
    assert.throws(() => approveAgentAction(ap.agentAddress as `0x${string}`, 1, "0x3e7", 1 + 181 * 86_400_000), /180 days/);
  });
});

describe("GET /hypercore/pairs and /hypercore/quote", async () => {
  const { createApp } = await import("../src/app.ts");
  const { loadConfig } = await import("../src/config.ts");
  const { openDb } = await import("../src/db.ts");
  const { createHyperCore } = await import("../src/hypercore/market.ts");
  let down = false;
  const posts: object[] = [];
  const hc = createHyperCore(async (_url, body: any) => {
    posts.push(body);
    if (down) throw new Error("Hyperliquid answered 503");
    if (body.type === "spotMeta") return META;
    if (body.type === "l2Book") return { time: 5, levels: [[{ px: "153.2", sz: "10" }, { px: "153.0", sz: "20" }], [{ px: "153.4", sz: "10" }, { px: "153.6", sz: "20" }]] };
    if (body.type === "userFees") return { userSpotCrossRate: "0.0006", userSpotAddRate: "0.0003" };
    if (body.type === "spotClearinghouseState") return body.user === "0x00000000000000000000000000000000000000aa" ? { balances: [{ coin: "HYPE", token: 150, total: "0.5", hold: "0.0", entryNtl: "33" }] } : { balances: [] };
    if (body.type === "userNonFundingLedgerUpdates") return body.user === "0x00000000000000000000000000000000000000bb" ? [{ time: 1, delta: { type: "accountActivationGas" } }] : [];
    throw new Error("unexpected " + body.type);
  });
  const app = createApp({
    cfg: loadConfig({ PUBLIC_URL: "https://otc.example" }),
    db: openDb(":memory:"),
    relayer: { info: () => ({ enabled: false, address: null, problem: null, minFee: { hype: "0", kntq: "0" }, sendMode: "direct" as const }), relayDeposit: async () => { throw new Error("unused"); } },
    readPrice: async () => { throw new Error("unused"); },
    hypercore: hc,
  });
  const get = async (p: string) => {
    const r = await app.request(p);
    return { status: r.status, json: (await r.json()) as any };
  };

  it("lists the stocks it can trade there, with their HyperEVM tokens and system addresses", async () => {
    const { status, json } = await get("/hypercore/pairs");
    assert.equal(status, 200);
    const nvda = json.pairs.find((p: any) => p.symbol === "wNVDAx");
    assert.equal(nvda.pair, "@702");
    assert.equal(nvda.asset, 10702);
    assert.equal(nvda.base.systemAddress.toLowerCase(), "0x200000000000000000000000000000000000034d");
    assert.equal(nvda.elysiumAddress, "0x11265018bF2d5a99fb71EFaE73aD670203C1dF44");
    assert.equal(json.hype.systemAddress, "0x2222222222222222222222222222222222222222");
    assert.equal(json.minOrderUsd, 10);
    assert.deepEqual(json.fees, { taker: 0.0007, maker: 0.0004 });
    // pairs the stub's metadata doesn't have are left out, not invented
    assert.equal(json.pairs.length, 1);
  });

  it("quotes through the book with the address's own fee, and gives the IOC order to sign", async () => {
    const { status, json } = await get("/hypercore/quote?symbol=wnvdax&side=buy&usd=3000&slippageBps=50&user=0x5e9ee1089755c3435139848e47e6635505d5a13a");
    assert.equal(status, 200);
    assert.equal(json.pair, "@702");
    assert.equal(json.worstPx, 153.6);
    assert.equal(json.feePct, 0.06);
    assert.ok(Math.abs(json.costPct - (json.impactPct + 0.06)) < 1e-12);
    assert.equal(json.complete, true);
    assert.deepEqual(json.order.action.orders[0], { a: 10702, b: true, p: "154.36", s: "19.43", r: false, t: { limit: { tif: "Ioc" } } });
    // a buy's fee comes out of the tokens it receives
    assert.equal(json.feeAsset, "NVDAX");
    assert.equal(json.receive.asset, "NVDAX");
    assert.ok(Math.abs(json.receive.amount - json.size * (1 - 0.0006)) < 1e-12);
    // too small for Hyperliquid: the quote still comes back, the order doesn't
    const small = await get("/hypercore/quote?pair=@702&side=buy&usd=5");
    assert.equal(small.status, 200);
    assert.equal(small.json.order, null);
    assert.match(small.json.orderError, /smallest order is \$10/);
    const sell = await get("/hypercore/quote?symbol=wNVDAx&side=sell&size=12");
    assert.equal(sell.json.order.action.orders[0].b, false);
    // a sell's fee comes out of the USDC
    assert.equal(sell.json.feeAsset, "USDC");
    assert.ok(Math.abs(sell.json.receive.amount - sell.json.notionalUsd * (1 - 0.0007)) < 1e-9);
  });

  it("tells whether an address's HyperCore account exists yet (a new one pays about $1 once)", async () => {
    const funded = await get("/hypercore/account/0x00000000000000000000000000000000000000aa");
    assert.equal(funded.json.activated, true);
    assert.equal(funded.json.balances[0].coin, "HYPE");
    assert.equal(funded.json.activationFeeUsd, 0);
    // no balances, but a history: activated, and its ledger was read only because there were no balances
    const emptied = await get("/hypercore/account/0x00000000000000000000000000000000000000bb");
    assert.equal(emptied.json.activated, true);
    const fresh = await get("/hypercore/account/0x00000000000000000000000000000000000000cc");
    assert.equal(fresh.json.activated, false);
    assert.equal(fresh.json.activationFeeUsd, 1);
    assert.equal((await get("/hypercore/account/0x12")).status, 400);
    assert.equal(posts.filter((b: any) => b.type === "userNonFundingLedgerUpdates" && b.user === "0x00000000000000000000000000000000000000aa").length, 0);
  });

  it("refuses bad requests and reports Hyperliquid being down", async () => {
    assert.equal((await get("/hypercore/quote?symbol=NOPE&usd=10")).status, 404);
    assert.equal((await get("/hypercore/quote?symbol=MONTRA&usd=10")).status, 404, "a Montra launch has no HyperCore market");
    assert.equal((await get("/hypercore/quote?symbol=wNVDAx&side=hold&usd=10")).status, 400);
    assert.equal((await get("/hypercore/quote?symbol=wNVDAx&usd=10&size=1")).status, 400);
    assert.equal((await get("/hypercore/quote?symbol=wNVDAx&usd=10&slippageBps=5000")).status, 400);
    assert.equal((await get("/hypercore/quote?symbol=wNVDAx&usd=10&user=0x12")).status, 400);
    down = true;
    const d = await get("/hypercore/quote?symbol=EQTSLA&usd=100");
    assert.equal(d.status, 502);
    down = false;
  });
});
