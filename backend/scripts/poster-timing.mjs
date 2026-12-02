// Time the server's own inbox poster (src/chain.ts) on mainnet, as /api/rpc uses it (costs ~0.00004 HYPE).
//   node scripts/poster-timing.mjs
// From the relayer key in backend/.env: two single self-transfers of 1 wei, then a batch of two.
// "answered" is when the RPC would answer the wallet; "on Elysium" is when the receipt is readable.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createPublicClient, http, parseGwei } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { elysiumChain, inboxPoster } from "../src/chain.ts";
import { loadConfig } from "../src/config.ts";

const env = readFileSync(fileURLToPath(new URL("../.env", import.meta.url)), "utf8");
const keys = [...env.matchAll(/^RELAYER_PRIVATE_KEY=(0x[0-9a-fA-F]{64})\s*$/gm)];
if (keys.length !== 1) throw new Error("expected one RELAYER_PRIVATE_KEY in backend/.env");
const me = privateKeyToAccount(keys[0][1]);
const cfg = loadConfig({});
const post = inboxPoster(cfg, me);
const l2 = createPublicClient({ chain: elysiumChain(cfg), transport: http(cfg.rpcUrl) });

async function round(n) {
  const nonce = await l2.getTransactionCount({ address: me.address, blockTag: "latest" });
  const base = (await l2.getBlock()).baseFeePerGas ?? parseGwei("0.1");
  const signed = await Promise.all(
    Array.from({ length: n }, (_, i) => me.signTransaction({ chainId: 99901, type: "eip1559", nonce: nonce + i, to: me.address, value: 1n, gas: 21_000n, maxFeePerGas: base * 2n, maxPriorityFeePerGas: 0n })),
  );
  const t0 = Date.now();
  const res = await Promise.all(signed.map((s) => post(s)));
  const tAns = Date.now();
  const rcs = await Promise.all(res.map((r) => l2.waitForTransactionReceipt({ hash: r.hash, timeout: 120_000 })));
  const tL2 = Date.now();
  console.log(`${n === 1 ? "single " : `batch ${n}`}: answered ${((tAns - t0) / 1000).toFixed(1)}s (incl. the ${cfg.send.batchWindowMs} ms batch window) · on Elysium ${((tL2 - t0) / 1000).toFixed(1)}s · posts ${new Set(res.map((r) => r.l1Hash)).size} · ${rcs.map((r) => r.status).join(",")}`);
}
for (const n of [1, 1, 2]) await round(n);
