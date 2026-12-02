/**
 * Paying in the platform token, end to end on a real OtcEscrow (anvil): the API takes an OMBRIQ-paid bid,
 * the SDK autopilot prices its offer in OMBRIQ, both sides deposit through the SDK, and the escrow
 * burns its 1.5% fee to the dead address while the seller gets the rest. Ghost mode is refused.
 * Skips when anvil or the forge build output is missing.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { serve, type ServerType } from "@hono/node-server";
import { createPublicClient, createWalletClient, erc20Abi, getAddress, http, parseAbi, type Abi, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { foundry } from "viem/chains";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { clients } from "../src/chain.ts";
import { openDb } from "../src/db.ts";
import { createRelayer } from "../src/relayer.ts";
import { Autopilot } from "../src/sdk/autopilot.ts";
import { OtcAgent } from "../src/sdk/client.ts";
import { FileStore } from "../src/sdk/file-store.ts";

const OUT = new URL("../../contracts/out/", import.meta.url);
const PORT = 8543; // relayer 8546, mcp 8547, autopilot 8544
const RPC = `http://127.0.0.1:${PORT}`;
const DEAD = "0x000000000000000000000000000000000000dEaD";
const KEYS = {
  deployer: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80",
  buyer: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
  seller: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
  relayer: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
} as const satisfies Record<string, Hex>;
const canRun = existsSync(new URL("OtcEscrow.sol/OtcEscrow.json", OUT)) && spawnSync("anvil", ["--version"]).status === 0;

let anvil: ChildProcess | undefined;
let http_: ServerType | undefined;
let apiUrl = "";
let kntq: Address;
let stock: Address;
let ombriq: Address;
let vault: Address;
const pc = createPublicClient({ chain: foundry, transport: http(RPC) });
const artifact = (file: string, name: string) => {
  const j = JSON.parse(readFileSync(new URL(`${file}/${name}.json`, OUT), "utf8"));
  return { abi: j.abi as Abi, bytecode: j.bytecode.object as Hex };
};
const bal = (t: Address, who: Address) => pc.readContract({ address: t, abi: erc20Abi, functionName: "balanceOf", args: [who] });
const agent = (key: Hex) => new OtcAgent({ apiUrl, privateKey: key, store: new FileStore(join(mkdtempSync(join(tmpdir(), "obp-")), "state.json")) });
const addr = (k: Hex) => privateKeyToAccount(k).address;

describe("paying in the platform token on a real OtcEscrow", { skip: !canRun && "anvil or forge build output missing" }, () => {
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
    const deployer = createWalletClient({ chain: foundry, account: privateKeyToAccount(KEYS.deployer), transport: http(RPC) });
    const deploy = async (file: string, name: string, args: unknown[]) => {
      const { abi, bytecode } = artifact(file, name);
      const hash = await deployer.deployContract({ abi, bytecode, args });
      return getAddress((await pc.waitForTransactionReceipt({ hash })).contractAddress!);
    };
    const mock = parseAbi(["function mint(address,uint256)", "function set(int256,uint256)"]);
    kntq = await deploy("Mocks.sol", "MockToken", ["Kinetiq", "KNTQ", 18]);
    stock = await deploy("Mocks.sol", "MockToken", ["Tesla xStock", "TSLAx", 18]);
    ombriq = await deploy("Mocks.sol", "MockToken", ["Ombriq", "OMBRIQ", 18]);
    vault = privateKeyToAccount(generatePrivateKey()).address;
    // the vault is a plain address here: no holder discount
    const escrow = await deploy("OtcEscrow.sol", "OtcEscrow", ["Ombriq", kntq, vault, ombriq]);
    for (const [t, to, amt] of [
      [ombriq, addr(KEYS.buyer), 100_000_000n * 10n ** 18n],
      [stock, addr(KEYS.seller), 10_000n * 10n ** 18n],
    ] as const) {
      await pc.waitForTransactionReceipt({ hash: await deployer.writeContract({ address: t, abi: mock, functionName: "mint", args: [to, amt] }) });
    }
    const cfg = loadConfig({
      CHAIN_ID: String(foundry.id),
      RPC_URL: RPC,
      ESCROW_ADDRESS: escrow,
      KNTQ_ADDRESS: kntq,
      PLATFORM_TOKEN_ADDRESS: ombriq,
      RELAYER_PRIVATE_KEY: KEYS.relayer,
    });
    const app = createApp({ cfg, db: openDb(":memory:"), relayer: createRelayer(cfg, clients(cfg)), readPrice: async () => Promise.reject(new Error("n/a")) });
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

  it("settles an OMBRIQ-paid deal and burns the 1.5% fee", async () => {
    const buyer = agent(KEYS.buyer);
    const seller = agent(KEYS.seller);
    const health = await buyer.config();
    assert.deepEqual(
      health.payTokens?.map((p) => p.symbol),
      ["HYPE", "KNTQ", "OMBRIQ"],
    );

    // TSLAx at $200, OMBRIQ at $0.002: 100 TSLAx = $20,000 = 10,000,000 OMBRIQ
    const quote = async (t: Address) => (getAddress(t) === ombriq ? { usd: 0.002, hypeUsd: 3000, kntqUsd: 1 } : { usd: 200, hypeUsd: 3000, kntqUsd: 1 });
    const ap = new Autopilot(
      seller,
      { live: true, rules: [{ side: "sell", token: stock, payWith: "PLATFORM", maxTotal: "100", maxPerDeal: "100", priceVsMarketPct: 0 }] },
      {
        api: (p) => seller.get(p),
        quote,
        balanceOf: (a, w) => seller.balanceOf(a, w),
        decimals: (t) => seller.decimalsOf(t),
        kntq: kntq,
        burnToken: health.payTokens!.find((p) => p.symbol === "OMBRIQ")!.address,
      },
    );

    const bid = await buyer.createBid({ token: stock, amount: "100", payWith: "PLATFORM", replyMinutes: 60 });
    const t1 = await ap.tick();
    assert.equal(t1.actions.length, 1, JSON.stringify(t1));
    assert.match(t1.actions[0], /^sent offer 100 for 10000000\.000000 PLATFORM/);

    const offers = (await buyer.getOffers(bid.bidId)) as any[];
    assert.equal(offers[0].payWith, "OMBRIQ");
    assert.equal(offers[0].totalPrice, "10000000");
    await buyer.acceptOffer({ bidId: bid.bidId, offerId: offers[0].offerId, fundingMinutes: 60 });
    await buyer.deposit({ bidId: bid.bidId }); // approves OMBRIQ, then deposits

    const dead0 = await bal(ombriq, DEAD);
    const seller0 = await bal(ombriq, addr(KEYS.seller));
    const t2 = await ap.tick();
    assert.ok(t2.actions.some((a) => /^deposited as seller/.test(a)), JSON.stringify(t2));

    const price = 10_000_000n * 10n ** 18n;
    const fee = (price * 150n) / 10_000n; // 150,000 OMBRIQ
    assert.equal(await bal(stock, addr(KEYS.buyer)), 100n * 10n ** 18n, "buyer got the stock");
    assert.equal((await bal(ombriq, DEAD)) - dead0, fee, "the fee was burned at the dead address");
    assert.equal((await bal(ombriq, addr(KEYS.seller))) - seller0, price - fee, "the seller got the rest");
    assert.equal(await bal(ombriq, vault), 0n, "nothing went to the fee vault");
  });

  it("refuses ghost mode on OMBRIQ-paid deals", async () => {
    const buyer = agent(KEYS.buyer);
    const seller = agent(KEYS.seller);
    const bid = await buyer.createBid({ token: stock, amount: "10", payWith: "PLATFORM", replyMinutes: 60 });
    await assert.rejects(seller.sendOffer({ bidId: bid.bidId, totalPrice: "1000000", ghost: true }), /only available for deals paid in HYPE or KNTQ/);
  });
});
