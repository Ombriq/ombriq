import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { loadConfig } from "../src/config.ts";

describe("platform token settings from the environment", () => {
  it("is empty until the token launches on Montra", () => {
    assert.deepEqual(loadConfig({}).platformToken, { address: null, symbol: "OMBRIQ", montraUrl: null, discountMin: null });
  });

  it("reads the address, symbol and discount threshold, and links its Montra page", () => {
    const t = loadConfig({
      PLATFORM_TOKEN_ADDRESS: " 0xaa07a0e9209e16ac99708c3ec70159c6ef3128a3 ",
      PLATFORM_TOKEN_SYMBOL: "$desk",
      PLATFORM_TOKEN_DISCOUNT_MIN: "100,000",
    }).platformToken;
    assert.equal(t.address, "0xAa07A0e9209e16aC99708C3EC70159c6eF3128A3"); // checksummed
    assert.equal(t.symbol, "DESK");
    assert.equal(t.montraUrl, "https://montramarkets.xyz/token/0xaa07a0e9209e16ac99708c3ec70159c6ef3128a3");
    assert.equal(t.discountMin, "100,000");
  });

  it("ignores bad values instead of crashing", () => {
    const t = loadConfig({
      PLATFORM_TOKEN_ADDRESS: "0x1234",
      PLATFORM_TOKEN_SYMBOL: "<script>",
      PLATFORM_TOKEN_DISCOUNT_MIN: "lots",
    }).platformToken;
    assert.deepEqual(t, { address: null, symbol: "OMBRIQ", montraUrl: null, discountMin: null });
  });
});

describe("Elysium defaults", () => {
  it("targets Elysium mainnet and its inbox, with KNTQ as the ERC-20 pay token", () => {
    const c = loadConfig({});
    assert.equal(c.chainId, 99901);
    assert.equal(c.rpcUrl, "https://rpc.elysium.kinetiq.xyz");
    assert.equal(c.kntq, "0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0");
    assert.equal(c.send.mode, "inbox");
    assert.equal(c.send.inbox, "0xce59f8B65ad41C9DAE4c07A0571a39824bD92cff");
    assert.equal(c.productName, "Ombriq");
  });

  it("sends directly on a local chain, and takes a product name", () => {
    const c = loadConfig({ CHAIN_ID: "31337", PRODUCT_NAME: "Desk One" });
    assert.equal(c.send.mode, "direct");
    assert.equal(c.kntq, null);
    assert.equal(c.productName, "Desk One");
    assert.equal(loadConfig({ PRODUCT_NAME: "<bad>" }).productName, "Ombriq");
  });
});
