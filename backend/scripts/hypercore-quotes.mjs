// Read-only: what a $1,000 buy and the same size sold would get on each stock's HyperCore book right now, and the
// IOC orders the desk would sign for them (nothing is sent).
//   node scripts/hypercore-quotes.mjs
import { MARKETS } from "../src/markets.ts";
import { createHyperCore, iocOrder, walk } from "../src/hypercore/market.ts";

const hc = createHyperCore();
const fees = await hc.fees();
const valid = (px, szDecimals) => {
  const [i, f = ""] = px.split(".");
  const sig = (i.replace(/^0+/, "") + f).replace(/^0+/, "").length;
  return f.length <= 8 - szDecimals && (sig <= 5 || f.length === 0);
};
for (const m of MARKETS.filter((x) => x.ref)) {
  const pair = await hc.pair(m.ref);
  const book = await hc.book(m.ref);
  const buy = walk(book, "buy", { usd: 1000 });
  const ob = iocOrder(pair, buy, 100, 1000);
  const sell = walk(book, "sell", { size: Number(ob.size) });
  const os = iocOrder(pair, sell, 100);
  const ok = valid(ob.limitPx, pair.base.szDecimals) && valid(os.limitPx, pair.base.szDecimals);
  console.log(
    `${m.symbol.padEnd(7)} ${pair.name.padEnd(6)} asset ${pair.asset} ${pair.base.name}/${pair.quote.name} · mid ${buy.mid.toFixed(3)} · buy $1000 -> ${ob.size} @avg ${buy.avgPx.toFixed(3)} (${buy.impactPct.toFixed(3)}% impact, +${(fees.taker * 100).toFixed(2)}% fee) limit ${ob.limitPx} · sell ${os.size} @avg ${sell.avgPx.toFixed(3)} (${sell.impactPct.toFixed(3)}%) limit ${os.limitPx} · ${ok ? "tick ok" : "TICK INVALID"}${buy.complete ? "" : " · BOOK TOO THIN"}`,
  );
}
