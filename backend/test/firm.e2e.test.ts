/**
 * Firm quotes end to end on anvil, the way they run in production: every wallet sends through the desk's own RPC
 * filter (rpcproxy.ts), the maker creates and funds a MakerDesk, its autopilot answers with signed prices and keeps
 * them fresh, and the poster fills one in a single transaction. Also what must not work: a copied fill, an old price
 * after the new one was filled, another request's fill, a contract that only looks like a desk.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { after, before, describe, it } from "node:test";
import { serve, type ServerType } from "@hono/node-server";
import {
  createPublicClient,
  createWalletClient,
  decodeFunctionData,
  encodeFunctionData,
  erc20Abi,
  getAddress,
  http,
  parseAbi,
  parseEther,
  toHex,
  zeroAddress,
  type Abi,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
// @ts-expect-error a plain script
import { makerDeskFingerprint } from "../scripts/maker-desk-build.mjs";
import { MakerDeskAbi } from "../src/abi/MakerDesk.ts";
import { OtcEscrowAbi } from "../src/abi/OtcEscrow.ts";
import { createApp } from "../src/app.ts";
import { clients, directPoster } from "../src/chain.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { checkMakerDesk, deskTerms, fillKeyAddress, fillReportMessage, firmMismatch, isMakerDeskCreation, parseFirm, quoteDigest, type SignedFirm } from "../src/firm.ts";
import { MAKER_DESK_BYTECODE } from "../src/maker-desk-bytecode.ts";
import { MAKER_DESK_FINGERPRINT } from "../src/maker-desk-fingerprint.ts";
import { readReceipt } from "../src/receipt.ts";
import { createRelayer } from "../src/relayer.ts";
import { createRpcProxy, upstreamRpc } from "../src/rpcproxy.ts";
import { Autopilot, validateConfig, type AutopilotConfig, type Ledger, type LedgerData } from "../src/sdk/autopilot.ts";
import { MemoryStore, OtcAgent } from "../src/sdk/client.ts";
import { dealId, termsFromJson } from "../src/terms.ts";

const OUT = new URL("../../contracts/out/", import.meta.url);
const PORT = 8553;
const RPC = `http://127.0.0.1:${PORT}`;
const KEYS = {
  deployer: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  poster: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  maker: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  thief: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
} as const satisfies Record<string, Hex>;
type Who = keyof typeof KEYS;
const addr = (k: Who) => privateKeyToAccount(KEYS[k]).address;
const built = existsSync(new URL("MakerDesk.sol/MakerDesk.json", OUT));
const canRun = built && spawnSync("anvil", ["--version"]).status === 0;
const artifact = (file: string, name: string) => JSON.parse(readFileSync(new URL(`${file}/${name}.json`, OUT), "utf8"));
const e18 = (n: number | string) => parseEther(String(n));

describe("the MakerDesk build the site ships", { skip: !built && "forge build output missing" }, () => {
  it("is the current contract (run scripts/maker-desk-build.mjs after changing it)", () => {
    const art = artifact("MakerDesk.sol", "MakerDesk");
    assert.deepEqual(structuredClone(MAKER_DESK_FINGERPRINT), makerDeskFingerprint(art));
    assert.equal(MAKER_DESK_BYTECODE, art.bytecode.object.toLowerCase());
    assert.deepEqual(MakerDeskAbi, art.abi);
  });
});

describe("autopilot config with a desk", () => {
  const rules = [{ side: "sell" as const, token: "0x1111111111111111111111111111111111111111", maxTotal: "100", maxPerDeal: "50", priceVsMarketPct: 1 }];
  const desk = { elysium: "0x2222222222222222222222222222222222222222" };
  it("takes a desk per chain and a sane time to live", () => {
    assert.deepEqual(validateConfig({ rules, desk, quoteTtlSec: 600 }), []);
    assert.match(validateConfig({ rules, desk: { mainnet: desk.elysium } }).join(), /must be elysium or hyperevm/);
    assert.match(validateConfig({ rules, desk: { elysium: "x" } }).join(), /MakerDesk's address/);
    assert.match(validateConfig({ rules, desk, quoteTtlSec: 60 }).join(), /from 300 to 3600/);
    assert.match(validateConfig({ rules: [{ ...rules[0], payoutAddress: desk.elysium }], desk }).join(), /stays in the desk/);
  });
});

describe("firm quotes on a real escrow", { skip: !canRun && "anvil or forge build output missing" }, () => {
  let anvil: ChildProcess | undefined;
  let http_: ServerType | undefined;
  let apiUrl = "";
  const db = openDb(":memory:");
  let kntq: Address, stock: Address, escrow: Address, desk: Address;
  let usd = 200;
  const pc = createPublicClient({ chain: foundry, transport: http(RPC), pollingInterval: 50 }) as unknown as PublicClient;
  const walletOf = (k: Who) => createWalletClient({ chain: foundry, account: privateKeyToAccount(KEYS[k]), transport: http(RPC) });
  const bal = (t: Address, who: Address): Promise<bigint> => (t === zeroAddress ? pc.getBalance({ address: who }) : pc.readContract({ address: t, abi: erc20Abi, functionName: "balanceOf", args: [who] }));

  // like production: the wallet's sends go through the desk server's filtered RPC
  const stores = new Map<Who, MemoryStore>();
  const storeOf = (k: Who) => stores.get(k) ?? stores.set(k, new MemoryStore()).get(k)!;
  const agent = (k: Who) => new OtcAgent({ apiUrl, privateKey: KEYS[k], rpcUrl: `${apiUrl}/rpc`, store: storeOf(k) });
  const manageToken = (bidId: string) => storeOf("poster").load().bids[bidId].manageToken;

  const get = async <T,>(path: string) => (await (await fetch(apiUrl + path)).json()) as T;
  const post = (path: string, body: unknown, token?: string) =>
    fetch(apiUrl + path, { method: "POST", headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });

  const memLedger = () => {
    const l = { data: null as LedgerData | null, load: () => l.data, save: (d: LedgerData) => void (l.data = JSON.parse(JSON.stringify(d)) as LedgerData) };
    return l;
  };
  /** an autopilot that quotes only the given requests, so one test's leftovers don't reach another */
  const pilot = (o: { only: string[]; rules?: AutopilotConfig["rules"]; ledger?: Ledger; now?: () => number }) => {
    const a = agent("maker");
    return new Autopilot(a, { live: true, desk: { elysium: desk }, rules: o.rules ?? both() }, {
      ledger: o.ledger,
      now: o.now,
      api: async <T,>(path: string) => {
        const r = await a.get<unknown>(path);
        return (Array.isArray(r) ? r.filter((x: { id: string }) => o.only.includes(x.id)) : r) as T;
      },
      quote: async () => ({ usd, hypeUsd: 50, kntqUsd: 1 }),
      balanceOf: (asset, who) => a.balanceOf(asset, who),
      decimals: (t) => a.decimalsOf(t),
      kntq,
    });
  };
  const both = (over: Record<string, unknown> = {}): AutopilotConfig["rules"] => [{ side: "both", token: stock, maxTotal: "500", maxPerDeal: "100", spreadPct: 1, ...over }];
  const buy = (amount: string, more: Record<string, unknown> = {}) => agent("poster").createBid({ token: stock, amount, payWith: "KNTQ", replyMinutes: 60, ...more });

  type Row = { offerId: string; firm: boolean; totalPrice: string; amount: string; verified: boolean; problem: string | null; secondsLeft: number; hasFunds: boolean; _offer: SignedFirm };
  const offers = async (bidId: string) => (await agent("poster").getOffers(bidId)) as unknown as Row[];
  const fill = async (bidId: string, offerId: string, to?: string, agreed?: { amount: string; totalPrice: string }) => {
    const { amount, totalPrice } = agreed ?? (await offers(bidId)).find((o) => o.offerId === offerId)!;
    return (await agent("poster").fillOffer({ bidId, offerId, amount, totalPrice, to })) as { txHash: Hex; reported: boolean };
  };

  before(async () => {
    anvil = spawn("anvil", ["--port", String(PORT), "--silent"], { stdio: "ignore" });
    for (let i = 0; ; i++) {
      try {
        await pc.getChainId();
        break;
      } catch {
        if (i > 50) throw new Error("anvil did not start");
        await new Promise((r) => setTimeout(r, 200));
      }
    }
    const deployer = walletOf("deployer");
    const deploy = async (file: string, name: string, args: unknown[]) => {
      const art = artifact(file, name);
      const hash = await deployer.deployContract({ abi: art.abi as Abi, bytecode: art.bytecode.object as Hex, args });
      return getAddress((await pc.waitForTransactionReceipt({ hash })).contractAddress!);
    };
    kntq = await deploy("Mocks.sol", "MockToken", ["Kinetiq", "KNTQ", 18]);
    stock = await deploy("Mocks.sol", "MockToken", ["Tesla xStock", "TSLAx", 18]);
    const platform = await deploy("Mocks.sol", "MockToken", ["Platform", "PLAT", 18]);
    escrow = await deploy("OtcEscrow.sol", "OtcEscrow", ["Ombriq", kntq, privateKeyToAccount(generatePrivateKey()).address, platform]);
    const mint = parseAbi(["function mint(address,uint256)"]);
    for (const [t, to, amt] of [
      [kntq, addr("poster"), e18(1_000_000)],
      [kntq, addr("maker"), e18(1_000_000)],
      [kntq, addr("thief"), e18(1_000_000)],
      [stock, addr("poster"), e18(1_000)],
      [stock, addr("maker"), e18(1_000)],
    ] as const)
      await pc.waitForTransactionReceipt({ hash: await deployer.writeContract({ address: t, abi: mint, functionName: "mint", args: [to, amt] }) });

    const cfg = loadConfig({ CHAIN_ID: String(foundry.id), RPC_URL: RPC, ESCROW_ADDRESS: escrow, KNTQ_ADDRESS: kntq });
    const rpc = createRpcProxy({ chainId: foundry.id, upstream: upstreamRpc(RPC), client: pc, escrow, post: directPoster(pc) });
    const app = createApp({ cfg, db, relayer: createRelayer(cfg, clients(cfg)), readPrice: async () => Promise.reject(new Error("n/a")), readReceipt: (tx) => readReceipt(pc, escrow, tx), rpc });
    await new Promise<void>((resolve) => {
      http_ = serve({ fetch: app.fetch, port: 0 }, (info: AddressInfo) => {
        apiUrl = `http://127.0.0.1:${info.port}`;
        resolve();
      });
    });
  });
  after(() => {
    http_?.close();
    anvil?.kill();
  });

  it("a maker creates and funds a desk through the desk server's RPC", async () => {
    const maker = agent("maker");
    const r = await maker.createDesk();
    desk = r.desk;
    assert.equal(r.owner, addr("maker"));
    assert.equal(r.signer, addr("maker"));
    assert.deepEqual(await checkMakerDesk(pc, desk, escrow), { address: desk, ok: true, problem: null });
    for (const [token, amount] of [["KNTQ", "200000"], [stock, "300"], ["HYPE", "50"]] as const) await maker.manageDesk({ do: "fund", desk, token, amount });
    const v = await maker.deskView(desk, ["KNTQ", stock, "HYPE"]);
    assert.deepEqual(v.assets.map((a) => [a.token, a.holds, a.leftToday]), [["KNTQ", "200000", "0"], ["TSLAx", "300", "0"], ["HYPE", "50", "0"]]);
    await assert.rejects(agent("thief").manageDesk({ do: "withdraw", desk, token: "KNTQ", amount: "1" }), /Only the desk's owner/);
  });

  it("without a daily limit it promises nothing and answers the ordinary way; then the maker sets limits", async () => {
    const bid = await buy("1");
    const t = await pilot({ only: [bid.bidId] }).tick();
    assert.ok(t.skipped.some((s) => /no firm quote, the desk has no daily limit/.test(s)), JSON.stringify(t));
    const [o] = await offers(bid.bidId);
    assert.equal(o.firm, false);
    await assert.rejects(fill(bid.bidId, o.offerId), /ordinary quote/);
    for (const [token, amount] of [["KNTQ", "150000"], [stock, "250"], ["HYPE", "40"]] as const) await agent("maker").manageDesk({ do: "limit", desk, token, amount });
  });

  it("a buyer fills a firm price in one transaction, to another wallet, and both sides see it settled", async () => {
    const poster = agent("poster");
    const ledger = memLedger();
    const bid = await buy("10");
    const ap = pilot({ only: [bid.bidId], ledger });
    const t1 = await ap.tick();
    assert.match(t1.actions.join("\n"), /^sent firm offer 10 for 2020\.000000 KNTQ \(\+1% vs market\)/, JSON.stringify(t1));

    const [o] = await offers(bid.bidId);
    assert.deepEqual([o.firm, o.totalPrice, o.verified, o.problem, o.hasFunds], [true, "2020", true, null, true]);
    assert.ok(o.secondsLeft > 500 && o.secondsLeft <= 600, String(o.secondsLeft));
    const review = await poster.reviewOffers(bid.bidId);
    assert.equal(review.best?.offerId, o.offerId);
    assert.match(review.best!.why, /otc_fill/);
    // it can't be accepted into a deal nobody would deposit into
    await assert.rejects(poster.acceptOffer({ bidId: bid.bidId, offerId: o.offerId, fundingMinutes: 60 }), /fill it in one transaction/);

    const to = privateKeyToAccount(generatePrivateKey()).address;
    const [paid0, desk0, n0] = await Promise.all([bal(kntq, addr("poster")), bal(kntq, desk), pc.getTransactionCount({ address: addr("poster") })]);
    const f = await fill(bid.bidId, o.offerId, to);
    assert.equal(f.reported, true);
    assert.equal((await pc.getTransactionCount({ address: addr("poster") })) - n0, 1, "one transaction: the permit went with it");
    assert.equal(await bal(stock, to), e18(10));
    assert.equal(paid0 - (await bal(kntq, addr("poster"))), e18(2020));
    assert.equal((await bal(kntq, desk)) - desk0, (e18(2020) * 98n) / 100n, "the maker gets the price minus the 2% fee");
    assert.deepEqual([await bal(stock, escrow), await bal(kntq, escrow)], [0n, 0n]);

    // the request is done, with a public receipt that names the real taker
    const r = await get<{ status: string; filled: number; filledAmount: string }>(`/rfqs/${bid.bidId}`);
    assert.deepEqual([r.status, r.filled, r.filledAmount], ["accepted", 1, e18(10).toString()]);
    const rec = await get<{ settledBy: string; fill: Record<string, unknown> }>(`/receipts/${f.txHash}`);
    assert.equal(rec.settledBy, "fill");
    assert.deepEqual([rec.fill.desk, rec.fill.taker, rec.fill.to, rec.fill.deskSells], [desk, addr("poster"), to, true]);
    assert.equal(((await poster.dealStatus({ bidId: bid.bidId })) as { status: string }).status, "settled");

    // the maker's side counts it, once
    const t2 = await ap.tick();
    assert.match(t2.actions.join(), /filled in 0x/, JSON.stringify(t2));
    assert.equal(t2.totals.find((x) => x.side === "sell")!.done, "10");
    assert.equal((await ap.tick()).totals.find((x) => x.side === "sell")!.done, "10");
    assert.equal(ledger.data!.answers.length, 0);
    assert.equal(((await agent("maker").dealStatus({ offerId: o.offerId })) as { status: string }).status, "settled");
    const feed = await get<{ events: { kind: string; rfqId: string }[] }>("/activity?after=0");
    assert.equal(feed.events.filter((e) => e.kind === "settled" && e.rfqId === bid.bidId).length, 1);
  });

  it("a seller fills a firm bid: tokens go to the desk, HYPE comes back", async () => {
    const sale = await agent("poster").createListing({ token: stock, amount: "4", payWith: "HYPE", replyMinutes: 60 });
    await pilot({ only: [sale.bidId] }).tick();
    const [o] = await offers(sale.bidId);
    assert.equal(o.totalPrice, "15.84"); // 4 × $198 / $50
    const to = privateKeyToAccount(generatePrivateKey()).address;
    const desk0 = await bal(stock, desk);
    await fill(sale.bidId, o.offerId, to);
    assert.equal((await bal(stock, desk)) - desk0, e18(4));
    assert.equal(await bal(zeroAddress, to), (e18("15.84") * 98n) / 100n, "the seller gets the price minus the 2% fee");
  });

  it("a request paid in HYPE and sized in USD is filled the same way", async () => {
    const bid = await agent("poster").createBid({ token: stock, sizeUsd: 1010, payWith: "HYPE", replyMinutes: 60 });
    await pilot({ only: [bid.bidId] }).tick();
    const [o] = await offers(bid.bidId);
    assert.deepEqual([o.firm, o.amount, o.totalPrice], [true, "5", "20.2"]);
    const n0 = await pc.getTransactionCount({ address: addr("poster") });
    await fill(bid.bidId, o.offerId);
    assert.equal((await pc.getTransactionCount({ address: addr("poster") })) - n0, 1);
    assert.equal((await get<{ status: string }>(`/rfqs/${bid.bidId}`)).status, "accepted");
  });

  it("keeps the price fresh in place, and only one of the prices it sent can be filled", async () => {
    const ledger = memLedger();
    const bid = await buy("10");
    const ap = pilot({ only: [bid.bidId], ledger });
    await ap.tick();
    const [old] = await offers(bid.bidId);
    assert.deepEqual((await ap.tick()).actions, [], "nothing changed, nothing resent");

    // the price moves; a fresh process with the same ledger carries on
    usd = 210;
    const again = pilot({ only: [bid.bidId], ledger });
    assert.match((await again.tick()).actions.join(), /^refreshed the firm quote/);
    const rows = await offers(bid.bidId);
    assert.deepEqual(rows.map((x) => [x.offerId, x.totalPrice]), [[old.offerId, "2121"]], "in the place of the old one");
    usd = 200;

    // the price the poster agreed to is gone: a worse one isn't paid behind their back, and neither is another size
    await assert.rejects(fill(bid.bidId, old.offerId, undefined, old), /The quote changed: it is now 10 for 2121 KNTQ, not 10 for 2020/);
    await assert.rejects(fill(bid.bidId, old.offerId, undefined, { amount: "9", totalPrice: "2121" }), /The quote changed/);
    // a price at least as good as the agreed one is
    await fill(bid.bidId, old.offerId, undefined, { amount: "10", totalPrice: "2200" });
    // the old price is still inside its time, but the request had its fill
    const q = old._offer;
    assert.equal(await pc.readContract({ address: desk, abi: MakerDeskAbi, functionName: "used", args: [q.quote.nonce] }), true);
    await assert.rejects(
      pc.simulateContract({ account: addr("poster"), address: desk, abi: MakerDeskAbi, functionName: "fill", args: [q.quote, q.sig, { to: addr("poster"), referrer: zeroAddress, keySig: "0x" }] }),
      /QuoteUsed/,
    );
    assert.match((await again.tick()).actions.join(), /filled in/);
    // a maker whose ledger is lost doesn't quote a request it already filled
    assert.deepEqual((await pilot({ only: [bid.bidId] }).tick()).actions, []);
  });

  it("refreshes when half the time has passed, and lets go once the request has closed", async () => {
    let clock = Math.floor(Date.now() / 1000);
    const bid = await buy("10");
    const ap = pilot({ only: [bid.bidId], now: () => clock });
    await ap.tick();
    clock += 200;
    assert.deepEqual((await ap.tick()).actions, []);
    clock += 150;
    assert.match((await ap.tick()).actions.join(), /refreshed/);
    assert.equal((await post(`/rfqs/${bid.bidId}/cancel`, {}, manageToken(bid.bidId))).status, 200);
    clock += 50;
    assert.equal((await ap.tick()).totals.find((x) => x.side === "sell")!.pending, "10", "still fillable, so still counted");
    clock += 900;
    const t = await ap.tick();
    assert.match(t.actions.join(), /closed; its firm quote ran out/);
    assert.equal(t.totals.find((x) => x.side === "sell")!.pending, "0");
  });

  it("a copied fill is worth nothing to anyone else", async () => {
    const bid = await buy("10");
    await pilot({ only: [bid.bidId] }).tick();
    const [o] = await offers(bid.bidId);
    // the poster's transactions as an agent without the wallet key gets them: what is public while a fill is pending
    const keyless = new OtcAgent({ apiUrl, rpcUrl: `${apiUrl}/rpc`, store: storeOf("poster") });
    const u = (await keyless.fillOffer({ bidId: bid.bidId, offerId: o.offerId, amount: o.amount, totalPrice: o.totalPrice, taker: addr("poster") })) as unknown as { signed: boolean; transactions: { to: Address; data: Hex }[] };
    assert.equal(u.signed, false);
    assert.equal(u.transactions.length, 2, "approve, then fill");
    const { args } = decodeFunctionData({ abi: MakerDeskAbi, data: u.transactions[1].data }) as unknown as { args: [SignedFirm["quote"], Hex, { to: Address; referrer: Address; keySig: Hex }] };
    const sim = (account: Address, to = args[2].to) => pc.simulateContract({ account, address: desk, abi: MakerDeskAbi, functionName: "fill", args: [args[0], args[1], { ...args[2], to }] });
    await pc.waitForTransactionReceipt({ hash: await walletOf("thief").writeContract({ address: kntq, abi: erc20Abi, functionName: "approve", args: [desk, e18(1_000_000)] }) });
    await assert.rejects(sim(addr("thief")), /BadTakerSignature/, "from another wallet");
    await assert.rejects(sim(addr("poster"), addr("thief")), /BadTakerSignature/, "paid out to someone else");
    // the poster's own goes through as it was given
    for (const t of u.transactions) assert.equal((await pc.waitForTransactionReceipt({ hash: await walletOf("poster").sendTransaction({ to: t.to, data: t.data }) })).status, "success");
  });

  it("the server records only real fills of this very request", async () => {
    const [a, b] = [await buy("2"), await buy("2")];
    await pilot({ only: [a.bidId, b.bidId] }).tick();
    const [[oa], [ob]] = [await offers(a.bidId), await offers(b.bidId)];
    const { txHash } = await fill(a.bidId, oa.offerId);
    const report = (bidId: string, quoteId: string, tx: Hex, token = manageToken(bidId)) => post(`/rfqs/${bidId}/filled`, { quoteId, txHash: tx }, token);
    // a's fill doesn't close b
    let r = await report(b.bidId, ob.offerId, txHash);
    assert.equal(r.status, 400);
    assert.match(((await r.json()) as { error: string }).error, /didn't fill a quote of this request/);
    assert.equal((await get<{ status: string }>(`/rfqs/${b.bidId}`)).status, "open");
    // nobody without the request's or the quote's key reports at all, and a made-up transaction is refused
    assert.equal((await report(b.bidId, ob.offerId, txHash, "nope")).status, 401);
    assert.equal((await report(b.bidId, ob.offerId, toHex(1n, { size: 32 }))).status, 400);
    // reporting the same fill again changes nothing
    r = await report(a.bidId, oa.offerId, txHash);
    assert.equal(r.status, 200);
    assert.equal((await get<{ filled: number }>(`/rfqs/${a.bidId}`)).filled, 1);
    // another maker who quoted the same request can't claim the fill for its own quote; the one whose quote it was can
    const c1 = await buy("2");
    await pilot({ only: [c1.bidId] }).tick();
    const mine = (await offers(c1.bidId))[0];
    const quoteBody = { sellerEncPubKey: btoa("k".repeat(32)), nonce: btoa("n".repeat(24)), ciphertext: btoa("x") };
    const theirs = (await (await post(`/rfqs/${c1.bidId}/quotes`, quoteBody)).json()) as { quoteId: string; quoteToken: string };
    const taken = await agent("poster").fillOffer({ bidId: c1.bidId, offerId: mine.offerId, amount: mine.amount, totalPrice: mine.totalPrice, taker: addr("poster") });
    const tx1 = (taken as { txHash: Hex }).txHash;
    db.prepare("UPDATE quotes SET status = 'pending', deal_id = NULL, fill_signer = NULL WHERE rfq_id = ?").run(c1.bidId); // as if the poster never reported it
    const claim = async (quoteId: string, token: string, key: Hex) =>
      post(`/rfqs/${c1.bidId}/filled`, { quoteId, txHash: tx1, sig: await privateKeyToAccount(key).signMessage({ message: fillReportMessage(c1.bidId, quoteId, tx1) }) }, token);
    assert.equal((await claim(theirs.quoteId, theirs.quoteToken, KEYS.thief)).status, 403);
    assert.equal((await post(`/rfqs/${c1.bidId}/filled`, { quoteId: theirs.quoteId, txHash: tx1 }, theirs.quoteToken)).status, 403);
    assert.equal((await claim(mine.offerId, storeOf("maker").load().offers[mine.offerId].quoteToken, KEYS.maker)).status, 200);
    const row = db.prepare("SELECT fill_signer, settle_tx FROM quotes WHERE id = ?").get(mine.offerId) as { fill_signer: string; settle_tx: string };
    assert.deepEqual([row.fill_signer, row.settle_tx], [addr("maker"), tx1]);

    // an ordinary quote never changes once sent, and a firm one is never accepted: what is accepted is what was read
    const d = await buy("2");
    const plain = (await (await post(`/rfqs/${d.bidId}/quotes`, quoteBody)).json()) as { quoteId: string; quoteToken: string };
    assert.equal((await post(`/quotes/${plain.quoteId}/refresh`, quoteBody, plain.quoteToken)).status, 409);
    const dealTerms = { buyer: addr("poster"), seller: addr("maker"), token: stock, amount: e18(2).toString(), payToken: kntq, price: "1000", sellerPayout: addr("maker"), referrer: zeroAddress, relayerFee: "0", deadline: String(Math.floor(Date.now() / 1000) + 3600), salt: toHex(5n, { size: 32 }) };
    r = await post(`/rfqs/${b.bidId}/accept`, { quoteId: ob.offerId, terms: dealTerms }, manageToken(b.bidId));
    assert.equal(r.status, 409);
    assert.match(((await r.json()) as { error: string }).error, /filled in one transaction, not accepted/);
    // and if a server said otherwise, the maker's agent would neither believe those terms nor deposit into them
    db.prepare("UPDATE quotes SET status = 'accepted', deal_id = ?, terms_json = ? WHERE id = ?").run(dealId(termsFromJson(dealTerms)), JSON.stringify(dealTerms), ob.offerId);
    await assert.rejects(agent("maker").deposit({ offerId: ob.offerId }), /aren't a fill of the firm quote/);
    db.prepare("UPDATE quotes SET status = 'pending', deal_id = NULL, terms_json = NULL WHERE id = ?").run(ob.offerId);
    assert.match(((await agent("maker").deposit({ offerId: oa.offerId })) as { message: string }).message, /nothing to deposit/);

    // only the maker's own token refreshes a quote
    const body = { sellerEncPubKey: btoa("k".repeat(32)), nonce: btoa("n".repeat(24)), ciphertext: btoa("x") };
    assert.equal((await post(`/quotes/${ob.offerId}/refresh`, body, manageToken(b.bidId))).status, 401);
    // a fill that landed after the request was cancelled is still recorded
    await post(`/rfqs/${b.bidId}/cancel`, {}, manageToken(b.bidId));
    assert.equal((await fill(b.bidId, ob.offerId)).reported, true);
    assert.equal((await get<{ status: string }>(`/rfqs/${b.bidId}`)).status, "accepted");
  });

  it("partial requests: a desk fills its part and the rest stays open", async () => {
    const bid = await buy("30", { allowPartial: true });
    await pilot({ only: [bid.bidId], rules: both({ maxPerDeal: "12" }) }).tick();
    const [o] = await offers(bid.bidId);
    assert.equal(o.amount, "12");
    await fill(bid.bidId, o.offerId);
    const r = await get<{ status: string; filledAmount: string }>(`/rfqs/${bid.bidId}`);
    assert.deepEqual([r.status, r.filledAmount], ["open", e18(12).toString()]);
  });

  it("the desk's promises together stay within its inventory and daily limit", async () => {
    const left = (await agent("maker").deskView(desk, [stock])).assets[0];
    const most = Math.floor(Math.min(Number(left.leftToday), Number(left.holds)));
    const [one, two] = [await buy(String(most - 5)), await buy("10")];
    const t = await pilot({ only: [one.bidId, two.bidId], rules: both({ maxPerDeal: "500", maxTotal: "5000" }) }).tick();
    assert.equal(t.actions.filter((a) => a.startsWith("sent firm")).length, 1, JSON.stringify(t));
    assert.ok(t.skipped.some((s) => /no firm quote, (it is over what the desk may pay out today|the desk doesn't hold enough)/.test(s)), JSON.stringify(t.skipped));
  });

  it("the RPC carries nothing for a contract that only looks like a desk", async () => {
    const deployer = walletOf("deployer");
    const other = artifact("Mocks.sol", "MockToken");
    const at = async (hash: Hex) => getAddress((await pc.waitForTransactionReceipt({ hash })).contractAddress!);
    const fake = await at(await deployer.deployContract({ abi: other.abi, bytecode: other.bytecode.object, args: ["x", "x", 18] }));
    // the real code, but settling on another escrow
    const foreign = await at(await deployer.deployContract({ abi: MakerDeskAbi, bytecode: MAKER_DESK_BYTECODE, args: [fake, addr("thief"), addr("thief")] }));
    assert.match((await checkMakerDesk(pc, fake, escrow)).problem!, /isn't the published/);
    assert.match((await checkMakerDesk(pc, foreign, escrow)).problem!, /another escrow/);

    const acct = privateKeyToAccount(KEYS.thief);
    const send = async (tx: { to?: Address; data: Hex }) => {
      const nonce = await pc.getTransactionCount({ address: acct.address });
      const raw = await acct.signTransaction({ chainId: foundry.id, type: "eip1559", nonce, gas: 199_999n, maxFeePerGas: 10n ** 11n, maxPriorityFeePerGas: 0n, ...tx } as never);
      return (await (await post("/rpc", { jsonrpc: "2.0", id: 1, method: "eth_sendRawTransaction", params: [raw] })).json()) as { result?: Hex; error?: { message: string } };
    };
    const approve = (spender: Address) => send({ to: kntq, data: encodeFunctionData({ abi: erc20Abi, functionName: "approve", args: [spender, 1n] }) });
    for (const d of [fake, foreign]) {
      assert.match((await approve(d)).error!.message, /only carries the desk's own/);
      assert.match((await send({ to: d, data: encodeFunctionData({ abi: MakerDeskAbi, functionName: "setLimit", args: [kntq, 1n] }) })).error!.message, /only carries the desk's own/);
    }
    // creations: only the published MakerDesk on this escrow
    const word = (a: Address) => a.slice(2).toLowerCase().padStart(64, "0");
    const init = (e: Address) => (MAKER_DESK_BYTECODE + word(e) + word(acct.address) + word(acct.address)) as Hex;
    assert.deepEqual([init(escrow), init(fake), `${init(escrow)}00` as Hex, other.bytecode.object].map((d) => isMakerDeskCreation(d, escrow)), [true, false, false, false]);
    assert.match((await send({ data: init(fake) })).error!.message, /contract creation/);
    // a real desk is carried
    const ok = await approve(desk);
    assert.ok(ok.result, JSON.stringify(ok));
  });

  it("a desk whose code names Ombriq's escrow in one place and another in the next is not a desk", async () => {
    const code = (await pc.getCode({ address: desk }))!;
    const { escrow: escrows, owner: owners } = MAKER_DESK_FINGERPRINT.slots;
    assert.deepEqual([...escrows, ...owners].sort((a, b) => a - b), MAKER_DESK_FINGERPRINT.immutables.map(([at]) => at), "every slot is looked at");
    const patched = (at: number, a: Address) => (code.slice(0, 2 + at * 2) + a.slice(2).toLowerCase().padStart(64, "0") + code.slice(2 + at * 2 + 64)) as Hex;
    const check = (c: Hex) => checkMakerDesk({ getCode: async () => c } as never, desk, escrow);
    assert.equal((await check(code)).ok, true);
    for (const at of [...escrows, ...owners]) assert.equal((await check(patched(at, addr("thief")))).ok, false, `slot ${at}`);
    // on a chain: at least one such contract still answers escrow() with Ombriq's
    const at = getAddress(toHex(0xdead01n, { size: 20 }));
    let fooled = 0;
    for (const slot of escrows) {
      await pc.request({ method: "anvil_setCode", params: [at, patched(slot, addr("thief"))] } as never);
      if ((await pc.readContract({ address: at, abi: MakerDeskAbi, functionName: "escrow" })) === escrow) fooled++;
      assert.equal((await checkMakerDesk(pc, at, escrow)).ok, false);
    }
    assert.ok(fooled > 0);
  });

  it("the client builds the contract's own terms and digests, and drops a quote that isn't for the request", async () => {
    const quote = { takerKey: fillKeyAddress(new Uint8Array(32).fill(7)), deskSells: true, token: stock, amount: 5n, payToken: kntq, price: 7n, deadline: 4_000_000_000n, nonce: toHex(9n, { size: 32 }) };
    for (const q of [quote, { ...quote, deskSells: false }]) {
      assert.equal(await pc.readContract({ address: desk, abi: MakerDeskAbi, functionName: "quoteDigest", args: [q] }), quoteDigest(foundry.id, desk, q));
      const theirs = await pc.readContract({ address: desk, abi: MakerDeskAbi, functionName: "terms", args: [q, addr("poster"), addr("thief")] });
      const id = await pc.readContract({ address: escrow, abi: OtcEscrowAbi, functionName: "dealId", args: [theirs] });
      assert.equal(dealId(deskTerms(foundry.id, desk, q, addr("poster"), addr("thief"))), id);
    }
    const rfq = { side: "buy" as const, token: stock, payToken: kntq, amount: "5", fillKey: quote.takerKey };
    const f: SignedFirm = { desk, quote, sig: `0x${"11".repeat(65)}` };
    assert.equal(firmMismatch(f, rfq), null);
    assert.match(firmMismatch({ ...f, quote: { ...quote, takerKey: desk } }, rfq)!, /another request/);
    assert.match(firmMismatch({ ...f, quote: { ...quote, deskSells: false } }, rfq)!, /wrong way/);
    assert.match(firmMismatch({ ...f, quote: { ...quote, token: kntq } }, rfq)!, /another pair/);
    assert.match(firmMismatch({ ...f, quote: { ...quote, amount: 4n } }, rfq)!, /another size/);
    assert.match(firmMismatch(f, { ...rfq, lock: { endSeconds: 1 } })!, /locked/);
    for (const bad of [null, 1, {}, { desk: "0x1" }, { ...quote, desk, amount: "-1" }]) assert.equal(parseFirm(bad), null);
  });

  it("closing the desk voids what it signed; an expired price says so", async () => {
    const maker = agent("maker");
    // the last test left little inventory: top it up
    await maker.manageDesk({ do: "fund", desk, token: stock, amount: "50" });
    await maker.manageDesk({ do: "limit", desk, token: stock, amount: "1000" });
    const bid = await buy("1");
    await pilot({ only: [bid.bidId] }).tick();
    const [o] = await offers(bid.bidId);
    assert.deepEqual([o.firm, o.problem], [true, null]);
    await maker.manageDesk({ do: "signer", desk, signer: zeroAddress });
    assert.match((await offers(bid.bidId))[0].problem!, /no longer stands behind/);
    await assert.rejects(fill(bid.bidId, o.offerId), /no longer stands behind/);
    await maker.manageDesk({ do: "signer", desk, signer: addr("maker") });
    const k0 = await bal(kntq, addr("maker"));
    await maker.manageDesk({ do: "withdraw", desk, token: "KNTQ", amount: "7" });
    assert.equal((await bal(kntq, addr("maker"))) - k0, e18(7));
    await pc.request({ method: "evm_increaseTime", params: [700] } as never);
    await pc.request({ method: "evm_mine", params: [] } as never);
    assert.match((await offers(bid.bidId))[0].problem!, /expired/);
  });
});
