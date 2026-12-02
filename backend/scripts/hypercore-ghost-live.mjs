// A live ghost round trip through HyperCore with the relayer's own HYPE (about $17 moved; costs the ghost's $1
// activation and about $0.10 in fees): the relayer funds a fresh ghost on HyperEVM, the ghost deposits, buys wNVDAx
// with HYPE and sells it back (signing its own orders), then sends the stock's dust and the HYPE back to the relayer
// and sweeps its leftover HyperEVM gas back too. The path stockBuy/stockSell take with ghost: true.
//   node scripts/hypercore-ghost-live.mjs            # the whole round trip
//   node scripts/hypercore-ghost-live.mjs --recover  # only send whatever the ghost holds back to the relayer
// The relayer key comes from backend/.env and is never printed; the ghost key waits in backend/data/hc-ghost.key
// until the run ends, so an interrupted run can be finished with --recover.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, formatEther, http, parseEther } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { hyperEvmChain } from "../src/chain.ts";
import { createTrader, fundGhostTx } from "../src/hypercore/trader.ts";

const recoverOnly = process.argv.includes("--recover");
const env = readFileSync(fileURLToPath(new URL("../.env", import.meta.url)), "utf8");
const keys = [...env.matchAll(/^RELAYER_PRIVATE_KEY=(0x[0-9a-fA-F]{64})\s*$/gm)];
if (keys.length !== 1) throw new Error("expected one RELAYER_PRIVATE_KEY in backend/.env");
const main = privateKeyToAccount(keys[0][1]);
const ghostFile = fileURLToPath(new URL("../data/hc-ghost.key", import.meta.url));
mkdirSync(fileURLToPath(new URL("../data/", import.meta.url)), { recursive: true });
if (!existsSync(ghostFile)) writeFileSync(ghostFile, generatePrivateKey(), { mode: 0o600 });
const ghost = privateKeyToAccount(readFileSync(ghostFile, "utf8").trim());

const chain = hyperEvmChain();
const evm = createPublicClient({ chain, transport: http() });
const mainWallet = createWalletClient({ chain, account: main, transport: http() });
const ghostWallet = createWalletClient({ chain, account: ghost, transport: http() });
const t = createTrader({ account: ghost });
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const fills = (r) => r.legs.map((l) => `${l.side} ${l.pair} ${l.fill.totalSz} @ ${l.fill.avgPx} (expected ${l.expectedAvgPx.toFixed(4)})`).join(" · ");

const main0 = await evm.getBalance({ address: main.address });
log("relayer", main.address, "·", formatEther(main0), "HYPE on HyperEVM · ghost", ghost.address);

if (!recoverOnly) {
  const fund = fundGhostTx(ghost.address, parseEther("0.25"));
  const h = await mainWallet.sendTransaction({ to: fund.to, value: fund.value });
  if ((await evm.waitForTransactionReceipt({ hash: h })).status !== "success") throw new Error("funding the ghost reverted");
  log(`funded the ghost with ${formatEther(fund.value)} HYPE on HyperEVM:`, h);

  const dep = await t.depositHype(parseEther("0.25"));
  log(`ghost deposited to HyperCore: credited ${Number(dep.credited) / 1e8} HYPE (after the one-time activation fee)`);

  const buy = await t.buyWithHype("@702", await t.available("HYPE"));
  log("buy:", fills(buy));
  const sell = await t.sellToHype("@702", "all");
  log("sell:", fills(sell));
}

const acct = await t.account();
log("ghost on HyperCore:", JSON.stringify(acct.balances.map((b) => `${b.coin} ${b.total}`)));
if ((await t.available("NVDAX")) > 0n) {
  const r = await t.withdraw("NVDAX", "all", main.address);
  log(`sent the ghost's NVDAX to the relayer on HyperEVM: ${r.arrived} base units, tx ${r.forwardHash}`);
}
// USDC doesn't move to HyperEVM this way (its link isn't an ERC-20): it goes to the relayer's HyperCore account
if ((await t.available("USDC")) > 0n) {
  const r = await t.sendOnCore("USDC", "all", main.address);
  log(`sent the ghost's ${Number(r.sent) / 1e8} USDC to the relayer's HyperCore account`);
}
if ((await t.available("HYPE")) > 0n) {
  const r = await t.withdraw("HYPE", "all", main.address);
  log(`sent the ghost's HYPE to the relayer: ${formatEther(r.arrived)} arrived on HyperEVM, forwarded ${r.forwardHash}`);
}
// sweep the ghost's leftover HyperEVM gas back
const left = await evm.getBalance({ address: ghost.address });
const gas = 21_000n * (await evm.getGasPrice()) * 2n;
if (left > gas) {
  const h = await ghostWallet.sendTransaction({ to: main.address, value: left - gas, gas: 21_000n });
  await evm.waitForTransactionReceipt({ hash: h });
  log(`swept ${formatEther(left - gas)} HYPE of the ghost's gas back to the relayer`);
}
const main1 = await evm.getBalance({ address: main.address });
log(`relayer on HyperEVM: ${formatEther(main1)} HYPE (change ${formatEther(main1 - main0)}) · ghost left on HyperCore:`, JSON.stringify((await t.account()).balances.map((b) => `${b.coin} ${b.total}`)));
rmSync(ghostFile);
