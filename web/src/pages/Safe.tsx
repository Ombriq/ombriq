import { useCallback, useEffect, useMemo, useState } from "react";
import { useAccount } from "wagmi";
import { encodeFunctionData, formatEther, getAddress, isAddress, keccak256, parseAbi, toHex, type Address, type Hex } from "viem";
import { api, type ControlReport } from "../lib/api.ts";
import { explorerAddr, explorerTx, publicClient, vaultOwnerAction } from "../lib/chain.ts";
import {
  SAFE,
  TIMELOCK_ABI,
  approvalSignatures,
  approveSafeTx,
  createSafe,
  describeSafeTx,
  label,
  executeSafeTx,
  handoverBatch,
  readSafe,
  safeTxFromQuery,
  safeTxLink,
  safeTxState,
  scheduleCall,
  timelockProblems,
  type CallLine,
  type Named,
  type SafeInfo,
  type SafeTx,
  type SafeTxState,
} from "../lib/safe.ts";
import { Copy, Err, navigate, useAction, useSearch } from "../lib/ui.tsx";
import { PageHead } from "../ui/PageHead.tsx";

/** How long every vault change waits in public once the timelock is in front of the vault. */
const HANDOVER_DELAY = 2 * 86400;
const SAFE_KEY = "ombriq.safe";

const VAULT_ABI = parseAbi([
  "function setKeeper(address k)",
  "function queueAdapter(address a)",
  "function applyAdapter()",
  "function transferOwnership(address o)",
  "function acceptOwnership()",
]);
const SAFE_ADMIN_ABI = parseAbi([
  "function addOwnerWithThreshold(address owner, uint256 _threshold)",
  "function removeOwner(address prevOwner, address owner, uint256 _threshold)",
  "function changeThreshold(uint256 _threshold)",
]);
const SENTINEL = "0x0000000000000000000000000000000000000001" as Address;

/** An address in full (checksummed): signers compare every character, not the first and last few. */
function Addr({ a }: { a: string }) {
  return (
    <span className="sec-addr">
      <a href={explorerAddr(a as Address)} target="_blank" rel="noreferrer" className="mono break">
        {getAddress(a)} ↗
      </a>
      <Copy text={a} />
    </span>
  );
}

