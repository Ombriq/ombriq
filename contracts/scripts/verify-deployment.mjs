#!/usr/bin/env node
// Check that the contracts live on Elysium are exactly this repo's source, and print their settings.
//
//   cd contracts && forge build
//   ESCROW_ADDRESS=0x... FEE_VAULT_ADDRESS=0x... BURN_ADAPTER=0x... [TIMELOCK_ADDRESS=0x...] [LOCKED_OTC_ADDRESS=0x...] node scripts/verify-deployment.mjs
//   RPC_URL=https://your-rpc ... node scripts/verify-deployment.mjs     # another Elysium node
//
// How: fetch the runtime bytecode at each address, blank out the immutable slots (values set at deploy time,
// such as the KNTQ address), and compare it byte for byte with the bytecode `forge build` produced here.
// Needs only Node 18+ (built-in fetch) and the build output in ./out. No dependencies.
import { readFileSync } from "node:fs";

const RPC = process.env.RPC_URL || "https://rpc.elysium.kinetiq.xyz";
const CHAIN_ID = 99901;
const CONTRACTS = [
  ["OtcEscrow", process.env.ESCROW_ADDRESS],
  ["BuyBurnVault", process.env.FEE_VAULT_ADDRESS],
  ["MontraBurnAdapter", process.env.BURN_ADAPTER],
  ["FeeTimelock", process.env.TIMELOCK_ADDRESS],
  ["LockedOtc", process.env.LOCKED_OTC_ADDRESS],
].filter(([, a]) => a);
if (!CONTRACTS.length) {
  console.error("Set ESCROW_ADDRESS, FEE_VAULT_ADDRESS, BURN_ADAPTER, TIMELOCK_ADDRESS and/or LOCKED_OTC_ADDRESS (see DEPLOYMENTS.md).");
  process.exit(1);
}

async function rpc(method, params) {
  const r = await fetch(RPC, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }) });
  const j = await r.json();
  if (j.error) throw new Error(`${method}: ${j.error.message}`);
  return j.result;
}
const word = (hex) => hex.slice(2).padStart(64, "0").slice(0, 64);
const asAddr = (hex) => "0x" + word(hex).slice(24);
const asUint = (hex) => BigInt("0x" + word(hex)).toString();

function artifact(name) {
  const path = new URL(`../out/${name}.sol/${name}.json`, import.meta.url);
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`Missing ${path.pathname}. Run \`forge build\` in contracts/ first.`);
  }
}

function sameCode(onchain, art) {
  const local = art.deployedBytecode.object.toLowerCase();
  const live = onchain.toLowerCase();
  if (local.length !== live.length) return false;
  const a = local.split("");
  const b = live.split("");
  for (const refs of Object.values(art.deployedBytecode.immutableReferences ?? {})) {
    for (const { start, length } of refs) {
      for (let k = 0; k < length * 2; k++) a[2 + start * 2 + k] = b[2 + start * 2 + k] = "0";
    }
  }
  return a.join("") === b.join("");
}

/** Settings worth printing, by function signature; selectors come from the build's methodIdentifiers. */
const SETTINGS = {
  OtcEscrow: [
    ["quoteToken()", asAddr, "KNTQ"],
    ["feeRecipient()", asAddr, "the fee vault"],
    ["burnToken()", asAddr, "platform token, fee burned"],
    ["nameHash()", (h) => "0x" + word(h), "keccak256 of the EIP-712 name"],
    ["FEE_BPS()", asUint, "HYPE and KNTQ"],
    ["BURN_TOKEN_FEE_BPS()", asUint, "platform token"],
    ["HOLDER_DISCOUNT_BPS()", asUint],
    ["MAX_FEE_BPS()", asUint],
  ],
  BuyBurnVault: [
    ["owner()", asAddr],
    ["keeper()", asAddr],
    ["quoteToken()", asAddr, "KNTQ"],
    ["token()", asAddr, "platform token"],
    ["adapter()", asAddr, "swap route"],
    ["pendingAdapter()", asAddr],
    ["ADAPTER_DELAY()", asUint, "seconds"],
    ["totalBurned()", asUint],
  ],
  MontraBurnAdapter: [
    ["router()", asAddr, "Montra LaunchRouter"],
    ["vault()", asAddr],
    ["token()", asAddr],
    ["quoteToken()", asAddr],
  ],
  FeeTimelock: [["getMinDelay()", asUint, "seconds"]],
  LockedOtc: [
    ["escrow()", asAddr, "the escrow its deals settle on"],
    ["MAX_LOCK()", asUint, "seconds"],
  ],
};

const chainId = parseInt(await rpc("eth_chainId", []), 16);
console.log(`RPC ${RPC} · chain id ${chainId}`);
if (chainId !== CHAIN_ID) throw new Error(`expected Elysium (${CHAIN_ID})`);

let ok = true;
for (const [name, address] of CONTRACTS) {
  const art = artifact(name);
  const code = await rpc("eth_getCode", [address, "latest"]);
  const match = code !== "0x" && sameCode(code, art);
  ok &&= match;
  console.log(`\n${name} ${address}`);
  console.log(`  bytecode ${match ? "MATCHES this repo's source" : "DOES NOT MATCH"}`);
  if (!match) continue; // its settings would mean nothing
  for (const [sig, fmt, note] of SETTINGS[name] ?? []) {
    const sel = art.methodIdentifiers?.[sig];
    if (!sel) continue;
    const v = fmt(await rpc("eth_call", [{ to: address, data: "0x" + sel }, "latest"]));
    console.log(`  ${sig.padEnd(24)} ${v}${note ? `  (${note})` : ""}`);
  }
}
console.log(ok ? "\nAll checked contracts match the source in this repository." : "\nMismatch found. Do not trust these addresses.");
process.exit(ok ? 0 : 1);
