/**
 * End-to-end: the shielded pool's real contracts (contracts/shielded, Privacy Pools unchanged) on a local anvil
 * chain, the server's real indexer, postman and relayer behind the real routes, and real Groth16 proofs from the
 * ceremony keys, made by the same code the site runs (shielded.ts). Skips when anvil, the shielded build or the
 * circuit files (web/public/circuits, `npm run circuits` in web) are missing.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { after, before, it } from "node:test";
import { Hono } from "hono";
import { z } from "zod";
import * as snarkjs from "snarkjs";
import { createPublicClient, createWalletClient, encodeFunctionData, http, parseEther, toHex, type Abi, type Address, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { createSender, directPoster } from "../src/chain.ts";
import { loadConfig } from "../src/config.ts";
import { RelayError } from "../src/relayer.ts";
import { shieldedRoutes } from "../src/routes/shielded.ts";
import { createShielded, type ShieldedInfo } from "../src/shielded-server.ts";
import {
  CIRCUITS,
  ENTRYPOINT_ABI,
  NATIVE_ASSET,
  POOL_ABI,
  aspDocument,
  cidOf,
  depositSecrets,
  keyMessage,
  poolKey,
  precommitmentOf,
  prepareRagequit,
  prepareWithdrawal,
  scanNotes,
  type PoolEvents,
  type PoolKey,
  type Prover,
  type RelayRequest,
} from "../src/shielded.ts";

const OUT = fileURLToPath(new URL("../../contracts/shielded/out/", import.meta.url));
const CIRC = fileURLToPath(new URL("../../web/public/circuits/", import.meta.url));
const PORT = 8551;
const RPC = `http://127.0.0.1:${PORT}`;
const ONE = parseEther("1");

const canRun =
  existsSync(`${OUT}PrivacyPoolSimple.sol/PrivacyPoolSimple.json`) &&
  Object.values(CIRCUITS).every((c) => existsSync(CIRC + c.wasm.file) && existsSync(CIRC + c.zkey.file)) &&
  spawnSync("anvil", ["--version"]).status === 0;

let anvil: ChildProcess | undefined;
const pc = createPublicClient({ chain: foundry, transport: http(RPC) }) as PublicClient;
const wallet = (account: PrivateKeyAccount) => createWalletClient({ account, chain: foundry, transport: http(RPC) });
const art = (name: string) => {
  const j = JSON.parse(readFileSync(`${OUT}${name}.sol/${name}.json`, "utf8"));
  return { abi: j.abi as Abi, bytecode: j.bytecode.object as Hex, links: j.bytecode.linkReferences as Record<string, Record<string, { start: number; length: number }[]>> };
};

const prove: Prover = async (circuit, input) => {
  const c = CIRCUITS[circuit];
  return snarkjs.groth16.fullProve(input, CIRC + c.wasm.file, CIRC + c.zkey.file) as never;
};

before(async () => {
  if (!canRun) return;
  anvil = spawn("anvil", ["--port", String(PORT), "--silent"], { stdio: "ignore" });
  for (let i = 0; i < 50; i++) {
    try {
      await pc.getChainId();
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw new Error("anvil did not start");
});
after(async () => {
  anvil?.kill();
  // snarkjs keeps its worker threads alive for the next proof: end them, or the test process never exits
  await (globalThis as { curve_bn128?: { terminate(): Promise<void> } | null }).curve_bn128?.terminate();
});

async function fund(...who: Address[]) {
  for (const a of who) await pc.request({ method: "anvil_setBalance" as never, params: [a, toHex(parseEther("100"))] as never });
}

async function deploy(from: PrivateKeyAccount, name: string, args: unknown[] = [], link: Record<string, Address> = {}): Promise<Address> {
  const a = art(name);
  let bc = a.bytecode;
  for (const libs of Object.values(a.links)) {
    for (const [lib, refs] of Object.entries(libs)) {
      for (const r of refs) bc = (bc.slice(0, 2 + r.start * 2) + link[lib].slice(2).toLowerCase() + bc.slice(2 + (r.start + r.length) * 2)) as Hex;
    }
  }
  const hash = await wallet(from).deployContract({ abi: a.abi, bytecode: bc, args });
  const rc = await pc.waitForTransactionReceipt({ hash });
  assert.equal(rc.status, "success", `deploy ${name}`);
  return rc.contractAddress!;
}

async function landed(hash: Hex) {
  const rc = await pc.waitForTransactionReceipt({ hash });
  assert.equal(rc.status, "success");
  return rc;
}

it("shielded pool: deposit, association set, private withdrawals through the relayer, ragequit", { skip: !canRun && "needs anvil, contracts/shielded build and web/public/circuits", timeout: 600_000 }, async () => {
  const [deployer, postman, relayer, alice, bob] = Array.from({ length: 5 }, () => privateKeyToAccount(generatePrivateKey()));
  await fund(deployer.address, postman.address, relayer.address, alice.address, bob.address);

  // the contracts, as DeployShieldedPool deploys them (the owner stays the deployer here)
  const T3 = await deploy(deployer, "PoseidonT3");
  const T4 = await deploy(deployer, "PoseidonT4");
  const wv = await deploy(deployer, "WithdrawalVerifier");
  const cv = await deploy(deployer, "CommitmentVerifier");
  const impl = await deploy(deployer, "Entrypoint");
  const entrypoint = await deploy(deployer, "ERC1967Proxy", [impl, encodeFunctionData({ abi: art("Entrypoint").abi, functionName: "initialize", args: [deployer.address, postman.address] })]);
  const pool = await deploy(deployer, "PrivacyPoolSimple", [entrypoint, wv, cv], { PoseidonT3: T3, PoseidonT4: T4 });
  await landed(await wallet(deployer).writeContract({ address: entrypoint, abi: art("Entrypoint").abi, functionName: "registerPool", args: [NATIVE_ASSET, pool, parseEther("0.1"), 0n, 100n] }));

  // the server side, with a clock it can move: deposits are approved an hour after they are made
  let shift = 0;
  const cfg = loadConfig({ CHAIN_ID: "31337", RPC_URL: RPC, SEND_MODE: "direct" } as never);
  const logs: string[] = [];
  const s = createShielded({
    settings: {
      entrypoint,
      pool,
      fromBlock: 0n,
      postmanKey: null,
      postmanKeyProblem: null,
      approveAfterSeconds: 3600,
      deny: new Set(),
      relayFeeBps: 50,
      relayMinFee: parseEther("0.001"),
      maxDeposit: null,
    },
    chainId: 31337,
    client: pc,
    relaySender: createSender(cfg, pc, relayer, directPoster(pc), 31337),
    postman: createSender(cfg, pc, postman, directPoster(pc), 31337),
    now: () => Math.floor(Date.now() / 1000) + shift,
    log: (l) => logs.push(l),
    chunk: 7n, // small ranges, so the indexer's paging is exercised
  });
  const app = new Hono();
  shieldedRoutes(app, s);
  app.onError((err, c) => {
    if (err instanceof RelayError) return c.json({ error: err.message }, err.status);
    if (err instanceof z.ZodError) return c.json({ error: "invalid request" }, 400);
    throw err;
  });
  const get = async <T>(path: string) => (await (await app.request(path)).json()) as T;
  const relay = (body: unknown) => app.request("/shielded/relay", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  /** the postman's post is sent by one tick and seen by the next */
  const settle = async () => {
    await s.tick();
    await new Promise((r) => setTimeout(r, 300));
    await s.tick();
  };

  // alice's pool key: one signature, the same every time
  const sign = () => wallet(alice).signMessage({ message: keyMessage(31337, entrypoint) });
  const sig1 = await sign();
  assert.equal(await sign(), sig1, "an ordinary wallet signs the key message the same way every time");
  const key: PoolKey = poolKey(sig1);

  await s.tick();
  let info = await get<ShieldedInfo>("/shielded");
  assert.equal(info.open, true);
  assert.equal(info.minDeposit, parseEther("0.1").toString());
  assert.equal(info.relay?.address, relayer.address);
  const scope = BigInt(info.scope!);

  // deposits: alice twice (the next index comes from a scan), bob once
  const events = async () => get<PoolEvents & { asp: ShieldedInfo["asp"] }>("/shielded/events");
  for (const value of [ONE, parseEther("0.5")]) {
    const { nextDepositIndex } = scanNotes(key, scope, await events());
    const pre = precommitmentOf(depositSecrets(key, scope, nextDepositIndex));
    await landed(await wallet(alice).writeContract({ address: entrypoint, abi: ENTRYPOINT_ABI, functionName: "deposit", args: [pre], value }));
    await s.tick();
  }
  await landed(await wallet(bob).writeContract({ address: entrypoint, abi: ENTRYPOINT_ABI, functionName: "deposit", args: [12345n], value: parseEther("2") }));
  await s.tick();

  assert.equal((await get<ShieldedInfo>("/shielded")).problem, null, logs.join("\n"));
  let ev = await events();
  let mine = scanNotes(key, scope, ev);
  assert.equal(mine.notes.length, 2);
  assert.equal(mine.nextDepositIndex, 2);
  assert.deepEqual(mine.notes.map((n) => n.value), [ONE, parseEther("0.5")]);
  assert.equal(ev.leaves.length, 3);
  assert.equal(info.asp, null, "nothing approved before the hour");

  // under an hour: no association set, so no private withdrawal yet
  await settle();
  assert.equal((await get<ShieldedInfo>("/shielded")).asp, null);

  // an hour later the postman posts all three deposits
  shift = 3601;
  await settle();
  info = await get<ShieldedInfo>("/shielded");
  assert.ok(info.asp, "association set posted");
  assert.equal(info.asp.labels?.length, 3);
  const doc = await (await app.request("/shielded/asp")).text();
  assert.equal(doc, aspDocument(scope, info.asp.labels!.map(BigInt)));
  assert.equal(info.asp.cid, cidOf(new TextEncoder().encode(doc)), "the posted CID names the served document");
  assert.equal(BigInt(info.asp.root), await pc.readContract({ address: entrypoint, abi: ENTRYPOINT_ABI, functionName: "latestRoot" }));

  const terms = { ...info.relay!, address: info.relay!.address };
  const recipient = privateKeyToAccount(generatePrivateKey()).address; // a fresh wallet, never funded
  const withdraw = async (note: (typeof mine.notes)[number], amount: bigint, to: Address = recipient) => {
    const e = await events();
    return prepareWithdrawal({ key, note, amount, recipient: to, entrypoint, scope, relay: terms, events: e, aspLabels: e.asp!.labels!.map(BigInt), prove });
  };

  // 1. 0.4 HYPE of the first note to the fresh wallet: 0.5% fee
  const w1 = await withdraw(mine.notes[0], parseEther("0.4"));
  assert.equal(w1.feeBps, 50n);
  assert.equal(w1.fee, parseEther("0.002"));

  // the server refuses tampered requests before spending any gas
  const tampered = (f: (r: RelayRequest) => void) => {
    const r = structuredClone(w1.request);
    f(r);
    return r;
  };
  const other = privateKeyToAccount(generatePrivateKey()).address;
  const swapped = await withdraw(mine.notes[0], parseEther("0.4"), other);
  let res = await relay(tampered((r) => (r.withdrawal.data = swapped.request.withdrawal.data)));
  assert.equal(res.status, 400, "recipient swapped under a proof");
  assert.match(((await res.json()) as { error: string }).error, /another withdrawal/);
  res = await relay(tampered((r) => (r.proof.pA[0] = (BigInt(r.proof.pA[0]) + 1n).toString())));
  assert.equal(res.status, 400, "a broken proof");
  res = await relay(tampered((r) => (r.scope = "1")));
  assert.equal(res.status, 400, "another pool");
  res = await relay({ nonsense: true });
  assert.equal(res.status, 400, "not a relay request");

  res = await relay(w1.request);
  assert.equal(res.status, 200, await res.clone().text());
  const relayerBefore = await pc.getBalance({ address: relayer.address });
  const { txHash } = (await res.json()) as { txHash: Hex };
  await landed(txHash);
  assert.equal(await pc.getBalance({ address: recipient }), parseEther("0.398"));

  // the same proof again: the note is spent
  res = await relay(w1.request);
  assert.equal(res.status, 409);
  assert.match(((await res.json()) as { error: string }).error, /already/);

  // alice's first note is now its change: 0.6 HYPE, found again from the key alone
  await s.tick();
  mine = scanNotes(key, scope, await events());
  assert.deepEqual(mine.notes.map((n) => [n.value, n.status, n.changeIndex]), [
    [parseEther("0.6"), "unspent", 1],
    [parseEther("0.5"), "unspent", 0],
  ]);

  // 2. a proof made against an association set that then changes is refused, and made again it goes through
  const stale = await withdraw(mine.notes[0], parseEther("0.6"));
  await landed(await wallet(bob).writeContract({ address: entrypoint, abi: ENTRYPOINT_ABI, functionName: "deposit", args: [67890n], value: ONE }));
  shift = 2 * 3601;
  await settle();
  assert.equal((await get<ShieldedInfo>("/shielded")).asp?.labels?.length, 4);
  res = await relay(stale.request);
  assert.equal(res.status, 409);
  assert.match(((await res.json()) as { error: string }).error, /association set changed/);
  const w2 = await withdraw(mine.notes[0], parseEther("0.6"));
  res = await relay(w2.request);
  assert.equal(res.status, 200, await res.clone().text());
  await landed(((await res.json()) as { txHash: Hex }).txHash);
  assert.equal(await pc.getBalance({ address: recipient }), parseEther("0.398") + parseEther("0.597"));
  assert.ok((await pc.getBalance({ address: relayer.address })) > relayerBefore - parseEther("0.01"), "the relayer's fees cover its gas, roughly");

  // 3. a withdrawal too small for the relayer's minimum fee is refused before proving
  await s.tick();
  mine = scanNotes(key, scope, await events());
  assert.equal(mine.notes[0].status, "empty");
  await assert.rejects(withdraw(mine.notes[1], parseEther("0.05")), /too small/);

  // 4. ragequit: alice takes her second note back publicly, from the wallet that deposited it
  const rq = await prepareRagequit(mine.notes[1], prove);
  await assert.rejects(wallet(bob).writeContract({ address: pool, abi: POOL_ABI, functionName: "ragequit", args: [rq] }), "only the depositor");
  const before = await pc.getBalance({ address: alice.address });
  const rc = await landed(await wallet(alice).writeContract({ address: pool, abi: POOL_ABI, functionName: "ragequit", args: [rq] }));
  assert.equal(await pc.getBalance({ address: alice.address }), before + parseEther("0.5") - rc.gasUsed * rc.effectiveGasPrice);
  await s.tick();
  mine = scanNotes(key, scope, await events());
  assert.deepEqual(mine.notes.map((n) => n.status), ["empty", "exited"]);

  // 5. a new deposit takes the next index, and the pool holds exactly bob's deposits
  assert.equal(mine.nextDepositIndex, 2);
  assert.equal(await pc.getBalance({ address: pool }), parseEther("3"));
  assert.ok(logs.some((l) => l.includes("posted the association set")));
});
