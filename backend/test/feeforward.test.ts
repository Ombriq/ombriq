import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createFeeForward, DEFAULT_FORWARD_POLICY as P, nextStep, type ForwardDeps, type ForwardState } from "../src/feeforward.ts";

const HYPE = 10n ** 18n;
const empty: ForwardState = { evmUsdc: 0n, evmHype: P.evmReserve, coreUsdc: 0n, coreHype: 0n, elysiumHype: P.elysiumReserve };
const at = (over: Partial<ForwardState>) => nextStep({ ...empty, ...over }, P);

describe("fee forwarding plan", () => {
  it("does nothing when only the gas reserves are there", () => {
    assert.equal(at({}), null);
    assert.equal(at({ evmUsdc: P.minUsdc - 1n }), null);
    assert.equal(at({ evmHype: P.evmReserve + P.minBridge - 1n }), null);
    assert.equal(at({ elysiumHype: P.elysiumReserve + P.minToVault - 1n }), null);
  });

  it("sends Elysium HYPE above the reserve to the vault first", () => {
    assert.deepEqual(at({ elysiumHype: P.elysiumReserve + HYPE, evmHype: 5n * HYPE, evmUsdc: 10n ** 9n }), { kind: "to-vault", value: HYPE });
  });

  it("bridges HyperEVM HYPE above its reserve", () => {
    assert.deepEqual(at({ evmHype: P.evmReserve + HYPE }), { kind: "bridge", value: HYPE });
  });

  it("brings HyperCore HYPE back before buying more", () => {
    const core = P.minCoreHype + P.coreHypeKeep;
    assert.deepEqual(at({ coreHype: core, coreUsdc: 50n * 10n ** 8n }), { kind: "withdraw-hype", amount: P.minCoreHype });
    assert.equal(at({ coreHype: core - 1n }), null, "what would be left is kept, not sent");
  });

  it("buys HYPE with HyperCore USDC once it clears the $10 minimum, a hair under the balance", () => {
    assert.equal(at({ coreUsdc: 10n * 10n ** 8n }), null);
    assert.deepEqual(at({ coreUsdc: 50n * 10n ** 8n }), { kind: "buy-hype", usd: 49.95 });
  });

  it("moves USDC to HyperCore only with gas to pay for it", () => {
    assert.deepEqual(at({ evmUsdc: 25_000_000n }), { kind: "deposit-usdc", amount: 25_000_000n });
    assert.equal(at({ evmUsdc: 25_000_000n, evmHype: 0n }), null);
  });
});

/** A fake of both chains and HyperCore that moves balances the way the real steps would. */
function world(start: Partial<ForwardState>) {
  const s: ForwardState = { ...empty, ...start };
  let vault = 0n;
  const pxHype = 40; // dollars
  const deps: ForwardDeps = {
    read: async () => ({ ...s }),
    async depositUsdc(amount) {
      s.evmUsdc -= amount;
      s.coreUsdc += amount * 100n; // 6 -> 8 decimals
      return "0xdeposit";
    },
    async buyHype(usd) {
      s.coreUsdc -= BigInt(Math.round(usd * 1e8));
      s.coreHype += BigInt(Math.floor((usd / pxHype) * 1e8));
      return "filled";
    },
    async withdrawHype(amount) {
      s.evmHype += amount * 10n ** 10n; // 8 -> 18 decimals
      s.coreHype -= amount;
      return "arrived";
    },
    async bridge(value) {
      s.evmHype -= value;
      s.elysiumHype += value; // in reality minutes later
      return "0xbridge";
    },
    async toVault(value) {
      s.elysiumHype -= value;
      vault += value;
      return "0xvault";
    },
  };
  return { s, deps, vault: () => vault };
}

describe("fee forwarding pass", () => {
  it("takes USDC fees all the way to HyperEVM HYPE and bridges it, then the vault on the next pass", async () => {
    const w = world({ evmUsdc: 400_000_000n }); // 400 USDC
    const step = createFeeForward(w.deps);
    const first = await step();
    assert.equal(first.length, 4);
    assert.match(first[0], /^USDC 400000000 to HyperCore/);
    assert.match(first[1], /^bought HYPE with \$399\.6 USDC/);
    assert.match(first[2], /^HYPE from HyperCore/);
    assert.match(first[3], /^bridged/);
    assert.equal(w.s.evmHype, P.evmReserve, "the HyperEVM gas reserve stays");
    const second = await step();
    assert.equal(second.length, 1);
    assert.match(second[0], /^to the fee vault/);
    assert.ok(w.vault() > 9n * HYPE, "about $400 of HYPE reached the vault");
    assert.equal(w.s.elysiumHype, P.elysiumReserve, "the Elysium gas reserve stays");
    assert.deepEqual(await step(), [], "then nothing is left to do");
  });

  it("bridges HYPE fees straight away", async () => {
    const w = world({ evmHype: P.evmReserve + 2n * HYPE });
    const step = createFeeForward(w.deps);
    assert.equal((await step()).length, 1);
    await step();
    assert.equal(w.vault(), 2n * HYPE);
  });

  it("stops the pass on a failed step and picks up on the next", async () => {
    const w = world({ evmUsdc: 400_000_000n });
    let fail = true;
    const buy = w.deps.buyHype;
    w.deps.buyHype = async (usd, bps) => {
      if (fail) throw new Error("book moved");
      return buy(usd, bps);
    };
    const step = createFeeForward(w.deps);
    await assert.rejects(step(), /book moved/);
    assert.ok(w.s.coreUsdc > 0n, "the USDC waits on HyperCore");
    fail = false;
    const again = await step();
    assert.match(again[0], /^bought HYPE/);
  });
});
