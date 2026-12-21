/**
 * A maker's own desk (contracts/src/MakerDesk.sol), run from the owner's wallet in the browser: create it, put
 * inventory in, cap what quotes can take out, take it all back, or close it. The command line does the same
 * (ombriq-mcp desk), but needs the owner's private key in a terminal; here the key stays in the wallet.
 *
 * Every action reads the desk's code first (checkMakerDesk): money only ever goes to the published contract.
 */
import { type Abi, concat, encodeAbiParameters, encodeFunctionData, erc20Abi, formatUnits, getAddress, isAddressEqual, parseAbi, parseUnits, zeroAddress, type Address, type Hex } from "viem";
import { MakerDeskAbi } from "../../../backend/src/abi/MakerDesk.ts";
import { assertEscrow, balanceOfAsset, chainName, connectWallet, deskFor, isHyperEvm, publicClient, sendTx, tokenInfo, waitLanded, type TokenInfo } from "./chain.ts";
import { verifyDesk } from "./fill.ts";
import { allMarkets, HYPEREVM_STOCKS, knownToken } from "./tokens.ts";

export interface DeskRow {
  asset: Address;
  symbol: string;
  decimals: number;
  holds: bigint;
  perDay: bigint;
  leftToday: bigint;
}

export interface DeskView {
  address: Address;
  chainId: number;
  owner: Address;
  signer: Address;
  /** the signer is the zero address: no quote of this desk can be filled */
  closed: boolean;
  rows: DeskRow[];
  /** listed tokens the chain didn't answer for: they may be in the desk */
  unread: string[];
}

/** The desk's code is the published MakerDesk on this chain's escrow, or this throws. */
async function assertDesk(address: Address, chainId: number) {
  const { escrow } = await deskFor(chainId);
  if (!escrow) throw new Error("Trading isn't live on this chain yet.");
  const real = await verifyDesk(address, escrow, chainId);
  if (!real.ok) throw new Error(`This isn't a desk on ${chainName(chainId)}: ${real.problem}.`);
}

/** Multicall3, at the same address on Elysium and HyperEVM. */
const MULTICALL3 = "0xcA11bde05977b3631167028862bE2a173976CA11";
const MULTICALL3_ABI = parseAbi(["function getEthBalance(address addr) view returns (uint256)"]);

type Read = { address: Address; abi: Abi; functionName: string; args?: readonly unknown[] };

/**
 * Many reads in one request, null for each that failed. Elysium's node refuses more than a few requests at a time,
 * so a desk's 40-odd facts can't be asked for one by one. Only a chain without Multicall3 (a local one) gets that.
 */
async function readTogether(c: Awaited<ReturnType<typeof publicClient>>, calls: Read[], native: () => Promise<bigint>): Promise<unknown[]> {
  const all = await c.multicall({ contracts: calls as readonly Read[], allowFailure: true, multicallAddress: MULTICALL3, batchSize: 0 });
  if (all.some((r) => r.status === "success")) return all.map((r) => (r.status === "success" ? r.result : null));
  if ((await c.getCode({ address: MULTICALL3 })) !== undefined) return all.map(() => null);
  return Promise.all(calls.map((x) => (x.address === MULTICALL3 ? native() : c.readContract(x)).catch(() => null)));
}

