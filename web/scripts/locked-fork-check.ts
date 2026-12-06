/**
 * Locked sales against a fork of Elysium (anvil --fork-url https://rpc.elysium.kinetiq.xyz --port 8547), on the
 * live escrow and a real token ($OMBR), with the same encoders the site and server use (backend/src/locked.ts):
 * deploy LockedOtc, check lockSalt and boxAddress, pay into the deal's box with HYPE (as the site does), the seller
 * deposits, the server's own checks pass on the deal, and the buyer claims on schedule. Then a second deal that
 * expires unsettled: the buyer's payment comes back through its box.
 *
 *   node scripts/locked-fork-check.ts [rpc]
 */
import { readFileSync } from "node:fs";
import { createPublicClient, createTestClient, createWalletClient, encodeDeployData, encodeFunctionData, erc20Abi, getAddress, http, parseEther, zeroAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { LOCK_BOX_ABI, LOCKED_OTC_ABI, lockArg, lockFromPlan, lockProblems, lockSalt, type DealLock } from "../../backend/src/locked.ts";
import { OtcEscrowAbi } from "../src/abi/OtcEscrow.ts";

const rpc = process.argv[2] ?? "http://127.0.0.1:8547";
const ESCROW = "0xe9086b63D3580D2178332A35036C160c2395C107" as Address;
const VAULT = "0x4D3c0b5F8E7DBbf8B6036e3826684fdd17B8ee60" as Address;
const TOKEN = "0x6e50368e79439d13dEcc03206736FEB89f4436C9" as Address; // $OMBR, standing in for a team's token
// fresh keys each run: the well-known anvil keys have code on Elysium mainnet (sweepers that forward any HYPE they get)
const deployer = privateKeyToAccount(generatePrivateKey());
const buyer = privateKeyToAccount(generatePrivateKey());
const seller = privateKeyToAccount(generatePrivateKey());
const chain = { id: 99901, name: "fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [rpc] } } } as const;
const pub = createPublicClient({ chain, transport: http(rpc) });
const test = createTestClient({ chain, mode: "anvil", transport: http(rpc) });
const send = async (from: typeof deployer | Address, to: Address | null, data: Hex, value = 0n) => {
  const w = createWalletClient({ chain, account: from, transport: http(rpc) });
  const hash = to ? await w.sendTransaction({ to, data, value, chain, account: from }) : await w.deployContract({ abi: [], bytecode: data, chain, account: from } as never);
  const rc = await pub.waitForTransactionReceipt({ hash });
  if (rc.status !== "success") throw new Error(`reverted: ${hash}`);
  return rc;
};
const ok = (c: boolean, m: string) => {
  if (!c) throw new Error(`FAIL: ${m}`);
  console.log(`ok  ${m}`);
};
const balance = (who: Address) => pub.readContract({ address: TOKEN, abi: erc20Abi, functionName: "balanceOf", args: [who] });
const boxRead = (box: Address, functionName: "claimable" | "beneficiary" | "settled" | "reclaimed") =>
  pub.readContract({ address: box, abi: LOCK_BOX_ABI, functionName } as never) as Promise<unknown>;

// start from a fresh fork of Elysium each run: fee tiers follow token holdings, so a rerun must not inherit the last run's
await test.reset({ jsonRpcUrl: process.env.ELYSIUM_RPC ?? "https://rpc.elysium.kinetiq.xyz" });
await test.setBalance({ address: deployer.address, value: parseEther("10") });

// deploy LockedOtc on the live escrow
const art = JSON.parse(readFileSync(new URL("../../contracts/out/LockedOtc.sol/LockedOtc.json", import.meta.url), "utf8"));
const lo = getAddress((await send(deployer, null, encodeDeployData({ abi: art.abi, bytecode: art.bytecode.object, args: [ESCROW] }))).contractAddress!);
ok((await pub.readContract({ address: lo, abi: LOCKED_OTC_ABI, functionName: "escrow" })) === ESCROW, `LockedOtc ${lo} on the live escrow`);

// the seller holds the token: moved on the fork from the burn address, which holds plenty
const amount = 400_000n * 10n ** 18n;
const DEAD = "0x000000000000000000000000000000000000dEaD" as Address;
await test.impersonateAccount({ address: DEAD });
await test.setBalance({ address: DEAD, value: parseEther("1") });
await send(DEAD as never, TOKEN, encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [seller.address, amount * 2n] }));
await test.setBalance({ address: buyer.address, value: parseEther("100") });
await test.setBalance({ address: seller.address, value: parseEther("1") });

const plan = { cliffSeconds: 30 * 86400, endSeconds: 120 * 86400 };
const termsFor = (lock: DealLock, box: Address, now: number) => ({
  buyer: box,
  seller: seller.address,
  token: TOKEN,
  amount,
  payToken: zeroAddress as Address,
  price: parseEther("10"),
  sellerPayout: seller.address,
  referrer: zeroAddress as Address,
  relayerFee: 0n,
  deadline: BigInt(now + 3600),
  salt: lockSalt(lock),
});
// the site's accept, then the buyer's payment as payLocked() encodes it
const makeDeal = async (nonceByte: string) => {
  const now = Number((await pub.getBlock()).timestamp);
  const lock = lockFromPlan(plan, now, buyer.address, `0x${nonceByte.repeat(32)}` as Hex);
  const box = getAddress(await pub.readContract({ address: lo, abi: LOCKED_OTC_ABI, functionName: "boxAddress", args: [lock.beneficiary, lockArg(lock), lock.nonce] }));
  const terms = termsFor(lock, box, now);
  const id = await pub.readContract({ address: ESCROW, abi: OtcEscrowAbi, functionName: "dealId", args: [terms] });
  return { now, lock, box, terms, id };
};

