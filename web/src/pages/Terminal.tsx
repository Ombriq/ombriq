import { useEffect, useMemo, useState } from "react";
import { PageHead } from "../ui/PageHead.tsx";
import { knownToken, type TokenIcon } from "../lib/tokens.ts";
import { formatUnits, zeroAddress, type Address } from "viem";
import { api, type Rfq } from "../lib/api.ts";
import { isHyperEvm, tokenInfo, type TokenInfo } from "../lib/chain.ts";
import { sideOf } from "../lib/sealed.ts";
import { exportBackup, importBackup, saved } from "../lib/store.ts";
import { Copy, Link, short, useNow, usePoll } from "../lib/ui.tsx";
import { NewBlock } from "./NewBlock.tsx";
import { PrivateMark, RoomBar } from "../ui/PrivateRoom.tsx";
import { useRoomPass } from "../lib/room.ts";
import { dropZeros } from "../lib/text.ts";

// ───────────────────────── helpers ─────────────────────────

/** 250000 → "250K", 1234567 → "1.23M" */
export function compact(v: bigint | string, decimals: number) {
  const n = Number(formatUnits(BigInt(v), decimals));
  if (!Number.isFinite(n)) return "—";
  const abs = Math.abs(n);
  const [d, s] = abs >= 1e9 ? [1e9, "B"] : abs >= 1e6 ? [1e6, "M"] : abs >= 1e3 ? [1e3, "K"] : [1, ""];
  const x = n / d;
  return dropZeros(x >= 100 || s === "" ? x.toLocaleString("en-US", { maximumFractionDigits: s === "" ? 4 : 0 }) : x.toFixed(x >= 10 ? 1 : 2)) + s;
}

function timeLeft(sec: number) {
  if (sec <= 0) return "closed";
  if (sec >= 3600) return `${Math.floor(sec / 3600)}h ${Math.floor((sec % 3600) / 60)}m`;
  if (sec >= 60) return `${Math.floor(sec / 60)}m`;
  return `${sec}s`;
}

/** Deterministic avatar: hue from the contract address, initials from the symbol. */
export function TokenAvatar({ address, symbol, size = 52, side, img }: { address: Address; symbol?: string; size?: number; side?: "buy" | "sell"; img?: string | null }) {
  const known = knownToken(address);
  if (known) return <LogoAvatar icon={known.icon} size={size} side={side} />;
  if (img) return <LogoAvatar icon={{ img, bg: "#15130f" }} size={size} side={side} />;
  const h = Number.parseInt(address.slice(2, 8), 16) % 360;
  const h2 = (h + 50) % 360;
  const label = address === zeroAddress ? "Ξ" : (symbol ?? "?").replace(/[^A-Za-z0-9]/g, "").slice(0, 2).toUpperCase() || "?";
  return (
    <span
      className={`avatar ${side ?? ""}`}
      style={{
        width: size,
        height: size,
        // a lit coin: highlight top-left, body colour, darker rim
        background: `radial-gradient(circle at 32% 26%, hsl(${h} 95% 78%) 0%, hsl(${h} 78% 52%) 34%, hsl(${h2} 82% 30%) 78%, hsl(${h2} 85% 18%) 100%)`,
        fontSize: size * 0.36,
      }}
      aria-hidden="true"
    >
      {label}
    </span>
  );
}

/** The token's real logo on its brand colour. */
function LogoAvatar({ icon, size, side }: { icon: TokenIcon; size: number; side?: "buy" | "sell" }) {
  return (
    <span className={`avatar logo ${side ?? ""}`} style={{ width: size, height: size, background: icon.bg, color: icon.fg }} aria-hidden="true">
      {icon.img ? (
        <img src={icon.img} alt="" width={size} height={size} loading="lazy" decoding="async" />
      ) : icon.text ? (
        <span className="logo-text" style={{ fontSize: size * (icon.text.length > 3 ? 0.24 : 0.28) }}>
          {icon.text}
        </span>
      ) : (
        <svg viewBox="0 0 24 24" width={size * 0.56} height={size * 0.56}>
          {icon.mark === "microsoft" ? (
            <>
              <rect x="1" y="1" width="10.5" height="10.5" fill="#F25022" />
              <rect x="12.5" y="1" width="10.5" height="10.5" fill="#7FBA00" />
              <rect x="1" y="12.5" width="10.5" height="10.5" fill="#00A4EF" />
              <rect x="12.5" y="12.5" width="10.5" height="10.5" fill="#FFB900" />
            </>
          ) : icon.mark === "amazon" ? (
            <>
              <text x="12" y="14.5" textAnchor="middle" fontSize="17" fontWeight="700" fontFamily="Arial, Helvetica, sans-serif" fill="#ffffff">
                a
              </text>
              <path d="M4.5 17.2c4.6 2.9 10.4 2.9 15 0" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
              <path d="M17.6 15.6l2.3 1.4-1.1 2.4" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
            </>
          ) : (
            <path d={icon.path} fill="currentColor" />
          )}
        </svg>
      )}
    </span>
  );
}

