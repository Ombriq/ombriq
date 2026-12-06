/**
 * The HyperEVM desk end to end, on two anvil chains: one stands in for Elysium (the primary desk), one for
 * HyperEVM, where the real OtcEscrow is deployed as the stocks desk will be (USDC its pay token, KNTQ its
 * discounted one). A bid for a stock paid in USDC is posted for that chain, answered, accepted (the deal points at
 * HyperEVM's escrow), funded by the buyer, filled by a gasless ghost-mode seller through HyperEVM's own relayer,
 * reported settled, and then read back: receipt, deal state, stats and /health, each from the right chain.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { after, before, describe, it } from "node:test";
import nacl from "tweetnacl";
import { createPublicClient, createWalletClient, defineChain, erc20Abi, getAddress, http, parseAbi, type Abi, type Address, type Hex, type PublicClient } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { OtcEscrowAbi } from "../src/abi/OtcEscrow.ts";
import { createApp } from "../src/app.ts";
import { clients, createSender, directPoster } from "../src/chain.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { deskOfEscrow, desksOf } from "../src/desks.ts";
import { checkEscrow } from "../src/escrow-check.ts";
import { readTokenInfo } from "../src/price.ts";
import { readReceipt } from "../src/receipt.ts";
import { createRelayer, depositTypedData } from "../src/relayer.ts";
import { dealId, termsToJson, type Terms } from "../src/terms.ts";
import { MemoryStore, OtcAgent } from "../src/sdk/client.ts";

const OUT = new URL("../../contracts/out/", import.meta.url);
const canRun = existsSync(new URL("OtcEscrow.sol/OtcEscrow.json", OUT)) && spawnSync("anvil", ["--version"]).status === 0;
const A = { port: 8651, id: 31337 }; // stands in for Elysium
const B = { port: 8652, id: 31338 }; // stands in for HyperEVM
const url = (p: number) => `http://127.0.0.1:${p}`;
const DEPLOYER = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const RELAYER = "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const BUYER = "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a";
const chainB = defineChain({ id: B.id, name: "HyperEVM (local)", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [url(B.port)] } } });
const art = (file: string, name: string) => {
  const j = JSON.parse(readFileSync(new URL(`${file}/${name}.json`, OUT), "utf8"));
  return { abi: j.abi as Abi, bytecode: j.bytecode.object as Hex };
};
const anvils: ChildProcess[] = [];
const up = async (p: number) => {
  const c = createPublicClient({ transport: http(url(p)) });
  for (let i = 0; ; i++) {
    try {
      return (await c.getChainId(), c);
    } catch {
      if (i > 60) throw new Error("anvil did not start");
      await new Promise((r) => setTimeout(r, 200));
    }
  }
};

before(async () => {
  if (!canRun) return;
  anvils.push(spawn("anvil", ["--port", String(A.port), "--chain-id", String(A.id), "--silent"], { stdio: "ignore" }));
  anvils.push(spawn("anvil", ["--port", String(B.port), "--chain-id", String(B.id), "--silent"], { stdio: "ignore" }));
  await Promise.all([up(A.port), up(B.port)]);
});
after(() => anvils.forEach((a) => a.kill()));

/** Deploy a fresh HyperEVM desk on chain B (tokens, the real escrow) and wire the app the way server.ts does. */
async function deskSetup() {
  const pcB = createPublicClient({ chain: chainB, transport: http(url(B.port)) }) as PublicClient;
  const deployer = createWalletClient({ chain: chainB, account: privateKeyToAccount(DEPLOYER), transport: http(url(B.port)) });
  const buyer = createWalletClient({ chain: chainB, account: privateKeyToAccount(BUYER), transport: http(url(B.port)) });
  const deploy = async (file: string, name: string, args: unknown[]) => {
    const { abi, bytecode } = art(file, name);
    return getAddress((await pcB.waitForTransactionReceipt({ hash: await deployer.deployContract({ abi, bytecode, args }) })).contractAddress!);
  };
  const wait = async (hash: Hex) => assert.equal((await pcB.waitForTransactionReceipt({ hash })).status, "success");
  const mint = parseAbi(["function mint(address,uint256)"]);
  const usdc = await deploy("Mocks.sol", "MockToken", ["USD Coin", "USDC", 6]);
  const kntq = await deploy("Mocks.sol", "MockToken", ["Kinetiq", "KNTQ", 18]);
  const stock = await deploy("Mocks.sol", "MockToken", ["NVIDIA xStock", "wNVDAx", 18]);
  const vault = privateKeyToAccount(generatePrivateKey()).address;
  // the same OtcEscrow code, deployed the way the HyperEVM desk is: USDC to pay (2%), KNTQ discounted (1.5%)
  const escrow = await deploy("OtcEscrow.sol", "OtcEscrow", ["Ombriq", usdc, vault, kntq]);

  const cfg = loadConfig({
    CHAIN_ID: String(A.id),
    RPC_URL: url(A.port),
    PUBLIC_URL: "https://otc.example",
    RELAYER_PRIVATE_KEY: RELAYER,
    HYPEREVM_DESK: "1",
    HYPEREVM_CHAIN_ID: String(B.id),
    HYPEREVM_RPC_URL: url(B.port),
    HYPEREVM_ESCROW_ADDRESS: escrow,
    HYPEREVM_USDC_ADDRESS: usdc,
    HYPEREVM_KNTQ_ADDRESS: kntq,
    HYPEREVM_FEE_VAULT_ADDRESS: vault,
    HYPEREVM_RELAYER_MIN_FEE_USDC: "100000",
  });
  const desks = desksOf(cfg);
  const he = desks[1];
  assert.equal(he.key, "hyperevm");
  assert.deepEqual(he.payTokens.map((t) => `${t.symbol} ${t.feeBps}`), ["HYPE 200", "USDC 200", "KNTQ 150"]);

  // the server's wiring for the HyperEVM desk (server.ts): code check, a direct sender, its own relayer
  const check = await checkEscrow(pcB, escrow, { chainId: B.id, productName: cfg.productName, quoteToken: usdc, burnToken: kntq, feeRecipient: vault });
  assert.deepEqual(check.problems, []);
  const primary = clients(cfg);
  const relayerAcct = privateKeyToAccount(RELAYER);
  const heRelayer = createRelayer(cfg, { publicClient: pcB, sender: createSender(cfg, pcB, relayerAcct, directPoster(pcB), B.id), desk: he, escrowCheck: () => check });
  assert.equal(heRelayer.info().problem, null);
  assert.deepEqual(heRelayer.info().minFee, { hype: "5000000000000000", usdc: "100000" });
  const clientFor = (id?: number) => (id === B.id ? pcB : primary.publicClient);
  const app = createApp({
    cfg,
    db: openDb(":memory:"),
    relayer: createRelayer(cfg, { publicClient: primary.publicClient, sender: primary.sender }),
    relayers: { [B.id]: heRelayer },
    readPrice: async () => Promise.reject(new Error("n/a")),
    readToken: (t, id) => readTokenInfo(clientFor(id), t),
    readReceipt: (tx, id) => (id === B.id ? readReceipt(pcB, escrow, tx) : Promise.reject(new Error("no escrow on this chain"))),
    readDeal: async (e, id) => {
      const [status, buyerFunded, sellerFunded] = await clientFor(deskOfEscrow(desks, e)?.chainId).readContract({ address: e, abi: OtcEscrowAbi, functionName: "deals", args: [id] });
      return { status: Number(status), buyerFunded, sellerFunded };
    },
    quotePrices: { all: async () => new Map(), usd: async () => null, hype: async () => 66 },
    escrowChecks: () => ({ [B.id]: check }),
  });
  return { pcB, deployer, buyer, deploy, wait, mint, usdc, kntq, stock, vault, escrow, cfg, desks, he, check, relayerAcct, heRelayer, app };
}