/** What a desk holds and allows, for the chain's pay tokens, its listed markets and any `extra` tokens. */
export async function readDesk(address: Address, chainId: number, extra: Address[] = []): Promise<DeskView> {
  await assertDesk(address, chainId);
  const [c, d] = await Promise.all([publicClient(chainId), deskFor(chainId)]);
  const pay = d.payTokens.map((t) => getAddress(t.address));
  const listed = (isHyperEvm(chainId) ? HYPEREVM_STOCKS : allMarkets()).map((t) => getAddress(t.address));
  const assets = [...new Set([...pay, ...listed, ...extra.map((a) => getAddress(a))])];
  const desk = { address, abi: MakerDeskAbi as Abi };
  const perAsset = assets.map((asset): Read[] => [
    asset === zeroAddress ? { address: MULTICALL3, abi: MULTICALL3_ABI, functionName: "getEthBalance", args: [address] } : { address: asset, abi: erc20Abi, functionName: "balanceOf", args: [address] },
    { ...desk, functionName: "limits", args: [asset] },
    { ...desk, functionName: "leftToday", args: [asset] },
  ]);
  const [facts, tokens] = await Promise.all([
    readTogether(c, [{ ...desk, functionName: "owner" }, { ...desk, functionName: "signer" }, ...perAsset.flat()], () => balanceOfAsset(zeroAddress, address, chainId)),
    Promise.all(
      assets.map((asset) => {
        const known = knownToken(asset);
        return known?.decimals === undefined ? tokenInfo(asset, chainId).catch(() => null) : { symbol: known.symbol, decimals: known.decimals };
      }),
    ),
  ]);
  const [owner, signer] = facts as Address[];
  if (!owner || !signer) throw new Error(`Couldn't read this desk on ${chainName(chainId)}. Try again in a moment.`);
  const all = assets.map((asset, i): DeskRow | string => {
    const t = tokens[i];
    const [holds, limit, leftToday] = facts.slice(2 + i * 3, 5 + i * 3) as [bigint | null, readonly [bigint, ...unknown[]] | null, bigint | null];
    if (!t || holds === null || limit === null || leftToday === null) return t?.symbol ?? asset;
    return { asset, symbol: t.symbol, decimals: t.decimals, holds, perDay: limit[0], leftToday };
  });
  if (!all.some((r) => typeof r !== "string")) throw new Error(`Couldn't read what this desk holds on ${chainName(chainId)}. Try again in a moment.`);
  return { address: getAddress(address), chainId, owner, signer, closed: signer === zeroAddress, rows: all.filter((r) => typeof r !== "string"), unread: all.filter((r) => typeof r === "string") };
}

/** Can quotes be filled out of this row now, and if not, what is missing? */
export function rowState(d: Pick<DeskView, "closed">, r: Pick<DeskRow, "holds" | "perDay" | "leftToday">): "ready" | "closed" | "empty" | "no limit" | "used up" {
  if (r.holds === 0n) return "empty";
  if (d.closed) return "closed";
  if (r.perDay === 0n) return "no limit";
  return r.leftToday === 0n ? "used up" : "ready";
}

/** A typed amount in base units; throws in words when it isn't one. Zero only where it means something (a limit). */
export function amountOf(text: string, t: Pick<TokenInfo, "symbol" | "decimals">, zeroOk = false): bigint {
  const s = text.trim();
  if (!/^\d+(\.\d+)?$/.test(s)) {
    // "1,5" is 1.5 in some places and 15 in others: never guess
    throw new Error(`Enter an amount of ${t.symbol} in digits, with a dot for decimals and no commas.`);
  }
  if ((s.split(".")[1]?.length ?? 0) > t.decimals) throw new Error(`${t.symbol} has ${t.decimals} decimals: use fewer digits.`);
  const n = parseUnits(s, t.decimals);
  if (n === 0n && !zeroOk) throw new Error(`Enter an amount of ${t.symbol} above 0.`);
  return n;
}

type Row = Pick<DeskRow, "asset" | "symbol" | "decimals">;
export type DeskAction =
  | { do: "withdraw"; row: Row; amount: bigint }
  /** what puts funds within a quote's reach names the signer the owner has agreed to */
  | { do: "fund" | "limit"; row: Row; amount: bigint; signer: Address }
  | { do: "signer"; signer: Address };

/** Run one action from the connected wallet and wait until it has run on the desk's chain. */
export async function runDesk(desk: Address, chainId: number, a: DeskAction): Promise<Hex> {
  await assertDesk(desk, chainId);
  const [{ wallet, account }, c] = await Promise.all([connectWallet(chainId), publicClient(chainId)]);
  const owner = (await c.readContract({ address: desk, abi: MakerDeskAbi, functionName: "owner" })) as Address;
  // funding is refused from other wallets too: only the owner could ever take it back out
  if (!isAddressEqual(owner, account)) throw new Error(`Connect the desk's owner wallet (${owner}). This one is ${account}. Nothing was sent.`);
  if (a.do === "fund" || a.do === "limit") {
    const now = (await c.readContract({ address: desk, abi: MakerDeskAbi, functionName: "signer" })) as Address;
    if (!isAddressEqual(now, a.signer)) throw new Error(`This desk's quotes are signed by ${now}, not by ${a.signer}. Nothing was sent.`);
  }

  let tx: { to: Address; data: Hex; value?: bigint };
  if (a.do === "signer") {
    tx = { to: desk, data: encodeFunctionData({ abi: MakerDeskAbi, functionName: "setSigner", args: [a.signer] }) };
  } else if (a.do === "limit") {
    tx = { to: desk, data: encodeFunctionData({ abi: MakerDeskAbi, functionName: "setLimit", args: [a.row.asset, a.amount] }) };
  } else {
    const { asset, symbol, decimals } = a.row;
    const from = a.do === "fund" ? account : desk;
    const has = await balanceOfAsset(asset, from, chainId);
    if (has < a.amount) throw new Error(`${a.do === "fund" ? "This wallet" : "The desk"} holds ${formatUnits(has, decimals)} ${symbol}, less than that. Nothing was sent.`);
    if (a.do === "withdraw") tx = { to: desk, data: encodeFunctionData({ abi: MakerDeskAbi, functionName: "withdraw", args: [asset, a.amount, account] }) };
    else if (asset === zeroAddress) tx = { to: desk, data: "0x", value: a.amount };
    else tx = { to: asset, data: encodeFunctionData({ abi: erc20Abi, functionName: "transfer", args: [desk, a.amount] }) };
  }
  // try it out first, so a transaction that can't work never reaches the wallet
  await c.call({ account, to: tx.to, data: tx.data, value: tx.value ?? 0n });
  const hash = await sendTx(wallet, tx);
  await landed(c, hash, chainId);
  return hash;
}

