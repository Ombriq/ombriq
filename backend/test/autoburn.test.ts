import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { zeroAddress, type Address } from "viem";
import { DEFAULT_POLICY, plan } from "../src/autoburn.ts";

const NOW = 1_800_000_000;
const KNTQ = "0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0" as Address;
const base = { isKeeper: true, tokenSet: true, hasAdapter: true, hype: 10n ** 18n, kntq: 0n, kntqAddress: KNTQ, lastBurnAt: 0, hypeRoute: true, kntqRoute: true };
const p = (over: Partial<typeof base>, now = NOW) => plan({ ...base, ...over }, DEFAULT_POLICY, now);

describe("auto-burn plan", () => {
  it("waits until the relayer key is the keeper, the token is set and a route exists", () => {
    assert.deepEqual(p({ isKeeper: false }), { kind: "wait", why: "the relayer key is not the vault's keeper" });
    assert.deepEqual(p({ tokenSet: false }), { kind: "wait", why: "platform token not set on the vault" });
    assert.deepEqual(p({ hasAdapter: false }), { kind: "wait", why: "no burn route yet" });
  });

  it("burns HYPE first, then KNTQ, each capped", () => {
    assert.deepEqual(p({}), { kind: "burn", asset: zeroAddress, amountIn: 10n ** 18n });
    assert.deepEqual(p({ hype: 100n * 10n ** 18n }), { kind: "burn", asset: zeroAddress, amountIn: DEFAULT_POLICY.maxHype });
    assert.deepEqual(p({ hype: 0n, kntq: 500n * 10n ** 18n }), { kind: "burn", asset: KNTQ, amountIn: 500n * 10n ** 18n });
    assert.deepEqual(p({ hype: 0n, kntq: 10n ** 24n }), { kind: "burn", asset: KNTQ, amountIn: DEFAULT_POLICY.maxKntq });
  });

  it("skips dust and assets the adapter has no route for", () => {
    assert.deepEqual(p({ hype: 1n }), { kind: "wait", why: "nothing to burn" });
    assert.deepEqual(p({ hypeRoute: false, kntq: 500n * 10n ** 18n }), { kind: "burn", asset: KNTQ, amountIn: 500n * 10n ** 18n });
    assert.deepEqual(p({ hypeRoute: false, kntqRoute: false, kntq: 10n ** 24n }), { kind: "wait", why: "nothing to burn" });
  });

  it("waits out the cooldown", () => {
    assert.deepEqual(p({ lastBurnAt: NOW - 100 }), { kind: "wait", why: "cooldown" });
    assert.equal(p({ lastBurnAt: NOW - DEFAULT_POLICY.cooldown }).kind, "burn");
  });
});
