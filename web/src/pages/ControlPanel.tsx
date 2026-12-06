import { useEffect, useState } from "react";
import { PLATFORM_TOKEN } from "../lib/brand.tsx";
import { formatUnits } from "viem";
import { api, type ControlReport } from "../lib/api.ts";
import { useAccount } from "wagmi";
import { explorerAddr, vaultOwnerAction } from "../lib/chain.ts";
import { Copy, Err, Link, short, useAction, useNow } from "../lib/ui.tsx";

const ADAPTER_NAMES: Record<string, string> = {};
function Addr({ a }: { a: string }) {
  return (
    <span className="sec-addr">
      <a href={explorerAddr(a as `0x${string}`)} target="_blank" rel="noreferrer" className="mono">
        {short(a)} ↗
      </a>
      <Copy text={a} />
    </span>
  );
}

const when = (unix: number, now: number) => {
  const left = unix - now;
  const date = new Date(unix * 1000).toUTCString().replace(" GMT", " UTC").replace(/^\w+, /, "");
  if (left <= 0) return `ready since ${date}`;
  const d = Math.floor(left / 86400);
  const h = Math.floor((left % 86400) / 3600);
  const m = Math.floor((left % 3600) / 60);
  return `in ${d ? `${d}d ` : ""}${h}h ${m}m · ${date}`;
};
const num = (v: string, dec: number, max = 4) => Number(formatUnits(BigInt(v), dec)).toLocaleString("en-US", { maximumFractionDigits: max });

/**
 * Who controls what, right now: read from the chain by the server every 30 seconds (GET /api/control).
 * Every row links to the contract so anyone can check it themselves.
 */
/**
 * The vault owner's two buttons, shown only to the wallet they concern: the owner-to-be accepts the handover, and the
 * owner applies a queued burn route once its 2-day wait is over. Anyone else never sees them; the vault refuses them anyway.
 */
function OwnerActions({ vault: v, now, onDone }: { vault: ControlReport["vault"]; now: number; onDone: () => void }) {
  const { address } = useAccount();
  const me = address?.toLowerCase();
  const act = useAction(async (a: "acceptOwnership" | "applyAdapter") => {
    await vaultOwnerAction(v.address, a);
    onDone();
  });
  const canAccept = !!me && v.pendingOwner?.toLowerCase() === me;
  const canApply = !!me && v.owner.toLowerCase() === me && !!v.route.pending && v.route.pendingEta > 0 && now >= v.route.pendingEta;
  if (!canAccept && !canApply) return null;
  return (
    <div className="ctl-owner">
      {canAccept && (
        <button type="button" className="btn primary sm" disabled={act.busy} onClick={() => act.run("acceptOwnership")}>
          {act.busy ? "Waiting for Elysium…" : "Accept ownership of the vault"}
        </button>
      )}
      {canApply && (
        <button type="button" className="btn primary sm" disabled={act.busy} onClick={() => act.run("applyAdapter")}>
          {act.busy ? "Waiting for Elysium…" : "Apply the queued burn route"}
        </button>
      )}
      <Err msg={act.error} />
    </div>
  );
}

