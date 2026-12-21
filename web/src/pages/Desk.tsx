import { useCallback, useEffect, useState } from "react";
import { formatUnits, getAddress, isAddress, zeroAddress, type Address } from "viem";
import { useAccount } from "wagmi";
import { chainName, connectWallet, desks, explorerAddr, tokenInfo, type DeskInfo } from "../lib/chain.ts";
import { amountOf, createDesk, readDesk, rowState, runDesk, savedDesk, savedDesks, saveDesk, type DeskAction, type DeskRow, type DeskView } from "../lib/desk.ts";
import { knownToken } from "../lib/tokens.ts";
import { Copy, Err, Link, Pill, short, useAction } from "../lib/ui.tsx";

type Open = { address: Address; chainId: number };

/** /desk?a=0x…&chain=999 names a desk, so its link can be kept or shared; everything in it is public on-chain. */
function fromUrl(): { address: Address; chain: number | null } | null {
  const q = new URLSearchParams(window.location.search);
  const a = q.get("a");
  return a && isAddress(a) ? { address: getAddress(a), chain: Number(q.get("chain")) || null } : null;
}

const show = (n: bigint, decimals: number) => Number(formatUnits(n, decimals)).toLocaleString("en-US", { maximumFractionDigits: 6 });

const STATE = {
  ready: ["ok", "Ready"],
  closed: ["warn", "Desk closed"],
  empty: ["muted", "Empty"],
  "no limit": ["warn", "Set a limit"],
  "used up": ["info", "Used up today"],
} as const;

/**
 * /desk — a maker's own desk contract, run from the owner's wallet: create it, fund it, set daily limits, withdraw,
 * change the signer or close it. The autopilot signs quotes against it (MAKERS.md, "Fill now").
 */
export function Desk() {
  const [chains, setChains] = useState<DeskInfo[] | null>(null);
  const [open, setOpen] = useState<Open | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);

  useEffect(() => {
    desks().then(
      (all) => {
        setChains(all);
        const u = fromUrl();
        if (u) setOpen({ address: u.address, chainId: all.find((d) => d.chainId === u.chain)?.chainId ?? all[0].chainId });
      },
      (e) => setLoadErr((e as Error).message),
    );
  }, []);

  const go = (d: Open | null) => {
    window.history.replaceState(null, "", d ? `/desk?a=${d.address}&chain=${d.chainId}` : "/desk");
    setOpen(d);
  };

  return (
    <div className="doc makers">
      <span className="label">Maker desk</span>
      <h1>
        Your inventory. <span className="copper">Your contract.</span>
      </h1>
      <p className="lede">
        A desk holds what you trade with, and backs quotes that requesters fill in one transaction. Your autopilot signs the prices. Only the
        wallet that owns the desk can take the funds out.
      </p>
      <Err msg={loadErr} />
      {!chains ? !loadErr && <p className="muted">Loading…</p> : open ? <DeskPanel key={`${open.chainId}:${open.address}`} desk={open} onLeave={() => go(null)} /> : <Start chains={chains} onOpen={go} />}
    </div>
  );
}

function Start({ chains, onOpen }: { chains: DeskInfo[]; onOpen: (d: Open) => void }) {
  const [chainId, setChainId] = useState(chains[0].chainId);
  const [signer, setSigner] = useState("");
  const [existing, setExisting] = useState("");
  const { address: me } = useAccount();
  const saved = savedDesks();

  const create = useAction(async () => {
    const s = signer.trim();
    if (!isAddress(s) || s === zeroAddress) throw new Error("Enter the address of the wallet your autopilot runs with.");
    const r = await createDesk(chainId, getAddress(s));
    saveDesk({ address: r.desk, chainId, signer: getAddress(s) });
    onOpen({ address: r.desk, chainId });
  });
  const find = useAction(async () => {
    const a = existing.trim();
    if (!isAddress(a)) throw new Error("Enter a desk's address.");
    onOpen({ address: getAddress(a), chainId });
  });
  const same = !!me && me.toLowerCase() === signer.trim().toLowerCase();

  return (
    <>
      <div className="seg" role="group" aria-label="Chain">
        {chains.map((d) => (
          <button type="button" key={d.chainId} className={chainId === d.chainId ? "on" : ""} aria-pressed={chainId === d.chainId} onClick={() => setChainId(d.chainId)}>
            {d.key === "hyperevm" ? "Stocks on HyperEVM" : `Tokens on ${d.name}`}
          </button>
        ))}
      </div>

      {saved.length > 0 && (
        <>
          <h2>Your desks</h2>
          <section className="card mk-list">
            {saved.map((d) => (
              <button type="button" className="btn dk-saved" key={`${d.chainId}:${d.address}`} onClick={() => onOpen(d)}>
                <span className="mono">{short(d.address)}</span> <span className="muted small">{chainName(d.chainId)}</span>
              </button>
            ))}
          </section>
        </>
      )}

      <h2>Create a desk</h2>
      <section className="card mk-form">
        <p className="muted small">
          Connect the wallet that should own the desk. The owner can never be changed, so use one you keep safe, not the wallet on your server.
        </p>
        <div className="mk-row">
          <label>
            <span className="muted small">Signer: the wallet your autopilot runs with</span>
            <input value={signer} onChange={(e) => setSigner(e.target.value)} placeholder="0x…" spellCheck={false} />
          </label>
          <button className="btn primary" disabled={create.busy || !signer.trim()} onClick={() => create.run()}>
            {create.busy ? "Creating…" : `Create on ${chainName(chainId)}`}
          </button>
        </div>
        {same && <p className="err">Owner and signer are the same wallet. If the key on your server leaks, everything in the desk is lost with it.</p>}
        <p className="muted small">The signer can only sign quotes, within the daily limits you set. It can't withdraw.</p>
        <Err msg={create.error} />
      </section>

      <h2>Open one you have</h2>
      <section className="card mk-form">
        <div className="mk-row">
          <label>
            <span className="muted small">Desk address on {chainName(chainId)}</span>
            <input value={existing} onChange={(e) => setExisting(e.target.value)} placeholder="0x…" spellCheck={false} />
          </label>
          <button className="btn" disabled={find.busy || !existing.trim()} onClick={() => find.run()}>
            Open
          </button>
        </div>
        <Err msg={find.error} />
      </section>
      <p className="muted small">
        New to this? <Link to="/makers">Become a maker</Link> builds the autopilot's rules first.
      </p>
    </>
  );
}

