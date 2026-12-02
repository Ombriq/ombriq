/**
 * The inbox poster, end to end against a stand-in inbox on anvil (playing HyperEVM, chain id 999): one send posts
 * a single `0x04` message, sends that arrive together go out as one `0x03` batch, and a batch decodes back to
 * exactly the transactions sent, in order. The batch format is the one Montra posts on Elysium mainnet.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import { createPublicClient, createWalletClient, hexToBytes, http, keccak256, parseAbiItem, type Abi, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hyperEvmChain, inboxMessage, inboxPoster } from "../src/chain.ts";
import { loadConfig } from "../src/config.ts";

const OUT = new URL("../../contracts/out/", import.meta.url);
const PORT = 8631;
const RPC = `http://127.0.0.1:${PORT}`;
const POSTER = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d"; // anvil #1
const canRun = existsSync(new URL("Mocks.sol/MockInbox.json", OUT)) && spawnSync("anvil", ["--version"]).status === 0;

/** Split an inbox message back into the signed transactions it carries. */
function decode(msg: Hex): Hex[] {
  const b = hexToBytes(msg);
  if (b[0] === 0x04) return [`0x${Buffer.from(b.slice(1)).toString("hex")}`];
  assert.equal(b[0], 0x03, "a batch");
  const out: Hex[] = [];
  let o = 1;
  while (o < b.length) {
    let len = 0n;
    for (let j = 0; j < 8; j++) len = (len << 8n) | BigInt(b[o + j]);
    o += 8;
    const inner = b.slice(o, o + Number(len));
    assert.equal(inner[0], 0x04, "each batch entry is a signed transaction");
    out.push(`0x${Buffer.from(inner.slice(1)).toString("hex")}`);
    o += Number(len);
  }
  assert.equal(o, b.length, "nothing left over");
  return out;
}

/** Some signed Elysium transactions (never sent anywhere: only their bytes matter here). */
async function signedTxs(n: number): Promise<Hex[]> {
  const a = privateKeyToAccount(generatePrivateKey());
  return Promise.all(
    Array.from({ length: n }, (_, i) =>
      a.signTransaction({ chainId: 99901, type: "eip1559", to: a.address, value: BigInt(i + 1), nonce: i, gas: 21_000n, maxFeePerGas: 200_000_000n, maxPriorityFeePerGas: 0n }),
    ),
  );
}

describe("inbox message format", () => {
  it("is 0x04 for one transaction and a length-prefixed 0x03 batch for several", async () => {
    const [a, b, c] = await signedTxs(3);
    assert.equal(inboxMessage([a]), `0x04${a.slice(2)}`);
    assert.deepEqual(decode(inboxMessage([a, b, c])), [a, b, c]);
    assert.throws(() => inboxMessage([]));
  });
});

let anvil: ChildProcess | undefined;
let inbox: Address;
const pc = createPublicClient({ chain: hyperEvmChain(RPC), transport: http(RPC) });