/** One call: what it does, then exactly where it goes, what it sends and its calldata. */
function CallRow({ l }: { l: CallLine }) {
  return (
    <li className={`safe-call ${l.level}`}>
      <span>
        {l.level === "danger" && <b>Don't approve: </b>}
        {l.level === "unknown" && <b>Check this yourself: </b>}
        {l.text}
      </span>
      <details>
        <summary className="muted small">Target, value and calldata</summary>
        <dl className="kv small">
          <dt>To</dt>
          <dd className="mono break">{getAddress(l.call.to)}</dd>
          <dt>HYPE</dt>
          <dd className={l.call.value > 0n ? "err" : ""}>{formatEther(l.call.value)}</dd>
          <dt>Calldata</dt>
          <dd>
            <code className="mono break">{l.call.data}</code> <Copy text={l.call.data} />
          </dd>
        </dl>
      </details>
    </li>
  );
}

// ─────────────────────────── a transaction link ───────────────────────────

function TxView({ tx, named }: { tx: SafeTx; named: Named }) {
  const { address } = useAccount();
  const [info, setInfo] = useState<SafeInfo | null>(null);
  const [st, setSt] = useState<SafeTxState | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [done, setDone] = useState<Hex | null>(null);
  const load = useCallback(async () => {
    try {
      const i = await readSafe(tx.safe);
      setInfo(i);
      setSt(await safeTxState(tx, i));
      setErr(null);
    } catch (e) {
      setErr(`Couldn't read the Safe ${tx.safe} on Elysium: ${(e as Error).message.split("\n")[0]}`);
    }
  }, [tx]);
  useEffect(() => {
    void load();
    const t = setInterval(load, 15_000);
    return () => clearInterval(t);
  }, [load]);

  const what = useMemo(() => describeSafeTx(tx, { ...named, safe: tx.safe, owners: info?.owners ?? [] }), [tx, named, info?.owners]);
  // a call this page didn't build: the signer confirms they have read its target and calldata themselves
  const [checked, setChecked] = useState(false);
  const approve = useAction(async () => {
    await approveSafeTx(tx.safe, st!.hash);
    await load();
  });
  const exec = useAction(async () => {
    const rc = await executeSafeTx(tx, approvalSignatures(st!.approved, info!.threshold, isOwner ? address : null));
    setDone(rc.transactionHash);
    await load();
  });

  if (err) return <p className="err">{err}</p>;
  if (!info || !st) return <p className="muted">Reading the Safe…</p>;
  const me = address?.toLowerCase();
  const isOwner = !!me && info.owners.some((o) => o.toLowerCase() === me);
  const iApproved = !!me && st.approved.some((o) => o.toLowerCase() === me);
  const count = st.approved.length + (isOwner && !iApproved ? 1 : 0);
  const ready = st.approved.length >= info.threshold || (isOwner && count >= info.threshold);
  const ran = st.stale;
  const nextUp = tx.nonce === info.nonce;
  const blocked = what.level === "danger" || info.problems.length > 0;
  const mayAct = !blocked && (what.level === "ok" || checked);

  return (
    <section className="card safe-card">
      <span className="label">Safe transaction #{tx.nonce.toString()}</span>
      {info.problems.length > 0 && <p className="err">This Safe isn't safe to sign for: {info.problems.join("; ")}.</p>}
      {what.problem ? (
        <p className="err">{what.problem}</p>
      ) : (
        <ul className="safe-lines">
          {what.lines.map((l, i) => (
            <CallRow key={i} l={l} />
          ))}
        </ul>
      )}
      <p className="muted small">
        Safe <Addr a={tx.safe} /> · {info.threshold} of {info.owners.length} signers · operation {tx.operation === 1 ? `batch (delegatecall to ${label(tx.to, {})})` : "call"} · hash{" "}
        <span className="mono break">{st.hash}</span>
      </p>
      {!blocked && what.level === "unknown" && !ran && (
        <label className="safe-check">
          <input type="checkbox" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
          <span>I've checked the target and calldata of every call marked above, and I want this to run.</span>
        </label>
      )}
      <ul className="safe-owners">
        {info.owners.map((o) => {
          const ok = st.approved.some((a) => a.toLowerCase() === o.toLowerCase());
          return (
            <li key={o}>
              <span className="muted small">signer</span> <Addr a={o} /> <span className={`ctl-tag safe-tag ${ok ? "ok" : "wait"}`}>{ok ? "approved" : "waiting"}</span>
              {me === o.toLowerCase() && <span className="muted small"> (you)</span>}
            </li>
          );
        })}
      </ul>
      {ran ? (
        <p className="ok">{done ? <>Executed: <a href={explorerTx(done)} target="_blank" rel="noreferrer">view the transaction ↗</a></> : "Done: the Safe's nonce has moved past this transaction (it ran, or another took its place)."}</p>
      ) : (
        <>
          <p className="small">
            {st.approved.length} of {info.threshold} approvals on-chain.
            {!nextUp && ` The Safe is at #${info.nonce}: the transactions before this one have to run first.`}
          </p>
          {iApproved && !ready && (
            <p className="muted small">
              Your approval is in. {info.threshold - st.approved.length === 1 ? "One more signer" : `${info.threshold - st.approved.length} more signers`} {info.threshold - st.approved.length === 1 ? "opens" : "open"} this link with their own wallet; the last one approves and executes in one transaction.
            </p>
          )}
          <div className="btn-group">
            {isOwner && !iApproved && mayAct && (
              <button type="button" className="btn primary sm" disabled={approve.busy} onClick={() => approve.run()}>
                {approve.busy ? "Waiting for Elysium…" : "Approve"}
              </button>
            )}
            {ready && nextUp && mayAct && (
              <button type="button" className="btn primary sm" disabled={exec.busy} onClick={() => exec.run()}>
                {exec.busy ? "Waiting for Elysium…" : isOwner && !iApproved ? "Approve and execute" : "Execute"}
              </button>
            )}
          </div>
          {!address && <p className="muted small">Connect a signer's wallet to approve. Once enough have approved, anyone can execute.</p>}
          {address && !isOwner && !ready && (
            <p className="err small">
              The connected wallet ({address.slice(0, 6)}…{address.slice(-4)}) isn't a signer of this Safe. Connect one of the signers above: switching accounts in the wallet may not switch the site, so disconnect and connect again with that account.
            </p>
          )}
          <Err msg={approve.error ?? exec.error} />
        </>
      )}
      <div className="refer-link">
        <code className="mono">{`${safeTxLink(tx).slice(0, 64)}…`}</code>
        <Copy text={safeTxLink(tx)} label="Copy link for the other signers" />
      </div>
      <p className="muted small">The approval is stored on the Safe itself (approveHash), so nothing goes through our server.</p>
    </section>
  );
}

// ─────────────────────────── create a Safe ───────────────────────────

function CreateSafe({ onCreated }: { onCreated: (a: Address) => void }) {
  const [owners, setOwners] = useState("");
  const [threshold, setThreshold] = useState("2");
  const list = owners.split(/[\s,]+/).filter(Boolean);
  const bad = list.filter((a) => !isAddress(a));
  const act = useAction(async () => {
    if (bad.length) throw new Error(`Not an address: ${bad[0]}`);
    onCreated(await createSafe(list as Address[], Number(threshold)));
  });
  return (
    <section className="card safe-card">
      <span className="label">Create a Safe on Elysium</span>
      <p className="muted small">Safe v1.4.1, from Safe's own factory at its canonical address. The wallet that creates it doesn't have to be a signer.</p>
      <label>
        <span className="muted small">Signers, one address per line</span>
        <textarea className="mono" rows={4} value={owners} onChange={(e) => setOwners(e.target.value)} placeholder={"0x…\n0x…\n0x…"} />
      </label>
      <div className="mk-row">
        <label>
          <span className="muted small">Signatures needed</span>
          <input inputMode="numeric" value={threshold} onChange={(e) => setThreshold(e.target.value.trim())} />
        </label>
      </div>
      {list.length > 0 && <p className="small">{bad.length ? <span className="err">Not an address: {bad[0]}</span> : `${threshold} of ${list.length} signers.`}</p>}
      <button type="button" className="btn primary sm" disabled={act.busy || !list.length || bad.length > 0} onClick={() => act.run()}>
        {act.busy ? "Waiting for Elysium…" : "Create the Safe"}
      </button>
      <Err msg={act.error} />
    </section>
  );
}

// ─────────────────────────── the handover ───────────────────────────

type Handover = { minDelay: number; problems: string[] } | null;

function HandoverSteps({ control, timelock, safe, onPropose }: { control: ControlReport | null; timelock: Address | null; safe: SafeInfo | null; onPropose: (t: { to: Address; data: Hex; operation: 0 | 1 }) => void }) {
  const { address } = useAccount();
  const [tl, setTl] = useState<Handover>(null);
  const [tlErr, setTlErr] = useState<string | null>(null);
  const owned = !!timelock && !!control && control.vault.owner.toLowerCase() === timelock.toLowerCase();
  useEffect(() => {
    setTl(null);
    setTlErr(null);
    // checked once the Safe is known, and only while the handover is still to do
    if (!timelock || !safe || owned) return;
    let alive = true;
    timelockProblems(timelock, safe.address).then(
      (r) => alive && setTl(r),
      (e) => alive && setTlErr((e as Error).message.split("\n")[0]),
    );
    return () => {
      alive = false;
    };
  }, [timelock, safe, owned]);
  // the handover goes ahead only for the pinned FeeTimelock, untouched, with the Safe as its only proposer
  const sound = !!tl && tl.problems.length === 0 && tl.minDelay === 0 && !!safe && safe.problems.length === 0;
  const offer = useAction(async () => {
    await vaultOwnerAction(control!.vault.address, "transferOwnership", timelock!);
  });
  const apply = useAction(async () => {
    await vaultOwnerAction(control!.vault.address, "applyAdapter");
  });
  if (!control) return null;
  const v = control.vault;
  const offered = !!timelock && v.pendingOwner?.toLowerCase() === timelock.toLowerCase();
  const iOwn = !!address && v.owner.toLowerCase() === address.toLowerCase();
  // a burn route whose wait is over: applied by today's owner now, or through the timelock (2 more days) later
  const routeReady = !!v.route.pending && v.route.pendingEta > 0 && Date.now() / 1000 >= v.route.pendingEta;
  return (
    <section className="card safe-card">
      <span className="label">Fee vault handover</span>
      <ol className="safe-steps">
        <li className={timelock ? "done" : ""}>
          The timelock: {timelock ? <Addr a={timelock} /> : "not deployed yet. It's deployed once the Safe exists, with the Safe as its only proposer."}
          {timelock && !owned && !safe && <span className="muted small"> Pick the Safe above to check it.</span>}
          {timelock && !owned && safe && !tl && !tlErr && <span className="muted small"> Checking it on Elysium…</span>}
          {tlErr && <span className="err small"> Couldn't check it: {tlErr}</span>}
          {tl && tl.problems.length === 0 && <span className="ok small"> Checked: FeeTimelock's code, this Safe is its only proposer, anyone executes, wait {tl.minDelay / 3600} h.</span>}
          {tl && tl.problems.length > 0 && <span className="err small"> Don't hand over: {tl.problems.join("; ")}.</span>}
          {tl && tl.problems.length === 0 && tl.minDelay !== 0 && !owned && <span className="err small"> Its wait is already {tl.minDelay / 3600} h, so the one-transaction handover won't work.</span>}
        </li>
        <li className={owned || offered ? "done" : ""}>
          The vault's owner (<Addr a={v.owner} />) offers the vault to the timelock.
          {!owned && routeReady && (
            <span className="muted small">
              {" "}
              A burn route is queued and its wait is over: apply it first, or after the handover it waits another {HANDOVER_DELAY / 86400} days in the timelock.
              {iOwn && (
                <>
                  {" "}
                  <button type="button" className="btn sm" disabled={apply.busy} onClick={() => apply.run()}>
                    {apply.busy ? "Waiting for Elysium…" : "Apply the queued burn route"}
                  </button>
                  <Err msg={apply.error} />
                </>
              )}
            </span>
          )}
          {timelock && !owned && !offered && iOwn && sound && (
            <>
              {" "}
              <button type="button" className="btn primary sm" disabled={offer.busy} onClick={() => offer.run()}>
                {offer.busy ? "Waiting for Elysium…" : "Offer the vault to the timelock"}
              </button>
              <Err msg={offer.error} />
            </>
          )}
          {timelock && !owned && !offered && !iOwn && sound && <span className="muted small"> Connect the owner wallet to do it.</span>}
        </li>
        <li className={owned ? "done" : ""}>
          The Safe, in one transaction: the timelock accepts the vault, then sets its own wait to {HANDOVER_DELAY / 86400} days.
          {offered && safe && sound && (
            <>
              {" "}
              <button type="button" className="btn primary sm" onClick={() => onPropose(handoverBatch(timelock!, v.address, HANDOVER_DELAY))}>
                Propose it
              </button>
            </>
          )}
        </li>
      </ol>
      {owned && <p className="ok small">Done: every change to the vault now waits in public before anyone can run it.</p>}
    </section>
  );
}

// ─────────────────────────── propose ───────────────────────────

type Kind = "keeper" | "route" | "apply" | "owner" | "addSigner" | "removeSigner" | "threshold";

function Propose({ safe, control, timelock, onPropose }: { safe: SafeInfo; control: ControlReport | null; timelock: Address | null; onPropose: (t: { to: Address; data: Hex; operation: 0 | 1 }) => void }) {
  const [kind, setKind] = useState<Kind>("addSigner");
  const [addr, setAddr] = useState("");
  const [n, setN] = useState(String(safe.threshold));
  const [err, setErr] = useState<string | null>(null);
  const vault = control?.vault.address ?? null;
  const viaTimelock = !!timelock && !!control && control.vault.owner.toLowerCase() === timelock.toLowerCase();
  const safeOwnsVault = !!control && control.vault.owner.toLowerCase() === safe.address.toLowerCase();
  const vaultKinds = viaTimelock || safeOwnsVault;

  const build = async () => {
    setErr(null);
    try {
      const need = () => {
        if (!isAddress(addr)) throw new Error("Enter an address.");
        return getAddress(addr);
      };
      const th = Number(n);
      let call: { to: Address; data: Hex };
      switch (kind) {
        case "addSigner":
          call = { to: safe.address, data: encodeAdmin("addOwnerWithThreshold", [need(), BigInt(th)]) };
          break;
        case "removeSigner": {
          const who = need();
          const i = safe.owners.findIndex((o) => o.toLowerCase() === who.toLowerCase());
          if (i < 0) throw new Error("That address isn't a signer.");
          call = { to: safe.address, data: encodeAdmin("removeOwner", [i === 0 ? SENTINEL : safe.owners[i - 1], who, BigInt(th)]) };
          break;
        }
        case "threshold":
          call = { to: safe.address, data: encodeAdmin("changeThreshold", [BigInt(th)]) };
          break;
        default: {
          const data =
            kind === "keeper" ? encodeVault("setKeeper", [need()]) : kind === "route" ? encodeVault("queueAdapter", [need()]) : kind === "owner" ? encodeVault("transferOwnership", [need()]) : encodeVault("applyAdapter", []);
          if (!vault) throw new Error("The fee vault isn't known yet.");
          if (viaTimelock) {
            const c = await publicClient();
            const delay = await c.readContract({ address: timelock!, abi: TIMELOCK_ABI, functionName: "getMinDelay" });
            // a fresh salt: the timelock refuses an operation id it has seen before, even a finished one
            const salt = keccak256(toHex(`${Date.now()}:${Math.random()}`));
            const s = scheduleCall(timelock!, vault, data, delay, salt);
            return onPropose(s);
          }
          call = { to: vault, data };
        }
      }
      onPropose({ ...call, operation: 0 });
    } catch (e) {
      setErr((e as Error).message);
    }
  };

  const kinds: [Kind, string][] = [
    ["addSigner", "Add a signer"],
    ["removeSigner", "Remove a signer"],
    ["threshold", "Change the threshold"],
    ...(vaultKinds
      ? ([
          ["keeper", "Vault: change the keeper"],
          ["route", "Vault: queue a burn route"],
          ["apply", "Vault: switch on the queued route"],
          ["owner", "Vault: hand to a new owner"],
        ] as [Kind, string][])
      : []),
  ];
  const needsAddr = kind !== "threshold" && kind !== "apply";
  const needsN = kind === "addSigner" || kind === "removeSigner" || kind === "threshold";
  return (
    <section className="card safe-card">
      <span className="label">New Safe transaction</span>
      <div className="seg">
        {kinds.map(([k, l]) => (
          <button key={k} type="button" className={kind === k ? "on" : ""} onClick={() => setKind(k)}>
            {l}
          </button>
        ))}
      </div>
      <div className="mk-row">
        {needsAddr && (
          <label>
            <span className="muted small">Address</span>
            <input className="mono" value={addr} onChange={(e) => setAddr(e.target.value.trim())} placeholder="0x…" />
          </label>
        )}
        {needsN && (
          <label>
            <span className="muted small">Signatures needed after this</span>
            <input inputMode="numeric" value={n} onChange={(e) => setN(e.target.value.trim())} />
          </label>
        )}
      </div>
      {viaTimelock && kinds.find(([k]) => k === kind)?.[1].startsWith("Vault") && <p className="muted small">Goes through the timelock: it's queued now and can be run by anyone once the wait is over.</p>}
      <button type="button" className="btn primary sm" onClick={() => void build()}>
        Make the link
      </button>
      <Err msg={err} />
    </section>
  );
}

const encodeAdmin = (fn: "addOwnerWithThreshold" | "removeOwner" | "changeThreshold", args: unknown[]) =>
  encodeFn(SAFE_ADMIN_ABI, fn, args);
const encodeVault = (fn: "setKeeper" | "queueAdapter" | "transferOwnership" | "applyAdapter", args: unknown[]) => encodeFn(VAULT_ABI, fn, args);
function encodeFn(abi: readonly unknown[], functionName: string, args: unknown[]): Hex {
  return encodeFunctionData({ abi, functionName, args } as never);
}

// ─────────────────────────── page ───────────────────────────

export function SafePage() {
  // the query names the transaction: "Propose it" and "Back to the Safe" change it without leaving /safe
  const search = useSearch();
  const q = useMemo(() => new URLSearchParams(search), [search]);
  const linked = useMemo(() => safeTxFromQuery(q), [q]);
  const [cfgSafe, setCfgSafe] = useState<Address | null>(null);
  const [timelock, setTimelock] = useState<Address | null>(null);
  const [control, setControl] = useState<ControlReport | null>(null);
  const [safeAddr, setSafeAddr] = useState<string>(() => q.get("safe") ?? localStorage.getItem(SAFE_KEY) ?? "");
  const [safe, setSafe] = useState<SafeInfo | null>(null);
  const [safeErr, setSafeErr] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  // a transaction is only described once the vault and timelock are known: before that, their calls would read
  // as calls to unknown contracts
  const [contextReady, setContextReady] = useState(false);

  useEffect(() => {
    void Promise.allSettled([
      api.config().then((c) => {
        setTimelock(c.timelock ?? null);
        setCfgSafe(c.teamSafe ?? null);
        if (c.teamSafe) setSafeAddr((s) => s || c.teamSafe!);
      }),
      api.control().then(setControl),
    ]).then(() => setContextReady(true));
  }, []);

  useEffect(() => {
    setSafe(null);
    setSafeErr(null);
    if (!isAddress(safeAddr)) return;
    let alive = true;
    readSafe(getAddress(safeAddr)).then(
      (s) => {
        if (!alive) return;
        setSafe(s);
        localStorage.setItem(SAFE_KEY, s.address);
      },
      () => alive && setSafeErr("No Safe at this address on Elysium."),
    );
    return () => {
      alive = false;
    };
  }, [safeAddr]);

  const named: Named = { vault: control?.vault.address ?? null, timelock, safe: safe?.address ?? null };
  const propose = (t: { to: Address; data: Hex; operation: 0 | 1 }) => {
    if (!safe) return;
    const tx: SafeTx = { safe: safe.address, to: t.to, value: 0n, data: t.data, operation: t.operation, nonce: safe.nonce };
    navigate(safeTxLink(tx).replace(location.origin, ""));
  };

  return (
    <div className="doc safe-page">
      <PageHead
        slug="safe"
        label="Safe multisig"
        title="Safe multisig."
        accent="Several keys for every change."
        sub="Create a Safe on Elysium, propose a change, approve it with each signer's wallet and run it. Approvals are stored on the Safe itself, so anyone can check who signed."
        compact
      />

      {linked ? (
        <>
          {contextReady ? <TxView key={search} tx={linked} named={named} /> : <p className="muted">Reading the fee vault and the timelock…</p>}
          <p>
            <a href="/safe" onClick={(e) => (e.preventDefault(), navigate("/safe"))}>
              ← Back to the Safe
            </a>
          </p>
        </>
      ) : (
        <>
          <section className="card safe-card">
            <span className="label">Safe</span>
            <div className="mk-row">
              <label>
                <span className="muted small">Safe address on Elysium{cfgSafe ? " (the desk's Safe is filled in)" : ""}</span>
                <input className="mono" value={safeAddr} onChange={(e) => setSafeAddr(e.target.value.trim())} placeholder="0x…" />
              </label>
            </div>
            {safeErr && <p className="err">{safeErr}</p>}
            {safe && (
              <>
                <p className="small">
                  <Addr a={safe.address} /> · Safe {safe.version ?? ""} · {safe.threshold} of {safe.owners.length} signers · next transaction #{safe.nonce.toString()}
                </p>
                <ul className="safe-owners">
                  {safe.owners.map((o) => (
                    <li key={o}>
                      <Addr a={o} />
                    </li>
                  ))}
                </ul>
              </>
            )}
            {!creating && (
              <button type="button" className="btn ghost sm" onClick={() => setCreating(true)}>
                Create a new Safe
              </button>
            )}
          </section>

          {creating && (
            <CreateSafe
              onCreated={(a) => {
                setCreating(false);
                setSafeAddr(a);
              }}
            />
          )}

          <HandoverSteps control={control} timelock={timelock} safe={safe} onPropose={propose} />

          {safe && <Propose safe={safe} control={control} timelock={timelock} onPropose={propose} />}
        </>
      )}
    </div>
  );
}

