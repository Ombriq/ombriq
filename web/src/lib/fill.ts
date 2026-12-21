/**
 * "Fill now": settle a maker's firm quote in one transaction (backend/src/firm.ts, contracts/src/MakerDesk.sol).
 *
 * Before the wallet is asked for anything, the escrow and the maker's desk are checked against the published code,
 * the desk is asked whether it would fill this quote now, and the whole transaction is tried out against the chain.
 */
import { BaseError, ContractFunctionRevertedError, encodeFunctionData, erc20Abi, getAddress, zeroAddress, type Address, type Hex } from "viem";
import { MakerDeskAbi } from "../../../backend/src/abi/MakerDesk.ts";
import { checkReader } from "../../../backend/src/escrow-check.ts";
import { checkMakerDesk, deskTerms, fillKeyOf, firmProblem, permitArg, permitTypedData, quoteDigest, quoteSigner, signTake, type MakerDeskCheck, type SignedFirm } from "../../../backend/src/firm.ts";
import { OtcEscrowAbi } from "../abi/OtcEscrow.ts";
import { api } from "./api.ts";
import { assertEscrow, balanceOfAsset, chainName, connectWallet, deskFor, ensureAllowance, publicClient, sendTx, waitLanded } from "./chain.ts";
import { referral } from "./store.ts";

/** With less time than this left on a price, a fill may land too late: wait for the maker's next one. */
export const MIN_FILL_SECONDS = 60;

export const secondsLeft = (f: SignedFirm, now = Math.floor(Date.now() / 1000)) => Number(f.quote.deadline) - now;

const deskChecks = new Map<string, Promise<MakerDeskCheck>>();
/** Is this really a maker's desk on Ombriq's escrow? Read from the chain's public nodes, like verifyEscrow; a verdict is kept. */
export function verifyDesk(desk: Address, escrow: Address, chainId: number): Promise<MakerDeskCheck> {
  const k = `${chainId}:${desk.toLowerCase()}:${escrow.toLowerCase()}`;
  let p = deskChecks.get(k);
  if (!p) {
    p = publicClient(chainId).then((local) => checkMakerDesk(checkReader(chainId, local), desk, escrow));
    deskChecks.set(k, p);
    p.catch(() => deskChecks.delete(k));
  }
  return p;
}

export interface FirmCheck {
  /** a real desk, and it would fill this now */
  ok: boolean;
  problem: string | null;
  /** what the seller is left with after the escrow's fee, in the pay token */
  proceeds: bigint | null;
  /** who signed the quote for the desk, to name a listed maker; null when it isn't the desk's signer. Never the desk's
   *  owner: anyone can make a desk that names somebody else as its owner. */
  signer: Address | null;
}

/** What a firm quote is worth right now, for the quotes list. Throws only when the chain can't be read. */
export async function checkFirm(f: SignedFirm, chainId: number): Promise<FirmCheck> {
  const { escrow } = await deskFor(chainId);
  if (!escrow) return { ok: false, problem: "trading isn't live on this chain yet", proceeds: null, signer: null };
  const real = await verifyDesk(f.desk, escrow, chainId);
  if (!real.ok) return { ok: false, problem: "this isn't a real maker's desk", proceeds: null, signer: null };
  const c = await publicClient(chainId);
  const [problem, settle, signedBy, signer] = await Promise.all([
    firmProblem(c, f),
    c.readContract({ address: escrow, abi: OtcEscrowAbi, functionName: "quoteSettlement", args: [deskTerms(chainId, f.desk, f.quote, f.desk, zeroAddress)] }).catch(() => null),
    quoteSigner(chainId, f),
    c.readContract({ address: f.desk, abi: MakerDeskAbi, functionName: "signer" }),
  ]);
  return { ok: problem === null, problem, proceeds: settle ? settle[2] : null, signer: signedBy && signedBy === signer ? signer : null };
}

/** Why a try-out failed, in words. */
function reason(e: unknown): string {
  const r = e instanceof BaseError ? e.walk((x) => x instanceof ContractFunctionRevertedError) : null;
  const name = r instanceof ContractFunctionRevertedError ? r.data?.errorName : undefined;
  if (name === "FeeOnTransfer") return "This token takes a cut on transfers, so it can't be traded this way.";
  if (name === "BadReferrer") return "The referral link you came with names your own wallet. Open the request without it.";
  return (e as { shortMessage?: string }).shortMessage ?? (e as Error).message;
}

// ─────────────────────────── a fill on its way ───────────────────────────
// Kept in this browser from the moment the wallet sends it, so closing the page doesn't lose track of it.

interface Pending {
  rfqId: string;
  quoteId: string;
  hash: Hex;
  chainId: number;
  at: number;
}
const KEY = "ombriq.fills";
const readPending = (): Pending[] => {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? "[]") as Pending[];
  } catch {
    return [];
  }
};
const writePending = (v: Pending[]) => {
  try {
    localStorage.setItem(KEY, JSON.stringify(v.slice(-50)));
  } catch {
    // storage unavailable: the maker's side reports the fill too
  }
};

/** The fill this browser sent for a request and hasn't seen the end of, if any. */
export const pendingFill = (rfqId: string) => readPending().find((p) => p.rfqId === rfqId && Date.now() - p.at < 86_400_000) ?? null;