describe("HyperEVM desk (stocks) end to end", { skip: !canRun && "anvil or forge build output missing" }, () => {
  it("posts, accepts, settles and reports a stock deal paid in USDC on HyperEVM, ghost seller included", async () => {
    const { pcB, deployer, buyer, wait, mint, usdc, kntq, stock, vault, escrow, cfg, desks, he, check, relayerAcct, heRelayer, app } = await deskSetup();
    const call = async (method: string, path: string, body?: unknown, token?: string) => {
      const res = await app.request(path, { method, headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
      return { status: res.status, json: (await res.json()) as any };
    };
    const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");
    const E18 = 10n ** 18n;
    const E6 = 10n ** 6n;

    // a bid for 5 wNVDAx, paid in USDC, on the HyperEVM desk
    const bid = await call("POST", "/rfqs", { side: "buy", token: stock, payToken: "USDC", amount: (5n * E18).toString(), replySeconds: 3600, encPubKey: b64(nacl.box.keyPair().publicKey), chainId: B.id });
    assert.equal(bid.status, 201, JSON.stringify(bid.json));
    const posted = await call("GET", `/rfqs/${bid.json.id}`);
    assert.equal(posted.json.chainId, B.id);
    assert.equal(posted.json.payToken, usdc);
    // what isn't on that desk is refused
    assert.match((await call("POST", "/rfqs", { token: stock, payToken: "PLATFORM", amount: "1", replySeconds: 3600, encPubKey: b64(nacl.box.keyPair().publicKey), chainId: B.id })).json.error, /HYPE, USDC, KNTQ/);
    assert.match((await call("POST", "/rfqs", { token: stock, payToken: "HYPE", amount: "1", replySeconds: 3600, encPubKey: b64(nacl.box.keyPair().publicKey), chainId: 5 })).json.error, /not chain 5/);
    // a posting without chainId is still the primary desk's (with a token that exists there: the stock only
    // lives on HyperEVM, so posting it on the primary desk is refused, it could never settle)
    const postOnPrimary = (token: Address) => call("POST", "/rfqs", { token, payToken: "HYPE", amount: "1", replySeconds: 3600, encPubKey: b64(nacl.box.keyPair().publicKey) });
    assert.equal((await postOnPrimary(stock)).status, 400, "no token contract at that address on the primary desk");
    const onA = createWalletClient({ chain: { ...chainB, id: A.id, rpcUrls: { default: { http: [url(A.port)] } } }, account: privateKeyToAccount(DEPLOYER), transport: http(url(A.port)) });
    const { abi: tokAbi, bytecode: tokCode } = art("Mocks.sol", "MockToken");
    const tokenA = getAddress((await createPublicClient({ transport: http(url(A.port)) }).waitForTransactionReceipt({ hash: await onA.deployContract({ abi: tokAbi, bytecode: tokCode, args: ["Elysium token", "ELY", 18] }) })).contractAddress!);
    assert.equal((await call("GET", `/rfqs/${(await postOnPrimary(tokenA)).json.id}`)).json.chainId, A.id);

    // a sealed answer (the server never reads it), and the poster accepts with the terms both sides agreed
    const q = await call("POST", `/rfqs/${bid.json.id}/quotes`, { sellerEncPubKey: b64(nacl.box.keyPair().publicKey), nonce: b64(nacl.randomBytes(24)), ciphertext: b64(nacl.randomBytes(80)) });
    assert.equal(q.status, 201);
    const ghost = privateKeyToAccount(generatePrivateKey());
    const payout = privateKeyToAccount(generatePrivateKey()).address;
    const block = await pcB.getBlock();
    const terms: Terms = {
      buyer: buyer.account.address,
      seller: ghost.address,
      token: stock,
      amount: 5n * E18,
      payToken: usdc,
      price: 1_000n * E6, // $1,000 of USDC
      sellerPayout: payout,
      referrer: "0x0000000000000000000000000000000000000000",
      relayerFee: 500_000n, // 0.50 USDC
      deadline: block.timestamp + 3600n,
      salt: `0x${"09".repeat(32)}`,
    };
    const accepted = await call("POST", `/rfqs/${bid.json.id}/accept`, { quoteId: q.json.quoteId, terms: termsToJson(terms) }, bid.json.manageToken);
    assert.equal(accepted.status, 200, JSON.stringify(accepted.json));
    assert.equal(accepted.json.escrow, escrow, "the deal settles on HyperEVM's escrow");
    assert.equal(accepted.json.chainId, B.id);
    assert.equal((await call("GET", `/quotes/${q.json.quoteId}`, undefined, q.json.quoteToken)).json.chainId, B.id);

    // the buyer funds in USDC on HyperEVM
    await wait(await deployer.writeContract({ address: usdc, abi: mint, functionName: "mint", args: [buyer.account.address, 1_000n * E6] }));
    await wait(await buyer.writeContract({ address: usdc, abi: erc20Abi, functionName: "approve", args: [escrow, terms.price] }));
    await wait(await buyer.writeContract({ address: escrow, abi: OtcEscrowAbi, functionName: "depositPayment", args: [terms] }));

    // the ghost seller holds the stock and no HYPE: it signs a permit and the deposit for HyperEVM's relayer
    await wait(await deployer.writeContract({ address: stock, abi: mint, functionName: "mint", args: [ghost.address, 5n * E18] }));
    const permitSig = await ghost.signTypedData({
      domain: { name: "NVIDIA xStock", version: "1", chainId: B.id, verifyingContract: stock },
      types: { Permit: [{ name: "owner", type: "address" }, { name: "spender", type: "address" }, { name: "value", type: "uint256" }, { name: "nonce", type: "uint256" }, { name: "deadline", type: "uint256" }] },
      primaryType: "Permit",
      message: { owner: ghost.address, spender: escrow, value: terms.amount, nonce: 0n, deadline: terms.deadline },
    });
    const sellerSig = await ghost.signTypedData(depositTypedData({ chainId: B.id, productName: cfg.productName }, escrow, dealId(terms), relayerAcct.address));
    const permit = { deadline: terms.deadline.toString(), v: parseInt(permitSig.slice(130, 132), 16), r: `0x${permitSig.slice(2, 66)}`, s: `0x${permitSig.slice(66, 130)}` };
    const relayed = await call("POST", "/relay/deposit", { terms: termsToJson(terms), sellerSig, permit, escrow });
    assert.equal(relayed.status, 202, JSON.stringify(relayed.json));
    await wait(relayed.json.txHash);

    // settled on HyperEVM: the stock to the buyer, 2% to the vault, the relayer's fee, the rest to the payout address
    const bal = (t: Address, who: Address) => pcB.readContract({ address: t, abi: erc20Abi, functionName: "balanceOf", args: [who] });
    assert.equal(await bal(stock, buyer.account.address), 5n * E18);
    assert.equal(await bal(usdc, vault), 20n * E6);
    assert.equal(await bal(usdc, relayerAcct.address), 500_000n);
    assert.equal(await bal(usdc, payout), 1_000n * E6 - 20n * E6 - 500_000n);
    assert.equal(await pcB.getBalance({ address: ghost.address }), 0n, "the ghost never needed HYPE");

    // reported, then read back from the right chain
    const settled = await call("POST", `/rfqs/${bid.json.id}/settled`, { txHash: relayed.json.txHash });
    assert.equal(settled.status, 200, JSON.stringify(settled.json));
    const rec = await call("GET", `/receipts/${relayed.json.txHash}?chainId=${B.id}`);
    assert.equal(rec.status, 200);
    assert.equal(rec.json.dealId, dealId(terms));
    assert.equal(rec.json.protocolFee, (20n * E6).toString());
    assert.equal((await call("GET", `/receipts/${relayed.json.txHash}`)).status, 404, "not a settlement on the primary desk's chain");
    assert.equal((await call("GET", `/receipts/${relayed.json.txHash}?chainId=12345`)).status, 400);
    const state = await call("GET", `/deals/${dealId(terms)}/state?escrow=${escrow}`);
    assert.equal(state.json.status, 2);

    const stats = await call("GET", "/stats");
    assert.equal(stats.json.deals.settled, 1);
    assert.equal(stats.json.volume.usdc, (1_000n * E6).toString(), "USDC volume counted");
    assert.equal(stats.json.volumeUsd, 1000);

    const health = await call("GET", "/health");
    const d = health.json.desks.find((x: any) => x.chainId === B.id);
    assert.equal(d.escrow, escrow);
    assert.equal(d.escrowCheck.ok, true);
    assert.equal(d.relayer.address, relayerAcct.address);
    assert.deepEqual(health.json.desks.map((x: any) => x.key), ["elysium", "hyperevm"]);
    assert.equal((await call("GET", `/relay/${B.id}`)).json.minFee.usdc, "100000");
  });

  it("two agents trade a stock on HyperEVM through the SDK: sealed answers, a ghost seller, settlement, receipt", async () => {
    const { pcB, deployer, wait, mint, usdc, stock, escrow, vault, app } = await deskSetup();
    const fetchVia = (async (u: string, init?: RequestInit) => {
      const r = new URL(u);
      return app.request(r.pathname.replace(/^\/api/, "") + r.search, init);
    }) as typeof fetch;
    const agent = (key?: Hex) => new OtcAgent({ apiUrl: "https://otc.example/api", privateKey: key, store: new MemoryStore(), fetch: fetchVia });
    const E18 = 10n ** 18n;
    const E6 = 10n ** 6n;
    const buyerAgent = agent(BUYER);
    const sellerKey = generatePrivateKey();
    const sellerAgent = agent(sellerKey);
    const seller = privateKeyToAccount(sellerKey).address;

    // the buyer posts on the HyperEVM desk, paying in USDC; the stock is given by address there
    const bid = await buyerAgent.createBid({ token: stock, amount: "2", payWith: "USDC", replyMinutes: 60, chain: "hyperevm" });
    assert.equal(bid.chainId, B.id);
    assert.equal(bid.token, "wNVDAx");
    // the seller sees it with its chain, and answers sealed, in ghost mode (paid in USDC: the relayer takes USDC)
    const listed = (await sellerAgent.listBids()).find((x) => x.bidId === bid.bidId)!;
    assert.equal(listed.chainId, B.id);
    assert.equal(listed.payWith, "USDC");
    const offer = await sellerAgent.sendOffer({ bidId: bid.bidId, totalPrice: "300", ghost: true });
    assert.ok(offer.ghostWallet);

    // the buyer decrypts it, accepts, and deposits USDC on HyperEVM (its SDK checks the escrow there first)
    const offers = await buyerAgent.getOffers(bid.bidId);
    assert.equal(offers.length, 1);
    await buyerAgent.acceptOffer({ bidId: bid.bidId, offerId: offers[0].offerId, fundingMinutes: 60 });
    await wait(await deployer.writeContract({ address: usdc, abi: mint, functionName: "mint", args: [privateKeyToAccount(BUYER).address, 300n * E6] }));
    const paid = (await buyerAgent.deposit({ bidId: bid.bidId })) as { signed?: boolean };
    assert.equal(paid.signed, true);

    // the seller's agent funds its ghost on HyperEVM (it holds the stock and a little HYPE there for that) and
    // the relayer deposits for the ghost, gaslessly; the deal settles in that transaction
    await wait(await deployer.writeContract({ address: stock, abi: mint, functionName: "mint", args: [seller, 2n * E18] }));
    await wait(await deployer.sendTransaction({ to: seller, value: 10n ** 17n }));
    const filled = (await sellerAgent.deposit({ offerId: offer.offerId })) as { done?: boolean };
    assert.equal(filled.done, true, JSON.stringify(filled));

    const status = await buyerAgent.dealStatus({ bidId: bid.bidId });
    assert.equal(status.status, "settled");
    assert.equal(await pcB.readContract({ address: stock, abi: erc20Abi, functionName: "balanceOf", args: [privateKeyToAccount(BUYER).address] }), 2n * E18);
    assert.equal(await pcB.readContract({ address: usdc, abi: erc20Abi, functionName: "balanceOf", args: [vault] }), 6n * E6, "2% of $300 to the fee vault");
    assert.equal(await pcB.getBalance({ address: offer.ghostWallet! }), 0n, "the ghost never held HYPE");
    // the seller's deposit reported the settlement; the receipt is read from HyperEVM's escrow, by deal and by hash
    const rec = (await buyerAgent.receipt({ bidId: bid.bidId })) as Record<string, unknown>;
    assert.equal(rec.settledBy, "depositTokensFor");
    assert.equal(rec.protocolFee, (6n * E6).toString());
    const byHash = (await buyerAgent.receipt({ txHash: rec.txHash as string })) as Record<string, unknown>;
    assert.equal(byHash.dealId, rec.dealId, "a bare hash is found on the desk's other chain too");
    // and the agent refuses an escrow that isn't the desk's, on that chain too
    await assert.rejects(buyerAgent.assertEscrow(usdc, B.id), /not Ombriq's escrow/);
    assert.equal((await buyerAgent.assertEscrow(escrow, B.id)).ok, true);
  });
});
