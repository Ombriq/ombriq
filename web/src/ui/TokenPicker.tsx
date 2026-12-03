import { useEffect, useMemo, useState } from "react";
import { getAddress, isAddress } from "viem";
import { api } from "../lib/api.ts";
import { chainName, isHyperEvm, tokenInfo, type TokenInfo } from "../lib/chain.ts";
import type { KnownToken } from "../lib/tokens.ts";
import { TokenAvatar } from "../pages/Terminal.tsx";

/**
 * Pick a token: the desk's listed tokens first, then tokens other people have open requests for, or paste any contract.
 * Anyone can open a request for any contract, so a token from the room is marked unlisted: its name proves nothing.
 */
export function TokenPicker({ onPick, onClose, chainId, known }: { onPick: (t: TokenInfo) => void; onClose: () => void; chainId?: number; known: KnownToken[] }) {
  const where = chainName(chainId);
  const [list, setList] = useState<TokenInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [q, setQ] = useState("");
  const [lookup, setLookup] = useState<{ state: "idle" | "loading" | "ok" | "err"; t?: TokenInfo; msg?: string }>({ state: "idle" });

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // tokens from open blocks + known tokens, resolved through our server
  useEffect(() => {
    let alive = true;
    void api
      .listRfqs()
      .catch(() => [])
      .then((rows) => {
        // this desk's own requests only: a token address means something else on the other chain
        const here = rows.filter((r) => isHyperEvm(r.chainId) === isHyperEvm(chainId)).map((r) => r.token);
        // listed tokens first, in the desk's order; then the rest of the room
        const addrs = [...new Set([...known.map((m) => m.address), ...here].map((a) => getAddress(a)))];
        // each row shows as soon as it's read, in list order, so one slow token doesn't hold up the rest
        const slots: (TokenInfo | null)[] = addrs.map(() => null);
        return Promise.all(
          addrs.map((a, i) =>
            tokenInfo(a, chainId).then(
              (t) => {
                slots[i] = t;
                if (alive) setList(slots.filter((x): x is TokenInfo => !!x));
              },
              () => {},
            ),
          ),
        );
      })
      .finally(() => alive && setLoading(false));
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [chainId]);

  // pasted contract address → look it up on-chain, and pick it as soon as it resolves
  // (a full address is unambiguous; waiting for a second click lost users while the read took a few seconds)
  useEffect(() => {
    const v = q.trim();
    if (!isAddress(v)) return setLookup({ state: "idle" });
    let alive = true;
    setLookup({ state: "loading" });
    tokenInfo(getAddress(v), chainId).then(
      (t) => {
        if (!alive) return;
        setLookup({ state: "ok", t });
        onPick(t);
      },
      (e) => {
        if (!alive) return;
        const m = String(e?.message ?? "");
        // our own clear messages pass through; raw RPC errors become a plain sentence
        setLookup({
          state: "err",
          msg: m.startsWith("No token contract") ? m : `Couldn't read this token from ${where} right now. Check the address, or try again in a moment.`,
        });
      },
    );
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q]);

  const listed = useMemo(() => new Set(known.map((m) => m.address.toLowerCase())), [known]);
  const needle = q.trim().toLowerCase();
  const shown = useMemo(
    () => (needle && !isAddress(q.trim()) ? list.filter((t) => `${t.symbol} ${t.name}`.toLowerCase().includes(needle)) : list),
    [list, needle, q],
  );

  return (
    <div className="sheet-backdrop center" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="picker" role="dialog" aria-modal="true" aria-label="Select a token">
        <div className="picker-head">
          <b>Select a token</b>
          <button className="icon-btn" aria-label="Close" onClick={onClose}>
            ✕
          </button>
        </div>
        <input
          autoFocus
          className="picker-search"
          value={q}
          onChange={(e) => setQ(e.target.value)}
          onKeyDown={(e) => {
            // Enter picks: the pasted token (it auto-picks once read) or the first match
            if (e.key !== "Enter") return;
            e.preventDefault();
            if (lookup.state === "ok" && lookup.t) onPick(lookup.t);
            else if (!isAddress(q.trim()) && shown[0]) onPick(shown[0]);
          }}
          placeholder="Search, or paste a contract address"
          spellCheck={false}
        />
        {lookup.state === "loading" && <p className="muted small picker-note">Reading the contract on {where}… it's selected automatically when ready.</p>}
        {lookup.state === "err" && <p className="err small picker-note">{lookup.msg}</p>}
        <div className="picker-list">
          {lookup.state === "ok" && lookup.t && (
            <button className="picker-row" onClick={() => onPick(lookup.t!)}>
              <TokenAvatar address={lookup.t.address} symbol={lookup.t.symbol} size={34} />
              <span>
                <b>{lookup.t.symbol}</b>
                <i>{lookup.t.name}</i>
              </span>
              <em className="mono dim">pasted</em>
            </button>
          )}
          {shown.map((t) => (
            <button key={t.address} className="picker-row" onClick={() => onPick(t)}>
              <TokenAvatar address={t.address} symbol={t.symbol} size={34} />
              <span>
                <b>{t.symbol}</b>
                <i>{t.name}</i>
              </span>
              <em className="mono dim">
                {listed.has(t.address.toLowerCase()) ? null : <span className="tp-unlisted" title="Someone opened a request for this contract. It isn't on the desk's list: check the address yourself.">unlisted </span>}
                {t.address.slice(0, 6)}…{t.address.slice(-4)}
              </em>
            </button>
          ))}
          {!shown.length && lookup.state === "idle" && (
            <p className="muted small picker-note">{loading && !needle ? "Loading tokens…" : "No match. Paste the token's contract address."}</p>
          )}
        </div>
        <p className="fine picker-note">Any ERC-20 on {where}. Always check the contract address.</p>
      </div>
    </div>
  );
}
