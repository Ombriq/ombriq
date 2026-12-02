// Read-only checks of a deployed desk's API: health, pools, exact impact, HyperCore prices, charts, retired paths.
//   node scripts/check-live.mjs https://<site>
let site = process.argv[2] ?? "";
while (site.endsWith("/")) site = site.slice(0, -1);
if (!/^https?:\/\//.test(site)) throw new Error("usage: node scripts/check-live.mjs https://<site>");
const api = `${site}/api`;
const NVDA = "0x11265018bF2d5a99fb71EFaE73aD670203C1dF44";
const KNTQ = "0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0";
const get = async (p) => {
  const r = await fetch(`${api}${p}`);
  return { status: r.status, json: r.headers.get("content-type")?.includes("json") ? await r.json() : null };
};
let failed = 0;
// one line per check: a line break in what the site answered can't fake another result
const oneLine = (s) => String(s).replace(/[\r\n\u2028\u2029]+/g, " ");
const check = (name, ok, detail) => {
  if (!ok) failed++;
  console.log(oneLine(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`));
};

const h = (await get("/health")).json;
check("health: no top-level rpcUrl", !("rpcUrl" in h));
check("health: network.rpcUrl is this site's RPC", h.network.rpcUrl === `${api}/rpc`, h.network.rpcUrl);
check("health: Montra's PoolManager known", /^0x[0-9a-fA-F]{40}$/.test(h.network.montra?.poolManager ?? ""), h.network.montra?.poolManager);
check("health: backups reported", h.backups && "lastLocal" in h.backups, JSON.stringify(h.backups));

const pool = await get(`/token/${NVDA}/pool`);
check("wNVDAx pool: pinned plain HYPE pool", pool.status === 200 && pool.json.kind === "v4" && pool.json.poolId === "0x3c916432c8fe3ad1faaee2223e8d1e3fb3a3894ce93218a86e69884efcc229dc", `${pool.status} ${pool.json?.kind} fee ${JSON.stringify(pool.json?.feePct)}`);
const imp = await get(`/token/${NVDA}/impact?side=buy&usd=1000`);
check("wNVDAx impact: exact, from its pool", imp.status === 200 && imp.json.pool?.kind === "v4" && Math.abs(imp.json.feePct - 0.3) < 1e-9 && imp.json.costPct > 0.3, `${imp.json?.costPct}% cost (${imp.json?.feePct}% fee + ${imp.json?.priceImpactPct}% move) for $1,000`);
const k = await get(`/token/${KNTQ}/pool`);
check("KNTQ pool: refused (its main pool has its own hook)", k.status === 404, `${k.status} ${k.json?.error}`);
const lv = await get("/token/0xd12609Ddb1CD18280C7C14fB2CB5091CFEa37f2D/pool");
check("LiquidV pool: its Montra launch", lv.status === 200 && lv.json.kind === "launch", `${lv.status} ${lv.json?.kind}`);

const markets = (await get("/markets")).json;
for (const m of markets.filter((x) => x.ref)) check(`markets: ${m.symbol} priced live from HyperCore ${m.ref.ticker}`, m.ref.source === "hypercore" && m.ref.price > 0 && m.ref.spark.length > 50, `$${m.ref.price}, 24h ${m.ref.changePct?.toFixed(2)}%, ${m.ref.spark.length} points`);
const chart = await get("/markets/EQANT/chart?range=1d");
check("chart: EQANT 1d from HyperCore", chart.status === 200 && chart.json.source === "hypercore" && chart.json.candles.length > 100, `${chart.json?.candles?.length} candles`);
check("SDK file served", (await fetch(`${api}/sdk/ombriq.mjs`)).status === 200);
const hcPairs = await get("/hypercore/pairs");
check("hypercore: stocks listed with HyperEVM links", hcPairs.status === 200 && hcPairs.json.pairs.length >= 6 && hcPairs.json.pairs.every((p) => p.base.evm), `${hcPairs.json?.pairs?.map((p) => `${p.symbol}=${p.pair}`).join(" ")}`);
const hq = await get("/hypercore/quote?symbol=wNVDAx&side=buy&usd=1000");
check("hypercore: a $1,000 wNVDAx buy walks the live book", hq.status === 200 && hq.json.complete && hq.json.order?.action?.orders?.[0]?.a === 10702 && hq.json.costPct < 0.5, `${hq.json?.costPct?.toFixed(3)}% all in, order ${hq.json?.order?.size} @ limit ${hq.json?.order?.limitPx}`);
const acct = await get("/hypercore/account/0xdA3892fDbC3E93e6703865bed84192631f548bD1");
check("hypercore: the relayer's account reads as activated", acct.status === 200 && acct.json.activated === true, JSON.stringify(acct.json?.balances?.map((b) => `${b.coin} ${b.total}`)));
const rpc = await (await fetch(`${api}/rpc`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_chainId" }) })).json();
check("RPC answers Elysium's chain id", rpc.result === "0x1863d", rpc.result);
console.log(failed ? `${failed} FAILED` : "ALL LIVE CHECKS PASSED");
process.exit(failed ? 1 : 0);
