import { useCallback, useEffect, useMemo, useState } from "react";
import { useAccount } from "wagmi";
import { formatEther, getAddress, isAddress, parseEther, type Address, type Hex } from "viem";
import { explorerAddr, explorerTx } from "../lib/chain.ts";
import {
  deposit,
  notesOf,
  openPoolKey,
  ragequit,
  relayFeeFor,
  shieldedHistory,
  shieldedInfo,
  warmUp,
  withdraw,
  type Note,
  type PoolHistory,
  type PoolKey,
  type ShieldedInfo,
  type WithdrawStep,
} from "../lib/shielded.ts";
import { toast } from "../lib/toast.tsx";
import { Err, Pill, short, useAction, useNow } from "../lib/ui.tsx";
import { PageHead } from "../ui/PageHead.tsx";

const hype = (v: bigint | string) => Number(formatEther(BigInt(v))).toLocaleString("en-US", { maximumFractionDigits: 6 });
/** a typed HYPE amount, or null when it isn't one */
function amountOf(s: string): bigint | null {
  const v = s.trim();
  if (!/^\d*\.?\d+$|^\d+\.$/.test(v)) return null;
  try {
    return parseEther(v);
  } catch {
    return null;
  }
}
const minutes = (sec: number) => (sec < 90 ? "about a minute" : sec < 5400 ? `about ${Math.round(sec / 60)} minutes` : `about ${Math.round(sec / 3600)} hours`);

function Sent({ hash }: { hash: Hex }) {
  return (
    <p className="ok small">
      Done:{" "}
      <a href={explorerTx(hash)} target="_blank" rel="noreferrer" className="mono">
        {short(hash)}
      </a>
    </p>
  );
}

function WithdrawForm({ note, info, pkey, owner, onDone }: { note: Note; info: ShieldedInfo; pkey: PoolKey; owner: Address; onDone: () => void }) {
  const [amount, setAmount] = useState(formatEther(note.value));
  const [to, setTo] = useState("");
  const [step, setStep] = useState<WithdrawStep | null>(null);
  const [tx, setTx] = useState<Hex | null>(null);
  const value = amountOf(amount);
  const recipient = isAddress(to.trim()) ? getAddress(to.trim()) : null;
  const feeBps = value !== null && info.relay ? relayFeeFor(value, info.relay) : null;
  const fee = value !== null && feeBps !== null ? (value * feeBps) / 10_000n : null;
  const problem =
    !info.relay
      ? "The desk's relayer isn't running right now."
      : value === null || value <= 0n
        ? "Enter an amount."
        : value > note.value
          ? `This note holds ${hype(note.value)} HYPE.`
          : feeBps === null
            ? `Withdraw at least ${hype(info.relay.smallest)} HYPE at a time (or take the note back publicly).`
            : value < note.value && note.value - value < BigInt(info.relay.smallest)
              ? `That leaves ${hype(note.value - value)} HYPE, too little to withdraw privately later. Withdraw all of it, or leave at least ${hype(info.relay.smallest)} HYPE.`
              : !recipient
              ? "Enter the wallet that should receive the HYPE."
              : null;
  const run = useAction(async () => {
    setTx(null);
    const r = await withdraw({ key: pkey, info, note, amount: value!, recipient: recipient!, onStep: setStep });
    setTx(r.txHash);
    toast({ tone: "ok", title: "Withdrawn", body: `${hype(r.receive)} HYPE sent to ${short(recipient!)}.`, key: `sw:${r.txHash}` });
    onDone();
  });
  const busy = run.busy ? (step === "proof" ? "Making the proof in this browser…" : step === "relay" ? "Handing it to the relayer…" : step === "landing" ? "Waiting for Elysium…" : "Preparing…") : null;
  return (
    <div className="sp-form">
      <label className="field">
        <span>Amount (HYPE)</span>
        <div className="field-row">
          <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} disabled={run.busy} />
          <button type="button" className="btn ghost" onClick={() => setAmount(formatEther(note.value))} disabled={run.busy}>
            All
          </button>
        </div>
      </label>
      <label className="field">
        <span>To wallet</span>
        <input className="mono" placeholder="0x… a wallet with no history with yours" value={to} onChange={(e) => setTo(e.target.value)} disabled={run.busy} />
      </label>
      {recipient && recipient === owner && <p className="warn-text small">That's the wallet you deposited from: withdrawing to it links the two again.</p>}
      {fee !== null && value !== null && !problem && (
        <dl className="kv small">
          <dt>Relayer fee</dt>
          <dd>
            {hype(fee)} HYPE ({Number(feeBps) / 100}%), it pays the gas
          </dd>
          <dt>Arrives</dt>
          <dd>{hype(value - fee)} HYPE</dd>
          <dt>Left in the note</dt>
          <dd>{hype(note.value - value)} HYPE</dd>
        </dl>
      )}
      <button className="btn primary" disabled={!!problem || run.busy} onClick={() => run.run()}>
        {busy ?? "Withdraw privately"}
      </button>
      {problem && value !== null && <p className="muted small">{problem}</p>}
      <Err msg={run.error} />
      {tx && <Sent hash={tx} />}
    </div>
  );
}

