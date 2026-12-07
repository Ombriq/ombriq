import { useEffect, useMemo, useRef, useState } from "react";
import { formatUnits, zeroAddress, type Address } from "viem";
import { api, type ActivityEvent, type ExploreRow, type ExploreTab, type MarketRow, type Rfq } from "../lib/api.ts";
import { Link, navigate, usePoll } from "../lib/ui.tsx";
import { ago, count, left, pct, price, usd } from "./format.ts";
import { bundledLogo } from "../lib/tokens.ts";
import { PRICE_REFRESH_MS } from "../lib/market.ts";

type Tab = ExploreTab | "stocks";
const TABS: { id: Tab; label: string }[] = [
  { id: "trending", label: "Trending" },
  { id: "new", label: "New" },
  { id: "graduating", label: "About to graduate" },
  { id: "graduated", label: "Graduated" },
  { id: "stocks", label: "Stocks" },
];
/** quick-buy sizes, by what the token is paired with */
const QUICK: Record<string, string[]> = { HYPE: ["0.1", "0.5", "1"], KNTQ: ["50", "250", "1000"] };

/** The seal on a private request: a keyhole in a disc of brass. */
export function Seal({ size }: { size?: "lg" }) {
  return (
    <span className={`rm-seal ${size ?? ""}`} aria-hidden="true">
      <svg viewBox="0 0 24 24" fill="currentColor">
        <circle cx="12" cy="9" r="4" />
        <path d="M9.5 11.5h5l1.6 8.5H7.9z" />
      </svg>
    </span>
  );
}

function Avatar({ src: given, symbol }: { src?: string | null; symbol: string }) {
  const [bad, setBad] = useState(false);
  const src = given || bundledLogo(symbol);
  if (src && !bad) return <img className="rm-avatar" src={src} alt="" loading="lazy" onError={() => setBad(true)} />;
  // no image: two letters on a tint picked from the symbol, so each token keeps its own colour
  let h = 0;
  for (const c of symbol) h = (h * 31 + c.charCodeAt(0)) % 360;
  return (
    <span className="rm-avatar letters" style={{ ["--h" as string]: h }} aria-hidden="true">
      {symbol.replace(/[^A-Za-z0-9]/g, "").slice(0, 2).toUpperCase() || "?"}
    </span>
  );
}

function Pct({ v }: { v: number | null | undefined }) {
  const p = pct(v);
  return <span className={p.dir === "up" ? "rm-up" : p.dir === "down" ? "rm-down" : "rm-muted"}>{p.text}</span>;
}

function Spark({ points }: { points: number[] }) {
  if (points.length < 2) return null;
  const lo = Math.min(...points);
  const hi = Math.max(...points);
  const span = hi - lo || 1;
  const d = points.map((p, i) => `${(i / (points.length - 1)) * 80},${22 - ((p - lo) / span) * 20}`).join(" ");
  const up = points.at(-1)! >= points[0];
  return (
    <svg className="rm-spark" viewBox="0 0 80 24" aria-hidden="true">
      <polyline points={d} fill="none" stroke={up ? "var(--rm-up)" : "var(--rm-down)"} strokeWidth="1.4" />
    </svg>
  );
}

/** Symbols for addresses the board has seen, so live requests and activity can name their tokens. */
function useNames(rows: ExploreRow[] | null, markets: MarketRow[] | null) {
  return useMemo(() => {
    const m = new Map<string, string>([[zeroAddress, "HYPE"]]);
    for (const r of markets ?? []) m.set(r.address.toLowerCase(), r.symbol);
    for (const r of rows ?? []) m.set(r.address.toLowerCase(), r.symbol);
    return (a: Address) => m.get(a.toLowerCase()) ?? `${a.slice(0, 6)}…`;
  }, [rows, markets]);
}

