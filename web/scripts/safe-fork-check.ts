/**
 * The Safe multisig flow against a fork of Elysium (anvil --fork-url https://rpc.elysium.kinetiq.xyz --port 8547):
 * create a 2-of-3 Safe with Safe's own factory, deploy the FeeTimelock with the Safe as proposer, hand the real fee
 * vault over from its owner, run the handover batch with on-chain approvals, then queue and run a keeper change
 * through the timelock. Uses the same calldata builders as the /safe page (src/lib/safe-calls.ts).
 *
 *   node scripts/safe-fork-check.ts [rpc]
 */
import { readFileSync } from "node:fs";
import { createPublicClient, createTestClient, createWalletClient, decodeEventLog, encodeFunctionData, getAddress, http, keccak256, parseAbi, parseEther, toHex, zeroAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { FACTORY_ABI, PROPOSER_ROLE, ROLE_GRANTED_EVENT, SAFE, SAFE_ABI, TIMELOCK_ABI, TIMELOCK_ROLES, approvalSignatures, describeSafeTx, handoverBatch, scheduleCall, timelockGrantProblems } from "../src/lib/safe-calls.ts";

const rpc = process.argv[2] ?? "http://127.0.0.1:8547";
const VAULT = "0x4D3c0b5F8E7DBbf8B6036e3826684fdd17B8ee60" as Address;
const VAULT_ABI = parseAbi(["function owner() view returns (address)", "function keeper() view returns (address)", "function pendingOwner() view returns (address)", "function transferOwnership(address)", "function setKeeper(address)"]);
// fresh keys each run: anvil's well-known dev keys have code on Elysium mainnet (sweepers)
const [deployer, s1, s2, s3] = [0, 1, 2, 3].map(() => privateKeyToAccount(generatePrivateKey()));
const chain = { id: 99901, name: "fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } } as const;
const pub = createPublicClient({ chain, transport: http(rpc) });
const test = createTestClient({ chain, mode: "anvil", transport: http(rpc) });
const wallet = (a: typeof deployer | Address) => createWalletClient({ chain, account: a, transport: http(rpc) });

async function send(from: typeof deployer | Address, to: Address | null, data: Hex) {
  const hash = to ? await wallet(from).sendTransaction({ to, data, chain, account: from } as never) : await wallet(from).deployContract({ abi: [], bytecode: data, chain, account: from } as never);
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") throw new Error(`reverted: ${hash}`);
  return rc;
}
const ok = (c: boolean, m: string) => {
  if (!c) throw new Error(`FAIL: ${m}`);
  console.log(`ok  ${m}`);
};

async function safeExec(safe: Address, tx: { to: Address; data: Hex; operation: 0 | 1 }, approvers: (typeof deployer)[], executor: typeof deployer, executorIsOwner: boolean) {
  const nonce = await pub.readContract({ address: safe, abi: SAFE_ABI, functionName: "nonce" });
  const hash = await pub.readContract({ address: safe, abi: SAFE_ABI, functionName: "getTransactionHash", args: [tx.to, 0n, tx.data, tx.operation, 0n, 0n, 0n, zeroAddress, zeroAddress, nonce] });
  for (const a of approvers) await send(a, safe, encodeFunctionData({ abi: SAFE_ABI, functionName: "approveHash", args: [hash] }));
  const sigs = approvalSignatures(approvers.map((a) => a.address), 2, executorIsOwner ? executor.address : null);
  await send(executor, safe, encodeFunctionData({ abi: SAFE_ABI, functionName: "execTransaction", args: [tx.to, 0n, tx.data, tx.operation, 0n, 0n, 0n, zeroAddress, zeroAddress, sigs] }));
}

// a fresh fork each run, and gas for every key
await test.reset({ jsonRpcUrl: process.env.ELYSIUM_RPC ?? "https://rpc.elysium.kinetiq.xyz" });
for (const a of [deployer, s1, s2, s3]) await test.setBalance({ address: a.address, value: parseEther("10") });

// 1. a 2-of-3 Safe from the factory
const setup = encodeFunctionData({ abi: SAFE_ABI, functionName: "setup", args: [[s1.address, s2.address, s3.address], 2n, zeroAddress, "0x", SAFE.fallbackHandler, zeroAddress, 0n, zeroAddress] });
const rc = await send(deployer, SAFE.factory, encodeFunctionData({ abi: FACTORY_ABI, functionName: "createProxyWithNonce", args: [SAFE.singletonL2, setup, 1n] }));
let safe: Address | null = null;
for (const l of rc.logs) {
  try {
    const ev = decodeEventLog({ abi: FACTORY_ABI, data: l.data, topics: l.topics });
    if (ev.eventName === "ProxyCreation") safe = getAddress(ev.args.proxy);
  } catch {}
}
ok(!!safe, `Safe created at ${safe}`);
ok((await pub.readContract({ address: safe!, abi: SAFE_ABI, functionName: "getThreshold" })) === 2n, "threshold 2 of 3");
// the slots the page reads to make sure nobody else can act for the Safe (readSafe)
const slot = async (k: Hex) => getAddress(`0x${((await pub.getStorageAt({ address: safe!, slot: k })) ?? "0x").slice(2).padStart(64, "0").slice(24)}`);
ok((await slot("0x0")) === getAddress(SAFE.singletonL2), "slot 0 holds the SafeL2 v1.4.1 singleton");
ok((await slot(keccak256(toHex("fallback_manager.handler.address")))) === getAddress(SAFE.fallbackHandler), "the fallback handler slot holds Safe's handler");
ok((await slot(keccak256(toHex("guard_manager.guard.address")))) === zeroAddress, "no guard");
ok((await pub.readContract({ address: safe!, abi: SAFE_ABI, functionName: "getModulesPaginated", args: ["0x0000000000000000000000000000000000000001", 10n] }))[0].length === 0, "no modules");

// 2. the FeeTimelock: delay 0, the Safe proposes, anyone executes
const art = JSON.parse(readFileSync(new URL("../../contracts/out/FeeTimelock.sol/FeeTimelock.json", import.meta.url), "utf8"));
const { encodeDeployData } = await import("viem");
const deploy = encodeDeployData({ abi: art.abi, bytecode: art.bytecode.object, args: [0n, [safe!], [zeroAddress]] });
const tlRc = await send(deployer, null, deploy);
const timelock = getAddress(tlRc.contractAddress!);
ok(await pub.readContract({ address: timelock, abi: TIMELOCK_ABI, functionName: "hasRole", args: [PROPOSER_ROLE, safe!] }), `timelock ${timelock}: the Safe proposes`);

// 2b. what the page checks before the handover: the code hash it pins, and every role ever granted
const grantsOf = async (tl: Address, fromBlock: bigint) =>
  (await pub.getLogs({ address: tl, event: ROLE_GRANTED_EVENT, fromBlock, toBlock: "latest" })).map((l) => ({ role: l.args.role as Hex, account: getAddress(l.args.account as Address) }));
ok(keccak256((await pub.getCode({ address: timelock }))!) === keccak256(art.deployedBytecode.object), "the timelock's code hash is FeeTimelock's runtime code (what the site pins)");
const grants = await grantsOf(timelock, tlRc.blockNumber);
ok(timelockGrantProblems(grants, timelock, safe!).length === 0, `the timelock's ${grants.length} role grants are exactly the expected ones`);
const rogueRc = await send(deployer, null, encodeDeployData({ abi: art.abi, bytecode: art.bytecode.object, args: [0n, [safe!, deployer.address], [zeroAddress]] }));
const rogue = getAddress(rogueRc.contractAddress!);
const rogueProblems = timelockGrantProblems(await grantsOf(rogue, rogueRc.blockNumber), rogue, safe!);
ok(rogueProblems.some((p) => p.includes(deployer.address)), `a timelock with a second proposer is refused (${rogueProblems[0]})`);
ok(timelockGrantProblems(grants, timelock, deployer.address).length > 0, "a timelock checked against another Safe is refused");

// 2c. how the page reads Safe transactions
const named = { vault: VAULT, timelock, safe: safe!, owners: [s1.address, s2.address, s3.address] };
const ho = describeSafeTx({ ...handoverBatch(timelock, VAULT, 2 * 86400), value: 0n }, named);
ok(ho.level === "ok" && ho.lines.length === 4 && ho.lines.every((l) => l.call.to === timelock || l.call.to === VAULT), "the handover batch reads as ours, call by call");
const grant = encodeFunctionData({ abi: parseAbi(["function grantRole(bytes32 role, address account)"]), functionName: "grantRole", args: [TIMELOCK_ROLES.proposer, deployer.address] });
ok(describeSafeTx({ to: timelock, value: 0n, data: grant, operation: 0 }, named).level === "danger", "grantRole on the timelock: danger");
ok(describeSafeTx({ ...scheduleCall(timelock, timelock, grant, 0n), value: 0n }, named).level === "danger", "grantRole queued through the timelock: danger");
const enableModule = encodeFunctionData({ abi: parseAbi(["function enableModule(address module)"]), functionName: "enableModule", args: [deployer.address] });
ok(describeSafeTx({ to: safe!, value: 0n, data: enableModule, operation: 0 }, named).level === "danger", "enableModule on the Safe: danger");
const swap = encodeFunctionData({ abi: parseAbi(["function swapOwner(address prevOwner, address oldOwner, address newOwner)"]), functionName: "swapOwner", args: ["0x0000000000000000000000000000000000000001", s1.address, deployer.address] });
ok(describeSafeTx({ to: safe!, value: 0n, data: swap, operation: 0 }, named).level === "danger", "swapOwner on the Safe: danger");
ok(describeSafeTx({ to: VAULT, value: 1n, data: encodeFunctionData({ abi: VAULT_ABI, functionName: "setKeeper", args: [deployer.address] }), operation: 0 }, named).level === "danger", "any HYPE sent along: danger");
ok(describeSafeTx({ to: deployer.address, value: 0n, data: "0x12345678", operation: 1 }, named).level === "danger", "a delegatecall outside MultiSendCallOnly: danger");
ok(describeSafeTx({ to: deployer.address, value: 0n, data: "0x12345678", operation: 0 }, named).level === "unknown", "an unknown call elsewhere: the signer must check it");
ok(describeSafeTx({ to: VAULT, value: 0n, data: encodeFunctionData({ abi: VAULT_ABI, functionName: "transferOwnership", args: [deployer.address] }), operation: 0 }, named).level === "unknown", "giving the vault to an outside address: the signer must check it");

// 3. the vault's current owner offers the vault to the timelock
const owner = await pub.readContract({ address: VAULT, abi: VAULT_ABI, functionName: "owner" });
await test.impersonateAccount({ address: owner });
await test.setBalance({ address: owner, value: parseEther("1") });
await send(owner, VAULT, encodeFunctionData({ abi: VAULT_ABI, functionName: "transferOwnership", args: [timelock] }));
ok((await pub.readContract({ address: VAULT, abi: VAULT_ABI, functionName: "pendingOwner" })) === timelock, `owner ${owner} offered the vault`);

// 4. the handover batch: s1 approves on-chain, s3 executes (counting as the second signer)
await safeExec(safe!, handoverBatch(timelock, VAULT, 2 * 86400), [s1], s3, true);
ok((await pub.readContract({ address: VAULT, abi: VAULT_ABI, functionName: "owner" })) === timelock, "the timelock owns the vault");
ok((await pub.readContract({ address: timelock, abi: TIMELOCK_ABI, functionName: "getMinDelay" })) === 172800n, "the timelock waits 2 days");

// 5. a keeper change through the timelock: queued by the Safe (s1 + s2 approve, a stranger executes), run after 2 days by anyone
const keeperBefore = await pub.readContract({ address: VAULT, abi: VAULT_ABI, functionName: "keeper" });
const newKeeper = "0x000000000000000000000000000000000000bEEF" as Address;
const inner = encodeFunctionData({ abi: VAULT_ABI, functionName: "setKeeper", args: [newKeeper] });
const salt = "0x00000000000000000000000000000000000000000000000000000000000000aa" as Hex;
await safeExec(safe!, scheduleCall(timelock, VAULT, inner, 172800n, salt), [s1, s2], deployer, false);
const execData = encodeFunctionData({ abi: TIMELOCK_ABI, functionName: "execute", args: [VAULT, 0n, inner, `0x${"0".repeat(64)}`, salt] });
const early = await send(deployer, timelock, execData).then(() => true, () => false);
ok(!early, "it can't run before the wait");
ok((await pub.readContract({ address: VAULT, abi: VAULT_ABI, functionName: "keeper" })) === keeperBefore, "keeper unchanged while queued");
await test.increaseTime({ seconds: 172801 });
await test.mine({ blocks: 1 });
await send(deployer, timelock, execData);
ok((await pub.readContract({ address: VAULT, abi: VAULT_ABI, functionName: "keeper" })) === newKeeper, "after 2 days anyone runs it: keeper changed");

// 6. one signer alone can't move the Safe, even sending it straight to the chain
let refusedHere = false;
try {
  approvalSignatures([], 2, s1.address);
} catch {
  refusedHere = true;
}
ok(refusedHere, "the page won't build an execution with one approval");
const one = approvalSignatures([s1.address], 1);
const lowData = encodeFunctionData({ abi: parseAbi(["function changeThreshold(uint256)"]), functionName: "changeThreshold", args: [1n] });
const lone = await send(s1, safe!, encodeFunctionData({ abi: SAFE_ABI, functionName: "execTransaction", args: [safe!, 0n, lowData, 0, 0n, 0n, 0n, zeroAddress, zeroAddress, one] })).then(
  () => true,
  () => false,
);
ok(!lone, "the Safe refuses one signature");
console.log("all good");
