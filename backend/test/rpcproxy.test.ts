import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeFunctionData, keccak256, parseAbi, parseEther, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createRpcProxy, scopeOf, upstreamRpc } from "../src/rpcproxy.ts";

const ESCROW = "0x00000000000000000000000000000000000000E5" as Address;
const TOKEN = "0x1111111111111111111111111111111111111111" as Address;
const ARBSYS = "0x0000000000000000000000000000000000000064" as Address;
const erc20 = parseAbi(["function approve(address,uint256) returns (bool)", "function transfer(address,uint256) returns (bool)", "function transferFrom(address,address,uint256) returns (bool)"]);
const ROUTER = "0x00000000000000000000000000000000000000aa" as Address;
const routerAbi = parseAbi(["function swapExactIn(((address currency0, address currency1, uint24 fee, int24 tickSpacing, address hooks) key, bool zeroForOne, uint128 amountIn, uint128 minAmountOut, address recipient, uint256 deadline) s) payable returns (uint256)", "function unlockCallback(bytes) returns (bytes)"]);
const KEY = { currency0: "0x0000000000000000000000000000000000000000" as Address, currency1: TOKEN, fee: 8388608, tickSpacing: 200, hooks: "0x00000000000000000000000000000000000000bb" as Address };
const swapData = encodeFunctionData({ abi: routerAbi, functionName: "swapExactIn", args: [{ key: KEY, zeroForOne: true, amountIn: 1n, minAmountOut: 1n, recipient: TOKEN, deadline: 1n }] });
const arbsys = parseAbi(["function withdrawEth(address) payable returns (uint256)"]);
const acct = privateKeyToAccount(`0x${"42".repeat(32)}`);

describe("what the desk RPC carries", () => {
  it("carries ghost swaps on Montra's router, router approvals and token transfers", () => {
    assert.equal(scopeOf({ to: ROUTER, data: swapData, value: 1n }, ESCROW, ROUTER), null);
    assert.equal(scopeOf({ to: TOKEN, data: encodeFunctionData({ abi: erc20, functionName: "approve", args: [ROUTER, 1n] }) }, ESCROW, ROUTER), null);
    assert.equal(scopeOf({ to: TOKEN, data: encodeFunctionData({ abi: erc20, functionName: "transfer", args: [TOKEN, 1n] }), gas: 60_000n }, ESCROW), null);
    // anything else on the router, approvals for other spenders, value on a token call, or a big token call: refused
    assert.match(scopeOf({ to: ROUTER, data: encodeFunctionData({ abi: routerAbi, functionName: "unlockCallback", args: ["0x"] }) }, ESCROW, ROUTER)!, /only swapExactIn/);
    assert.match(scopeOf({ to: ROUTER, data: swapData }, ESCROW, null)!, /only carries/);
    assert.match(scopeOf({ to: TOKEN, data: encodeFunctionData({ abi: erc20, functionName: "approve", args: [TOKEN, 1n] }) }, ESCROW, ROUTER)!, /only carries/);
    assert.match(scopeOf({ to: TOKEN, data: encodeFunctionData({ abi: erc20, functionName: "transfer", args: [TOKEN, 1n] }), value: 1n }, ESCROW)!, /no HYPE/);
    assert.match(scopeOf({ to: TOKEN, data: encodeFunctionData({ abi: erc20, functionName: "transfer", args: [TOKEN, 1n] }), gas: 900_000n }, ESCROW)!, /200,000 gas/);
    assert.match(scopeOf({ to: TOKEN, data: encodeFunctionData({ abi: erc20, functionName: "transferFrom", args: [TOKEN, TOKEN, 1n] }) }, ESCROW)!, /only carries/);
  });

  it("carries calls to the desk's fee vault (its owner accepting ownership, applying a burn route), and no other contract's", () => {
    const VAULT = "0x00000000000000000000000000000000000000cc" as Address;
    const accept = "0x79ba5097" as const; // acceptOwnership()
    assert.equal(scopeOf({ to: VAULT, data: accept }, ESCROW, ROUTER, VAULT), null);
    assert.match(scopeOf({ to: VAULT, data: accept }, ESCROW, ROUTER, null)!, /only carries/);
    assert.match(scopeOf({ to: "0x00000000000000000000000000000000000000dd", data: accept }, ESCROW, ROUTER, VAULT)!, /only carries/);
  });

  it("carries escrow calls, approvals for the escrow, withdrawals and small plain transfers", () => {
    assert.equal(scopeOf({ to: ESCROW, data: "0x12345678" }, ESCROW), null);
    assert.equal(scopeOf({ to: TOKEN, data: encodeFunctionData({ abi: erc20, functionName: "approve", args: [ESCROW, 1n] }) }, ESCROW), null);
    assert.equal(scopeOf({ to: ARBSYS, data: encodeFunctionData({ abi: arbsys, functionName: "withdrawEth", args: [TOKEN] }), value: 1n }, ESCROW), null);
    assert.equal(scopeOf({ to: TOKEN, data: "0x", gas: 21_000n }, ESCROW), null);
  });

  it("refuses everything else", () => {
    assert.match(scopeOf({ to: null, data: "0x6080" }, ESCROW)!, /contract creation/);
    assert.match(scopeOf({ to: TOKEN, data: encodeFunctionData({ abi: erc20, functionName: "approve", args: [TOKEN, 1n] }) }, ESCROW)!, /only carries/);
    assert.match(scopeOf({ to: TOKEN, data: "0x", gas: 500_000n }, ESCROW)!, /100,000 gas/);
    assert.match(scopeOf({ to: ARBSYS, data: "0xdeadbeef" }, ESCROW)!, /withdrawEth/);
    assert.ok(scopeOf({ to: ESCROW, data: "0x12345678" }, null)); // no escrow configured: nothing but plain transfers
  });
});

