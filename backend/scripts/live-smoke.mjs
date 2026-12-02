// A small live test of a deployed desk's Elysium RPC (/api/rpc), with the relayer's own HYPE.
//   node scripts/live-smoke.mjs https://<site>
// 1. single send: the relayer sends 0.002 HYPE on Elysium to a one-time test wallet, through /api/rpc
// 2. batch: the relayer and the test wallet send at the same moment; both should share one inbox post
// 3. the test wallet returns what it has left to the relayer
// Costs well under 0.001 HYPE. Reads the key from backend/.env and never prints it. The test wallet's key is
// kept in backend/data/smoke-wallet.key until its HYPE is back, so a crash can't strand it.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createPublicClient, defineChain, formatEther, http, parseEther, parseGwei } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

let site = process.argv[2] ?? "";
while (site.endsWith("/")) site = site.slice(0, -1);
if (!/^https?:\/\//.test(site)) throw new Error("usage: node scripts/live-smoke.mjs https://<site>");
const env = readFileSync(fileURLToPath(new URL("../.env", import.meta.url)), "utf8");
const keys = [...env.matchAll(/^RELAYER_PRIVATE_KEY=(0x[0-9a-fA-F]{64})\s*$/gm)];
if (keys.length !== 1) throw new Error(`expected one RELAYER_PRIVATE_KEY in backend/.env, found ${keys.length}`);
const relayer = privateKeyToAccount(keys[0][1]);

const walletFile = fileURLToPath(new URL("../data/smoke-wallet.key", import.meta.url));
mkdirSync(fileURLToPath(new URL("../data/", import.meta.url)), { recursive: true });
if (!existsSync(walletFile)) writeFileSync(walletFile, generatePrivateKey(), { mode: 0o600 });
const test = privateKeyToAccount(readFileSync(walletFile, "utf8").trim());

const elysium = defineChain({ id: 99901, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [`${site}/api/rpc`] } } });
const desk = createPublicClient({ chain: elysium, transport: http(`${site}/api/rpc`, { timeout: 120_000 }) });
const node = createPublicClient({ chain: elysium, transport: http("https://rpc.elysium.kinetiq.xyz") });
const l1 = createPublicClient({ transport: http("https://rpc.hyperliquid.xyz/evm") });

const health = await (await fetch(`${site}/api/health`)).json();
// one line of log: a line break in what the site answered can't fake another
const oneLine = (s) => String(s).replace(/[\r\n\u2028\u2029]+/g, " ");
console.log(oneLine(`desk: ${site} | chain ${health.chainId ?? health.network?.chainId} | relayer ${health.relayer?.address ?? health.ops?.relayer ?? "?"}`));
const l1Before = { bal: await l1.getBalance({ address: relayer.address }), nonce: await l1.getTransactionCount({ address: relayer.address }) };
const l2Before = await node.getBalance({ address: relayer.address });
console.log("relayer", relayer.address, "· HyperEVM", formatEther(l1Before.bal), "· Elysium", formatEther(l2Before), "HYPE");

const fees = async () => {
  const b = await node.getBlock();
  const base = b.baseFeePerGas ?? parseGwei("0.1");
  return { maxFeePerGas: base * 2n + parseGwei("0.01"), maxPriorityFeePerGas: 0n };
};
async function send(account, to, value) {
  const nonce = await desk.getTransactionCount({ address: account.address, blockTag: "pending" });
  const tx = { chainId: 99901, type: "eip1559", nonce, to, value, gas: 30_000n, ...(await fees()) };
  const raw = await account.signTransaction(tx);
  const t0 = Date.now();
  const hash = await desk.request({ method: "eth_sendRawTransaction", params: [raw] });
  const rc = await node.waitForTransactionReceipt({ hash, timeout: 300_000, pollingInterval: 1_000 });
  return { hash, status: rc.status, ms: Date.now() - t0, gasUsed: rc.gasUsed, price: rc.effectiveGasPrice };
}
const ok = (r) => r.status === "success";

// 1. single send
const fund = parseEther("0.002");
const testBal0 = await node.getBalance({ address: test.address });
let r1 = null;
if (testBal0 < fund / 2n) {
  r1 = await send(relayer, test.address, fund);
  console.log(`1. single send  ${ok(r1) ? "OK" : "FAILED"}  ${r1.hash}  landed in ${(r1.ms / 1000).toFixed(1)}s`);
  if (!ok(r1)) process.exit(1);
} else console.log("1. single send  skipped: the test wallet already holds", formatEther(testBal0), "HYPE from an earlier run");
const l1Mid = await l1.getTransactionCount({ address: relayer.address });

// 2. batch: two senders at once
const [a, b] = await Promise.all([send(relayer, relayer.address, 1n), send(test, test.address, 1n)]);
const l1After = await l1.getTransactionCount({ address: relayer.address });
console.log(`2. batch        ${ok(a) && ok(b) ? "OK" : "FAILED"}  ${a.hash} + ${b.hash}  landed in ${(Math.max(a.ms, b.ms) / 1000).toFixed(1)}s`);
console.log(`   inbox posts on HyperEVM: ${l1After - l1Mid} for 2 sends${l1After - l1Mid === 1 ? " (shared one post)" : ""}`);

// 3. return the rest
const left = await node.getBalance({ address: test.address });
const f = await fees();
const cost = 21_000n * f.maxFeePerGas;
if (left > cost) {
  const nonce = await desk.getTransactionCount({ address: test.address, blockTag: "pending" });
  const raw = await test.signTransaction({ chainId: 99901, type: "eip1559", nonce, to: relayer.address, value: left - cost, gas: 21_000n, ...f });
  const hash = await desk.request({ method: "eth_sendRawTransaction", params: [raw] });
  const rc = await node.waitForTransactionReceipt({ hash, timeout: 300_000, pollingInterval: 1_000 });
  console.log(`3. return       ${rc.status === "success" ? "OK" : "FAILED"}  ${formatEther(left - cost)} HYPE back to the relayer  ${hash}`);
  if (rc.status === "success") rmSync(walletFile);
}

const l1End = await l1.getBalance({ address: relayer.address });
const l2End = await node.getBalance({ address: relayer.address });
const posts = (await l1.getTransactionCount({ address: relayer.address })) - l1Before.nonce;
console.log(`cost: HyperEVM ${formatEther(l1Before.bal - l1End)} HYPE for ${posts} inbox posts · Elysium ${formatEther(l2Before - l2End)} HYPE`);
console.log("relayer now: HyperEVM", formatEther(l1End), "· Elysium", formatEther(l2End), "HYPE");
