/**
 * Ghost swaps against a fork of Elysium mainnet (anvil --fork-url): the web app's own swap code, Montra's real
 * registry, LaunchLens, LaunchRouter and launch pools. Buys a HYPE-paired launch from a one-time wallet, sells
 * part of it back, buys a KNTQ-paired launch, trades a tokenized stock in its pinned HYPE pool, and checks the
 * minimum protects the trade.
 * Skips when anvil is missing or Elysium's RPC can't be reached.
 */
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { after, before, describe, it } from "node:test";
import { createPublicClient, createWalletClient, defineChain, erc20Abi, http, parseEther, stringToHex, zeroAddress, type Address, type PublicClient } from "viem";
import { privateKeyToAccount, generatePrivateKey } from "viem/accounts";
import { MontraRegistryAbi } from "../src/abi/Montra.ts";
import { MARKETS } from "../src/markets.ts";
import { balanceOf, ghostSend, ghostSwap, launchPool, legs, minOutOf, quote } from "../../web/src/lib/ghostswap.ts";

const ELYSIUM_RPC = process.env.ELYSIUM_RPC ?? "https://rpc.elysium.kinetiq.xyz";
const PORT = 8623;
const RPC = `http://127.0.0.1:${PORT}`;
const REGISTRY = "0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7";
const LIQUIDV = "0xd12609Ddb1CD18280C7C14fB2CB5091CFEa37f2D"; // HYPE-paired
const MONTRA = "0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327"; // KNTQ-paired
const KNTQ = "0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0";

const hasAnvil = spawnSync("anvil", ["--version"]).status === 0;
let anvil: ChildProcess | undefined;
let reachable = false;
let pc: PublicClient;
let router: Address;
let lens: Address;

const chain = defineChain({ id: 99901, name: "Elysium fork", nativeCurrency: { name: "HYPE", symbol: "HYPE", decimals: 18 }, rpcUrls: { default: { http: [RPC] } } });

before(async () => {
  if (!hasAnvil) return;
  anvil = spawn("anvil", ["--fork-url", ELYSIUM_RPC, "--port", String(PORT), "--silent"], { stdio: "ignore" });
  pc = createPublicClient({ chain, transport: http(RPC) }) as PublicClient;
  for (let i = 0; i < 100; i++) {
    try {
      if ((await pc.getChainId()) === 99901) {
        reachable = true;
        break;
      }
    } catch {
      await new Promise((r) => setTimeout(r, 300));
    }
  }
  if (!reachable) return;
  const get = (k: string) => pc.readContract({ address: REGISTRY, abi: MontraRegistryAbi, functionName: "get", args: [stringToHex(k, { size: 32 })] });
  [router, lens] = await Promise.all([get("router"), get("lens")]);
});

after(() => anvil?.kill());

function newGhost() {
  const account = privateKeyToAccount(generatePrivateKey());
  const ghost = createWalletClient({ chain, account, transport: http(RPC) });
  return { account, ghost };
}
const wait = (hash: `0x${string}`) => pc.waitForTransactionReceipt({ hash });