function DeskPanel({ desk, onLeave }: { desk: Open; onLeave: () => void }) {
  const { address: me } = useAccount();
  const [view, setView] = useState<DeskView | null>(null);
  const [readErr, setReadErr] = useState<string | null>(null);
  const [extra, setExtra] = useState<Address[]>([]);
  const [done, setDone] = useState<string | null>(null);
  // the signer the owner agreed to in this browser, if any (SavedDesk)
  const [agreed, setAgreed] = useState<Address | null>(() => savedDesk(desk)?.signer ?? null);
  const agree = (signer: Address) => {
    saveDesk({ ...desk, signer });
    setAgreed(signer);
  };

  const load = useCallback(async () => {
    try {
      const v = await readDesk(desk.address, desk.chainId, extra);
      setView(v);
      setReadErr(null);
      return v;
    } catch (e: any) {
      setReadErr(e?.shortMessage ?? e?.message ?? String(e));
      return null;
    }
  }, [desk.address, desk.chainId, extra]);
  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 20_000);
    return () => clearInterval(t);
  }, [load]);

  const act = useAction(async (a: DeskAction, said: string) => {
    setDone(null);
    await runDesk(desk.address, desk.chainId, a);
    if (a.do === "signer" && a.signer !== zeroAddress) agree(a.signer);
    setDone(said);
    await load();
  });
  const connect = useAction(async () => void (await connectWallet(desk.chainId)));

  if (!view)
    return (
      <section className="card mk-list">
        {readErr ? <Err msg={readErr} /> : <p className="muted">Reading the desk…</p>}
        <div className="mk-acts">
          <button className="btn" onClick={onLeave}>
            Another desk
          </button>
        </div>
      </section>
    );

  const mine = !!me && me === view.owner;
  const key = desk.chainId === 999 ? "hyperevm" : "elysium";
  const snippet = `"desk": { "${key}": "${view.address}" }`;
  // the pay tokens and whatever is in use; the rest can be picked in the form
  const used = view.rows.filter((r) => r.holds > 0n || r.perDay > 0n || extra.includes(r.asset));

  return (
    <>
      <section className="card mk-list">
        <div className="dk-top">
          {view.closed ? <Pill tone="warn">Closed: no quote can be filled</Pill> : <Pill tone="ok">Open</Pill>}
          <span className="muted small">{chainName(view.chainId)}</span>
          <button className="btn" onClick={onLeave}>
            Another desk
          </button>
        </div>
        <dl className="kv">
          <dt>Desk</dt>
          <dd>
            <a className="mono" href={explorerAddr(view.address, view.chainId)} target="_blank" rel="noreferrer">
              {short(view.address)} ↗
            </a>{" "}
            <Copy text={view.address} />
          </dd>
          <dt>Owner</dt>
          <dd>
            <span className="mono">{short(view.owner)}</span> {mine && <span className="muted small">this wallet</span>}
          </dd>
          <dt>Signer</dt>
          <dd className="mono dk-addr">{view.closed ? "none" : view.signer}</dd>
        </dl>
        {view.signer === view.owner && <p className="err">Owner and signer are the same wallet. If the key on your server leaks, everything in the desk is lost with it.</p>}
        <Err msg={readErr} />
      </section>

      <h2>Inventory</h2>
      {used.length === 0 ? (
        <p className="muted">Nothing in it yet. Add what you sell, and what you buy with.</p>
      ) : (
        <div className="table-wrap">
          <table className="plain mk-table">
            <thead>
              <tr>
                <th>Token</th>
                <th>Quotes</th>
                <th>Holds</th>
                <th>Daily limit</th>
                <th>Left today</th>
              </tr>
            </thead>
            <tbody>
              {used.map((r) => {
                const [tone, words] = STATE[rowState(view, r)];
                return (
                  <tr key={r.asset}>
                    <td>
                      <b>{r.symbol}</b>
                    </td>
                    <td>
                      <Pill tone={tone}>{words}</Pill>
                    </td>
                    <td className="mono">{show(r.holds, r.decimals)}</td>
                    <td className="mono">{show(r.perDay, r.decimals)}</td>
                    <td className="mono">{show(r.leftToday, r.decimals)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {view.unread.length > 0 && <p className="muted small">Couldn't read: {view.unread.join(", ")}. The desk may hold some.</p>}
      <p className="muted small">Limits count what quotes take out in one UTC day. Without one, nothing can leave through a quote.</p>

      {!me ? (
        <section className="card mk-list">
          <p className="muted small">Connect the owner wallet to manage this desk.</p>
          <div className="mk-acts">
            <button className="btn primary" disabled={connect.busy} onClick={() => connect.run()}>
              {connect.busy ? "Connecting…" : "Connect wallet"}
            </button>
          </div>
          <Err msg={connect.error} />
        </section>
      ) : !mine ? (
        <section className="card mk-list">
          <p>
            Only its owner, <span className="mono">{short(view.owner)}</span>, can manage this desk. You're connected as{" "}
            <span className="mono">{short(me)}</span>.
          </p>
        </section>
      ) : (
        <Manage view={view} trusted={view.closed || agreed === view.signer} onAgree={agree} busy={act.busy} run={act.run} done={done} error={act.error} onAdd={(a) => setExtra((x) => (x.includes(a) ? x : [...x, a]))} />
      )}

      <h2>Quote from it</h2>
      <section className="card mk-run">
        <p className="muted small">
          Add this line to the autopilot's rules.json, next to "rules", and restart it. It must run with the signer's key
          {view.closed ? "" : `, ${short(view.signer)}`}.
        </p>
        <div className="cmd-bar block-cmd">
          <pre>{snippet}</pre>
          <Copy text={snippet} />
        </div>
      </section>
    </>
  );
}

function Manage({ view, trusted, onAgree, busy, run, done, error, onAdd }: { view: DeskView; trusted: boolean; onAgree: (signer: Address) => void; busy: boolean; run: (a: DeskAction, said: string) => Promise<void>; done: string | null; error: string | null; onAdd: (a: Address) => void }) {
  const [asset, setAsset] = useState<Address>(view.rows[0].asset);
  const [amount, setAmount] = useState("");
  const [bad, setBad] = useState<string | null>(null);
  const [other, setOther] = useState("");
  const [signer, setSigner] = useState("");
  const [sure, setSure] = useState(false);
  const [again, setAgain] = useState<string | null>(null);
  const [mine, setMine] = useState("");
  // never another token in its place: an amount typed for one must not be sent as another
  const row = view.rows.find((r) => r.asset === asset);
  // a finished amount is cleared, so a second press can't send it again
  useEffect(() => {
    if (!done) return;
    setAmount("");
    setSigner("");
  }, [done]);

  const move = (what: "fund" | "withdraw" | "limit") => {
    setBad(null);
    if (!row) return;
    let n: bigint;
    try {
      n = amountOf(amount, row, what === "limit");
    } catch (e) {
      setBad((e as Error).message);
      return;
    }
    const x = `${show(n, row.decimals)} ${row.symbol}`;
    void run(what === "withdraw" ? { do: what, row, amount: n } : { do: what, row, amount: n, signer: view.signer }, what === "fund" ? `Added ${x}.` : what === "withdraw" ? `Withdrew ${x} to your wallet.` : `Quotes can now take out ${x} a day.`);
  };
  const choose = (a: Address) => {
    setAsset(a);
    setAmount("");
    setBad(null);
  };
  const agree = () => {
    setBad(null);
    const s = mine.trim();
    if (!isAddress(s)) return setBad("Enter the address of the wallet your autopilot runs with.");
    if (getAddress(s) !== view.signer) return setBad(`This desk isn't signed by that wallet but by ${view.signer}. Don't put anything in it unless you know that wallet.`);
    onAgree(view.signer);
  };
  const add = useAction(async () => {
    const a = other.trim();
    if (!isAddress(a)) throw new Error("Enter a token's address.");
    const t = await tokenInfo(getAddress(a), view.chainId);
    onAdd(t.address);
    choose(t.address);
    setOther("");
  });
  const change = () => {
    setBad(null);
    const s = signer.trim();
    if (!isAddress(s) || s === zeroAddress) return setBad("Enter the address of the wallet your autopilot runs with.");
    const to = getAddress(s);
    if (to === view.signer) return setBad("That wallet signs this desk's quotes already.");
    // the contract only looks at who signs now, so an earlier signer's prices come back with it
    if (savedDesk(view)?.signers.includes(to) && again !== to) return setAgain(to);
    setAgain(null);
    void run({ do: "signer", signer: to }, `Quotes are now signed by ${short(to)}. Prices from any other signer are void.`);
  };

  return (
    <>
      <h2>Fund it and set limits</h2>
      {!trusted && (
        <section className="card mk-form dk-check">
          <p>
            <b>Is this your desk?</b> Anyone can create a desk that names your wallet as its owner, and sign its quotes themselves. What you add
            would go to them.
          </p>
          <div className="mk-row">
            <label>
              <span className="muted small">Enter the wallet your autopilot runs with. Don't copy it from this page.</span>
              <input value={mine} onChange={(e) => setMine(e.target.value)} placeholder="0x…" spellCheck={false} />
            </label>
            <button className="btn primary" disabled={!mine.trim()} onClick={agree}>
              Check the signer
            </button>
          </div>
          <p className="muted small">Until it matches you can only withdraw or close.</p>
        </section>
      )}
      <section className="card mk-form">
        <div className="mk-row">
          <label>
            <span className="muted small">Token</span>
            <select value={asset} onChange={(e) => choose(e.target.value as Address)}>
              {!row && <option value={asset}>{knownToken(asset)?.symbol ?? short(asset)}</option>}
              {view.rows.map((r) => (
                <option key={r.asset} value={r.asset}>
                  {r.symbol}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="muted small">Amount{row ? ` (${row.symbol})` : ""}</span>
            <input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0" />
          </label>
        </div>
        <div className="mk-acts">
          <button className="btn primary" disabled={busy || !row || !trusted} onClick={() => move("fund")}>
            Add to desk
          </button>
          <button className="btn" disabled={busy || !row || !trusted} onClick={() => move("limit")}>
            Set as daily limit
          </button>
          <button className="btn" disabled={busy || !row} onClick={() => move("withdraw")}>
            Withdraw
          </button>
          {row && row.holds > 0n && (
            <button type="button" className="btn" onClick={() => setAmount(formatUnits(row.holds, row.decimals))}>
              Use all it holds
            </button>
          )}
        </div>
        {!row && <p className="muted small">Couldn't read this token just now. Trying again.</p>}
        {busy && <p className="muted small">Confirm in your wallet, then wait for it to land on {chainName(view.chainId)}. This can take a minute.</p>}
        <Err msg={bad ?? error} />
        {done && <p className="ok">{done}</p>}
        <div className="mk-row">
          <label>
            <span className="muted small">A token that isn't listed</span>
            <input value={other} onChange={(e) => setOther(e.target.value)} placeholder="0x… token address" spellCheck={false} />
          </label>
          <button className="btn" disabled={add.busy || !other.trim()} onClick={() => add.run()}>
            Add to the list
          </button>
        </div>
        <Err msg={add.error} />
      </section>

      <h2>{view.closed ? "Open it again" : "Change the signer, or close it"}</h2>
      <section className="card mk-form">
        <div className="mk-row">
          <label>
            <span className="muted small">New signer: the wallet your autopilot runs with</span>
            <input value={signer} onChange={(e) => (setSigner(e.target.value), setAgain(null))} placeholder="0x…" spellCheck={false} />
          </label>
          <button className="btn" disabled={busy || !signer.trim()} onClick={change}>
            {again ? "Yes, use it again" : view.closed ? "Open with this signer" : "Change signer"}
          </button>
        </div>
        {again && (
          <p className="err">
            {short(again)} has signed for this desk before. Every price it sent that hasn't run out can be filled again. If its key leaked, use a
            new wallet instead.
          </p>
        )}
        {view.closed && <p className="muted small">If you closed it because a key leaked, name a new wallet: an earlier signer's unexpired prices work again with it.</p>}
        {!view.closed && (
          <div className="mk-acts">
            <button
              className="btn"
              disabled={busy}
              onClick={() => {
                if (!sure) return setSure(true);
                setSure(false);
                void run({ do: "signer", signer: zeroAddress }, "The desk is closed. None of its quotes can be filled.");
              }}
            >
              {sure ? "Yes, close the desk" : "Close the desk"}
            </button>
            <span className="muted small">No price can be filled while it's closed. The funds stay in it, and you can still withdraw them.</span>
          </div>
        )}
      </section>
    </>
  );
}