before(async () => {
  if (!canRun) return;
  anvil = spawn("anvil", ["--chain-id", "999", "--port", String(PORT), "--silent"], { stdio: "ignore" });
  for (let i = 0; ; i++) {
    try {
      await pc.getChainId();
      break;
    } catch {
      if (i > 50) throw new Error("anvil did not start");
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  const art = JSON.parse(readFileSync(new URL("Mocks.sol/MockInbox.json", OUT), "utf8")) as { abi: Abi; bytecode: { object: Hex } };
  const deployer = createWalletClient({ chain: hyperEvmChain(RPC), account: privateKeyToAccount(POSTER), transport: http(RPC) });
  const hash = await deployer.deployContract({ abi: art.abi, bytecode: art.bytecode.object });
  inbox = (await pc.waitForTransactionReceipt({ hash })).contractAddress!;
});

after(() => anvil?.kill());

const MESSAGE = parseAbiItem("event Message(uint256 indexed messageNum, bytes data)");
const messages = async () => (await pc.getLogs({ address: inbox, event: MESSAGE, fromBlock: 0n })).map((l) => ({ data: l.args.data as Hex, tx: l.transactionHash }));

describe("inbox poster", { skip: !canRun && "anvil or forge build output missing" }, () => {
  it("posts sends that arrive together as one batch, and later ones in the next post", async () => {
    const cfg = loadConfig({ HYPEREVM_RPC_URL: RPC, INBOX_ADDRESS: inbox, INBOX_BATCH_WINDOW_MS: "300" });
    const post = inboxPoster(cfg, privateKeyToAccount(POSTER));
    const txs = await signedTxs(5);
    const before = (await messages()).length;

    // three at once: one post
    const first = await Promise.all(txs.slice(0, 3).map((t) => post(t)));
    first.forEach((r, i) => assert.equal(r.hash, keccak256(txs[i]), "answers with each transaction's own Elysium hash"));
    assert.equal(new Set(first.map((r) => r.l1Hash)).size, 1, "all three in one HyperEVM transaction");
    let msgs = (await messages()).slice(before);
    assert.equal(msgs.length, 1);
    assert.deepEqual(decode(msgs[0].data), txs.slice(0, 3), "in the order they arrived");

    // one alone: a plain signed-transaction message
    const lone = await post(txs[3]);
    msgs = (await messages()).slice(before);
    assert.equal(msgs.length, 2);
    assert.equal(msgs[1].data, `0x04${txs[3].slice(2)}`);
    assert.notEqual(lone.l1Hash, first[0].l1Hash);
  });

  it("with no window, posts at once, and batches what arrives while a post is out", async () => {
    const cfg = loadConfig({ HYPEREVM_RPC_URL: RPC, INBOX_ADDRESS: inbox, INBOX_BATCH_WINDOW_MS: "0" });
    const post = inboxPoster(cfg, privateKeyToAccount(POSTER));
    const txs = await signedTxs(4);
    const before = (await messages()).length;
    const all = await Promise.all(txs.map((t) => post(t)));
    const msgs = (await messages()).slice(before);
    assert.equal(msgs.length, 2, "the first goes alone, the three that queued behind it go together");
    assert.deepEqual(msgs.flatMap((m) => decode(m.data)), txs);
    assert.equal(all[0].l1Hash === all[1].l1Hash, false);
    assert.equal(new Set(all.slice(1).map((r) => r.l1Hash)).size, 1);
  });

  it("fails every send in a post that passes its estimate but reverts when HyperEVM runs it", async () => {
    const cfg = loadConfig({ HYPEREVM_RPC_URL: RPC, INBOX_ADDRESS: inbox, INBOX_BATCH_WINDOW_MS: "50" });
    const post = inboxPoster(cfg, privateKeyToAccount(POSTER));
    const txs = await signedTxs(2);
    const code = await pc.getCode({ address: inbox });
    const rpc = (method: string, params: unknown[] = []) => pc.request({ method: method as never, params: params as never });
    await rpc("evm_setAutomine", [false]);
    try {
      const results = Promise.allSettled(txs.map((t) => post(t)));
      // the post is estimated against the working inbox and waits in the mempool...
      for (let i = 0; ; i++) {
        const pool = (await rpc("txpool_content")) as { pending: Record<string, unknown> };
        if (Object.keys(pool.pending).length) break;
        if (i > 200) throw new Error("the post never reached the mempool");
        await new Promise((r) => setTimeout(r, 25));
      }
      // ...then the inbox reverts by the time HyperEVM runs it
      await rpc("anvil_setCode", [inbox, "0x60006000fd"]); // PUSH1 0 PUSH1 0 REVERT
      await rpc("evm_mine");
      const r = await results;
      assert.ok(r.every((x) => x.status === "rejected" && /reverted on HyperEVM/.test(String((x as PromiseRejectedResult).reason))), "no send is reported as posted");
    } finally {
      await rpc("anvil_setCode", [inbox, code]);
      await rpc("evm_setAutomine", [true]);
    }
    // and the next post goes through
    assert.equal((await post(txs[0])).hash, keccak256(txs[0]));
  });

  it("fails every send in a post that HyperEVM refuses, and keeps working after", async () => {
    const broke = privateKeyToAccount(generatePrivateKey()); // no HYPE on "HyperEVM": can't pay for the post
    const cfg = loadConfig({ HYPEREVM_RPC_URL: RPC, INBOX_ADDRESS: inbox, INBOX_BATCH_WINDOW_MS: "100" });
    const post = inboxPoster(cfg, broke);
    const txs = await signedTxs(2);
    const results = await Promise.allSettled(txs.map((t) => post(t)));
    assert.ok(results.every((r) => r.status === "rejected"));
    const ok = inboxPoster(cfg, privateKeyToAccount(POSTER));
    assert.equal((await ok(txs[0])).hash, keccak256(txs[0]));
  });
});