describe("ghost swap on a fork of Elysium mainnet", { skip: !hasAnvil && "anvil missing" }, () => {
  it("buys a HYPE-paired launch from a one-time wallet, then sells part of it back", async (t) => {
    if (!reachable) return t.skip("Elysium RPC unreachable");
    const { account, ghost } = newGhost();
    // the main wallet's funding transfer: 1 HYPE to spend plus gas
    await pc.request({ method: "anvil_setBalance" as never, params: [account.address, `0x${parseEther("1.01").toString(16)}`] as never });

    const pool = await launchPool(pc, lens, LIQUIDV);
    assert.equal(pool.pair, "0x0000000000000000000000000000000000000000", "LiquidV trades against HYPE");
    const amountIn = parseEther("1");
    const q = await quote(pc, router, pool, "buy", amountIn);
    assert.ok(q > 0n);
    await ghostSwap({ client: pc, ghost, router, pool, side: "buy", amountIn, minOut: minOutOf(q, 100), wait });
    const got = await balanceOf(pc, LIQUIDV, account.address);
    assert.ok(got >= minOutOf(q, 100), `bought ${got}, quoted ${q}`);

    // sell half back: the ghost approves the router once, then swaps
    const hype0 = await balanceOf(pc, "0x0000000000000000000000000000000000000000", account.address);
    const sell = got / 2n;
    const q2 = await quote(pc, router, pool, "sell", sell);
    await ghostSwap({ client: pc, ghost, router, pool, side: "sell", amountIn: sell, minOut: minOutOf(q2, 100), wait });
    assert.equal(await balanceOf(pc, LIQUIDV, account.address), got - sell);
    assert.ok((await balanceOf(pc, "0x0000000000000000000000000000000000000000", account.address)) > hype0, "HYPE came back");

    // and move the rest out to any address
    const out = privateKeyToAccount(generatePrivateKey()).address;
    await ghostSend({ client: pc, ghost, asset: LIQUIDV, to: out, amount: got - sell, wait });
    assert.equal(await balanceOf(pc, LIQUIDV, out), got - sell);
  });

  it("buys a KNTQ-paired launch, approving KNTQ for the router", async (t) => {
    if (!reachable) return t.skip("Elysium RPC unreachable");
    const { account, ghost } = newGhost();
    await pc.request({ method: "anvil_setBalance" as never, params: [account.address, `0x${parseEther("0.01").toString(16)}`] as never });
    // fund the ghost with KNTQ from a holder (the funding transfer from the main wallet)
    const whale = (await pc.readContract({ address: KNTQ, abi: erc20Abi, functionName: "balanceOf", args: [MONTRA] })) > 0n ? MONTRA : null;
    const pool = await launchPool(pc, lens, MONTRA);
    assert.equal(pool.pair.toLowerCase(), KNTQ.toLowerCase(), "MONTRA trades against KNTQ");
    const holder = whale ?? (pool.key.hooks as Address); // the pool's hook holds KNTQ
    await pc.request({ method: "anvil_impersonateAccount" as never, params: [holder] as never });
    await pc.request({ method: "anvil_setBalance" as never, params: [holder, `0x${parseEther("1").toString(16)}`] as never });
    const impersonated = createWalletClient({ chain, account: holder, transport: http(RPC) });
    await wait(await impersonated.writeContract({ address: KNTQ, abi: erc20Abi, functionName: "transfer", args: [account.address, parseEther("50")] }));

    const amountIn = parseEther("50");
    assert.equal(legs(pool, "buy").tokenIn.toLowerCase(), KNTQ.toLowerCase());
    const q = await quote(pc, router, pool, "buy", amountIn);
    await ghostSwap({ client: pc, ghost, router, pool, side: "buy", amountIn, minOut: minOutOf(q, 100), wait });
    assert.ok((await balanceOf(pc, MONTRA, account.address)) >= minOutOf(q, 100));
    assert.equal(await balanceOf(pc, KNTQ, account.address), 0n);
  });

  it("buys and sells a tokenized stock in its pinned HYPE pool through the same router", async (t) => {
    if (!reachable) return t.skip("Elysium RPC unreachable");
    const { account, ghost } = newGhost();
    await pc.request({ method: "anvil_setBalance" as never, params: [account.address, `0x${parseEther("1.01").toString(16)}`] as never });
    const nvda = MARKETS.find((m) => m.symbol === "wNVDAx")!;
    // the pool the API's /token/{address}/pool serves for it: native HYPE (currency0) against the stock
    const pool = { token: nvda.address, pair: zeroAddress, key: nvda.pool!, buyZeroForOne: true };
    const q = await quote(pc, router, pool, "buy", parseEther("1"));
    assert.ok(q > 0n);
    await ghostSwap({ client: pc, ghost, router, pool, side: "buy", amountIn: parseEther("1"), minOut: minOutOf(q, 100), wait });
    const got = await balanceOf(pc, nvda.address, account.address);
    assert.ok(got >= minOutOf(q, 100), `bought ${got} wNVDAx, quoted ${q}`);
    // sell half back: approve the router, swap, HYPE returns
    const hype0 = await balanceOf(pc, zeroAddress, account.address);
    const q2 = await quote(pc, router, pool, "sell", got / 2n);
    await ghostSwap({ client: pc, ghost, router, pool, side: "sell", amountIn: got / 2n, minOut: minOutOf(q2, 100), wait });
    assert.equal(await balanceOf(pc, nvda.address, account.address), got - got / 2n);
    assert.ok((await balanceOf(pc, zeroAddress, account.address)) - hype0 >= minOutOf(q2, 100) - parseEther("0.001"), "HYPE came back, less gas");
  });

  it("refuses a swap below its minimum, and a token that isn't a Montra launch", async (t) => {
    if (!reachable) return t.skip("Elysium RPC unreachable");
    const { account, ghost } = newGhost();
    await pc.request({ method: "anvil_setBalance" as never, params: [account.address, `0x${parseEther("1").toString(16)}`] as never });
    const pool = await launchPool(pc, lens, LIQUIDV);
    const q = await quote(pc, router, pool, "buy", parseEther("0.5"));
    await assert.rejects(ghostSwap({ client: pc, ghost, router, pool, side: "buy", amountIn: parseEther("0.5"), minOut: q * 2n, wait }));
    assert.equal(await balanceOf(pc, LIQUIDV, account.address), 0n);
    await assert.rejects(launchPool(pc, lens, KNTQ), /Not a Montra launch/);
  });
});