function useTok(addr: Address, chainId?: number) {
  const [t, setT] = useState<TokenInfo | null>(null);
  useEffect(() => {
    tokenInfo(addr, chainId).then(setT, () => {});
  }, [addr, chainId]);
  return t;
}

// ───────────────────────── the book: every open block, one per row ─────────────────────────

/** A ring that empties as the block's reply window runs out. */
function Clock({ left, total }: { left: number; total: number }) {
  const f = Math.max(0, Math.min(1, left / Math.max(1, total)));
  const r = 15;
  const c = 2 * Math.PI * r;
  const urgent = left > 0 && left < 600;
  return (
    <span className={`bk-clock ${urgent ? "is-urgent" : ""}`} title={`${timeLeft(left)} left to quote`}>
      <svg viewBox="0 0 36 36" width="36" height="36" aria-hidden="true">
        <circle cx="18" cy="18" r={r} className="bg" />
        <circle cx="18" cy="18" r={r} className="fg" style={{ strokeDasharray: c, strokeDashoffset: c * (1 - f) }} />
      </svg>
      <span className="rm-code">{timeLeft(left)}</span>
    </span>
  );
}

function Row({ r, now }: { r: Rfq; now: number }) {
  const tok = useTok(r.token, r.chainId);
  const pay = useTok(r.payToken, r.chainId);
  const stocksDesk = isHyperEvm(r.chainId);
  const side = sideOf(r);
  const left = r.expiresAt - now;
  const total = r.createdAt ? r.expiresAt - r.createdAt : 3600;
  const size = r.amount && tok ? `${compact(r.amount, tok.decimals)} ${tok.symbol}` : r.sizeUsd ? `~$${compact(BigInt(Math.round(r.sizeUsd)), 0)}` : "–";
  return (
    <Link to={`/rfq/${r.id}`} className={`bk-row is-${side}`}>
      <span className="bk-tok">
        <TokenAvatar address={r.token} symbol={tok?.symbol} size={42} />
        <span className="nm">
          <b>
            {tok?.symbol ?? `${r.token.slice(0, 6)}…`} {r.private && <PrivateMark />}
          </b>
          <span>
            {stocksDesk ? "HyperEVM · " : ""}
            {tok?.name && tok.name !== tok.symbol ? tok.name : `${r.token.slice(0, 6)}…${r.token.slice(-4)}`}
          </span>
        </span>
      </span>
      <span className={`bk-side ${side}`}>{side === "buy" ? "Buying" : "Selling"}</span>
      <span className="bk-size rm-code">{size}</span>
      <span className="bk-pay rm-code">{pay?.symbol ?? "…"}</span>
      <span className="bk-price" title="Quotes are encrypted to whoever opened the request. Nobody else sees a price.">
        <span className="rm-redact" style={{ ["--w" as string]: "5.5em" }} />
      </span>
      <span className="bk-answers rm-code">
        <b>{r.quoteCount}</b> {r.quoteCount === 1 ? "quote" : "quotes"}
      </span>
      <Clock left={left} total={total} />
      <span className="bk-go">{side === "buy" ? "Sell into it" : "Bid on it"}</span>
    </Link>
  );
}

type Sort = "new" | "ending" | "hot";
type Filter = "all" | "buy" | "sell";

