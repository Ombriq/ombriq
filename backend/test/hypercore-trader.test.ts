/**
 * The HyperCore trader (trader.ts) against a small simulated HyperCore + HyperEVM: balances, an order book that
 * fills IOC orders at its best level, fees taken in what each order receives, the activation fee of a new account,
 * deposits through the system addresses and spotSends back. Every order and transfer the trader sends is checked
 * to be signed by the trading account itself. Then a whole ghost round trip: fund, deposit, buy a stock with
 * HYPE, sell it back, send the stock's dust and the HYPE out to other addresses.
 */
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { getAddress, parseEther } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { createTrader, fundGhostTx, GHOST_EVM_GAS, toUnits } from "../src/hypercore/trader.ts";
import { NVDA_EVM, world } from "./helpers/hypercore-world.ts";

describe("HyperCore trader (simulated)", () => {
  it("a ghost round trip: fund, deposit, HYPE -> stock, stock -> HYPE, everything out to other addresses", async () => {
    const w = world();
    const main = privateKeyToAccount(generatePrivateKey()).address;
    const dest = privateKeyToAccount(generatePrivateKey()).address;
    const ghost = privateKeyToAccount(generatePrivateKey());
    const t = createTrader({ account: ghost, hc: w.hc, ex: w.ex, evm: w.evmFor(ghost), sleep: async () => {}, pollMs: 0, timeoutMs: 5000 });

    // the main wallet's one transaction: what the ghost will trade plus its own HyperEVM gas
    const fund = fundGhostTx(ghost.address, parseEther("0.25"));
    assert.equal(fund.value, parseEther("0.25") + GHOST_EVM_GAS);
    w.native.set(w.k(ghost.address), fund.value);

    assert.equal((await t.account()).activated, false);
    const dep = await t.depositHype(parseEther("0.25"));
    assert.equal(dep.credited, 25_000_000n - 1_517_013n, "0.25 HYPE less the one-time activation fee");
    assert.equal((await t.account()).activated, true);

    const buy = await t.buyWithHype("@702", await t.available("HYPE"));
    assert.equal(buy.legs[0].pair, "@107");
    assert.equal(buy.legs[0].side, "sell");
    assert.equal(buy.legs[1].pair, "@702");
    assert.equal(buy.legs[1].side, "buy");
    const nvda = await t.available("NVDAX");
    assert.ok(nvda > 0n, "bought the stock");
    // what's left is less than a lot of HYPE and the USDC rounding
    assert.ok((await t.available("HYPE")) < 1_000_000n, "under 0.01 HYPE left");

    const sell = await t.sellToHype("@702", "all");
    assert.equal(sell.legs[0].side, "sell");
    assert.equal(sell.legs[1].pair, "@107");
    const dust = await t.available("NVDAX");
    assert.ok(dust > 0n && dust < 1_000_000n, "the buy's fee leaves less than one lot (0.01) behind");

    // the dust goes out to another address on HyperEVM, as the ERC-20 (18 decimals there)
    const out = await t.withdraw("NVDAX", "all", dest);
    assert.equal(out.arrived, dust * 10n ** 10n);
    assert.ok(out.forwardHash);
    assert.equal(w.erc20.get(`${w.k(NVDA_EVM)}:${w.k(dest)}`), dust * 10n ** 10n);
    assert.equal(await t.available("NVDAX"), 0n);

    // and the HYPE back to the main wallet, less the gas of the forward
    const hype = await t.available("HYPE");
    const back = await t.withdraw("HYPE", "all", main);
    assert.equal(back.arrived, hype * 10n ** 10n);
    assert.ok((w.native.get(w.k(main)) ?? 0n) > 0n);

    // every order and transfer was signed by the ghost itself: no agent, no other key
    assert.equal(w.signers.length, 6);
    assert.ok(w.signers.every((s) => getAddress(s.signer) === ghost.address), JSON.stringify(w.signers));
  });

  it("refuses what can't work, before sending anything", async () => {
    const w = world();
    const acct = privateKeyToAccount(generatePrivateKey());
    const t = createTrader({ account: acct, hc: w.hc, ex: w.ex, evm: w.evmFor(acct), sleep: async () => {}, pollMs: 0, timeoutMs: 50 });
    await assert.rejects(t.sellToHype("@702", "all"), /no NVDAX to sell/);
    await assert.rejects(t.withdraw("NVDAX", 5n), /can't move 5 of NVDAX/);
    await assert.rejects(t.withdraw("USDT", "all"), /no HyperCore token USDT/);
    // USDC never goes to HyperEVM this way: refused before anything is signed
    w.coreOf(acct.address).set("USDC", 200_000_000n);
    await assert.rejects(t.withdraw("USDC", "all"), /USDC doesn't move to HyperEVM/);
    assert.equal(w.signers.length, 0);
    // ...it can go to another HyperCore account instead
    const other = privateKeyToAccount(generatePrivateKey()).address;
    assert.deepEqual(await t.sendOnCore("USDC", "all", other), { sent: 200_000_000n });
    assert.equal(w.coreOf(other).get("USDC"), 200_000_000n);
    assert.equal(await t.available("USDC"), 0n);
    assert.equal(getAddress(w.signers[0].signer), acct.address);
    w.signers.length = 0;
    // a buy below Hyperliquid's $10 minimum fails at the order, and nothing was signed
    w.coreOf(acct.address).set("HYPE", 10_000_000n); // 0.1 HYPE, about $6.6
    await assert.rejects(t.buyWithHype("@702", 10_000_000n), /smallest order is \$10/);
    assert.equal(w.signers.length, 0);
    // a deposit that never shows up times out instead of hanging
    const stuck = createTrader({ account: acct, hc: w.hc, ex: w.ex, evm: { ...w.evmFor(acct), wallet: { sendTransaction: async () => `0x${"cd".repeat(32)}` } as never }, sleep: async () => {}, pollMs: 0, timeoutMs: 30 });
    await assert.rejects(stuck.depositHype(parseEther("0.2")), /timed out waiting for the HYPE on HyperCore/);
  });

  it("reads amounts exactly, cutting (never rounding up) extra decimals", () => {
    assert.equal(toUnits("0.23482987", 8), 23_482_987n);
    assert.equal(toUnits("1.5", 8), 150_000_000n);
    assert.equal(toUnits("0.123456789", 8), 12_345_678n);
    assert.equal(toUnits("7", 2), 700n);
    assert.throws(() => toUnits("-1", 8));
    assert.throws(() => toUnits("1e5", 8));
  });
});
