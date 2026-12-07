import { useEffect, useMemo, useState } from "react";
import { api, type MarketRow, type StockQuote } from "../lib/api.ts";
import { Link, usePoll } from "../lib/ui.tsx";
import { TokenAvatar } from "../pages/Terminal.tsx";
import { count, pct, price, usd } from "./format.ts";
import { PageHead } from "./PageHead.tsx";
import { PRICE_REFRESH_MS } from "../lib/market.ts";

/**
 * Stocks: the tokenized stocks with their own order books on Hyperliquid. Pick one, see it live, and check what
 * your size would cost on its book right now, next to what a private request costs.
 */

const SIZES = [1_000, 5_000, 25_000, 100_000];

function Chg({ v }: { v: number | null | undefined }) {
  const p = pct(v);
  return <span className={`rm-code ${p.dir === "up" ? "rm-up" : p.dir === "down" ? "rm-down" : "rm-muted"}`}>{p.text}</span>;
}

function Spark({ points, w = 100, h = 28 }: { points: number[]; w?: number; h?: number }) {
  if (points.length < 2) return <span className="sk-spark" />;
  const lo = Math.min(...points), hi = Math.max(...points), span = hi - lo || 1;
  const d = points.map((p, i) => `${((i / (points.length - 1)) * w).toFixed(1)},${(h - 2 - ((p - lo) / span) * (h - 4)).toFixed(1)}`).join(" ");
  const up = points[points.length - 1] >= points[0];
  return (
    <svg className="sk-spark" viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none" aria-hidden="true">
      <polyline points={d} fill="none" stroke={up ? "var(--rm-up)" : "var(--rm-down)"} strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

/** The selected stock's recent prices as an area chart, with its high and low marked. */
function Chart({ points }: { points: number[] }) {
  if (points.length < 2) return <div className="sk-chart empty rm-code">No recent prices yet.</div>;
  const W = 600, H = 220;
  const lo = Math.min(...points), hi = Math.max(...points), span = hi - lo || 1;
  const xy = points.map((p, i) => [(i / (points.length - 1)) * W, H - 12 - ((p - lo) / span) * (H - 24)] as const);
  const line = xy.map(([x, y]) => `${x.toFixed(1)},${y.toFixed(1)}`).join(" ");
  const up = points[points.length - 1] >= points[0];
  const c = up ? "var(--rm-up)" : "var(--rm-down)";
  return (
    <div className="sk-chart">
      <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <linearGradient id="sk-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor={up ? "#3ddc84" : "#ff5c74"} stopOpacity="0.28" />
            <stop offset="1" stopColor={up ? "#3ddc84" : "#ff5c74"} stopOpacity="0" />
          </linearGradient>
        </defs>
        {[0.25, 0.5, 0.75].map((f) => (
          <line key={f} x1="0" x2={W} y1={H * f} y2={H * f} stroke="rgb(255 255 255 / 0.05)" vectorEffect="non-scaling-stroke" />
        ))}
        <polygon points={`0,${H} ${line} ${W},${H}`} fill="url(#sk-fill)" />
        <polyline points={line} fill="none" stroke={c} strokeWidth="2" vectorEffect="non-scaling-stroke" />
      </svg>
      <span className="hi rm-code">high {price(hi)}</span>
      <span className="lo rm-code">low {price(lo)}</span>
    </div>
  );
}

function SizeCheck({ m }: { m: MarketRow }) {
  const [side, setSide] = useState<"buy" | "sell">("buy");
  const [amt, setAmt] = useState("5000");
  const [q, setQ] = useState<StockQuote | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const n = Number(amt.replace(/[,\s]/g, ""));
  useEffect(() => {
    setQ(null);
    setErr(null);
    if (!(n >= 1 && n <= 10_000_000)) return;
    setBusy(true);
    let live = true;
    const t = setTimeout(() => {
      api.stockQuote(m.symbol, side, n).then(
        (r) => live && (setQ(r), setBusy(false)),
        (e: Error) => live && (setErr(e.message), setBusy(false)),
      );
    }, 350);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [m.symbol, side, n]);

  const blockFee = 2;
  return (
    <section className="card sk-quote" aria-labelledby="sk-q-h">
      <div className="sk-quote-head">
        <h2 id="sk-q-h">What your size costs</h2>
        <span className="rm-code rm-muted">live from the {m.symbol} book</span>
      </div>
      <div className="seg wide" role="tablist" aria-label="Side">
        {(["buy", "sell"] as const).map((s) => (
          <button key={s} role="tab" aria-selected={side === s} className={side === s ? "on" : ""} onClick={() => setSide(s)}>
            {s === "buy" ? "Buy" : "Sell"}
          </button>
        ))}
      </div>
      <label className="sk-amt">
        <span className="rm-sr">Size in US dollars</span>
        <span className="cur">$</span>
        <input value={amt} onChange={(e) => setAmt(e.target.value)} inputMode="decimal" placeholder="0" />
        <span className="unit rm-code">USD</span>
      </label>
      <div className="sk-sizes">
        {SIZES.map((s) => (
          <button key={s} type="button" className={n === s ? "is-on" : ""} onClick={() => setAmt(String(s))}>
            {usd(s)}
          </button>
        ))}
      </div>
      <dl className="sk-rows" aria-busy={busy}>
        {[
          ["Average price", q ? price(q.avgPx) : null],
          ["Worst fill", q ? price(q.worstPx) : null],
          ["Price impact", q ? `${q.impactPct.toFixed(3)}%` : null],
          ["Taker fee", q ? `${q.feePct.toFixed(3)}% in ${q.feeAsset}` : null],
          [side === "buy" ? "You receive" : "You get", q ? `${q.receive.amount.toLocaleString("en-US", { maximumFractionDigits: 4 })} ${q.receive.asset}` : null],
        ].map(([k, v]) => (
          <div key={k as string}>
            <dt>{k}</dt>
            <dd className="rm-code">{v ?? (busy ? <span className="rm-skel" style={{ ["--w" as string]: "90px" }} /> : "–")}</dd>
          </div>
        ))}
      </dl>
      {err && <p className="err small">{err}</p>}
      {q && (
        <div className="sk-verdict">
          <div className="bars" aria-hidden="true">
            <span data-l={`on the book · ${q.costPct.toFixed(2)}%`}>
              <i style={{ width: `${Math.min(100, (q.costPct / Math.max(q.costPct, blockFee)) * 100)}%` }} />
            </span>
            <span className="blk" data-l={`ombriq desk · ${blockFee}%`}>
              <i style={{ width: `${Math.min(100, (blockFee / Math.max(q.costPct, blockFee)) * 100)}%` }} />
            </span>
          </div>
          <p>
            <b className="rm-code">{q.costPct.toFixed(2)}%</b> all in on the book{!q.complete && ", and the top of the book can't fill all of it"}.{" "}
            {q.complete && q.costPct < blockFee
              ? `At this amount the book is cheaper than the desk (${blockFee}% flat). The desk wins once your order would move the book more than that.`
              : `On the desk it fills at one fixed price for ${blockFee}% flat, however large it is.`}
          </p>
        </div>
      )}
      <div className="sk-cta">
        <Link to={`/otc/stocks?symbol=${encodeURIComponent(m.symbol)}`} className="btn primary">
          Ask the desk for a price
        </Link>
        <Link to="/developers" className="btn">
          Trade it with your agent
        </Link>
      </div>
    </section>
  );
}

export function Stocks() {
  const markets = usePoll(() => api.markets(), PRICE_REFRESH_MS, []);
  const list = useMemo(() => (markets.data ?? []).filter((m) => (m.kind === "stock" || m.kind === "etf") && m.ref), [markets.data]);
  const [sym, setSym] = useState(() => new URLSearchParams(location.search).get("symbol"));
  const m = list.find((x) => x.symbol === sym) ?? list[0] ?? null;
  useEffect(() => {
    if (!m) return;
    const u = new URL(location.href);
    u.searchParams.set("symbol", m.symbol);
    history.replaceState(null, "", u);
  }, [m]);

  return (
    <div className="sk">
      <PageHead
        slug="stocks"
        label="Stocks · HyperCore"
        title="Stocks onchain."
        accent="Size without slippage."
        sub="Tokenized stocks with their own order books on Hyperliquid. Check what your amount costs on the book right now, then trade it there or ask the desk on HyperEVM for one fixed price."
      />
      <div className="sk-grid">
        <aside className="sk-list" aria-label="Stocks">
          {markets.data === null &&
            Array.from({ length: 5 }, (_, i) => (
              <div key={i} className="sk-item skel">
                <span className="rm-skel" style={{ ["--w" as string]: "100%" }} />
              </div>
            ))}
          {list.map((x) => (
            <button key={x.symbol} type="button" className={`sk-item ${m?.symbol === x.symbol ? "is-on" : ""}`} onClick={() => setSym(x.symbol)}>
              <TokenAvatar address={x.address} symbol={x.symbol} size={34} />
              <span className="nm">
                <b>{x.symbol}</b>
                <span>{x.name}</span>
              </span>
              <Spark points={x.ref?.spark ?? []} />
              <span className="px">
                <span className="rm-code">{price(x.ref?.price)}</span>
                <Chg v={x.ref?.changePct} />
              </span>
            </button>
          ))}
          {markets.data !== null && list.length === 0 && <p className="rm-muted">No stock prices from Hyperliquid right now. They come back on their own.</p>}
        </aside>

        {m && (
          <div className="sk-main">
            <section className="card sk-hero">
              <div className="sk-hero-top">
                <TokenAvatar address={m.address} symbol={m.symbol} size={52} />
                <div>
                  <h2>{m.symbol}</h2>
                  <span className="rm-muted">{m.name}</span>
                </div>
                <span className="sk-tag rm-code">{m.kind === "etf" ? "ETF" : "Stock"} · HyperCore</span>
              </div>
              <div className="sk-price">
                <b>{price(m.ref?.price)}</b>
                <Chg v={m.ref?.changePct} />
                <span className="rm-muted">today</span>
              </div>
              <Chart points={m.ref?.spark ?? []} />
              <dl className="sk-facts">
                <div>
                  <dt>Volume 24h</dt>
                  <dd className="rm-code">{usd(m.ref?.volume24hUsd)}</dd>
                </div>
                <div>
                  <dt>5 days</dt>
                  <dd>
                    <Chg v={m.ref?.weekChangePct} />
                  </dd>
                </div>
                <div>
                  <dt>On Elysium</dt>
                  <dd className="rm-code">{price(m.onchainUsd)}</dd>
                </div>
                <div>
                  <dt>Live requests</dt>
                  <dd className="rm-code">{count(m.desk.open)}</dd>
                </div>
              </dl>
            </section>
            <SizeCheck m={m} />
          </div>
        )}
      </div>

      <section className="sk-ways" aria-labelledby="sk-ways-h">
        <h2 id="sk-ways-h">Three ways to trade a stock here</h2>
        <div className="sk-ways-grid">
          {[
            ["01", "On the book", "For small sizes. A market order on the stock's own HyperCore book; the taker fee is taken in what you receive. Orders start at $10."],
            ["02", "Through the desk", "For large orders. Ask on HyperEVM, read quotes encrypted to you, and swap atomically at one fixed price. 2% in HYPE or USDC, 1.5% in KNTQ."],
            ["03", "Through your agent", "The SDK and MCP server buy and sell on HyperCore for you, optionally from a one-time account so the trades never show on your own address."],
          ].map(([n, t, d]) => (
            <article key={n}>
              <span className="rm-code">{n}</span>
              <h3>{t}</h3>
              <p>{d}</p>
            </article>
          ))}
        </div>
        <p className="rm-muted small">
          A HyperCore account pays a one-time activation of about $1 the first time it receives tokens. Prices on this page come from Hyperliquid's spot books
          and refresh every 30 seconds.
        </p>
      </section>
    </div>
  );
}