function fakeChain(over: Partial<{ nonce: number; balance: bigint; code: Hex; baseFee: bigint; reverts: boolean }> = {}) {
  const o = { nonce: 0, balance: parseEther("1"), code: "0x" as Hex, baseFee: 100_000_000n, reverts: false, ...over };
  return {
    getCode: async () => o.code,
    getTransactionCount: async () => o.nonce,
    getBalance: async () => o.balance,
    getBlock: async () => ({ baseFeePerGas: o.baseFee }),
    getTransactionReceipt: async () => null,
    call: async () => {
      if (o.reverts) throw Object.assign(new Error("execution reverted: NotBuyer()"), { shortMessage: "execution reverted: NotBuyer()" });
      return { data: "0x" };
    },
  } as never;
}

const sign = (tx: Record<string, unknown>) =>
  acct.signTransaction({ chainId: 99901, type: "eip1559", to: ESCROW, data: "0x12345678", nonce: 0, gas: 200_000n, maxFeePerGas: 200_000_000n, maxPriorityFeePerGas: 0n, ...tx } as never);

function proxy(chainOver = {}) {
  const posted: Hex[] = [];
  const handle = createRpcProxy({
    chainId: 99901,
    upstream: async (method) => (method === "eth_chainId" ? "0x1863d" : null),
    client: fakeChain(chainOver),
    escrow: ESCROW,
    post: async (raw) => (posted.push(raw), { hash: keccak256(raw), l1Hash: `0x${"aa".repeat(32)}` }),
  });
  const send = async (raw: Hex) => (await handle({ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [raw] })) as { result?: Hex; error?: { message: string } };
  return { handle, send, posted };
}

