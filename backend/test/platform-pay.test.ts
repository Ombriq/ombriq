import assert from "node:assert/strict";
import { describe, it } from "node:test";
import nacl from "tweetnacl";
import { zeroAddress } from "viem";
import { createApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import { openDb } from "../src/db.ts";
import { createRelayer, NO_PERMIT, RelayError, type Relayer } from "../src/relayer.ts";
import { clients } from "../src/chain.ts";

const KNTQ = "0x00000000000000000000000000000000000000A1";
const ESCROW = "0x00000000000000000000000000000000000000E5";
const OMBRIQ = "0x5D992fa5B7Da8EFde5FD36d24e81097Ed6aD4351"; // stands in for the platform token
const TOKEN = "0x1111111111111111111111111111111111111111";

const fakeRelayer: Relayer = {
  info: () => ({ enabled: true, address: "0x5555555555555555555555555555555555555555", problem: null, minFee: { hype: "1", kntq: "1" }, sendMode: "direct" as const }),
  relayDeposit: async () => {
    throw new RelayError(503, "unused");
  },
};

function setup(burnToken?: string) {
  const cfg = loadConfig({
    ESCROW_ADDRESS: ESCROW,
    KNTQ_ADDRESS: KNTQ,
    PUBLIC_URL: "https://otc.example",
    ...(burnToken ? { PLATFORM_TOKEN_ADDRESS: burnToken } : {}),
  });
  return createApp({
    cfg,
    db: openDb(":memory:"),
    relayer: fakeRelayer,
    readPrice: async (token) => ({ token, quote: "HYPE", price: 0.001, source: "test", blockNumber: "1" }),
    readReceipt: async () => {
      throw new Error("unused");
    },
    now: () => 1_800_000_000,
  });
}

async function call(app: ReturnType<typeof setup>, method: string, path: string, body?: unknown) {
  const res = await app.request(path, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: res.status, json: (await res.json()) as any };
}

const rfq = (app: ReturnType<typeof setup>, extra: Record<string, unknown>) =>
  call(app, "POST", "/rfqs", {
    token: TOKEN,
    payToken: "KNTQ",
    amount: "1000000000000000000000",
    replySeconds: 3600,
    encPubKey: Buffer.from(nacl.box.keyPair().publicKey).toString("base64"),
    ...extra,
  });

describe("paying in the platform token", () => {
  it("is off until the platform token is live", async () => {
    const app = setup();
    const r = await rfq(app, { payToken: "OMBRIQ" });
    assert.equal(r.status, 400);
    assert.match(r.json.error, /OMBRIQ isn't available/);
    assert.equal((await rfq(app, { payToken: "PLATFORM" })).status, 400);
    assert.equal((await rfq(app, { payToken: OMBRIQ })).status, 400);
    const health = (await call(app, "GET", "/health")).json;
    assert.deepEqual(
      health.payTokens.map((p: any) => p.symbol),
      ["HYPE", "KNTQ"],
    );
  });

  it("accepts it by symbol, PLATFORM or address once it is live", async () => {
    const app = setup(OMBRIQ.toLowerCase()); // env value may come in any case
    const bySymbol = await rfq(app, { payToken: "OMBRIQ" });
    assert.equal(bySymbol.status, 201);
    assert.equal((await rfq(app, { payToken: "ombriq" })).status, 201);
    assert.equal((await rfq(app, { payToken: "PLATFORM" })).status, 201);
    assert.equal((await rfq(app, { payToken: OMBRIQ.toLowerCase() })).status, 201);
    const listed = (await call(app, "GET", "/rfqs")).json;
    assert.ok(listed.every((r: any) => r.payToken === OMBRIQ));
    assert.equal((await rfq(app, { payToken: TOKEN })).status, 400); // still no arbitrary tokens
  });

  it("refuses trading OMBRIQ for OMBRIQ", async () => {
    const app = setup(OMBRIQ);
    const r = await rfq(app, { token: OMBRIQ, payToken: "OMBRIQ" });
    assert.equal(r.status, 400);
    // the platform token itself can still be traded for HYPE or KNTQ
    assert.equal((await rfq(app, { token: OMBRIQ, payToken: "HYPE" })).status, 201);
  });

  it("announces it with its burned 1.5% fee in /health, next to HYPE and KNTQ at 2%", async () => {
    const health = (await call(setup(OMBRIQ), "GET", "/health")).json;
    const ombriq = health.payTokens.find((p: any) => p.symbol === "OMBRIQ");
    assert.deepEqual(ombriq, { symbol: "OMBRIQ", address: OMBRIQ, decimals: 18, feeBps: 150, feeBurned: true });
    assert.deepEqual(health.payTokens[0], { symbol: "HYPE", address: zeroAddress, decimals: 18, feeBps: 200, native: true });
    assert.equal(health.network.name, "Elysium");
    assert.equal(health.network.hyperEvm.inbox, "0xce59f8B65ad41C9DAE4c07A0571a39824bD92cff");
  });
});

describe("ghost relayer and platform-token deals", () => {
  it("refuses to relay a deal paid in OMBRIQ", async () => {
    const cfg = loadConfig({
      ESCROW_ADDRESS: ESCROW,
      KNTQ_ADDRESS: KNTQ,
      PLATFORM_TOKEN_ADDRESS: OMBRIQ,
      RELAYER_PRIVATE_KEY: `0x${"11".repeat(32)}`,
      RPC_URL: "http://127.0.0.1:1",
    });
    const { publicClient, sender } = clients(cfg);
    const relayer = createRelayer(cfg, { publicClient, sender });
    assert.equal(relayer.info().enabled, true);
    await assert.rejects(
      relayer.relayDeposit(
        {
          buyer: TOKEN,
          seller: TOKEN,
          token: TOKEN,
          amount: 1n,
          payToken: OMBRIQ,
          price: 1n,
          sellerPayout: TOKEN,
          relayerFee: 10n ** 18n,
          deadline: BigInt(Math.floor(Date.now() / 1000) + 3600),
          salt: `0x${"01".repeat(32)}`,
          referrer: zeroAddress,
        } as any,
        NO_PERMIT,
        "0x",
      ),
      (e: any) => e instanceof RelayError && e.status === 400 && /only available for deals paid in HYPE or KNTQ/.test(e.message),
    );
  });
});
