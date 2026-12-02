// Read-only: what OTC on HyperEVM (chain 999) builds on. The settlement tokens and the stocks' ERC-20s (decimals,
// EIP-2612 permit for gasless ghost deposits), the block gas limits (deploying a large contract needs a "big block"),
// and the escrow's deploy gas from the local build.
//   node scripts/hyperevm-facts.mjs
import { readFileSync } from "node:fs";
import { createPublicClient, erc20Abi, http, parseAbi } from "viem";
import { MARKETS } from "../src/markets.ts";

const c = createPublicClient({ transport: http("https://rpc.hyperliquid.xyz/evm") });
const permitAbi = parseAbi(["function nonces(address) view returns (uint256)", "function DOMAIN_SEPARATOR() view returns (bytes32)"]);
const info = (body) => fetch("https://api.hyperliquid.xyz/info", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).then((r) => r.json());
const meta = await info({ type: "spotMeta" });

const tokens = [
  ["USDC (Circle)", "0xb88339CB7199b77E23DB6E890353E22632Ba630f"],
  ["KNTQ", "0x000000000000780555bd0bca3791f89f9542c2d6"],
  ...MARKETS.filter((m) => m.ref && m.symbol !== "KNTQ").map((m) => {
    const pair = meta.universe.find((u) => u.name === m.ref);
    const tok = meta.tokens.find((t) => t.index === pair.tokens[0]);
    return [m.symbol, tok.evmContract.address];
  }),
];
for (const [name, address] of tokens) {
  const read = (fn, abi = erc20Abi, args = []) => c.readContract({ address, abi, functionName: fn, args }).then((v) => v, () => "-");
  const [sym, dec, nonce, sep] = await Promise.all([read("symbol"), read("decimals"), read("nonces", permitAbi, ["0x0000000000000000000000000000000000000001"]), read("DOMAIN_SEPARATOR", permitAbi)]);
  console.log(`${name.padEnd(14)} ${address} · ${sym} · ${dec} decimals · permit ${nonce !== "-" && sep !== "-" ? "yes" : "no"}`);
}

const b = await c.getBlock();
console.log(`latest block ${b.number}: gas limit ${b.gasLimit} (small blocks; large deploys need big blocks, about 30M)`);
const art = JSON.parse(readFileSync(new URL("../../contracts/out/OtcEscrow.sol/OtcEscrow.json", import.meta.url), "utf8"));
const initBytes = (art.bytecode.object.length - 2) / 2;
console.log(`OtcEscrow init code: ${initBytes} bytes; deploy gas at least ~${Math.round(32000 + initBytes * 16 + ((art.deployedBytecode.object.length - 2) / 2) * 200)} (create + calldata + code deposit)`);
