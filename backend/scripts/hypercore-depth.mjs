// Read-only: how deep the tokenized stocks trade on HyperCore, and whether each is linked to an ERC-20 on HyperEVM.
//   node scripts/hypercore-depth.mjs
import { createPublicClient, erc20Abi, http } from "viem";
import { MARKETS } from "../src/markets.ts";

const info = (body) => fetch("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
const [meta, ctxs] = await info({ type: "spotMetaAndAssetCtxs" });
const hyperEvm = createPublicClient({ transport: http("https://rpc.hyperliquid.xyz/evm") });
const usd = (n) => `$${Math.round(n).toLocaleString("en-US")}`;

for (const m of MARKETS.filter((x) => x.ref)) {
  const u = meta.universe.find((x) => x.name === m.ref);
  const base = meta.tokens.find((t) => t.index === u.tokens[0]);
  const ctx = ctxs.find((c) => c.coin === m.ref);
  const book = await info({ type: "l2Book", coin: m.ref });
  const [bids, asks] = book.levels;
  const mid = Number(ctx.midPx);
  // depth within 1% and 2% of the mid, each side, in USD
  const depth = (lv, pct, side) => lv.filter((l) => (side === "bid" ? Number(l.px) >= mid * (1 - pct) : Number(l.px) <= mid * (1 + pct))).reduce((s, l) => s + Number(l.px) * Number(l.sz), 0);
  const spread = ((Number(asks[0]?.px) - Number(bids[0]?.px)) / mid) * 100;
  let evm = "not linked";
  if (base.evmContract?.address) {
    try {
      const sym = await hyperEvm.readContract({ address: base.evmContract.address, abi: erc20Abi, functionName: "symbol" });
      evm = `${base.evmContract.address} (${sym})`;
    } catch {
      evm = `${base.evmContract.address} (unreadable)`;
    }
  }
  console.log(
    `${m.symbol.padEnd(7)} ${m.ref.padEnd(6)} ${base.name.padEnd(7)} vol24h ${usd(Number(ctx.dayNtlVlm)).padStart(11)} · spread ${spread.toFixed(2)}% · depth ±1% ${usd(depth(bids, 0.01, "bid"))}/${usd(depth(asks, 0.01, "ask"))} · ±2% ${usd(depth(bids, 0.02, "bid"))}/${usd(depth(asks, 0.02, "ask"))} · HyperEVM ${evm}`,
  );
}