// ── deal 1: settles, then unlocks on schedule ──
const d1 = await makeDeal("5a");
const contractSalt = await pub.readContract({ address: lo, abi: LOCKED_OTC_ABI, functionName: "lockSalt", args: [d1.lock.beneficiary, lockArg(d1.lock), d1.lock.nonce] });
ok(contractSalt === lockSalt(d1.lock), "lockSalt: the site's and the contract's agree");
ok(lockProblems(plan, d1.lock, d1.terms, d1.box, d1.now).length === 0, "the server's checks pass on the deal");
ok(lockProblems(plan, d1.lock, { ...d1.terms, buyer: lo }, d1.box, d1.now).length > 0, "the server refuses LockedOtc itself as the buyer");
ok((await pub.getCode({ address: d1.box })) === undefined, "no box before payment");

await send(buyer, lo, encodeFunctionData({ abi: LOCKED_OTC_ABI, functionName: "pay", args: [d1.terms, lockArg(d1.lock), d1.lock.nonce] }), d1.terms.price);
ok(getAddress(await pub.readContract({ address: lo, abi: LOCKED_OTC_ABI, functionName: "boxOf", args: [d1.id] })) === d1.box, "boxOf(deal) is the predicted box");
const [, buyerFunded] = await pub.readContract({ address: ESCROW, abi: OtcEscrowAbi, functionName: "deals", args: [d1.id] });
ok(buyerFunded, "payment locked in the live escrow by the deal's box");
ok((await pub.getBalance({ address: d1.box })) === 0n && (await pub.getBalance({ address: lo })) === 0n, "no HYPE left behind in the box or LockedOtc");

// the seller deposits: the deal settles into the box, the fee goes to the live vault
const vaultBefore = await pub.getBalance({ address: VAULT });
await send(seller, TOKEN, encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [ESCROW, amount] }));
await send(seller, ESCROW, encodeFunctionData({ abi: OtcEscrowAbi, functionName: "depositTokens", args: [d1.terms] }));
ok((await balance(d1.box)) === amount, "settled: the tokens are in the deal's box");
ok((await balance(lo)) === 0n, "LockedOtc itself holds nothing");
ok((await pub.getBalance({ address: VAULT })) - vaultBefore === parseEther("0.2"), "the 2% fee reached the fee vault");
ok((await boxRead(d1.box, "settled")) === true, "the box sees its deal settled");

// nothing before the cliff, a quarter at it, all at the end
ok((await boxRead(d1.box, "claimable")) === 0n, "nothing claimable before the cliff");
const held = await balance(buyer.address); // the buyer's balance before this deal's claims (a rerun on the same fork starts above 0)
await test.increaseTime({ seconds: 30 * 86400 });
await test.mine({ blocks: 1 });
await send(deployer, d1.box, encodeFunctionData({ abi: LOCK_BOX_ABI, functionName: "claim" })); // anyone triggers; tokens go to the buyer
const got = (await balance(buyer.address)) - held;
ok(got >= amount / 4n && got < amount / 4n + amount / 1000n, `a quarter at the cliff (${got / 10n ** 18n})`);
await test.increaseTime({ seconds: 90 * 86400 });
await test.mine({ blocks: 1 });
await send(buyer, d1.box, encodeFunctionData({ abi: LOCK_BOX_ABI, functionName: "claim" }));
ok((await balance(buyer.address)) - held === amount, "all of it after the end");
ok((await balance(d1.box)) === 0n, "the box is empty");

// ── deal 2: the seller never deposits; the buyer's payment comes back through the box ──
const d2 = await makeDeal("6b");
const before = await pub.getBalance({ address: buyer.address });
const paid = await send(buyer, lo, encodeFunctionData({ abi: LOCKED_OTC_ABI, functionName: "pay", args: [d2.terms, lockArg(d2.lock), d2.lock.nonce] }), d2.terms.price);
const gas1 = paid.gasUsed * paid.effectiveGasPrice;
await test.increaseTime({ seconds: 3601 });
await test.mine({ blocks: 1 });
await send(deployer, d2.box, encodeFunctionData({ abi: LOCK_BOX_ABI, functionName: "reclaim", args: [d2.terms] })); // anyone triggers; it goes to the buyer
ok((await boxRead(d2.box, "reclaimed")) === true, "the expired deal is reclaimed");
const after = await pub.getBalance({ address: buyer.address });
ok(after === before - gas1, "the buyer has all 10 HYPE back (only gas spent)");
ok((await pub.getBalance({ address: d2.box })) === 0n, "nothing left in the box");
console.log("all good");
