import { useEffect, useRef, useState } from "react";
import { type Address, type Hex } from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { OtcEscrowAbi } from "../abi/OtcEscrow.ts";
import {
  balanceOf,
  buyerDeposit,
  dealState,
  deskOfEscrow,
  explorerAddr,
  fundGhost,
  ghostDeposit,
  ghostSupported,
  NO_GHOST,
  publicClient,
  refund,
  sellerDeposit,
  tokenInfo,
  type Terms,
  type TokenInfo,
  explorerTx,
} from "../lib/chain.ts";
import { Copy, Err, fmtAmount, fmtLeft, Link, Pill, short, useAction, useNow, usePoll } from "../lib/ui.tsx";
import { api } from "../lib/api.ts";
import { Exposure, rememberFunding } from "./Exposure.tsx";
import { toast } from "../lib/toast.tsx";
import { boxFor, claimLocked, lockedDealProblems, payLocked, readPosition, reclaimLocked, type DealLock } from "../lib/locked.ts";
import { useAccount } from "wagmi";

const day = (unix: number) => new Date(unix * 1000).toUTCString().slice(5, 16);

/** The terms as the tuple an explorer's "Write contract → refund" field expects. */
const termsTuple = (t: Terms) =>
  `[${[t.buyer, t.seller, t.token, t.amount, t.payToken, t.price, t.sellerPayout, t.referrer, t.relayerFee, t.deadline, t.salt].map(String).join(",")}]`;

const DONE = {
  buy: { title: "Payment locked", body: "Your payment is in the escrow. It settles when the seller deposits." },
  sell: { title: "Tokens deposited", body: "Your tokens are in the escrow." },
  fund: { title: "One-time wallet funded", body: "Next: the gasless deposit once the buyer has paid." },
  ghost: { title: "Deposited via the relayer", body: "The relayer paid the gas." },
  refund: { title: "Deposits refunded", body: "Each side got back what it put in." },
  claim: { title: "Unlocked tokens sent", body: "What has unlocked so far is in your wallet." },
} as const;

