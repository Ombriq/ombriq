/** A small simulated HyperCore + HyperEVM for tests (see test/hypercore-trader.test.ts). */
import assert from "node:assert/strict";
import { decodeFunctionData, erc20Abi, recoverTypedDataAddress, serializeSignature, zeroAddress, type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { createExchange } from "../../src/hypercore/exchange.ts";
import { createHyperCore, parseSpotMeta } from "../../src/hypercore/market.ts";
import { actionHash, USER_SIGNED_TYPES } from "../../src/hypercore/signing.ts";
import { toUnits } from "../../src/hypercore/trader.ts";
import { HYPE_SYSTEM_ADDRESS, systemAddress } from "../../src/hypercore/transfers.ts";

export const META = {
  tokens: [
    { name: "USDC", index: 0, tokenId: "0x6d1e7cde53ba9467b783cb7c530ce054", szDecimals: 8, weiDecimals: 8, evmContract: { address: "0x6b9e773128f453f5c2c60935ee2de2cbc5390a24", evm_extra_wei_decimals: -2 } },
    { name: "HYPE", index: 150, tokenId: "0x0d01dc56dcaaca66ad901c959b4011ec", szDecimals: 2, weiDecimals: 8, evmContract: null },
    { name: "NVDAX", index: 845, tokenId: "0x8e3a7531199e3f0d6e616a1f9edae9a3", szDecimals: 2, weiDecimals: 8, evmContract: { address: "0xa8ddb5cd96b5222afe198316e9a57caa642850d5", evm_extra_wei_decimals: 10 } },
  ],
  universe: [
    { tokens: [150, 0], name: "@107", index: 107 },
    { tokens: [845, 0], name: "@702", index: 702 },
  ],
};
const meta = parseSpotMeta(META);
export const NVDA_EVM = meta.tokens.get("NVDAX")!.evm!.address;
const FEE = 0.0007;
export const ACTIVATION = 1_517_013n; // 0.01517013 HYPE, as charged on mainnet
const BOOKS: Record<string, { bid: number; ask: number }> = { "@107": { bid: 65.9, ask: 66.0 }, "@702": { bid: 153.3, ask: 153.4 } };

/** A tiny HyperCore + HyperEVM. Amounts in base units: 8 decimals on HyperCore, the ERC-20's own on HyperEVM. */
export function world() {
  const core = new Map<string, Map<string, bigint>>();
  const activated = new Set<string>();
  const native = new Map<string, bigint>();
  const erc20 = new Map<string, bigint>(); // `${token}:${holder}`
  const signers: { kind: string; signer: Address }[] = [];
  const k = (a: string) => a.toLowerCase();
  const coreOf = (a: string) => core.get(k(a)) ?? core.set(k(a), new Map()).get(k(a))!;
  const addCore = (a: string, coin: string, d: bigint) => {
    const m = coreOf(a);
    const v = (m.get(coin) ?? 0n) + d;
    if (v < 0n) throw new Error(`insufficient ${coin}`);
    m.set(coin, v);
  };
  const credit = (who: string, coin: string, wei: bigint) => {
    // the first deposit into a new account pays its activation, in HYPE (taken from HYPE, else from what arrives)
    if (!activated.has(k(who))) {
      activated.add(k(who));
      if (coin === "HYPE") wei -= ACTIVATION;
    }
    addCore(who, coin, wei);
  };
  const fmt = (wei: bigint) => {
    const s = wei.toString().padStart(9, "0");
    return `${s.slice(0, -8)}.${s.slice(-8)}`;
  };
  const toWei = (x: number) => BigInt(Math.floor(x * 1e8));

  const hc = createHyperCore(async (_url, body: any) => {
    if (body.type === "spotMeta") return META;
    if (body.type === "l2Book") {
      const b = BOOKS[body.coin];
      return { time: 1, levels: [[{ px: String(b.bid), sz: "100000" }], [{ px: String(b.ask), sz: "100000" }]] };
    }
    if (body.type === "spotClearinghouseState") return { balances: [...coreOf(body.user)].filter(([, v]) => v > 0n).map(([coin, v]) => ({ coin, token: 0, total: fmt(v), hold: "0.0" })) };
    if (body.type === "userNonFundingLedgerUpdates") return activated.has(k(body.user)) ? [{ delta: { type: "accountActivationGas" } }] : [];
    throw new Error(`unexpected info ${body.type}`);
  });

  const ex = createExchange(async (body: any) => {
    const { action, nonce, signature } = body;
    const sig = serializeSignature({ r: signature.r, s: signature.s, v: BigInt(signature.v) });
    if (action.type === "order") {
      const signer = await recoverTypedDataAddress({
        domain: { name: "Exchange", version: "1", chainId: 1337, verifyingContract: zeroAddress },
        types: { Agent: [{ name: "source", type: "string" }, { name: "connectionId", type: "bytes32" }] },
        primaryType: "Agent",
        message: { source: "a", connectionId: actionHash(action, null, nonce) },
        signature: sig,
      });
      signers.push({ kind: "order", signer });
      const o = action.orders[0];
      const pair = o.a === 10107 ? "@107" : "@702";
      const base = pair === "@107" ? "HYPE" : "NVDAX";
      const px = o.b ? BOOKS[pair].ask : BOOKS[pair].bid;
      if (o.b ? px > Number(o.p) : px < Number(o.p)) return { status: "ok", response: { type: "order", data: { statuses: [{ error: "Order could not immediately match" }] } } };
      const sz = Number(o.s);
      if (sz * px < 10) return { status: "ok", response: { type: "order", data: { statuses: [{ error: "Order must have minimum value of $10." }] } } };
      if (o.b) {
        addCore(signer, "USDC", -toWei(sz * px));
        addCore(signer, base, toWei(sz * (1 - FEE)));
      } else {
        addCore(signer, base, -toWei(sz));
        addCore(signer, "USDC", toWei(sz * px * (1 - FEE)));
      }
      return { status: "ok", response: { type: "order", data: { statuses: [{ filled: { totalSz: o.s, avgPx: String(px), oid: 1 } }] } } };
    }
    if (action.type === "spotSend") {
      const fields = USER_SIGNED_TYPES["HyperliquidTransaction:SpotSend"];
      const signer = await recoverTypedDataAddress({
        domain: { name: "HyperliquidSignTransaction", version: "1", chainId: Number(BigInt(action.signatureChainId)), verifyingContract: zeroAddress },
        types: { "HyperliquidTransaction:SpotSend": fields as never },
        primaryType: "HyperliquidTransaction:SpotSend",
        message: { ...action, time: BigInt(action.time) },
        signature: sig,
      });
      signers.push({ kind: "spotSend", signer });
      const coin = action.token.split(":")[0];
      const wei = toUnits(action.amount, 8);
      addCore(signer, coin, -wei);
      const system = action.destination === HYPE_SYSTEM_ADDRESS.toLowerCase() || action.destination.startsWith("0x20000000000000000000000000000000");
      if (!system) {
        addCore(action.destination, coin, wei);
        return { status: "ok", response: { type: "default" } };
      }
      // to its system address: credited on HyperEVM, to the sender
      if (coin === "HYPE") {
        assert.equal(action.destination, HYPE_SYSTEM_ADDRESS.toLowerCase());
        native.set(k(signer), (native.get(k(signer)) ?? 0n) + wei * 10n ** 10n);
      } else {
        assert.equal(action.destination, systemAddress(845).toLowerCase());
        const key = `${k(NVDA_EVM)}:${k(signer)}`;
        erc20.set(key, (erc20.get(key) ?? 0n) + wei * 10n ** 10n);
      }
      return { status: "ok", response: { type: "default" } };
    }
    throw new Error(`unexpected action ${action.type}`);
  });

  const GAS = 21_000n * 1_000_000_000n; // what each HyperEVM transaction costs here
  const evmFor = (account: ReturnType<typeof privateKeyToAccount>) => ({
    public: {
      getBalance: async ({ address }: { address: Address }) => native.get(k(address)) ?? 0n,
      readContract: async ({ address, args }: { address: Address; args: [Address] }) => erc20.get(`${k(address)}:${k(args[0])}`) ?? 0n,
      waitForTransactionReceipt: async () => ({ status: "success" }),
      getGasPrice: async () => 1_000_000_000n,
    } as never,
    wallet: {
      sendTransaction: async ({ to, data, value }: { to: Address; data?: Hex; value?: bigint }) => {
        const me = account.address;
        const spend = (value ?? 0n) + GAS;
        if ((native.get(k(me)) ?? 0n) < spend) throw new Error("insufficient HYPE for gas");
        native.set(k(me), (native.get(k(me)) ?? 0n) - spend);
        if (k(to) === k(HYPE_SYSTEM_ADDRESS)) credit(me, "HYPE", value! / 10n ** 10n);
        else if (data && data !== "0x") {
          const call = decodeFunctionData({ abi: erc20Abi, data });
          const [dest, amt] = call.args as [Address, bigint];
          const from = `${k(to)}:${k(me)}`;
          erc20.set(from, (erc20.get(from) ?? 0n) - amt);
          if (k(dest) === k(systemAddress(845))) credit(me, "NVDAX", amt / 10n ** 10n);
          else erc20.set(`${k(to)}:${k(dest)}`, (erc20.get(`${k(to)}:${k(dest)}`) ?? 0n) + amt);
        } else native.set(k(to), (native.get(k(to)) ?? 0n) + (value ?? 0n));
        return `0x${"ab".repeat(32)}` as Hex;
      },
    } as never,
  });
  return { hc, ex, native, erc20, core, signers, evmFor, fmt, k, coreOf };
}
