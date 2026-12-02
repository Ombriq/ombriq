// Find and check the pool each listed market trades in on Elysium (read-only). Prints, per market: whether it is a
// Montra launch (priced through Montra's lens), and otherwise the deepest Uniswap v4 pool DexScreener lists, its
// PoolKey (from the PoolManager's Initialize event), its liquidity, and a quote through Montra's LaunchRouter.
//   node scripts/find-stock-pools.mjs
import { createPublicClient, formatUnits, hexToBigInt, http, keccak256, concat, pad, parseAbi, parseAbiItem, parseEther, toHex } from "viem";
import { MARKETS } from "../src/markets.ts";
import { MontraLensAbi, MontraRouterAbi } from "../src/abi/Montra.ts";

const c = createPublicClient({ transport: http("https://rpc.elysium.kinetiq.xyz", { timeout: 20_000 }) });
const PM = "0xE2e105d3F7209A9DA11f83cCf3E7398a753823F1";
const ROUTER = "0xc6E9a8E1a99023B67067B8A3605403b8d7B3A157";
const LENS = "0xb4c202910C40C3A83F6C55683460790AaEc487d4";
const initialize = parseAbiItem("event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, uint24 fee, int24 tickSpacing, address hooks, uint160 sqrtPriceX96, int24 tick)");
const ext = parseAbi(["function extsload(bytes32 slot) view returns (bytes32)"]);

for (const m of MARKETS) {
  let launch = false;
  try {
    await c.readContract({ address: LENS, abi: MontraLensAbi, functionName: "tokenView", args: [m.address] });
    launch = true;
  } catch {}
  const pairs = await (await fetch(`https://api.dexscreener.com/tokens/v1/elysium/${m.address}`)).json();
  pairs.sort((a, b) => (b.liquidity?.usd ?? 0) - (a.liquidity?.usd ?? 0));
  const top = pairs.slice(0, 4).map((p) => `${p.dexId}${p.labels ? "/" + p.labels.join(",") : ""} ${p.baseToken.symbol}/${p.quoteToken.symbol} $${Math.round(p.liquidity?.usd ?? 0)} ${p.pairAddress.slice(0, 10)}`);
  console.log(`${m.symbol.padEnd(8)} launch=${launch} | ${top.join(" ; ")}`);
  // Uniswap v4 pools are named by a 32-byte pool id; anything else is another kind of pool
  const v4 = pairs.find((p) => /^0x[0-9a-fA-F]{64}$/.test(p.pairAddress));
  if (launch || !v4) continue;
  const id = v4.pairAddress;
  const [log] = await c.getLogs({ address: PM, event: initialize, args: { id }, fromBlock: 0n });
  if (!log) {
    console.log("   no Initialize event for", id);
    continue;
  }
  const a = log.args;
  const key = { currency0: a.currency0, currency1: a.currency1, fee: a.fee, tickSpacing: a.tickSpacing, hooks: a.hooks };
  const state = keccak256(concat([id, pad(toHex(6), { size: 32 })]));
  const liq = hexToBigInt(await c.readContract({ address: PM, abi: ext, functionName: "extsload", args: [toHex(hexToBigInt(state) + 3n, { size: 32 })] })) & ((1n << 128n) - 1n);
  const tokenIs0 = a.currency0.toLowerCase() === m.address.toLowerCase();
  const { result } = await c.simulateContract({ address: ROUTER, abi: MontraRouterAbi, functionName: "quoteExactIn", args: [key, !tokenIs0, parseEther("0.5")] });
  console.log(`   id ${id}\n   key ${JSON.stringify(key)}\n   liquidity ${liq} · 0.5 of the pair buys ${formatUnits(result, m.decimals)} ${m.symbol}`);
}