export function ControlPanel() {
  const [r, setR] = useState<ControlReport | null>(null);
  const [err, setErr] = useState<string | null>(null);
  // the desk's server key, to show (live) that it isn't one of the Safe's signers
  const [serverKey, setServerKey] = useState<string | null>(null);
  useEffect(() => {
    api.config().then((c) => setServerKey(c.relayer?.address ?? null), () => {});
  }, []);
  const now = useNow();
  useEffect(() => {
    let alive = true;
    let t: ReturnType<typeof setInterval> | undefined;
    const load = () =>
      api.control().then(
        (x) => alive && (setR(x), setErr(null)),
        (e: Error) => {
          if (!alive) return;
          setErr(e.message);
          // the server has no contracts to read yet: asking again won't change that
          if (/not configured/i.test(e.message)) clearInterval(t);
        },
      );
    void load();
    t = setInterval(load, 30_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, []);

  if (err && !r && /not configured/i.test(err))
    return <p className="muted">The contracts aren't deployed on Elysium yet, so there are no deposits or fees to show. This panel reads them live from the chain once they are.</p>;
  if (err && !r) return <p className="muted">Couldn't read the chain just now ({err}). The addresses below still work on the explorer.</p>;
  if (!r) return <p className="muted">Reading the contracts…</p>;

  const v = r.vault;
  // named the desk's relayer only when it is: the keeper can be changed through the timelock
  const keeperIsServer = !!serverKey && v.keeper.toLowerCase() === serverKey.toLowerCase();
  const ownerText =
    v.ownerKind === "timelock" && r.timelock
      ? `A timelock: every change waits ${Math.round(r.timelock.minDelay / 86400)} days in public, then anyone can execute it.`
      : v.ownerKind === "safe" && r.safe
        ? `A Safe multisig: ${r.safe.threshold} of ${r.safe.signers.length} signatures for every change.`
        : v.ownerKind === "account"
          ? "A single team wallet for now. It moves to a Safe multisig, so changes will need several signers."
          : `A ${v.ownerKind}.`;
  const route = v.route;

  return (
    <div className="ctl">
      <div className="ctl-grid">
        <div className="ctl-card">
          <span className="ctl-k mono">YOUR DEAL FUNDS</span>
          <b>In the escrow. No owner.</b>
          <p>No admin, pause or upgrade: there is no function anyone can call to move deposits. They go to the other side of the deal minus the fee, or back after the deadline.</p>
          {r.escrow.address && <Addr a={r.escrow.address} />}
        </div>

        <div className="ctl-card">
          <span className="ctl-k mono">DESK FEES</span>
          <b>
            In the fee vault: {num(v.holds.hype, 18, 6)} HYPE · {num(v.holds.kntq, 18, 2)} KNTQ
          </b>
          <p>Nobody can withdraw them. The vault can only buy ${PLATFORM_TOKEN.symbol} through its Montra pool and send it to the burn address. Fees on deals paid in ${PLATFORM_TOKEN.symbol} are burned by the escrow at settlement.</p>
          <p className="muted small">Burned by the vault so far: {num(v.totalBurned, 18, 0)} ${PLATFORM_TOKEN.symbol}</p>
          <Addr a={v.address} />
        </div>

        <div className="ctl-card">
          <span className="ctl-k mono">VAULT OWNER</span>
          <b>{ownerText}</b>
          <p>The owner can only change the burn route (behind the vault's own 2-day wait), the keeper and the owner. It can't move fees anywhere else.</p>
          <Addr a={v.owner} />
          <OwnerActions vault={v} now={now} onDone={() => api.control().then(setR, () => {})} />
          <p className="small">
            <Link to="/safe">Safe multisig: proposals and approvals →</Link>
          </p>
          {v.pendingOwner && (
            <p className="warn-text small">
              Ownership handover pending to <Addr a={v.pendingOwner} />
            </p>
          )}
        </div>

        <div className="ctl-card">
          <span className="ctl-k mono">KEEPER (RUNS BURNS)</span>
          <b>
            {v.keeperKind === "safe" && r.safe
              ? `The Safe multisig, ${r.safe.threshold} of ${r.safe.signers.length}`
              : keeperIsServer
                ? "The desk's relayer key"
                : v.keeperKind === "account"
                  ? "A single wallet"
                  : `A ${v.keeperKind}`}
          </b>
          <p>
            {v.keeperKind === "safe"
              ? "Burns need the Safe's signatures, and every burn must send at least its minimum to the burn address or it reverts."
              : keeperIsServer
                ? "The desk's server runs the burns with this key. Every burn must send at least its minimum to the burn address or it reverts, so the key can't take the fees anywhere else."
                : "This wallet runs the burns. Every burn must send at least its minimum to the burn address or it reverts, so it can't take the fees anywhere else."}
          </p>
          <Addr a={v.keeper} />
        </div>

        {r.safe && (
          <div className="ctl-card ctl-wide">
            <span className="ctl-k mono">
              SAFE MULTISIG · {r.safe.threshold} OF {r.safe.signers.length} SIGNATURES
            </span>
            <b>No single key can change the fee vault.</b>
            <ul className="ctl-signers">
              {r.safe.signers.map((s, i) => (
                <li key={s.address}>
                  <span className="muted small">Signer {i + 1}</span> <Addr a={s.address} />
                </li>
              ))}
            </ul>
            <ul className="ctl-facts">
              <li>
                Every change needs {r.safe.threshold} of these {r.safe.signers.length} signatures. Each approval is recorded on the Safe itself, so anyone can see who signed what.
              </li>
              {v.ownerKind === "timelock" && r.timelock && r.timelock.minDelay > 0 && (
                <li>Even with every signature, a change waits {Math.round(r.timelock.minDelay / 86400)} days in public before anyone can run it.</li>
              )}
              <li>No signer can touch deal funds (the escrow has no owner) or withdraw fees (the vault can only buy ${PLATFORM_TOKEN.symbol} and burn it).</li>
              {serverKey &&
                (r.safe.signers.some((s) => s.address.toLowerCase() === serverKey.toLowerCase()) ? (
                  <li className="warn-text">One of the signers is the desk's server key.</li>
                ) : (
                  <li>None of the signers is the desk's server key, so a breach of the server can't sign.</li>
                ))}
            </ul>
            <Addr a={r.safe.address} />
          </div>
        )}

        <div className="ctl-card">
          <span className="ctl-k mono">BURN ROUTE</span>
          <b>{route.active ? (ADAPTER_NAMES[route.active.toLowerCase()] ?? "Active") : "None active yet"}</b>
          {route.active && <Addr a={route.active} />}
          {route.pending && route.pendingEta > 0 && (
            <p className="small">
              Queued: {ADAPTER_NAMES[route.pending.toLowerCase()] ?? short(route.pending)}, can be switched on {when(route.pendingEta, now)}.
            </p>
          )}
        </div>

        {r.timelock && (
          <div className="ctl-card">
            <span className="ctl-k mono">QUEUED CHANGES</span>
            {!r.timelock.queuedKnown ? (
              <p className="muted small">Couldn't read the queue right now; check the timelock on the explorer.</p>
            ) : r.timelock.queued.length === 0 ? (
              <b>None. Nothing is waiting to change.</b>
            ) : (
              <ul className="ctl-queue">
                {r.timelock.queued.map((q) => (
                  <li key={q.id}>
                    <b>{q.label}</b> <span className="muted small">{when(q.readyAt, now)}</span>
                  </li>
                ))}
              </ul>
            )}
            <Addr a={r.timelock.address} />
          </div>
        )}

        {r.burnedAtDead && (
          <div className="ctl-card">
            <span className="ctl-k mono">AT THE BURN ADDRESS</span>
            <b>{num(r.burnedAtDead, 18, 0)} $OMBR</b>
            <p className="muted small">Everything ever sent to 0x…dEaD, from any source: the vault, deals paid in $OMBR, buybacks and others.</p>
          </div>
        )}
      </div>
      <p className="muted small">Read from Elysium {Math.max(0, now - r.updatedAt)}s ago. Raw data: /api/control.</p>
    </div>
  );
}
