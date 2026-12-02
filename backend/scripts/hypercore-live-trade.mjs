// A small live round trip through HyperCore with the relayer's own HYPE (about $16 moved, about $0.10 spent):
// HyperEVM -> HyperCore, approve a one-day agent, HYPE -> USDC -> wNVDAx -> USDC -> HYPE (IOC orders the agent
// signs), then HYPE back to HyperEVM. Exactly the path a stock swap takes.
//   node scripts/hypercore-live-trade.mjs            # the whole round trip
//   node scripts/hypercore-live-trade.mjs --recover  # only bring whatever is on HyperCore back (after a failure)
// The relayer key comes from backend/.env and is never printed; the agent key waits in backend/data/hc-agent.key
// until the run ends, so an interrupted run can be finished with --recover.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, formatEther, http, parseEther } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hyperEvmChain } from "../src/chain.ts";
import { createExchange, nextNonce } from "../src/hypercore/exchange.ts";
import { createHyperCore, HL_INFO, iocOrder, sizeString, walk } from "../src/hypercore/market.ts";
import { approveAgentAction, coreToEvmAction, hypeToCoreTx } from "../src/hypercore/transfers.ts";

const recoverOnly = process.argv.includes("--recover");
const env = readFileSync(fileURLToPath(new URL("../.env", import.meta.url)), "utf8");
const keys = [...env.matchAll(/^RELAYER_PRIVATE_KEY=(0x[0-9a-fA-F]{64})\s*$/gm)];
if (keys.length !== 1) throw new Error("expected one RELAYER_PRIVATE_KEY in backend/.env");
const user = privateKeyToAccount(keys[0][1]);
const agentFile = fileURLToPath(new URL("../data/hc-agent.key", import.meta.url));
mkdirSync(fileURLToPath(new URL("../data/", import.meta.url)), { recursive: true });
if (!existsSync(agentFile)) writeFileSync(agentFile, generatePrivateKey(), { mode: 0o600 });
const agent = privateKeyToAccount(readFileSync(agentFile, "utf8").trim());

const chain = hyperEvmChain();
const evm = createPublicClient({ chain, transport: http() });
const evmWallet = createWalletClient({ chain, account: user, transport: http() });
const hc = createHyperCore();
const ex = createExchange();
const SIG_CHAIN = "0x3e7"; // HyperEVM's chain id: what a browser wallet on HyperEVM signs with

const info = (body) => fetch(HL_INFO, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
const balances = async () => Object.fromEntries(((await info({ type: "spotClearinghouseState", user: user.address.toLowerCase() })).balances ?? []).map((b) => [b.coin, Number(b.total)]));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (what, f, ms = 90_000) => {
  const end = Date.now() + ms;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await sleep(1500);
  }
};
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

const evm0 = await evm.getBalance({ address: user.address });
log("relayer", user.address, "· HyperEVM", formatEther(evm0), "HYPE · HyperCore", JSON.stringify(await balances()));

async function trade(pairName, side, want, slippageBps = 100) {
  const pair = await hc.pair(pairName);
  const w = walk(await hc.book(pairName), side, want);
  const o = iocOrder(pair, w, slippageBps, side === "buy" ? want.usd : undefined);
  const f = await ex.ioc(agent, o.action);
  log(`${side} ${pair.base.name}: ${f.totalSz} @ ${f.avgPx} (limit ${o.limitPx}, expected avg ${w.avgPx.toFixed(4)})`);
  return f;
}

if (!recoverOnly) {
  // 1. HYPE onto HyperCore (skipped when an earlier run already brought it). A new HyperCore account pays a
  // one-time activation fee (about $1, in HYPE) out of its first deposit, so wait for any balance, not 0.25.
  if (((await balances()).HYPE ?? 0) < 0.2) {
    const tx = hypeToCoreTx(parseEther("0.25"));
    const h = await evmWallet.sendTransaction({ to: tx.to, value: tx.value });
    const rc = await evm.waitForTransactionReceipt({ hash: h });
    if (rc.status !== "success") throw new Error("the deposit to HyperCore reverted");
    log("sent 0.25 HYPE to HyperCore:", h);
    await waitFor("the HYPE on HyperCore", async () => ((await balances()).HYPE ?? 0) > 0.2);
  } else log("HYPE already on HyperCore from an earlier run; no new deposit");
  log("on HyperCore:", JSON.stringify(await balances()));

  // 2. a one-day agent for this run
  const nonce = nextNonce();
  const approve = approveAgentAction(agent.address, nonce, SIG_CHAIN, nonce + 86_400_000);
  await ex.user(user, "HyperliquidTransaction:ApproveAgent", approve, nonce);
  log("agent approved:", agent.address, `(${approve.agentName})`);

  // 3-6. the round trip, every leg an IOC within 1% of the book
  const hype = (await balances()).HYPE;
  await trade("@107", "sell", { size: Number(sizeString(hype - 0.02, 2)) }); // keep a little HYPE for the trip back
  let usdc = (await balances()).USDC;
  await trade("@702", "buy", { usd: usdc * 0.995 });
  const nvda = (await balances()).NVDAX;
  await trade("@702", "sell", { size: Number(sizeString(nvda, 2)) });
  usdc = (await balances()).USDC;
  await trade("@107", "buy", { usd: usdc * 0.995 });
}

// 7. everything back: NVDAX left over (below one size step) stays; HYPE goes back to HyperEVM
const b = await balances();
log("on HyperCore before going back:", JSON.stringify(b));
const meta = await hc.spotMeta();
const hypeTok = meta.tokens.get("HYPE");
const backWei = BigInt(Math.floor(((b.HYPE ?? 0) - 0.001) * 1e8)); // leave 0.001 for the transfer's gas
if (backWei > 0n) {
  const t = nextNonce();
  await ex.user(user, "HyperliquidTransaction:SpotSend", coreToEvmAction(hypeTok, backWei, t, SIG_CHAIN), t);
  log(`spotSend ${Number(backWei) / 1e8} HYPE to HyperEVM`);
  const before = await evm.getBalance({ address: user.address });
  await waitFor("the HYPE back on HyperEVM", async () => (await evm.getBalance({ address: user.address })) > before);
}
const evm1 = await evm.getBalance({ address: user.address });
log("done · HyperEVM", formatEther(evm1), "HYPE · HyperCore", JSON.stringify(await balances()));
log(`HyperEVM balance change this run: ${formatEther(evm1 - evm0)} HYPE (a deposit made by an earlier run isn't counted; what stays on HyperCore is still the relayer's)`);
rmSync(agentFile);