async function landed(c: Awaited<ReturnType<typeof publicClient>>, hash: Hex, chainId: number) {
  const rc = await waitLanded(c, hash);
  if (rc.status !== "success") throw new Error(`The transaction ran but reverted on ${chainName(chainId)} (${hash}). Nothing changed.`);
  return rc;
}

/** Create a desk owned by the connected wallet, whose quotes `signer` signs. Neither is asked for a key. */
export async function createDesk(chainId: number, signer: Address): Promise<{ desk: Address; hash: Hex }> {
  const { escrow } = await deskFor(chainId);
  if (!escrow) throw new Error("Trading isn't live on this chain yet.");
  await assertEscrow(escrow);
  const [{ wallet, account }, c, { MAKER_DESK_BYTECODE }] = await Promise.all([connectWallet(chainId), publicClient(chainId), import("../../../backend/src/maker-desk-bytecode.ts")]);
  const args = encodeAbiParameters([{ type: "address" }, { type: "address" }, { type: "address" }], [escrow, account, signer]);
  const hash = await sendTx(wallet, { data: concat([MAKER_DESK_BYTECODE as Hex, args]) });
  const rc = await landed(c, hash, chainId);
  if (!rc.contractAddress) throw new Error(`The transaction made no contract (${hash}).`);
  const desk = getAddress(rc.contractAddress);
  await assertDesk(desk, chainId);
  return { desk, hash };
}

// ─────────────────────────── the desks this browser knows ───────────────────────────

/**
 * Anyone can create a desk that names somebody else as its owner and themselves as its signer, and send the owner a
 * link to it: whatever the owner put in would go to that signer's quotes. So being the owner proves nothing. A desk
 * is known here once its signer was chosen in this browser, or typed in and matched against the chain.
 */
export interface SavedDesk {
  address: Address;
  chainId: number;
  /** the signer the owner agreed to */
  signer: Address;
  /** every signer it is known to have had: naming one again makes its unexpired prices good again */
  signers: Address[];
}
const KEY = "ombriq.desks";

export function savedDesks(): SavedDesk[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "[]") as SavedDesk[];
    return Array.isArray(v) ? v.filter((d) => typeof d?.address === "string" && typeof d?.chainId === "number" && typeof d?.signer === "string" && Array.isArray(d?.signers)) : [];
  } catch {
    return [];
  }
}

const isDesk = (d: { address: Address; chainId: number }) => (x: SavedDesk) => x.address === d.address && x.chainId === d.chainId;
export const savedDesk = (d: { address: Address; chainId: number }): SavedDesk | null => savedDesks().find(isDesk(d)) ?? null;

/** Remember that the owner agreed to this signer for this desk. */
export function saveDesk(a: { address: Address; chainId: number; signer: Address }) {
  const before = savedDesk(a);
  const d: SavedDesk = { address: a.address, chainId: a.chainId, signer: a.signer, signers: [...new Set([...(before?.signers ?? []), a.signer])] };
  const rest = savedDesks().filter((x) => !isDesk(a)(x));
  try {
    localStorage.setItem(KEY, JSON.stringify([d, ...rest].slice(0, 12)));
  } catch {
    // private mode: the address in the page's link still opens it
  }
}
