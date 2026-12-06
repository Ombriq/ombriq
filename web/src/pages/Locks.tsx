import { useCallback, useEffect, useState } from "react";
import { useAccount } from "wagmi";
import { isAddress, type Hex } from "viem";
import { api, type LockPosition } from "../lib/api.ts";
import { connectWallet, explorerAddr, explorerTx, tokenInfo, type TokenInfo } from "../lib/chain.ts";
import { claimLocked, lockedOpen, unlockedShare } from "../lib/locked.ts";
import { saved } from "../lib/store.ts";
import { toast } from "../lib/toast.tsx";
import { Err, fmtAmount, Link, short, useAction, useNow } from "../lib/ui.tsx";
import { PageHead } from "../ui/PageHead.tsx";

const day = (unix: number) => new Date(unix * 1000).toUTCString().slice(5, 16);

function Position({ p, onClaimed }: { p: LockPosition; onClaimed: () => void }) {
  const now = useNow(30_000);
  const [tok, setTok] = useState<TokenInfo | null>(null);
  const [tx, setTx] = useState<Hex | null>(null);
  useEffect(() => {
    tokenInfo(p.token).then(setTok, () => {});
  }, [p.token]);
  const claim = useAction(async () => {
    const r = await claimLocked(p.dealId);
    setTx(r.transactionHash);
    toast({ tone: "ok", title: "Unlocked tokens sent", body: "What has unlocked so far is in your wallet.", key: `claim:${r.transactionHash}` });
    onClaimed();
  });
  const share = unlockedShare(p, now);
  // the key link of the quote that made this deal, when this browser has it
  const mine = saved.offers().find((o) => o.rfqId === p.rfqId);
  const claimable = BigInt(p.claimable);
  const dec = tok?.decimals ?? 18;
  return (
    <section className="card lock-card">
      <div className="card-head">
        <h2>
          {fmtAmount(p.amount, dec, 4)} {tok?.symbol ?? short(p.token)}
        </h2>
        <span className="muted small">{p.reclaimed ? "deal refunded: the payment went back, no tokens" : !p.settled ? "waiting for the seller's deposit" : share >= 1 ? "fully unlocked" : `${Math.floor(share * 100)}% unlocked`}</span>
      </div>
      <div className="fill-bar" aria-hidden="true">
        <span style={{ width: `${Math.min(100, share * 100)}%` }} />
      </div>
      <dl className="kv small">
        <dt>Schedule</dt>
        <dd>{p.cliff === p.end ? `all of it on ${day(p.end)}` : `from ${day(p.start)}: nothing before ${day(p.cliff)}, all of it by ${day(p.end)}`}</dd>
        <dt>Claimed</dt>
        <dd>
          {fmtAmount(p.claimed, dec, 4)} {tok?.symbol}
        </dd>
        <dt>Deal</dt>
        <dd className="mono">{short(p.dealId)}</dd>
        <dt>Lock contract</dt>
        <dd>
          <a href={explorerAddr(p.box)} target="_blank" rel="noreferrer" className="mono">
            {short(p.box)}
          </a>
        </dd>
      </dl>
      {p.settled && claimable > 0n && (
        <button className="btn primary" disabled={claim.busy} onClick={() => claim.run()}>
          {claim.busy ? "Confirm in wallet…" : `Claim ${fmtAmount(claimable, dec, 4)} ${tok?.symbol ?? ""}`}
        </button>
      )}
      {p.settled && claimable === 0n && share < 1 && <p className="muted small">Next unlock: {now < p.cliff ? day(p.cliff) : "it accrues every second; claim whenever you like"}.</p>}
      {p.reclaimed && <p className="muted small">The deal expired without the seller's deposit, and the payment was returned.</p>}
      {!p.settled && !p.reclaimed && (
        <p className="muted small">
          Your payment is in the escrow. If the seller doesn't deposit before the deadline, get it back from{" "}
          {mine ? <Link to={mine.link}>your quote's page</Link> : <>your quote's page (the key link you saved, also under <Link to="/mine">Portfolio</Link>)</>}.
        </p>
      )}
      <Err msg={claim.error} />
      {tx && (
        <p className="ok small">
          Sent:{" "}
          <a href={explorerTx(tx)} target="_blank" rel="noreferrer" className="mono">
            {short(tx)}
          </a>
        </p>
      )}
    </section>
  );
}

/** /locks: the connected wallet's locked positions (or ?wallet=), each read from LockedOtc. */
export function Locks() {
  const { address } = useAccount();
  const asked = new URLSearchParams(window.location.search).get("wallet");
  const who = asked && isAddress(asked) ? asked : (address ?? null);
  const [open, setOpen] = useState<boolean | null>(null);
  const [rows, setRows] = useState<LockPosition[] | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const load = useCallback(() => {
    if (!who) return;
    api.locks(who).then(
      (r) => (setRows(r.positions), setErr(null)),
      (e: Error) => setErr(e.message),
    );
  }, [who]);
  useEffect(() => {
    void lockedOpen().then(setOpen, () => setOpen(false));
  }, []);
  useEffect(() => {
    setRows(null);
    load();
  }, [load]);
  const connect = useAction(async () => {
    await connectWallet();
  });

  return (
    <div className="doc locks-page">
      <PageHead
        slug="locks"
        label="Locked tokens"
        title="Locked tokens."
        accent="Released on schedule."
        sub="Tokens bought in a locked sale sit in a contract that releases them to you as they unlock. Claim what has unlocked whenever you like; nobody else can send them anywhere but your wallet."
        compact
      />
      {open === false && <p className="muted">Locked sales aren't open on this desk yet.</p>}
      {!who ? (
        <section className="card">
          <p>Connect the wallet you bought with to see its locked tokens.</p>
          <button className="btn primary" disabled={connect.busy} onClick={() => connect.run()}>
            {connect.busy ? "Connecting…" : "Connect wallet"}
          </button>
          <Err msg={connect.error} />
        </section>
      ) : (
        <>
          <p className="muted small">
            Wallet <span className="mono">{short(who)}</span>
          </p>
          {err && <p className="err">{err}</p>}
          {!rows && !err && <p className="muted">Reading LockedOtc…</p>}
          {rows && rows.length === 0 && <p className="muted">No locked tokens for this wallet. Positions show here once their payment is in.</p>}
          {rows?.map((p) => <Position key={p.dealId} p={p} onClaimed={load} />)}
        </>
      )}
    </div>
  );
}