function Movers({ rows }: { rows: ExploreRow[] | null }) {
  const top = useMemo(() => [...(rows ?? [])].filter((r) => (r.volume1hUsd ?? 0) > 0).sort((a, b) => (b.volume1hUsd ?? 0) - (a.volume1hUsd ?? 0)).slice(0, 6), [rows]);
  const max = top[0]?.volume1hUsd ?? 1;
  return (
    <section className="rm-wrap rm-movers" aria-labelledby="movers-h">
      <h2 id="movers-h">
        Moving now <span className="rm-muted">volume in the last hour</span>
      </h2>
      <div className="rm-movers-row">
        {rows === null
          ? Array.from({ length: 6 }, (_, i) => <div key={i} className="rm-mover skel" />)
          : top.map((r) => (
              <Link key={r.address} to={`/trade?ca=${r.address}`} className="rm-mover">
                <span className="rm-tok">
                  <Avatar src={r.imageUrl} symbol={r.symbol} />
                  <span>
                    <b>{r.symbol}</b>
                    <small>{usd(r.marketCapUsd)} cap</small>
                  </span>
                </span>
                <span className="v">{usd(r.volume1hUsd)}</span>
                <span className="meter" aria-hidden="true">
                  <i style={{ width: `${Math.max(6, ((r.volume1hUsd ?? 0) / max) * 100)}%` }} />
                </span>
                <span className="rm-muted small">
                  {count(r.traders1h)} traders · <Pct v={r.change24hPct} />
                </span>
              </Link>
            ))}
      </div>
    </section>
  );
}

function Stage({ r }: { r: ExploreRow }) {
  const g = r.graduation;
  if (!g) return <span className="rm-muted">–</span>;
  if (g.stage === "graduated") return <span className="rm-stage done">Graduated</span>;
  return (
    <span className="rm-stage" title={`${g.progressPct.toFixed(0)}% to graduation`}>
      <span className="bar">
        <i style={{ width: `${g.progressPct}%` }} />
      </span>
      {g.progressPct.toFixed(0)}%
    </span>
  );
}

function Blocks({ open }: { open: number }) {
  return open > 0 ? (
    <span className="rm-blocks" title={`${open} live ${open === 1 ? "request" : "requests"} on the desk`}>
      <Seal />
      {open}
    </span>
  ) : (
    <span className="rm-muted">–</span>
  );
}

function LaunchTable({ rows, q }: { rows: ExploreRow[] | null; q: string }) {
  const now = Date.now();
  const shown = (rows ?? []).filter((r) => !q || `${r.symbol} ${r.name} ${r.address}`.toLowerCase().includes(q.toLowerCase()));
  return (
    <table className="rm-tbl rm-board">
      <thead>
        <tr>
          <th scope="col">Token</th>
          <th scope="col">Price</th>
          <th scope="col">24h</th>
          <th scope="col">Market cap</th>
          <th scope="col">Volume 24h</th>
          <th scope="col">1h</th>
          <th scope="col">Holders</th>
          <th scope="col">Stage</th>
          <th scope="col">Desk</th>
          <th scope="col">
            <span className="rm-sr">Trade</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {rows === null &&
          Array.from({ length: 10 }, (_, i) => (
            <tr key={i} className="skel">
              {Array.from({ length: 10 }, (_, j) => (
                <td key={j}>
                  <span className="rm-skel" style={{ ["--w" as string]: j === 0 ? "140px" : "48px" }} />
                </td>
              ))}
            </tr>
          ))}
        {shown.map((r) => (
          <tr key={r.address} onClick={() => navigate(`/trade?ca=${r.address}`)}>
            <td>
              <span className="rm-tok">
                <Avatar src={r.imageUrl} symbol={r.symbol} />
                <span>
                  <Link to={`/trade?ca=${r.address}`}>
                    <b>{r.symbol}</b>
                  </Link>
                  <span>
                    {r.name} · {r.quote.symbol} · {ago(r.launchedAt, now)}
                  </span>
                </span>
              </span>
            </td>
            <td>{price(r.priceUsd)}</td>
            <td>
              <Pct v={r.change24hPct} />
            </td>
            <td>{usd(r.marketCapUsd)}</td>
            <td>{usd(r.volume24hUsd)}</td>
            <td className="rm-soft">{usd(r.volume1hUsd)}</td>
            <td>{count(r.holders)}</td>
            <td>
              <Stage r={r} />
            </td>
            <td>
              <Blocks open={r.desk.open} />
            </td>
            <td onClick={(e) => e.stopPropagation()}>
              <span className="act">
                {(QUICK[r.quote.symbol] ?? []).map((a) => (
                  <Link key={a} to={`/trade?ca=${r.address}&buy=${a}`} className="rm-btn sm quick" aria-label={`Buy ${a} ${r.quote.symbol} of ${r.symbol}`}>
                    {a}
                  </Link>
                ))}
                <Link to={`/otc?token=${r.address}`} className="rm-btn sm" aria-label={`Ask the desk for a price on ${r.symbol}`}>
                  OTC
                </Link>
              </span>
            </td>
          </tr>
        ))}
        {rows !== null && shown.length === 0 && (
          <tr>
            <td colSpan={10} className="rm-empty">
              {q ? `Nothing here matches "${q}".` : "Nothing in this tab right now."}
            </td>
          </tr>
        )}
      </tbody>
    </table>
  );
}