export function Terminal() {
  const now = useNow();
  // entering or leaving the private room changes what the list shows: poll again right away
  const room = useRoomPass();
  const { data, error } = usePoll(api.listRfqs, 6000, [room?.pass]);
  // /app?new=buy or ?new=sell opens the panel directly (handy for sharing "post a block" links).
  const [sheet, setSheet] = useState<null | "buy" | "sell">(() => {
    const v = new URLSearchParams(window.location.search).get("new");
    return v === "buy" || v === "sell" ? v : null;
  });
  const [filter, setFilter] = useState<Filter>("all");
  const [sort, setSort] = useState<Sort>("new");
  const [q, setQ] = useState("");
  const [symbols, setSymbols] = useState<Record<string, string>>({});

  const all = (data ?? []).filter((r) => r.expiresAt > now);
  const bids = all.filter((r) => sideOf(r) === "buy");
  const listings = all.filter((r) => sideOf(r) === "sell");
  const answers = all.reduce((n, r) => n + r.quoteCount, 0);
  const mine = saved.bids().length + saved.offers().length;

  // symbols for the search (cached by tokenInfo, so this is cheap)
  useEffect(() => {
    for (const r of all) {
      if (symbols[r.token]) continue;
      tokenInfo(r.token, r.chainId).then((t) => setSymbols((s) => ({ ...s, [r.token]: `${t.symbol} ${t.name}`.toLowerCase() })), () => {});
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data]);

  const shown = useMemo(() => {
    const needle = q.trim().toLowerCase();
    const base = filter === "all" ? all : filter === "buy" ? bids : listings;
    const filtered = needle ? base.filter((r) => r.token.toLowerCase().includes(needle) || (symbols[r.token] ?? "").includes(needle) || (r.note ?? "").toLowerCase().includes(needle)) : base;
    const by: Record<Sort, (a: Rfq, b: Rfq) => number> = {
      new: (a, b) => (b.createdAt ?? 0) - (a.createdAt ?? 0),
      ending: (a, b) => a.expiresAt - b.expiresAt,
      hot: (a, b) => b.quoteCount - a.quoteCount || a.expiresAt - b.expiresAt,
    };
    return [...filtered].sort(by[sort]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, now, filter, q, sort, symbols]);

  return (
    <div className="bk">
      <PageHead
        compact
        slug="requests"
        label="Live requests · Elysium + HyperEVM"
        title="Live flow."
        accent="Prices blacked out."
        sub="Everyone asking to buy or sell right now. Quote one with a price only the asker can decrypt, or open a request of your own."
      >
        <div className="bk-actions">
          <button type="button" className="h3-btn primary" onClick={() => setSheet("buy")}>
            <span>Ask to buy</span>
            <kbd aria-hidden="true">↵</kbd>
          </button>
          <button type="button" className="h3-btn" onClick={() => setSheet("sell")}>
            Ask to sell
          </button>
        </div>
      </PageHead>

      <dl className="bk-stats">
        {[
          ["Live", all.length, "requests right now"],
          ["Buying", bids.length, "waiting on sellers"],
          ["Selling", listings.length, "waiting on buyers"],
          ["Quotes", answers, "sent, every price encrypted"],
        ].map(([k, v, d]) => (
          <div key={k as string}>
            <dt className="rm-code">{k}</dt>
            <dd>
              <b>{data ? v : "…"}</b>
              <span>{d}</span>
            </dd>
          </div>
        ))}
      </dl>

      <RoomBar />

      {error && <p className="err">Can't reach the desk right now: {error}. It retries on its own.</p>}

      <section className="bk-book" aria-label="Live requests">
        <div className="bk-bar">
          <div className="dk-view" role="tablist" aria-label="Side">
            {(
              [
                ["all", `All ${all.length}`],
                ["buy", `Buying ${bids.length}`],
                ["sell", `Selling ${listings.length}`],
              ] as const
            ).map(([k, label]) => (
              <button key={k} type="button" role="tab" aria-selected={filter === k} onClick={() => setFilter(k)}>
                {label}
              </button>
            ))}
          </div>
          <label className="bk-search">
            <span className="rm-sr">Search requests</span>
            <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true">
              <circle cx="7" cy="7" r="5" fill="none" stroke="currentColor" strokeWidth="1.5" />
              <path d="M11 11l3.5 3.5" stroke="currentColor" strokeWidth="1.5" />
            </svg>
            <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Symbol or contract" spellCheck={false} />
          </label>
          <div className="dk-view" role="group" aria-label="Sort">
            {(["new", "ending", "hot"] as Sort[]).map((s) => (
              <button key={s} type="button" aria-selected={sort === s} onClick={() => setSort(s)}>
                {s === "new" ? "Newest" : s === "ending" ? "Ending" : "Most quoted"}
              </button>
            ))}
          </div>
        </div>

        <div className="bk-head rm-code" aria-hidden="true">
          <span>Token</span>
          <span>Side</span>
          <span>Size</span>
          <span>Paid in</span>
          <span>Price</span>
          <span>Quotes</span>
          <span>Time left</span>
          <span />
        </div>

        <div className="bk-rows">
          {data === null &&
            Array.from({ length: 4 }, (_, i) => (
              <div key={i} className="bk-row is-skel">
                <span className="rm-skel" style={{ ["--w" as string]: "100%" }} />
              </div>
            ))}
          {shown.map((r) => (
            <Row key={r.id} r={r} now={now} />
          ))}
        </div>

        {data !== null && shown.length === 0 && (
          <div className="bk-empty">
            <span className="mark" aria-hidden="true">
              <svg viewBox="0 0 64 64" width="64" height="64">
                <path d="M10 22V14a4 4 0 0 1 4-4h36a4 4 0 0 1 4 4v36a4 4 0 0 1-4 4h-8" fill="none" stroke="currentColor" strokeWidth="1.5" />
                <path d="M22 54h-8a4 4 0 0 1-4-4v-8" fill="none" stroke="currentColor" strokeWidth="1.5" />
                <rect x="23" y="23" width="18" height="18" rx="2" fill="none" stroke="currentColor" strokeWidth="1.5" strokeDasharray="3 3" />
              </svg>
            </span>
            <h2>{q ? "Nothing matches that." : filter === "all" ? "All quiet." : filter === "buy" ? "No one is buying right now." : "No one is selling right now."}</h2>
            <p>{q ? "Try a symbol or paste the token's contract." : "A request opened now is the first thing every maker sees. Its quotes decrypt for you alone."}</p>
            {!q && (
              <div className="bk-actions">
                <button type="button" className="h3-btn primary" onClick={() => setSheet(filter === "sell" ? "sell" : "buy")}>
                  <span>{filter === "sell" ? "Ask to sell" : "Ask to buy"}</span>
                  <kbd aria-hidden="true">↵</kbd>
                </button>
                <Link to="/otc" className="h3-btn">
                  Open the desk
                </Link>
              </div>
            )}
          </div>
        )}
      </section>

      {mine > 0 && (
        <p className="bk-mine">
          You have {mine} key link{mine === 1 ? "" : "s"} saved in this browser. <Link to="/mine">Open them</Link>
        </p>
      )}

      {sheet && <NewBlock initialSide={sheet} onClose={() => setSheet(null)} />}
    </div>
  );
}

/** /mine: the key links this browser has saved. */
export function MyLinks() {
  const [, setTick] = useState(0);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const bids = saved.bids();
  const offers = saved.offers();

  const download = () => {
    const blob = new Blob([exportBackup()], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = `ombriq-private-links-${new Date().toISOString().slice(0, 10)}.json`;
    a.click();
    setTimeout(() => URL.revokeObjectURL(a.href), 1000);
    setMsg({ ok: true, text: "Backup downloaded. Keep it private: whoever has this file controls your requests." });
  };
  const upload = async (f: File | undefined) => {
    if (!f) return;
    try {
      if (f.size > 2_000_000) throw new Error("That file is too large to be a backup.");
      const r = importBackup(await f.text());
      setTick((t) => t + 1);
      setMsg({ ok: true, text: `Imported ${r.bids} request${r.bids === 1 ? "" : "s"} and ${r.offers} quote${r.offers === 1 ? "" : "s"}${r.skipped ? ` (skipped ${r.skipped} that didn't look like Ombriq links)` : ""}.` });
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message });
    }
  };

  return (
    <div className="narrow mine">
      <PageHead
        slug="portfolio"
        label="Portfolio"
        title="Not your keys,"
        accent="not your deals."
        sub="Every request you opened and every quote you sent from this browser. Each key link is the only way back in, so back them up before you switch devices."
      />
      <section className="card backup">
        <div className="card-head">
          <h2>Backup</h2>
          <span className="muted">Move your key links to another browser or device.</span>
        </div>
        <div className="backup-actions">
          <button type="button" className="btn" onClick={download} disabled={!bids.length && !offers.length}>
            Download backup
          </button>
          <label className="btn ghost">
            Import backup
            <input type="file" accept="application/json,.json" hidden onChange={(e) => upload(e.target.files?.[0])} />
          </label>
        </div>
        <p className="muted small">The file holds the keys to your requests. Anyone who has it can read your quotes and take one for you, so keep it like a seed phrase.</p>
        {msg && <p className={msg.ok ? "ok small" : "err small"}>{msg.text}</p>}
      </section>
      <section className="card">
        <div className="card-head">
          <h2>Your key links</h2>
          <span className="muted">Saved in this browser only. The links themselves are the keys.</span>
        </div>
        {!bids.length && !offers.length && <p className="muted">Nothing yet.</p>}
        <ul className="links">
          {bids.map((b) => (
            <li key={b.id}>
              <span className={`tag ${b.side ?? "buy"}`}>{b.side === "sell" ? "Selling" : "Buying"}</span> <Link to={b.link}>{b.token}</Link>{" "}
              <span className="muted">{new Date(b.createdAt).toLocaleString()}</span>
            </li>
          ))}
          {offers.map((o) => (
            <li key={o.id}>
              <span className={`tag ${o.side === "sell" ? "buy" : "sell"}`}>{o.side === "sell" ? "My quote to buy" : "My quote to sell"}</span>{" "}
              <Link to={o.link}>{short(o.rfqId)}</Link> <span className="muted">{new Date(o.createdAt).toLocaleString()}</span>
            </li>
          ))}
        </ul>
      </section>
    </div>
  );
}