function NoteCard({ note, info, approved, pkey, owner, onDone }: { note: Note; info: ShieldedInfo; approved: boolean; pkey: PoolKey; owner: Address; onDone: () => void }) {
  const now = useNow(30_000);
  const [open, setOpen] = useState(false);
  const [confirm, setConfirm] = useState(false);
  const [tx, setTx] = useState<Hex | null>(null);
  const back = useAction(async () => {
    const rc = await ragequit(info, note);
    setTx(rc.transactionHash);
    toast({ tone: "ok", title: "Taken back", body: `${hype(note.value)} HYPE is back in ${short(note.depositor)}.`, key: `rq:${rc.transactionHash}` });
    onDone();
  });
  const live = note.status === "unspent" && note.value > 0n;
  const wait = info.approveAfterSeconds - (now - note.depositTime); // useNow: unix seconds
  const status = !live
    ? { tone: "muted" as const, text: note.status === "exited" ? "taken back publicly" : note.status === "lost" ? "spent elsewhere" : "withdrawn" }
    : approved
      ? { tone: "ok" as const, text: "ready to withdraw" }
      : { tone: "info" as const, text: wait > 0 ? `private withdrawal in ${minutes(wait)}` : "joining the association set shortly" };
  return (
    <section className="card sp-note">
      <div className="card-head">
        <h2>{hype(note.value)} HYPE</h2>
        <Pill tone={status.tone}>{status.text}</Pill>
      </div>
      <dl className="kv small">
        <dt>Deposited from</dt>
        <dd>
          <a href={explorerAddr(note.depositor)} target="_blank" rel="noreferrer" className="mono">
            {short(note.depositor)}
          </a>{" "}
          on {new Date(note.depositTime * 1000).toUTCString().slice(5, 22)} UTC
        </dd>
        {note.changeIndex > 0 && (
          <>
            <dt>Withdrawals</dt>
            <dd>{note.changeIndex}</dd>
          </>
        )}
      </dl>
      {note.status === "lost" && <p className="warn-text small">This note was spent by someone holding its secrets, not by this pool key.</p>}
      {live && (
        <div className="sp-actions">
          <button className="btn primary" disabled={!approved || !info.relay} onClick={() => (setOpen(!open), warmUp())}>
            {open ? "Close" : "Withdraw"}
          </button>
          {!confirm ? (
            <button className="btn" disabled={back.busy} onClick={() => setConfirm(true)}>
              Take back publicly
            </button>
          ) : (
            <button className="btn" disabled={back.busy} onClick={() => back.run()}>
              {back.busy ? "Making the proof…" : `Send ${hype(note.value)} HYPE back to ${short(note.depositor)}`}
            </button>
          )}
        </div>
      )}
      {confirm && live && !back.busy && <p className="muted small">This returns the whole note to the wallet it came from, in public: it doesn't need the association set, and it isn't private.</p>}
      <Err msg={back.error} />
      {tx && <Sent hash={tx} />}
      {open && live && approved && <WithdrawForm note={note} info={info} pkey={pkey} owner={owner} onDone={onDone} />}
    </section>
  );
}

function DepositCard({ info, pkey, owner, onDone }: { info: ShieldedInfo; pkey: PoolKey; owner: Address; onDone: () => void }) {
  const [amount, setAmount] = useState("");
  const [tx, setTx] = useState<Hex | null>(null);
  const value = amountOf(amount);
  const min = BigInt(info.minDeposit ?? "0");
  const max = info.maxDeposit ? BigInt(info.maxDeposit) : null;
  const problem = value === null || value <= 0n ? "Enter an amount." : value < min ? `The pool takes at least ${hype(min)} HYPE.` : max !== null && value > max ? `At most ${hype(max)} HYPE per deposit for now.` : null;
  const run = useAction(async () => {
    setTx(null);
    const rc = await deposit(pkey, owner, info, value!);
    setTx(rc.transactionHash);
    setAmount("");
    toast({ tone: "ok", title: "Deposited", body: `${hype(value!)} HYPE is in the pool.`, key: `sd:${rc.transactionHash}` });
    onDone();
  });
  const fee = info.vettingFeeBps ?? 0;
  return (
    <section className="card">
      <h2>Deposit</h2>
      <label className="field">
        <span>Amount (HYPE)</span>
        <input inputMode="decimal" placeholder={hype(min)} value={amount} onChange={(e) => setAmount(e.target.value)} disabled={run.busy} />
      </label>
      <p className="muted small">
        From {short(owner)}. It can be withdrawn privately {minutes(info.approveAfterSeconds)} after it lands{fee ? `; the pool keeps ${fee / 100}% of each deposit` : ""}. Round amounts and waiting before you withdraw blend in better.
      </p>
      <button className="btn primary" disabled={!!problem || run.busy} onClick={() => run.run()}>
        {run.busy ? "Confirm in wallet…" : "Deposit"}
      </button>
      {problem && value !== null && <p className="muted small">{problem}</p>}
      <Err msg={run.error} />
      {tx && <Sent hash={tx} />}
    </section>
  );
}