/** Wait for a sent fill to land and record it. Returns its transaction, or throws when it didn't go through. */
export async function finishFill(p: Pending, manageToken: string): Promise<Hex> {
  const c = await publicClient(p.chainId);
  const rc = await waitLanded(c, p.hash).catch((e: Error) => {
    if (/timed? ?out/i.test(e.message)) throw new Error("Your fill is still on its way. Leave this page open or come back later: it settles completely or not at all, and this page will show which.");
    throw e;
  });
  const forget = () => writePending(readPending().filter((x) => x.hash !== p.hash));
  if (rc.status !== "success") {
    forget();
    throw new Error("The fill didn't go through: the price ran out or was already taken before it landed. You kept everything except the gas.");
  }
  for (let i = 0; ; i++) {
    try {
      await api.reportFilled(p.rfqId, manageToken, p.quoteId, p.hash);
      break;
    } catch (e) {
      // it settled on chain whatever happens here; the maker's side reports it as well
      if (i === 3) {
        console.warn("couldn't record the fill:", (e as Error).message);
        return p.hash;
      }
      await new Promise((r) => setTimeout(r, 2000 * (i + 1)));
    }
  }
  forget();
  return p.hash;
}

export type FillStep = "check" | "approve" | "sign" | "send" | "landing";

/** Fill a quote from the connected wallet. Everything settles in the last transaction, or nothing does. */
export async function fillNow(a: { rfqId: string; quoteId: string; manageToken: string; boxSecret: Uint8Array; firm: SignedFirm; chainId: number; to?: Address; onStep: (s: FillStep) => void }): Promise<Hex> {
  const { firm: f, chainId } = a;
  a.onStep("check");
  const { escrow } = await deskFor(chainId);
  if (!escrow) throw new Error("Trading isn't live on this chain yet.");
  const [{ wallet, account }, c] = await Promise.all([connectWallet(chainId), publicClient(chainId)]);
  await assertEscrow(escrow);
  const real = await verifyDesk(f.desk, escrow, chainId);
  if (!real.ok) throw new Error(`Stopped: ${real.address} isn't a real maker's desk (${real.problem}). Nothing was signed.`);

  const stillGood = async () => {
    const problem = await firmProblem(c, f);
    if (problem) throw new Error(`Can't fill it now: ${problem}. Nothing was paid.`);
    if (secondsLeft(f) < MIN_FILL_SECONDS) throw new Error("This price is about to run out. A fresh one is on its way; try again in a moment. Nothing was paid.");
  };
  await stillGood();

  const [asset, need] = f.quote.deskSells ? [f.quote.payToken, f.quote.price] : [f.quote.token, f.quote.amount];
  if ((await balanceOfAsset(asset, account, chainId)) < need) throw new Error(`This wallet doesn't hold enough on ${chainName(chainId)} to fill it.`);

  const to = a.to ?? account;
  const ref = referral();
  const referrer = ref && ![account, to, f.desk].some((x) => x.toLowerCase() === ref.toLowerCase()) ? getAddress(ref) : zeroAddress;
  // the request's own key says who fills and who is paid, so a copy of the pending transaction is worth nothing
  const keySig = await signTake(fillKeyOf(a.boxSecret), chainId, f.desk, { quote: quoteDigest(chainId, f.desk, f.quote), taker: account, to, referrer });
  const take = { to, referrer, keySig };
  const value = asset === zeroAddress ? need : 0n;
  let call: { functionName: "fill" | "fillWithPermit"; args: readonly unknown[] } = { functionName: "fill", args: [f.quote, f.sig, take] };
  const tryOut = (x: typeof call) => c.simulateContract({ account, address: f.desk, abi: MakerDeskAbi, value, ...x } as never);

  if (asset !== zeroAddress && (await c.readContract({ address: asset, abi: erc20Abi, functionName: "allowance", args: [account, f.desk] })) < need) {
    // a token with permits needs a signature instead of an approval transaction
    let permitted = false;
    const msg = await permitTypedData(c, { chainId, token: asset, owner: account, spender: f.desk, value: need, deadline: f.quote.deadline }).catch(() => null);
    if (msg) {
      a.onStep("sign");
      const sig = (await wallet.signTypedData({ account: wallet.account, ...msg } as never)) as Hex;
      const withPermit: typeof call = { functionName: "fillWithPermit", args: [f.quote, f.sig, take, permitArg(sig, f.quote.deadline)] };
      permitted = await tryOut(withPermit).then(
        () => true,
        () => false,
      );
      if (permitted) call = withPermit;
    }
    if (!permitted) {
      a.onStep("approve");
      // exactly this fill's amount, to a contract that only takes tokens from whoever calls it
      await ensureAllowance(wallet, c, asset, f.desk, need);
    }
    await stillGood();
  }

  a.onStep("send");
  await tryOut(call).catch((e) => {
    throw new Error(`Can't fill it now: ${reason(e)} Nothing was paid.`);
  });
  const hash = await sendTx(wallet, { to: f.desk, data: encodeFunctionData({ abi: MakerDeskAbi, ...call } as never), value });
  const p: Pending = { rfqId: a.rfqId, quoteId: a.quoteId, hash, chainId, at: Date.now() };
  writePending([...readPending(), p]);
  a.onStep("landing");
  return finishFill(p, a.manageToken);
}