describe("desk RPC", () => {
  it("passes reads through and refuses unknown methods and key-holding calls", async () => {
    const { handle } = proxy();
    assert.deepEqual(await handle({ jsonrpc: "2.0", id: 7, method: "eth_chainId", params: [] }), { jsonrpc: "2.0", id: 7, result: "0x1863d" });
    assert.match(((await handle({ jsonrpc: "2.0", id: 1, method: "debug_traceTransaction" })) as any).error.message, /unsupported/);
    assert.match(((await handle({ jsonrpc: "2.0", id: 1, method: "eth_sendTransaction" })) as any).error.message, /holds no keys/);
    const batch = (await handle([{ id: 1, method: "eth_chainId" }, { id: 2, method: "eth_chainId" }])) as any[];
    assert.equal(batch.length, 2);
    assert.match(((await handle(new Array(11).fill({ id: 1, method: "eth_chainId" }))) as any).error.message, /batches/);
  });

  it("posts a valid desk transaction once, answering with its Elysium hash", async () => {
    const { send, posted } = proxy();
    const raw = await sign({});
    const a = await send(raw);
    assert.equal(a.result, keccak256(raw));
    const again = await send(raw); // a wallet re-broadcasting
    assert.equal(again.result, keccak256(raw));
    assert.equal(posted.length, 1);
  });

  it("refuses what Elysium would drop, before posting anything", async () => {
    assert.match((await proxy().send(await sign({ chainId: 1 }))).error!.message, /wrong chain/);
    assert.match((await proxy().send(await sign({ to: TOKEN, data: encodeFunctionData({ abi: erc20, functionName: "transferFrom", args: [TOKEN, TOKEN, 1n] }) }))).error!.message, /only carries/);
    assert.match((await proxy({ nonce: 3 }).send(await sign({ nonce: 0 }))).error!.message, /already used/);
    assert.match((await proxy({ nonce: 0 }).send(await sign({ nonce: 2 }))).error!.message, /out of turn/);
    assert.match((await proxy({ baseFee: 1_000_000_000n }).send(await sign({}))).error!.message, /fee cap too low/);
    assert.match((await proxy({ balance: 1n }).send(await sign({}))).error!.message, /not enough HYPE/);
    assert.match((await proxy({ code: "0xef0100aa" }).send(await sign({}))).error!.message, /plain wallet/);
    assert.match((await proxy({ reverts: true }).send(await sign({}))).error!.message, /would revert: execution reverted: NotBuyer/);
    assert.match((await proxy().send("0x1234")).error!.message, /signed transaction/);
  });

  it("counts a transaction waiting in the inbox in the sender's pending nonce", async () => {
    const posted: Hex[] = [];
    const handle = createRpcProxy({
      chainId: 99901,
      upstream: async (method, params) => (method === "eth_getTransactionCount" ? "0x0" : null),
      client: fakeChain(),
      escrow: ESCROW,
      post: async (raw) => (posted.push(raw), { hash: keccak256(raw), l1Hash: null }),
    });
    const count = async (tag: string) => ((await handle({ id: 1, method: "eth_getTransactionCount", params: [acct.address, tag] })) as any).result;
    assert.equal(await count("pending"), "0x0");
    await handle({ id: 2, method: "eth_sendRawTransaction", params: [await sign({ nonce: 0 })] });
    assert.equal(await count("pending"), "0x1", "the wallet's next transaction gets nonce 1");
    assert.equal(await count("latest"), "0x0", "latest is the chain's own");
  });

  it("holds a sender to one transaction at a time", async () => {
    const { send, posted } = proxy();
    await send(await sign({ nonce: 0 }));
    const second = await send(await sign({ nonce: 0, data: "0x87654321" }));
    assert.match(second.error!.message, /still on its way/);
    assert.equal(posted.length, 1);
  });

  it("carries nothing to an escrow that hasn't passed its code check, approvals for it included", async () => {
    let usable = false;
    const posted: Hex[] = [];
    const handle = createRpcProxy({
      chainId: 99901,
      upstream: async () => null,
      client: fakeChain(),
      escrow: ESCROW,
      escrowUsable: () => usable,
      post: async (raw) => (posted.push(raw), { hash: keccak256(raw), l1Hash: null }),
    });
    const send = async (raw: Hex) => (await handle({ jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [raw] })) as any;
    assert.match((await send(await sign({}))).error.message, /hasn't passed its code check/);
    const approve = await sign({ to: TOKEN, data: encodeFunctionData({ abi: erc20, functionName: "approve", args: [ESCROW, 1n] }) });
    assert.match((await send(approve)).error.message, /only carries/, "no approval for it either");
    assert.equal(posted.length, 0);
    // once it passes, the same transaction goes through
    usable = true;
    assert.equal((await send(await sign({}))).result !== undefined, true);
    assert.equal(posted.length, 1);
  });

  it("refuses sends when the server has no key", async () => {
    const handle = createRpcProxy({ chainId: 99901, upstream: async () => null, client: fakeChain(), escrow: ESCROW, post: null });
    const r = (await handle({ id: 1, method: "eth_sendRawTransaction", params: [await sign({})] })) as any;
    assert.match(r.error.message, /not enabled/);
  });
});

describe("upstream nodes", () => {
  const ok = (result: unknown) => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result }), { status: 200 });
  it("falls back to the next node when one is down, and keeps a real JSON-RPC error", async () => {
    const calls: string[] = [];
    let clock = 0;
    const up = upstreamRpc(
      ["https://a", "https://b"],
      (async (url: string) => {
        calls.push(url);
        if (url === "https://a") throw new Error("ECONNREFUSED");
        return ok("0x1863d");
      }) as never,
      () => clock,
    );
    assert.equal(await up("eth_chainId", []), "0x1863d");
    assert.deepEqual(calls, ["https://a", "https://b"]);
    calls.length = 0;
    await up("eth_chainId", []);
    assert.deepEqual(calls, ["https://b"], "a failed node waits its turn for a minute");
    clock += 61_000;
    calls.length = 0;
    await up("eth_chainId", []);
    assert.equal(calls[0], "https://a", "and is first again after it");

    const reverts = upstreamRpc(["https://a", "https://b"], (async () => new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: 3, message: "execution reverted" } }))) as never);
    await assert.rejects(reverts("eth_call", []), /execution reverted/);
    const allDown = upstreamRpc(["https://a"], (async () => new Response("bad gateway", { status: 502 })) as never);
    await assert.rejects(allDown("eth_chainId", []), /HTTP 502/);
  });
});