/** /shielded: deposit HYPE, then withdraw it privately to any wallet, or take it back publicly. */
export function Shielded() {
  const { address } = useAccount();
  const [info, setInfo] = useState<ShieldedInfo | null>(null);
  const [history, setHistory] = useState<PoolHistory | null>(null);
  const [session, setSession] = useState<{ key: PoolKey; owner: Address } | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(() => {
    shieldedInfo().then(setInfo, (e: Error) => setErr(e.message));
    shieldedHistory().then(setHistory, () => {});
  }, []);
  useEffect(() => {
    load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [load]);
  // the key belongs to the wallet that opened it: switching wallets closes it
  useEffect(() => {
    if (session && address && getAddress(address) !== session.owner) setSession(null);
  }, [address, session]);

  const open = useAction(async () => {
    if (!info) return;
    setSession(await openPoolKey(info));
  });

  const scan = useMemo(() => (session && info?.scope && history ? notesOf(session.key, info, history) : null), [session, info, history]);
  const approved = useMemo(() => new Set(history?.asp?.labels ?? []), [history]);
  const balance = scan?.notes.filter((n) => n.status === "unspent").reduce((s, n) => s + n.value, 0n) ?? 0n;

  return (
    <div className="doc shielded-page">
      <PageHead
        slug="shielded"
        label="Shielded pool"
        title="Shielded pool."
        accent="Pay from anywhere."
        sub="Deposit HYPE from your wallet, then withdraw it to any wallet with nothing on-chain linking the two. Your notes come back from one signature in your wallet, so there's nothing to back up, and you can always take a deposit back publicly."
        compact
      />
      {err && <p className="err">{err}</p>}
      {info && !info.open && <p className="muted">The shielded pool isn't open yet.</p>}
      {info?.open && !session && (
        <section className="card">
          <h2>Your pool key</h2>
          <p>
            Your wallet signs one message to open your pool key in this tab. It sends nothing and costs no gas. The first time on a device it asks twice, to check that your wallet signs the same way each time.
          </p>
          <button className="btn primary" disabled={open.busy} onClick={() => open.run()}>
            {open.busy ? "Sign in your wallet…" : "Open pool key"}
          </button>
          <Err msg={open.error} />
        </section>
      )}
      {info?.open && session && (
        <>
          <p className="muted small">
            Pool key of <span className="mono">{short(session.owner)}</span>: {hype(balance)} HYPE in {scan?.notes.filter((n) => n.status === "unspent" && n.value > 0n).length ?? 0} notes
            {info.problem ? ` (the desk's view of the pool is behind: ${info.problem})` : ""}.
          </p>
          <DepositCard info={info} pkey={session.key} owner={session.owner} onDone={load} />
          {!scan && <p className="muted">Reading the pool…</p>}
          {scan && scan.notes.length === 0 && <p className="muted">No notes yet. Your deposits show here once they land.</p>}
          {scan?.notes
            .slice()
            .reverse()
            .map((n) => (
              <NoteCard key={`${n.label}`} note={n} info={info} approved={approved.has(n.label.toString())} pkey={session.key} owner={session.owner} onDone={load} />
            ))}
        </>
      )}
      {info?.open && (
        <section className="card sp-how">
          <h2>How it works</h2>
          <ul className="small">
            <li>Each deposit becomes a note that only your pool key can spend. The pool keeps every deposit together, so a withdrawal can't be traced to the one that funded it.</li>
            <li>Withdrawals are proved in this browser and sent by the desk's relayer, which pays the gas and takes {info.relay ? `${info.relay.feeBps / 100}%` : "a small fee"}. The receiving wallet needs no HYPE.</li>
            <li>A withdrawal also proves the deposit is in the association set: deposits the desk accepts, {minutes(info.approveAfterSeconds)} after they land. A deposit left out can still be taken back publicly by the wallet that made it.</li>
            <li>
              The contracts are{" "}
              <a href="https://github.com/0xbow-io/privacy-pools-core" target="_blank" rel="noreferrer">
                Privacy Pools
              </a>{" "}
              by 0xbow, unchanged:{" "}
              <a href={explorerAddr(info.entrypoint)} target="_blank" rel="noreferrer" className="mono">
                Entrypoint
              </a>{" "}
              and{" "}
              <a href={explorerAddr(info.pool)} target="_blank" rel="noreferrer" className="mono">
                HYPE pool
              </a>
              .
            </li>
          </ul>
        </section>
      )}
    </div>
  );
}
