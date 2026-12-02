// Move HYPE from the relayer on HyperEVM to the same address on Elysium, through Elysium's own bridge
// (depositEth on its inbox). Reads the key from backend/.env and never prints it.
//   node scripts/bridge-relayer.mjs 0.2            # simulate, then send
//   node scripts/bridge-relayer.mjs 0.2 --dry      # simulate only
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { createPublicClient, createWalletClient, defineChain, formatEther, http, parseAbi, parseEther } from "viem";
import { privateKeyToAccount } from "viem/accounts";

const amount = parseEther(process.argv[2] ?? "0");
const dry = process.argv.includes("--dry");
if (amount <= 0n) throw new Error("usage: node scripts/bridge-relayer.mjs <HYPE amount> [--dry]");

const env = readFileSync(fileURLToPath(new URL("../.env", import.meta.url)), "utf8");
const m = /^RELAYER_PRIVATE_KEY=(0x[0-9a-fA-F]{64})\s*$/m.exec(env);
if (!m) throw new Error("no RELAYER_PRIVATE_KEY in backend/.env");
const account = privateKeyToAccount(m[1]);

const INBOX = "0xce59f8B65ad41C9DAE4c07A0571a39824bD92cff";
const hyperEvm = defineChain({ id: 999, name: "HyperEVM", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: ["https://rpc.hyperliquid.xyz/evm"] } } });
const l1 = createPublicClient({ chain: hyperEvm, transport: http() });
const l2 = createPublicClient({ transport: http("https://rpc.elysium.kinetiq.xyz") });
const wallet = createWalletClient({ chain: hyperEvm, account, transport: http() });
const abi = parseAbi(["function depositEth() payable returns (uint256)"]);

console.log("relayer", account.address);
const [code, bal, before] = await Promise.all([l1.getCode({ address: account.address }), l1.getBalance({ address: account.address }), l2.getBalance({ address: account.address })]);
if (code && code !== "0x") throw new Error("the relayer has code on HyperEVM: a deposit would be credited to an aliased address. Stopping.");
console.log("HyperEVM balance", formatEther(bal), "HYPE · Elysium balance", formatEther(before), "HYPE");
if (bal < amount + parseEther("0.01")) throw new Error("not enough HYPE on HyperEVM for the deposit plus gas");

const { request } = await l1.simulateContract({ account, address: INBOX, abi, functionName: "depositEth", value: amount });
console.log("simulation ok: depositEth of", formatEther(amount), "HYPE");
if (dry) process.exit(0);

const hash = await wallet.writeContract(request);
console.log("sent on HyperEVM:", hash);
const rc = await l1.waitForTransactionReceipt({ hash, timeout: 120_000 });
console.log("HyperEVM status:", rc.status, "gas", rc.gasUsed.toString());
if (rc.status !== "success") process.exit(1);

for (let i = 0; i < 60; i++) {
  const now = await l2.getBalance({ address: account.address });
  if (now >= before + amount) {
    console.log("arrived on Elysium:", formatEther(now), "HYPE");
    process.exit(0);
  }
  await new Promise((r) => setTimeout(r, 5000));
}
console.log("not on Elysium yet after 5 minutes; it usually arrives in seconds, check again shortly");