function StockTable({ markets, q }: { markets: MarketRow[] | null; q: string }) {
  const rows = (markets ?? []).filter((m) => (m.kind === "stock" || m.kind === "etf") && (!q || `${m.symbol} ${m.name}`.toLowerCase().includes(q.toLowerCase())));
  return (
    <table className="rm-tbl rm-board">
      <thead>
        <tr>
          <th scope="col">Stock</th>
          <th scope="col">Price</th>
          <th scope="col">24h</th>
          <th scope="col">5 days</th>
          <th scope="col">Volume 24h</th>
          <th scope="col">On Elysium</th>
          <th scope="col">Desk</th>
          <th scope="col">
            <span className="rm-sr">Trade</span>
          </th>
        </tr>
      </thead>
      <tbody>
        {markets === null &&
          Array.from({ length: 6 }, (_, i) => (
            <tr key={i}>
              {Array.from({ length: 8 }, (_, j) => (
                <td key={j}>
                  <span className="rm-skel" />
                </td>
              ))}
            </tr>
          ))}
        {rows.map((m) => (
          <tr key={m.address} onClick={() => navigate(m.ref ? `/stocks?symbol=${m.symbol}` : `/trade?ca=${m.address}`)}>
            <td>
              <span className="rm-tok">
                <Avatar src={m.imageUrl} symbol={m.symbol} />
                <span>
                  <b>{m.symbol}</b>
                  <span>{m.name}</span>
                </span>
              </span>
            </td>
            <td>{price(m.ref?.price)}</td>
            <td>
              <Pct v={m.ref?.changePct} />
            </td>
            <td>
              <Spark points={m.ref?.spark ?? []} />
            </td>
            <td>{usd(m.ref?.volume24hUsd)}</td>
            <td className="rm-soft">{price(m.onchainUsd)}</td>
            <td>
              <Blocks open={m.desk.open} />
            </td>
            <td onClick={(e) => e.stopPropagation()}>
              <span className="act">
                <Link to={m.ref ? `/stocks?symbol=${m.symbol}` : `/trade?ca=${m.address}`} className="rm-btn sm quick">
                  Trade
                </Link>
                <Link to={`/otc/stocks?symbol=${m.symbol}`} className="rm-btn sm" aria-label={`Ask the desk for a price on ${m.symbol}`}>
                  OTC
                </Link>
              </span>
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

const KIND: Record<ActivityEvent["kind"], string> = { posted: "opened", answered: "got a quote", accepted: "agreed", settled: "settled" };

/** The desk's own tape: what happened in the room, never a price or an address. */
function Tape({ name, now }: { name: (a: Address) => string; now: number }) {
  const [events, setEvents] = useState<ActivityEvent[]>([]);
  const cursor = useRef<number | null>(null);
  useEffect(() => {
    let stop = false;
    const tick = async () => {
      try {
        const r = await api.activity(cursor.current === null ? null : cursor.current);
        if (cursor.current !== null && r.events.length) setEvents((e) => [...r.events.slice().reverse(), ...e].slice(0, 30));
        cursor.current = r.cursor;
      } catch {
        /* the next tick tries again */
      }
      if (!stop) setTimeout(tick, 8000);
    };
    void tick();
    return () => {
      stop = true;
    };
  }, []);
  return (
    <aside className="rm-tape" aria-labelledby="tape-h">
      <h2 id="tape-h">
        Live flow <span className="rm-live" aria-hidden="true" />
      </h2>
      {events.length === 0 ? (
        <p className="rm-muted">Quiet for now. New requests, quotes and settlements show up here as they happen; prices never do.</p>
      ) : (
        <ol>
          {events.map((e) => (
            <li key={e.id} className={e.kind}>
              {e.kind === "settled" ? <Seal /> : <span className={`dot ${e.side}`} aria-hidden="true" />}
              <span>
                A {e.side === "sell" ? "sell" : "buy"} request for <b>{name(e.token)}</b> {KIND[e.kind]}
              </span>
              <time className="rm-muted">{ago(e.at * 1000, now)}</time>
            </li>
          ))}
        </ol>
      )}
    </aside>
  );
}

export function Explore() {
  const params = new URLSearchParams(location.search);
  const [tab, setTab] = useState<Tab>((params.get("tab") as Tab) || "trending");
  const [q, setQ] = useState(params.get("q") ?? "");
  const [quote, setQuote] = useState<"any" | "HYPE" | "KNTQ">("any");
  const [now, setNow] = useState(() => Math.floor(Date.now() / 1000));
  useEffect(() => {
    const id = setInterval(() => setNow(Math.floor(Date.now() / 1000)), 1000);
    return () => clearInterval(id);
  }, []);
  useEffect(() => {
    const u = new URL(location.href);
    u.searchParams.set("tab", tab);
    history.replaceState(null, "", u);
  }, [tab]);

  const board = usePoll(() => (tab === "stocks" ? Promise.resolve(null) : api.explore(tab)), 20_000, [tab]);
  const trending = usePoll(() => api.explore("trending"), 30_000, []);
  const markets = usePoll(() => api.markets(), PRICE_REFRESH_MS, []);
  // only the rows of the tab on screen: a switch shows the skeleton, never the last tab's rows
  const rows = tab === "stocks" ? [] : board.data && board.data.tab === tab ? board.data.rows : null;
  const filtered = rows === null ? null : quote === "any" ? rows : rows.filter((r) => r.quote.symbol === quote);
  const name = useNames(trending.data?.rows ?? null, markets.data ?? null);

  return (
    <div className="rm-ex">
      <header className="rm-wrap rm-mkt-head">
        <h1>Markets</h1>
        <p>Every Montra launch on Elysium and the stocks on Hyperliquid. Small size hits the book. Whale size comes to the dark pool.</p>
      </header>

      <Movers rows={trending.data?.rows ?? null} />

      <section className="rm-wrap rm-boardwrap" id="board">
        <div className="rm-board-main">
          <div className="rm-toolbar">
            <div className="rm-seg" role="tablist" aria-label="Markets">
              {TABS.map((t) => (
                <button key={t.id} role="tab" aria-selected={tab === t.id} onClick={() => setTab(t.id)}>
                  {t.label}
                </button>
              ))}
            </div>
            {tab !== "stocks" && (
              <div className="rm-seg sm" aria-label="Paired with">
                {(["any", "HYPE", "KNTQ"] as const).map((p) => (
                  <button key={p} aria-pressed={quote === p} onClick={() => setQuote(p)}>
                    {p === "any" ? "Any pair" : p}
                  </button>
                ))}
              </div>
            )}
            <label className="rm-field rm-filter">
              <span className="rm-sr">Filter this list</span>
              <input value={q} onChange={(e) => setQ(e.target.value)} placeholder="Filter this list" />
            </label>
          </div>
          {board.error && tab !== "stocks" ? (
            <div className="rm-empty">
              Couldn't load the board from Montra just now.
              <p>It retries on its own in a few seconds.</p>
            </div>
          ) : tab === "stocks" ? (
            <StockTable markets={markets.data ?? null} q={q} />
          ) : (
            <LaunchTable rows={filtered} q={q} />
          )}
          <p className="rm-muted rm-source">
            {tab === "stocks"
              ? "Prices from each stock's own spot market on Hyperliquid. Trade them on its order book, or ask the desk on HyperEVM."
              : "Launches on Montra, refreshed every 20 seconds. Desk counts the live requests for each token."}
          </p>
        </div>
        <Tape name={name} now={now * 1000} />
      </section>
    </div>
  );
}

// a bigint amount for display, used by pages that show block sizes
export const fmtUnits = (v: string, decimals: number) => Number(formatUnits(BigInt(v), decimals)).toLocaleString("en-US", { maximumFractionDigits: 2 });
