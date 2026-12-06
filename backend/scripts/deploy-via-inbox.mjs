// Send a Foundry script's transactions to Elysium through its inbox on HyperEVM.
//
// Elysium takes transactions through `sendL2Message` on its inbox; Foundry can't broadcast there itself. So:
//   1. dry-run the script against Elysium (it writes the planned transactions):
//        forge script script/Deploy.s.sol --fork-url elysium --sender 0x<deployer>
//   2. sign and post them, in nonce order, waiting for each to run on Elysium:
//        DEPLOYER_PRIVATE_KEY=0x... node scripts/deploy-via-inbox.mjs ../contracts/broadcast/Deploy.s.sol/99901/dry-run/run-latest.json
//
// The key pays HyperEVM gas for each post and Elysium gas for each transaction, so it needs a little HYPE on both.
// Add --dry to print what would be sent without sending anything.
import { readFileSync } from "node:fs";
import { basename, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { concat, createPublicClient, createWalletClient, defineChain, http, keccak256, parseAbi } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const file = process.argv[2];
const dry = process.argv.includes("--dry");
const key = process.env.DEPLOYER_PRIVATE_KEY;
if (!file || !key) {
  console.error("usage: DEPLOYER_PRIVATE_KEY=0x... node scripts/deploy-via-inbox.mjs <run-latest.json> [--dry]");
  process.exit(1);
}

const ELYSIUM_RPC = process.env.ELYSIUM_RPC ?? "https://rpc.elysium.kinetiq.xyz";
const HYPEREVM_RPC = process.env.HYPEREVM_RPC_URL ?? "https://rpc.hyperliquid.xyz/evm";
const INBOX = process.env.INBOX_ADDRESS ?? "0xce59f8B65ad41C9DAE4c07A0571a39824bD92cff";
const elysium = defineChain({ id: 99901, name: "Elysium", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [ELYSIUM_RPC] } } });
const hyperEvm = defineChain({ id: 999, name: "HyperEVM", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [HYPEREVM_RPC] } } });
const l2 = createPublicClient({ chain: elysium, transport: http(ELYSIUM_RPC) });
const l1 = createPublicClient({ chain: hyperEvm, transport: http(HYPEREVM_RPC) });
const account = privateKeyToAccount(key);
const l1w = createWalletClient({ chain: hyperEvm, account, transport: http(HYPEREVM_RPC) });
const INBOX_ABI = parseAbi(["function sendL2Message(bytes messageData) returns (uint256)"]);

// only a Foundry broadcast plan: a run-*.json file inside contracts/broadcast
const BROADCAST = resolve(fileURLToPath(new URL("../../contracts/broadcast/", import.meta.url)));
const plan = resolve(BROADCAST, relative(BROADCAST, resolve(file)));
if (!plan.startsWith(BROADCAST + sep) || !/^run-[\w-]+\.json$/.test(basename(plan))) {
  throw new Error(`not a Foundry run file in ${BROADCAST}: ${file}`);
}
const run = JSON.parse(readFileSync(plan, "utf8"));
const txs = run.transactions ?? [];
if (!txs.length) throw new Error("no transactions in " + file);
console.log(`${txs.length} transactions from ${account.address}${dry ? " (dry run)" : ""}`);

let nonce = await l2.getTransactionCount({ address: account.address, blockTag: "latest" });
// the plan's contract addresses (and the calls that use them) follow from its nonces: they must still be the next ones
const planned = txs[0].transaction.nonce;
if (planned !== undefined && BigInt(planned) !== BigInt(nonce)) {
  throw new Error(`the plan starts at nonce ${BigInt(planned)} but the deployer's next nonce is ${nonce}: dry-run the script again`);
}
for (const [i, t] of txs.entries()) {
  const tx = t.transaction;
  if (tx.from && tx.from.toLowerCase() !== account.address.toLowerCase()) throw new Error(`tx ${i} is from ${tx.from}, not this key`);
  const block = await l2.getBlock({ blockTag: "latest" });
  const gas = (BigInt(tx.gas ?? (await l2.estimateGas({ account: account.address, to: tx.to ?? undefined, data: tx.input, value: BigInt(tx.value ?? 0) }))) * 13n) / 10n;
  const signed = await account.signTransaction({
    chainId: 99901,
    type: "eip1559",
    nonce,
    to: tx.to ?? undefined,
    data: tx.input,
    value: BigInt(tx.value ?? 0),
    gas,
    maxFeePerGas: (block.baseFeePerGas ?? 100_000_000n) * 2n,
    maxPriorityFeePerGas: 0n,
  });
  const hash = keccak256(signed);
  const what = t.contractName ? `${t.transactionType} ${t.contractName}` : t.transactionType;
  console.log(`[${i + 1}/${txs.length}] nonce ${nonce} ${what} → Elysium tx ${hash}`);
  if (dry) {
    nonce++;
    continue;
  }
  const l1Hash = await l1w.writeContract({ address: INBOX, abi: INBOX_ABI, functionName: "sendL2Message", args: [concat(["0x04", signed])] });
  await l1.waitForTransactionReceipt({ hash: l1Hash, timeout: 120_000 });
  console.log(`   posted on HyperEVM ${l1Hash}, waiting for Elysium…`);
  const rc = await l2.waitForTransactionReceipt({ hash, timeout: 600_000, pollingInterval: 3_000 });
  if (rc.status !== "success") throw new Error(`tx ${i + 1} reverted on Elysium: ${hash}`);
  if (rc.contractAddress) {
    console.log(`   deployed ${t.contractName ?? "contract"} at ${rc.contractAddress}`);
    if (t.contractAddress && t.contractAddress.toLowerCase() !== rc.contractAddress.toLowerCase()) console.warn(`   (the dry run expected ${t.contractAddress})`);
  }
  nonce++;
}
console.log("done");