/** Shared deal view for both sides: terms, live contract state, and the next action. */
export function DealPanel({
  escrow,
  dealId,
  terms,
  role,
  ghostKey,
  rfqId,
  lock,
}: {
  escrow: Address;
  dealId: Hex;
  terms: Terms;
  role: "buyer" | "seller";
  ghostKey?: Hex;
  /** the posting this deal came from, to report the settlement for a public receipt */
  rfqId?: string;
  /** a locked deal: the buyer pays through LockedOtc into the deal's own lock and gets the tokens on this schedule */
  lock?: DealLock | null;
}) {
  const now = useNow();
  const [tok, setTok] = useState<TokenInfo | null>(null);
  const [pay, setPay] = useState<TokenInfo | null>(null);
  const [fees, setFees] = useState<{ protocol: bigint; referrer: bigint; proceeds: bigint } | null>(null);
  // the escrow says which chain the deal lives on: Elysium's, or HyperEVM's for the stocks desk
  const [chainId, setChainId] = useState<number | null>(null);

  useEffect(() => {
    let alive = true;
    void deskOfEscrow(escrow).then(async (d) => {
      if (!alive) return;
      setChainId(d.chainId);
      tokenInfo(terms.token, d.chainId).then((t) => alive && setTok(t), () => {});
      tokenInfo(terms.payToken, d.chainId).then((t) => alive && setPay(t), () => {});
      const c = await publicClient(d.chainId);
      const [protocol, referrer, proceeds] = await c.readContract({ address: escrow, abi: OtcEscrowAbi, functionName: "quoteSettlement", args: [terms] });
      if (alive) setFees({ protocol, referrer, proceeds });
    }).catch(() => {});
    return () => {
      alive = false;
    };
    // keyed on the deal, not `terms`: parents rebuild that object on every render (BuyerBid ticks each second),
    // which would cancel a slow fee read every time and never show it. The deal id is the hash of the terms.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [escrow, dealId]);

  const state = usePoll(() => dealState(escrow, dealId), 4000, [escrow, dealId]);
  const ghost = ghostKey ? privateKeyToAccount(ghostKey).address : null;
  const ghostBal = usePoll(() => (ghost && chainId !== null ? balanceOf(terms.token, ghost, chainId) : Promise.resolve(0n)), 6000, [ghost, terms.token, chainId]);

  // a locked deal: its position on LockedOtc (paid in, claimed, refunded) and what the connected wallet is
  const { address: me } = useAccount();
  const position = usePoll(() => (lock ? readPosition(dealId) : Promise.resolve(null)), 8000, [lock ? dealId : null]);
  // the lock this deal must pay into, read from the site's own LockedOtc (fixed by the beneficiary, schedule and nonce)
  const box = usePoll(() => (lock ? boxFor(lock) : Promise.resolve(null)), 60_000, [lock ? `${lock.beneficiary}:${lock.nonce}:${lock.start}:${lock.cliff}:${lock.end}` : null]);
  const boxPending = !!lock && !box.data;
  const lockIssues = lock && box.data ? lockedDealProblems(terms, lock, box.data, role === "buyer" ? me : null) : [];

  const [tx, setTx] = useState<Hex | null>(null);
  const act = useAction(async (kind: "buy" | "sell" | "fund" | "ghost" | "refund" | "claim") => {
    // Never move tokens before the deal's chain is known: the same token address means nothing on the other chain.
    if (kind === "fund" && chainId === null) throw new Error("Still reading which chain this deal is on. Try again in a moment.");
    // Never move tokens into a one-time wallet that can't do the gasless deposit afterwards.
    if (kind === "fund" && (await ghostSupported(terms.token, chainId)) === false) throw new Error(NO_GHOST(tok?.symbol ?? "This token"));
    const r =
      kind === "claim"
        ? await claimLocked(dealId)
        : kind === "buy"
        ? lock
          ? await payLocked(terms, lock)
          : await buyerDeposit(escrow, terms)
        : kind === "sell"
          ? await sellerDeposit(escrow, terms)
          : kind === "fund"
            ? await fundGhost(terms.token, ghost!, terms.amount - (ghostBal.data ?? 0n), chainId)
            : kind === "ghost"
              ? await ghostDeposit(escrow, terms, ghostKey!)
              : lock
                ? await reclaimLocked(dealId, terms)
                : await refund(escrow, terms);
    if (r.status !== "success") throw new Error("Transaction reverted");
    setTx(r.transactionHash);
    toast({ tone: "ok", ...DONE[kind], key: `tx:${r.transactionHash}` });
    if (kind === "fund") rememberFunding(ghost!, r.from, r.transactionHash);
    // Report every deposit: the server checks on-chain whether this transaction settled the deal and records
    // it only if so, so both sides get the receipt link. (No local "is it settled yet?" read that could lag.)
    if (rfqId && (kind === "buy" || kind === "sell" || kind === "ghost")) {
      api.reportSettled(rfqId, r.transactionHash).then(
        () => setReceiptTx(r.transactionHash),
        () => {},
      );
    }
  });

  // a small notice when the deal settles while this page is open (by either side)
  const lastStatus = useRef<string | null>(null);
  useEffect(() => {
    const st = state.data?.status ?? null;
    if (st === "settled" && lastStatus.current !== null && lastStatus.current !== "settled")
      toast({ tone: "ok", title: "Deal settled", body: "Both legs were swapped atomically.", key: `settled:${dealId.toLowerCase()}` });
    if (st) lastStatus.current = st;
  }, [state.data?.status, dealId]);

  // once settled, find the receipt (reported by whichever side completed the deal)
  const [receiptTx, setReceiptTx] = useState<Hex | null>(null);
  const settledNow = state.data?.status === "settled";
  useEffect(() => {
    if (!settledNow || receiptTx) return;
    let alive = true;
    const look = () => api.dealReceipt(dealId).then((x) => alive && setReceiptTx(x.txHash), () => {});
    void look();
    const t = setInterval(look, 8000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [settledNow, receiptTx, dealId]);

  const s = state.data;
  const expired = Number(terms.deadline) <= now;
  const myFunded = s && (role === "buyer" ? s.buyerFunded : s.sellerFunded);
  const ghostReady = ghostBal.data !== null && ghostBal.data >= terms.amount;

  return (
    <section className="card">
      <div className="card-head">
        <h2>Deal</h2>
        {!s ? (
          <Pill tone="muted">loading</Pill>
        ) : s.status === "settled" ? (
          <Pill tone="ok">settled</Pill>
        ) : s.status === "refunded" ? (
          <Pill tone="muted">refunded</Pill>
        ) : expired ? (
          <Pill tone="warn">expired</Pill>
        ) : (
          <Pill tone="info">{fmtLeft(Number(terms.deadline) - now)} to fund</Pill>
        )}
      </div>

      <div className="swap">
        <div>
          <span className="muted">{lock ? "Buyer gets, locked" : "Buyer gets"}</span>
          <strong>
            {tok ? fmtAmount(terms.amount, tok.decimals) : "…"} {tok?.symbol}
          </strong>
          <span className="check">{s?.sellerFunded ? "✓ deposited" : "waiting"}</span>
        </div>
        <span className="arrow">⇄</span>
        <div>
          <span className="muted">Seller gets</span>
          <strong>
            {pay ? fmtAmount(terms.price, pay.decimals) : "…"} {pay?.symbol}
          </strong>
          <span className="check">{s?.buyerFunded ? "✓ deposited" : "waiting"}</span>
        </div>
      </div>

      {fees && pay && (
        <dl className="kv small">
          <dt>Fee at settlement</dt>
          <dd>
            {fmtAmount(fees.protocol + fees.referrer, pay.decimals, 6)} {pay.symbol}
            {pay.symbol === "OMBR" && <span className="muted"> · burned by the contract</span>}
          </dd>
          {terms.relayerFee > 0n && (
            <>
              <dt>Relayer fee</dt>
              <dd>
                {fmtAmount(terms.relayerFee, pay.decimals, 6)} {pay.symbol}
              </dd>
            </>
          )}
          <dt>Seller receives</dt>
          <dd>
            {fmtAmount(fees.proceeds, pay.decimals, 6)} {pay.symbol} → <span className="mono">{short(terms.sellerPayout)}</span>
          </dd>
          {lock && (
            <>
              <dt>Unlock</dt>
              <dd>
                {lock.cliff === lock.end ? `all of it on ${day(lock.end)}` : `nothing before ${day(lock.cliff)}, all of it by ${day(lock.end)}`}
              </dd>
              <dt>Tokens go to</dt>
              <dd className="mono">{short(lock.beneficiary)} (held in the deal's lock, released as they unlock)</dd>
              {box.data && (
                <>
                  <dt>Lock contract</dt>
                  <dd>
                    <a href={explorerAddr(box.data, chainId)} target="_blank" rel="noreferrer" className="mono">
                      {short(box.data)}
                    </a>
                  </dd>
                </>
              )}
            </>
          )}
          <dt>Deal id</dt>
          <dd className="mono">
            {short(dealId)} <Copy text={dealId} />
          </dd>
          <dt>Deal terms</dt>
          <dd>
            {/* the escape hatch: with these, anyone can call refund(terms) on the contract from an explorer */}
            <Copy text={termsTuple(terms)} label="Copy for a manual refund" />
          </dd>
          <dt>Contract</dt>
          <dd>
            <a href={explorerAddr(escrow, chainId)} target="_blank" rel="noreferrer" className="mono">
              {short(escrow)}
            </a>
          </dd>
        </dl>
      )}

      {/* A fresh deal is "none" on-chain until its first deposit, which is the buyer's (payment locks first). */}
      {lockIssues.length > 0 && <p className="err">Don't pay: {lockIssues.join("; ")}.</p>}
      {boxPending && role === "buyer" && (
        <p className={box.error ? "err" : "muted"}>{box.error ? `Couldn't check the lock contract: ${box.error}` : "Checking the lock contract…"}</p>
      )}
      {s && (s.status === "none" || s.status === "open") && !expired && !myFunded && role === "buyer" && !boxPending && lockIssues.length === 0 && (
        <button className="btn primary" disabled={act.busy} onClick={() => act.run("buy")}>
          {act.busy ? "Confirm in wallet…" : `Deposit ${pay ? fmtAmount(terms.price, pay.decimals) : ""} ${pay?.symbol ?? ""}`}
        </button>
      )}

      {/* Payment locks first: the seller only deposits once the buyer has paid in, so a buyer who
          never pays can't tie up the seller's tokens until the deadline. */}
      {s && s.status !== "settled" && s.status !== "refunded" && !expired && !myFunded && role === "seller" && !ghost && !s.buyerFunded && (
        <p className="muted">Waiting for the buyer to lock the payment. You deposit after that, and the swap settles in the same transaction.</p>
      )}
      {s && s.status !== "settled" && s.status !== "refunded" && !expired && !myFunded && role === "seller" && !ghost && s.buyerFunded && (
        <button className="btn primary" disabled={act.busy} onClick={() => act.run("sell")}>
          {act.busy ? "Confirm in wallet…" : `Payment locked. Deposit ${tok ? fmtAmount(terms.amount, tok.decimals) : ""} ${tok?.symbol ?? ""} to settle`}
        </button>
      )}

      {s && s.status !== "settled" && s.status !== "refunded" && !expired && !myFunded && role === "seller" && ghost && (
        <div className="steps">
          <div className={ghostReady ? "step done" : "step"}>
            <b>1. Fund the one-time wallet</b>
            <p className="muted">
              <span className="mono">{ghost}</span> holds {tok && ghostBal.data !== null ? fmtAmount(ghostBal.data, tok.decimals) : "…"} of{" "}
              {tok ? fmtAmount(terms.amount, tok.decimals) : "…"} {tok?.symbol}.
            </p>
            {!ghostReady && (
              <button className="btn" disabled={act.busy} onClick={() => act.run("fund")}>
                Send tokens from my wallet
              </button>
            )}
          </div>
          <div className={s.buyerFunded ? "step done" : "step"}>
            <b>2. Wait for the buyer's deposit</b>
            <p className="muted">{s.buyerFunded ? "Buyer has deposited." : "The relayer only submits once the buyer has paid in."}</p>
          </div>
          <div className="step">
            <b>3. Gasless deposit</b>
            <p className="muted">Signs in this browser; the relayer pays the gas and the swap settles in that transaction.</p>
            <button className="btn primary" disabled={act.busy || !ghostReady || !s.buyerFunded} onClick={() => act.run("ghost")}>
              {act.busy ? "Relaying…" : "Deposit via relayer"}
            </button>
          </div>
        </div>
      )}

      {s && myFunded && s.status === "open" && !expired && (
        <p className="muted">You're funded. Waiting for the other side; it settles automatically when they deposit.</p>
      )}

      {lock && s?.status === "refunded" && position.data?.paid && !position.data.reclaimed && (
        <>
          <p className="muted">The deal was refunded on the escrow. The payment is waiting in the deal's lock for the buyer.</p>
          <button className="btn" disabled={act.busy} onClick={() => act.run("refund")}>
            Send the payment back to the buyer
          </button>
        </>
      )}

      {s && s.status === "open" && expired && (s.buyerFunded || s.sellerFunded) && (
        <>
          <p className="muted">The deadline passed before both sides funded. Anyone can trigger the refund.</p>
          <button className="btn" disabled={act.busy} onClick={() => act.run("refund")}>
            Refund deposits
          </button>
          {ghost && (
            <p className="muted">
              A veil-delivery refund returns tokens to the one-time wallet. To move them out you'll need a little HYPE there.
            </p>
          )}
        </>
      )}

      {lock && s?.status === "settled" && position.data && tok && (
        <div className="lock-state">
          <p>
            Claimed {fmtAmount(position.data.claimed, tok.decimals, 4)} of {fmtAmount(position.data.amount, tok.decimals, 4)} {tok.symbol}.
            {position.data.claimable > 0n ? ` ${fmtAmount(position.data.claimable, tok.decimals, 4)} ${tok.symbol} can be claimed now.` : now < lock.cliff ? ` The first tokens unlock on ${day(lock.cliff)}.` : ""}
          </p>
          {position.data.claimable > 0n && (
            <button className="btn primary" disabled={act.busy} onClick={() => act.run("claim")}>
              {act.busy ? "Confirm in wallet…" : `Claim ${fmtAmount(position.data.claimable, tok.decimals, 4)} ${tok.symbol}`}
            </button>
          )}
          <p className="muted small">
            All your locked positions: <Link to="/locks">/locks</Link>
          </p>
        </div>
      )}

      {s?.status === "settled" && (
        <p className="ok">
          Done. Both sides were swapped in one transaction.
          {receiptTx && (
            <>
              {" "}
              <Link to={`/receipt/${receiptTx}${chainId === 999 ? "?chain=999" : ""}`}>View receipt ↗</Link>
            </>
          )}
        </p>
      )}

      {ghost && <Exposure ghost={ghost} payout={terms.sellerPayout} ghostFunded={ghostReady || !!s?.sellerFunded} />}

      {ghostKey && (
        <details className="muted">
          <summary>One-time wallet key</summary>
          <p>Keep this until the deal is settled. Anyone with it controls the one-time wallet.</p>
          <p className="mono break">{ghostKey}</p>
          <Copy text={ghostKey} label="Copy key" />
        </details>
      )}

      <Err msg={act.error} />
      {tx && (
        <p className="ok">
          Confirmed:{" "}
          <a href={explorerTx(tx, chainId)} target="_blank" rel="noreferrer" className="mono">
            {short(tx)}
          </a>
        </p>
      )}
      {state.error && <p className="err">Can't read the contract: {state.error}</p>}
    </section>
  );
}