describe("locked sales and the Safe through the desk RPC", async () => {
  const { isLockBox, isLockBoxCall } = await import("../src/rpcproxy.ts");
  const { LOCKED_OTC_ABI, LOCK_BOX_ABI } = await import("../src/locked.ts");
  const LOCKED = "0x00000000000000000000000000000000000010C4" as Address;
  const SAFE_ADDR = "0x0000000000000000000000000000000000005AFE" as Address;
  const TL = "0x0000000000000000000000000000000000007100" as Address;
  const BOX = "0x0000000000000000000000000000000000000B0C" as Address;
  const more = { lockedOtc: LOCKED, safe: SAFE_ADDR, timelock: TL };
  const t = { buyer: BOX, seller: TOKEN, token: TOKEN, amount: 1n, payToken: "0x0000000000000000000000000000000000000000" as Address, price: 1n, sellerPayout: TOKEN, referrer: "0x0000000000000000000000000000000000000000" as Address, relayerFee: 0n, deadline: 1n, salt: `0x${"00".repeat(32)}` as Hex };
  const safeAbi = parseAbi([
    "function approveHash(bytes32)",
    "function execTransaction(address to, uint256 value, bytes data, uint8 operation, uint256 safeTxGas, uint256 baseGas, uint256 gasPrice, address gasToken, address refundReceiver, bytes signatures) payable returns (bool)",
    "function enableModule(address)",
  ]);
  const tlAbi = parseAbi(["function execute(address,uint256,bytes,bytes32,bytes32) payable", "function schedule(address,uint256,bytes,bytes32,bytes32,uint256)"]);

  it("carries pay on LockedOtc and approvals to it, nothing else there", () => {
    const pay = encodeFunctionData({ abi: LOCKED_OTC_ABI, functionName: "pay", args: [t, { start: 1n, cliff: 2n, end: 3n }, `0x${"01".repeat(32)}`] });
    assert.equal(scopeOf({ to: LOCKED, data: pay, value: 1n }, ESCROW, null, null, more), null);
    const boxAddr = encodeFunctionData({ abi: LOCKED_OTC_ABI, functionName: "boxAddress", args: [TOKEN, { start: 1n, cliff: 2n, end: 3n }, `0x${"01".repeat(32)}`] });
    assert.match(scopeOf({ to: LOCKED, data: boxAddr }, ESCROW, null, null, more)!, /only pay/);
    assert.equal(scopeOf({ to: TOKEN, data: encodeFunctionData({ abi: erc20, functionName: "approve", args: [LOCKED, 1n] }) }, ESCROW, null, null, more), null);
    assert.ok(scopeOf({ to: LOCKED, data: pay }, ESCROW), "without LockedOtc configured it isn't carried");
  });

  it("carries approveHash and execTransaction on the Safe, execute on the timelock, and nothing else", () => {
    assert.equal(scopeOf({ to: SAFE_ADDR, data: encodeFunctionData({ abi: safeAbi, functionName: "approveHash", args: [`0x${"02".repeat(32)}`] }) }, ESCROW, null, null, more), null);
    const exec = encodeFunctionData({ abi: safeAbi, functionName: "execTransaction", args: [TL, 0n, "0x", 0, 0n, 0n, 0n, "0x0000000000000000000000000000000000000000", "0x0000000000000000000000000000000000000000", "0x"] });
    assert.equal(scopeOf({ to: SAFE_ADDR, data: exec }, ESCROW, null, null, more), null);
    assert.match(scopeOf({ to: SAFE_ADDR, data: exec, value: 1n }, ESCROW, null, null, more)!, /no HYPE/);
    assert.match(scopeOf({ to: SAFE_ADDR, data: encodeFunctionData({ abi: safeAbi, functionName: "enableModule", args: [TOKEN] }) }, ESCROW, null, null, more)!, /only approveHash/);
    assert.equal(scopeOf({ to: TL, data: encodeFunctionData({ abi: tlAbi, functionName: "execute", args: [TOKEN, 0n, "0x", `0x${"00".repeat(32)}`, `0x${"00".repeat(32)}`] }) }, ESCROW, null, null, more), null);
    assert.match(scopeOf({ to: TL, data: encodeFunctionData({ abi: tlAbi, functionName: "schedule", args: [TOKEN, 0n, "0x", `0x${"00".repeat(32)}`, `0x${"00".repeat(32)}`, 0n] }) }, ESCROW, null, null, more)!, /only execute/);
  });

  it("recognises a LockBox's calls, and a box only when LockedOtc records it for its deal", async () => {
    assert.ok(isLockBoxCall(encodeFunctionData({ abi: LOCK_BOX_ABI, functionName: "claim" })));
    assert.ok(isLockBoxCall(encodeFunctionData({ abi: LOCK_BOX_ABI, functionName: "reclaim", args: [t] })));
    assert.ok(!isLockBoxCall(encodeFunctionData({ abi: erc20, functionName: "transferFrom", args: [TOKEN, TOKEN, 1n] })));
    const id = `0x${"0d".repeat(32)}` as Hex;
    const client = (factory: Address, recorded: Address) => ({
      readContract: (async (a: { address: Address; functionName: string }) => (a.functionName === "factory" ? factory : a.functionName === "dealId" ? id : recorded)) as never,
    });
    assert.equal(await isLockBox(client(LOCKED, BOX), BOX, LOCKED), true);
    assert.equal(await isLockBox(client(TOKEN, BOX), BOX, LOCKED), false, "a contract claiming another factory");
    assert.equal(await isLockBox(client(LOCKED, TOKEN), BOX, LOCKED), false, "a fake box naming LockedOtc as its factory, but not LockedOtc's record");
    assert.equal(await isLockBox({ readContract: (async () => Promise.reject(new Error("no such function"))) as never }, BOX, LOCKED), false);
  });
});
