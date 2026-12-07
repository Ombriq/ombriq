import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { api, type ExploreRow, type MarketRow } from "../lib/api.ts";
import { BRAND, mcpPackage, PLATFORM_TOKEN } from "../lib/brand.tsx";
import { Scramble, useTilt } from "../lib/motion.tsx";
import { Copy, Link, navigate, usePoll } from "../lib/ui.tsx";
import { bundledLogo } from "../lib/tokens.ts";
import { pct, price, usd } from "./format.ts";
import { PRICE_REFRESH_MS } from "../lib/market.ts";

/**
 * The front page. One object per screen: the mark, cast in 3D, with the markets drifting around it; a statement;
 * a block's path through the room; who can read what; the two desks; the rules; agents; questions; the door.
 * Every number on it is live or labelled as an example.
 */

const still = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;
const hoverless = () => window.matchMedia("(hover: none)").matches;

/** A market as the page shows it: logo, ticker, live price and change. */
type Tick = { key: string; symbol: string; image: string | null; price: number | null; change: number | null; kind: "token" | "stock"; to: string };

function ticksFrom(rows: ExploreRow[] | null, markets: MarketRow[] | null): Tick[] {
  const t: Tick[] = (rows ?? []).slice(0, 14).map((r) => ({
    key: r.address,
    symbol: r.symbol,
    image: r.imageUrl,
    price: r.priceUsd,
    change: r.change24hPct,
    kind: "token",
    to: `/trade?ca=${r.address}`,
  }));
  const s: Tick[] = (markets ?? [])
    .filter((m) => m.kind !== "crypto" && m.ref)
    .map((m) => ({ key: m.address, symbol: m.symbol, image: m.imageUrl ?? null, price: m.ref?.price ?? null, change: m.ref?.changePct ?? null, kind: "stock", to: `/stocks?symbol=${m.symbol}` }));
  return [...t, ...s];
}

function Logo({ t, size = 28 }: { t: Pick<Tick, "symbol" | "image">; size?: number }) {
  const [bad, setBad] = useState(false);
  const src = t.image || bundledLogo(t.symbol);
  if (src && !bad) return <img className="h3-logo" src={src} alt="" width={size} height={size} loading="lazy" onError={() => setBad(true)} />;
  let h = 0;
  for (const c of t.symbol) h = (h * 31 + c.charCodeAt(0)) % 360;
  return (
    <span className="h3-logo letters" style={{ ["--h" as string]: h, width: size, height: size } as CSSProperties} aria-hidden="true">
      {t.symbol.replace(/[^A-Za-z0-9]/g, "").slice(0, 2).toUpperCase()}
    </span>
  );
}

function Chg({ v }: { v: number | null }) {
  const p = pct(v);
  return <span className={`rm-code ${p.dir === "up" ? "rm-up" : p.dir === "down" ? "rm-down" : "rm-muted"}`}>{p.text}</span>;
}

/** The dotted rule between sections, with the mark at its centre. */
function Ornament() {
  return (
    <div className="h4-orn rm-wrap" aria-hidden="true">
      <i />
      <span>
        <MarkFlat size={14} />
      </span>
      <i />
    </div>
  );
}

// ───────────────────────── the mark, cast in 3D ─────────────────────────

const FRAME_A = "M10 22V14a4 4 0 0 1 4-4h36a4 4 0 0 1 4 4v36a4 4 0 0 1-4 4h-8";
const FRAME_B = "M22 54h-8a4 4 0 0 1-4-4v-8";

function MarkFlat({ size = 16 }: { size?: number }) {
  return (
    <svg viewBox="0 0 64 64" width={size} height={size} aria-hidden="true">
      <path d={FRAME_A} fill="none" stroke="currentColor" strokeWidth="6" strokeLinecap="square" />
      <path d={FRAME_B} fill="none" stroke="currentColor" strokeWidth="6" strokeLinecap="square" />
      <rect x="23" y="23" width="18" height="18" rx="2" fill="currentColor" />
    </svg>
  );
}

/**
 * The mark as a solid: thin slices stacked in depth, the front one lit with a moving sheen, the rest falling into
 * shadow. CSS 3D only. It turns slowly and leans toward the pointer.
 */
function Mark3D({ size, id }: { size: number; id: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const LAYERS = 30;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let mx = 0, my = 0, raf = 0;
    const move = (e: PointerEvent) => {
      mx = e.clientX / window.innerWidth - 0.5;
      my = e.clientY / window.innerHeight - 0.5;
    };
    const set = (t: number) => {
      el.style.setProperty("--ry", `${(Math.sin(t * 0.00035) * 24 + mx * 18).toFixed(2)}deg`);
      el.style.setProperty("--rx", `${(Math.cos(t * 0.00027) * 7 - my * 10).toFixed(2)}deg`);
      el.style.setProperty("--sheen", `${(((t * 0.00006) % 1) * 260 - 80).toFixed(1)}%`);
    };
    if (still()) {
      set(1800);
      return;
    }
    const loop = (t: number) => {
      set(t);
      raf = requestAnimationFrame(loop);
    };
    window.addEventListener("pointermove", move, { passive: true });
    raf = requestAnimationFrame(loop);
    return () => {
      cancelAnimationFrame(raf);
      window.removeEventListener("pointermove", move);
    };
  }, []);
  return (
    <div className="h4-mark" ref={ref} style={{ width: size, height: size } as CSSProperties} aria-hidden="true">
      {Array.from({ length: LAYERS }, (_, i) => {
        const back = i / (LAYERS - 1); // 0 front .. 1 back
        const front = i === 0;
        const l = Math.round(46 - back * 34);
        const color = front ? `url(#${id}-face)` : `hsl(${168 + back * 22} ${Math.round(62 - back * 30)}% ${l}%)`;
        return (
          <svg key={i} viewBox="0 0 64 64" style={{ transform: `translateZ(${(-i * size) / 90}px)` }} className={front ? "face" : ""}>
            {front && (
              <defs>
                <linearGradient id={`${id}-face`} x1="0" y1="0" x2="1" y2="1">
                  <stop offset="0" stopColor="#d9fff5" />
                  <stop offset="0.45" stopColor="#8cf7de" />
                  <stop offset="1" stopColor="#2f9e83" />
                </linearGradient>
              </defs>
            )}
            <path d={FRAME_A} fill="none" stroke={color} strokeWidth="6" strokeLinecap="square" />
            <path d={FRAME_B} fill="none" stroke={color} strokeWidth="6" strokeLinecap="square" />
            <rect x="23" y="23" width="18" height="18" rx="2" fill={color} />
          </svg>
        );
      })}
      <span className="sheen" />
    </div>
  );
}

// ───────────────────────── hero ─────────────────────────

/** Where the market cards hang in the room: x, y (% of the stage), depth (px), turn and tilt (deg). */
const SPOTS: [number, number, number, number, number][] = [
  [14, 22, -180, 18, -6],
  [82, 16, -420, -22, 8],
  [8, 66, 120, 24, 4],
  [88, 62, 60, -16, -8],
  [28, 84, -520, 12, 10],
  [70, 86, -260, -10, -4],
  [36, 12, -680, 8, 12],
  [62, 8, -760, -6, -10],
  [96, 38, -880, -30, 6],
  [2, 40, -820, 28, -6],
];

function Hero({ ticks }: { ticks: Tick[] }) {
  const stage = useRef<HTMLDivElement>(null);
  const cards = useMemo(() => {
    const tok = ticks.filter((t) => t.kind === "token");
    const st = ticks.filter((t) => t.kind === "stock");
    const out: Tick[] = [];
    for (let i = 0; out.length < SPOTS.length && (i < tok.length || i < st.length); i++) {
      if (tok[i]) out.push(tok[i]);
      if (st[i] && out.length < SPOTS.length) out.push(st[i]);
    }
    return out;
  }, [ticks]);
  // the whole room leans a little toward the pointer
  useEffect(() => {
    const el = stage.current;
    if (!el || still() || hoverless()) return;
    const move = (e: PointerEvent) => {
      el.style.setProperty("--px", `${((e.clientX / window.innerWidth - 0.5) * 6).toFixed(2)}deg`);
      el.style.setProperty("--py", `${((e.clientY / window.innerHeight - 0.5) * -4).toFixed(2)}deg`);
    };
    window.addEventListener("pointermove", move, { passive: true });
    return () => window.removeEventListener("pointermove", move);
  }, []);
  return (
    <section className="h4-hero" id="intro">
      <div className="h4-stage" ref={stage} aria-hidden="true">
        <div className="h4-room">
          <span className="h4-halo" />
          <div className="h4-center">
            <Mark3D size={300} id="hero" />
          </div>
          {cards.map((t, i) => {
            const [x, y, z, ry, rx] = SPOTS[i];
            return (
              <div
                key={t.key}
                className="h4-card"
                style={
                  {
                    left: `${x}%`,
                    top: `${y}%`,
                    transform: `translate(-50%, -50%) translateZ(${z}px) rotateY(${ry}deg) rotateX(${rx}deg)`,
                    filter: z < -300 ? `blur(${Math.min(4, (-z - 300) / 140).toFixed(1)}px)` : undefined,
                    opacity: z < -600 ? 0.55 : 1,
                    ["--d" as string]: `${(i * -1.7).toFixed(1)}s`,
                  } as CSSProperties
                }
              >
                <div className="h4-card-in">
                  <Logo t={t} size={44} />
                  <b>{t.symbol}</b>
                  <span className="rm-code">{price(t.price)}</span>
                  <em className="rm-code">{t.kind}</em>
                </div>
              </div>
            );
          })}
        </div>
      </div>

      <div className="rm-wrap h4-hero-in">
        <p className="h4-top rm-code">
          <span>
            <i className="rm-live" /> Dark pool · live on Hyperliquid
          </span>
          <TokenCA />
        </p>
        <div className="h4-bottom">
          <h1 className="h4-h1">
            <span className="h3-l1">The dark pool</span>
            <span className="h3-l2">
              <span className="txt">for Hyperliquid.</span>
              <span className="h3-sealbar" aria-hidden="true" />
            </span>
          </h1>
          <div className="h4-enter">
            <p>Whale-size OTC that bots never see. Quotes are encrypted to your key, both legs swap atomically, and the order book never moves.</p>
            <Link to="/otc" className="h4-door" aria-label="Open the desk">
              <span className="ring">
                <svg viewBox="0 0 24 24" width="22" height="22" aria-hidden="true">
                  <path d="M7 17L17 7M9 7h8v8" fill="none" stroke="currentColor" strokeWidth="2" />
                </svg>
              </span>
              <span className="lbl">Open the desk</span>
            </Link>
          </div>
        </div>
      </div>
    </section>
  );
}

/** The platform token's contract address, to check and copy before anyone trades it; the chains until it's set. */
function TokenCA() {
  const [done, setDone] = useState(false);
  const a = PLATFORM_TOKEN.address;
  if (!a) return <span>Elysium · HyperEVM</span>;
  const copy = () => navigator.clipboard.writeText(a).then(() => (setDone(true), setTimeout(() => setDone(false), 1500)));
  return (
    <span className="h4-ca">
      <b>${PLATFORM_TOKEN.symbol}</b>
      <a href={PLATFORM_TOKEN.montraUrl ?? `https://montramarkets.xyz/token/${a.toLowerCase()}`} target="_blank" rel="noreferrer" title={`${a}, on Montra`}>
        {a.slice(0, 6)}…{a.slice(-4)}
      </a>
      <button type="button" onClick={copy} aria-label={`Copy the $${PLATFORM_TOKEN.symbol} contract address`}>
        {done ? "copied" : "copy"}
      </button>
    </span>
  );
}

// ───────────────────────── the statement ─────────────────────────

const STATEMENT =
  "Public chains snitch. Every order you send tells the bots your size, your price and your wallet before it fills. Ombriq stays quiet. Quotes reach you alone, both legs swap at once, and the chart never flinches.";

/** 0..1 progress of an element through the viewport, as React state and the --p variable on it. */
function useProgress<T extends HTMLElement>(map: (r: DOMRect, vh: number) => number) {
  const ref = useRef<T>(null);
  const [p, setP] = useState(0);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    if (still()) {
      el.style.setProperty("--p", "1");
      setP(1);
      return;
    }
    let raf = 0;
    const update = () => {
      raf = 0;
      const v = Math.max(0, Math.min(1, map(el.getBoundingClientRect(), window.innerHeight)));
      el.style.setProperty("--p", v.toFixed(4));
      setP(v);
    };
    const on = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", on, { passive: true });
    window.addEventListener("resize", on);
    return () => {
      window.removeEventListener("scroll", on);
      window.removeEventListener("resize", on);
      cancelAnimationFrame(raf);
    };
    // map is a module-level function
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  return [ref, p] as const;
}

const readProgress = (r: DOMRect, vh: number) => (vh * 0.85 - r.top) / (r.height + vh * 0.35);
const stickyProgress = (r: DOMRect, vh: number) => -r.top / Math.max(1, r.height - vh);

function Statement() {
  const words = STATEMENT.split(" ");
  const [ref] = useProgress<HTMLParagraphElement>(readProgress);
  return (
    <section className="rm-wrap h4-statement" aria-label="What Ombriq is">
      <p ref={ref} style={{ ["--n" as string]: words.length } as CSSProperties}>
        {words.map((w, i) => (
          <span key={i} style={{ ["--i" as string]: i } as CSSProperties}>
            {w}{" "}
          </span>
        ))}
      </p>
    </section>
  );
}

// ───────────────────────── a block's path through the room ─────────────────────────

const STEPS = [
  { k: "Request", t: "Ask in the dark", d: "Pick the token, your size and how you'll pay. No price on display, no sign-up, no order book. A key link is your only handle on it." },
  { k: "Quotes", t: "Quotes only you decrypt", d: "Makers reply with a price encrypted to your key. It decrypts in your browser; our server, the bots and every other maker see scrambled bytes." },
  { k: "Escrow", t: "Funds hit escrow", d: "Take the quote you like. Both sides deposit into a contract with no owner, no admin key and no upgrade path. Nobody can rug it." },
  { k: "Done", t: "Atomic swap", d: "Both legs change hands in the same call, or neither does. A receipt lands onchain, and the chart never flinches." },
] as const;

/** Nodes of the path, in a 1000 x 600 box, and the curves between them. */
const NODES: [number, number][] = [
  [150, 430],
  [420, 170],
  [660, 450],
  [880, 210],
];
const SEGS = ["M150 430 C 250 420, 300 180, 420 170", "M420 170 C 540 160, 560 450, 660 450", "M660 450 C 760 450, 780 215, 880 210"];
const NOTES = ["key link", "3 quotes · encrypted", "both sides funded", "atomic · receipt"];

function How() {
  const [ref, p] = useProgress<HTMLElement>(stickyProgress);
  const step = Math.min(STEPS.length - 1, Math.floor(p * STEPS.length * 0.999));
  // each curve draws across its own quarter of the scroll
  const seg = (i: number) => Math.max(0, Math.min(1, p * STEPS.length - (i + 0.5)));
  return (
    <section className="h4-how" id="how" ref={ref} aria-labelledby="how-h">
      <div className="h4-how-sticky">
        <div className="rm-wrap h4-how-in">
          <div className="h4-how-top rm-code">
            <span />
            <span>
              step <b>{String(step + 1).padStart(2, "0")}</b> / 04
            </span>
          </div>
          <svg className="h4-graph" viewBox="0 0 1000 600" preserveAspectRatio="xMidYMid meet" aria-hidden="true">
            {/* the fan of lines coming into the room */}
            {Array.from({ length: 9 }, (_, i) => (
              <path key={i} className="g-fan" d={`M0 ${40 + i * 66} C 80 ${60 + i * 66}, 90 430, 150 430`} />
            ))}
            {SEGS.map((d, i) => (
              <g key={i}>
                <path className="g-trackbg" d={d} />
                <path className="g-track" d={d} pathLength={1} style={{ strokeDashoffset: 1 - seg(i) }} />
              </g>
            ))}
            {NODES.map(([x, y], i) => (
              <g key={i} className={`g-node ${i <= step ? "is-on" : ""}`} transform={`translate(${x} ${y})`}>
                <circle className="g-glow" r="22" />
                <circle className="g-dot" r="7" />
                <text className="g-lbl" x="18" y="-14">
                  {STEPS[i].k.toUpperCase()}
                </text>
                <text className="g-note" x="18" y="22">
                  {NOTES[i]}
                </text>
              </g>
            ))}
          </svg>
          <div className="h4-how-text" key={step}>
            <span className="rm-code">{STEPS[step].k}</span>
            <h2 id="how-h">{STEPS[step].t}</h2>
            <p>{STEPS[step].d}</p>
          </div>
          <ol className="rm-sr">
            {STEPS.map((s) => (
              <li key={s.k}>
                {s.t}: {s.d}
              </li>
            ))}
          </ol>
          <div className="h4-how-bar" aria-hidden="true">
            <i style={{ transform: `scaleX(${p})` }} />
          </div>
        </div>
      </div>
    </section>
  );
}

// ───────────────────────── privacy: the key lens ─────────────────────────

const LENS_ROWS: [string, string, string][] = [
  ["Price", "21,305 HYPE", "9f3a·7c1e·02bd·e4a1·c07d"],
  ["Your wallet", "one-time 0x9b1e…07fa", "████ ████ ████"],
  ["Counterparty", "0xe07a…c51b", "a2c3·f019·6d77·4be9"],
  ["Deal terms", "fixed, signed", "hidden until taken"],
];

function Lens() {
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    let raf = 0;
    let auto = true;
    const set = (x: number, y: number) => {
      el.style.setProperty("--mx", `${x}px`);
      el.style.setProperty("--my", `${y}px`);
    };
    const drift = (t: number) => {
      if (!auto) return;
      const w = el.clientWidth, h = el.clientHeight;
      set(w * (0.5 + Math.cos(t * 0.0006) * 0.3), h * (0.5 + Math.sin(t * 0.0011) * 0.28));
      raf = requestAnimationFrame(drift);
    };
    const move = (e: PointerEvent) => {
      auto = false;
      cancelAnimationFrame(raf);
      const r = el.getBoundingClientRect();
      set(e.clientX - r.left, e.clientY - r.top);
    };
    const leave = () => {
      if (still()) return;
      auto = true;
      raf = requestAnimationFrame(drift);
    };
    set(el.clientWidth * 0.62, el.clientHeight * 0.42);
    if (!still()) raf = requestAnimationFrame(drift);
    if (!hoverless()) {
      el.addEventListener("pointermove", move);
      el.addEventListener("pointerleave", leave);
    }
    return () => {
      cancelAnimationFrame(raf);
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerleave", leave);
    };
  }, []);
  const rows = (open: boolean) => (
    <div className="h3-lens-rows">
      <div className="h3-lens-top rm-code">
        <span>request #4f2a · selling 2,500 EQTSLA</span>
        <span>{open ? "decrypted with your key" : "what everyone else sees"}</span>
      </div>
      {LENS_ROWS.map(([k, v, c]) => (
        <div key={k} className="h3-lens-row">
          <span className="k">{k}</span>
          {open ? <span className="rm-code v">{v}</span> : <span className="rm-code c">{c}</span>}
          <span className={`st rm-code ${open ? "open" : ""}`}>{open ? "visible to you" : "encrypted"}</span>
        </div>
      ))}
    </div>
  );
  return (
    <div className="h3-lens" ref={box}>
      <div className="h3-lens-layer sealed">{rows(false)}</div>
      <div className="h3-lens-layer open" aria-hidden="true">
        {rows(true)}
      </div>
      <span className="h3-lens-ring" aria-hidden="true">
        <span className="rm-code">your key</span>
      </span>
    </div>
  );
}

function Privacy() {
  return (
    <section className="rm-wrap h3-sect h3-priv" id="privacy" aria-labelledby="priv-h">
      <div className="h3-sect-head">
        <h2 id="priv-h">
          Bots see static.
          <br />
          You see the price.
        </h2>
        <p>Drag your key across the request. Everyone else, our server included, gets the noise.</p>
      </div>
      <div className="h3-priv-grid">
        <Lens />
        <ul className="h3-facts">
          {[
            ["Encrypted quotes", "Each price is encrypted in the maker's browser to your key. Our server keeps bytes it has no way to read."],
            ["No accounts", "No email, no KYC, no sign-up. The key link is the only way into your request."],
            ["Veil delivery", "Settle from a one-time wallet with the relayer paying gas, so the deal never names your main address."],
          ].map(([t, d], i) => (
            <li key={t}>
              <span className="rm-code n">0{i + 1}</span>
              <b>{t}</b>
              <p>{d}</p>
            </li>
          ))}
          <li className="is-fine">
            Private, not invisible: once a side deposits, the deal terms are on chain like any transaction, and topping up a one-time wallet from your main one
            shows as a transfer.
          </li>
        </ul>
      </div>
    </section>
  );
}

// ───────────────────────── the two desks ─────────────────────────

function Spark({ points }: { points: number[] }) {
  if (points.length < 2) return <span className="h3-spark" />;
  const lo = Math.min(...points), hi = Math.max(...points), span = hi - lo || 1;
  const d = points.map((p, i) => `${((i / (points.length - 1)) * 100).toFixed(1)},${(28 - ((p - lo) / span) * 24).toFixed(1)}`).join(" ");
  const up = points[points.length - 1] >= points[0];
  return (
    <svg className="h3-spark" viewBox="0 0 100 30" preserveAspectRatio="none" aria-hidden="true">
      <polyline points={d} fill="none" stroke={up ? "var(--rm-up)" : "var(--rm-down)"} strokeWidth="1.5" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function DeskCard({ children, tone }: { children: ReactNode; tone: "mint" | "blue" }) {
  const tilt = useTilt<HTMLElement>(4);
  useEffect(() => {
    const el = tilt.current;
    if (!el) return;
    const move = (e: PointerEvent) => {
      const r = el.getBoundingClientRect();
      el.style.setProperty("--sx", `${e.clientX - r.left}px`);
      el.style.setProperty("--sy", `${e.clientY - r.top}px`);
    };
    el.addEventListener("pointermove", move);
    return () => el.removeEventListener("pointermove", move);
  }, [tilt]);
  return (
    <article ref={tilt} className={`h3-desk t-${tone}`}>
      {children}
    </article>
  );
}

function Desks({ rows, markets }: { rows: ExploreRow[] | null; markets: MarketRow[] | null }) {
  const logos = (rows ?? []).filter((r) => r.imageUrl).slice(0, 15);
  const stocks = (markets ?? []).filter((m) => m.kind !== "crypto" && m.ref).slice(0, 5);
  return (
    <section className="rm-wrap h3-sect" id="desks" aria-labelledby="desks-h">
      <div className="h3-sect-head">
        <h2 id="desks-h">
          Two chains.
          <br />
          One dark pool.
        </h2>
        <p>The same escrow logic, the same encrypted quotes and the same atomic settlement on both.</p>
      </div>
      <div className="h3-desks">
        <DeskCard tone="mint">
          <span className="h3-chain rm-code">Elysium · 99901</span>
          <h3>Tokens</h3>
          <p>Any ERC-20 on Elysium: KNTQ, every Montra launch, tokenized stocks, or any token by address.</p>
          <div className="h3-cloud" aria-hidden="true">
            {logos.map((r, i) => (
              <span key={r.address} style={{ ["--i" as string]: i } as CSSProperties}>
                <Logo t={{ symbol: r.symbol, image: r.imageUrl }} size={44} />
              </span>
            ))}
          </div>
          <div className="h3-pay">
            <span className="rm-code">pay in</span> HYPE · KNTQ <em>2%</em> ${PLATFORM_TOKEN.symbol} <em>1.5%</em>
          </div>
          <div className="h3-desk-cta">
            <Link to="/otc" className="h3-btn primary sm">
              Open the token desk
            </Link>
            <Link to="/markets" className="h3-btn sm">
              Browse markets
            </Link>
          </div>
        </DeskCard>
        <DeskCard tone="blue">
          <span className="h3-chain rm-code">HyperEVM · 999</span>
          <h3>Stocks</h3>
          <p>Tokenized stocks priced live from their own spot markets on Hyperliquid. Fill at one price instead of walking a thin book.</p>
          <ul className="h3-stocks">
            {stocks.map((m) => (
              <li key={m.symbol}>
                <Logo t={{ symbol: m.symbol, image: m.imageUrl ?? null }} size={26} />
                <b>{m.symbol}</b>
                <Spark points={m.ref?.spark ?? []} />
                <span className="rm-code">{price(m.ref?.price)}</span>
                <Chg v={m.ref?.changePct ?? null} />
              </li>
            ))}
            {markets === null && <li className="rm-muted">Loading live prices…</li>}
          </ul>
          <div className="h3-pay">
            <span className="rm-code">pay in</span> HYPE · USDC <em>2%</em> KNTQ <em>1.5%</em>
          </div>
          <div className="h3-desk-cta">
            <Link to="/otc/stocks" className="h3-btn primary sm">
              Open the stocks desk
            </Link>
            <Link to="/stocks" className="h3-btn sm">
              Trade on the book
            </Link>
          </div>
        </DeskCard>
      </div>
    </section>
  );
}


// ───────────────────────── in numbers ─────────────────────────

type Desk = { open: number; answers: number; settled: number; volume: string } | null;

function Numbers({ s }: { s: Desk }) {
  return (
    <section className="rm-wrap h3-sect h4-numbers" id="numbers" aria-labelledby="num-h">
      <div className="h4-numbers-head">
        <h2 id="num-h">Code is the only admin.</h2>
      </div>
      <div className="h4-rules">
        {[
          ["0", "admin keys", "No owner, no pause, no upgrade. Only the deal itself can move a deposit."],
          ["1", "atomic swap", "Both legs move together or not at all. An unsettled deal refunds after its deadline."],
          ["0", "readable prices on our server", "It passes along ciphertext and keeps nothing it can decrypt."],
          ["2%", "at settlement", "Requests and quotes are free. 1.5% when paid in the desk's own token."],
        ].map(([n, t, d]) => (
          <div key={t}>
            <b>{n}</b>
            <span className="t">{t}</span>
            <p>{d}</p>
          </div>
        ))}
      </div>
      <div className="h4-live rm-code" aria-label="The desk right now">
        <span>
          <i className="rm-live" /> live from the desk
        </span>
        <span>
          <b>{s ? s.open : "…"}</b> requests open
        </span>
        <span>
          <b>{s ? s.answers : "…"}</b> quotes sent
        </span>
        <span>
          <b>{s ? s.volume : "…"}</b> settled{s ? `, ${s.settled} ${s.settled === 1 ? "deal" : "deals"}` : ""}
        </span>
      </div>
    </section>
  );
}

// ───────────────────────── agents ─────────────────────────

const TOOLS = ["otc_create_listing", "otc_get_offers", "otc_accept_offer", "otc_deposit", "otc_deal_status", "otc_receipt", "otc_stock_quote", "otc_stock_buy", "otc_stock_sell"];
const CHAT: [string, string][] = [
  ["you", "sell 50,000 KNTQ privately, paid in HYPE, open for 1 hour"],
  ["tool", "otc_create_listing → request open, key link stored on this machine"],
  ["tool", "otc_get_offers → 3 quotes decrypted locally · best 162.4 HYPE"],
  ["you", "take the best one and deliver through a veil wallet"],
  ["ok", "otc_accept_offer → swapped atomically · receipt on chain"],
];

function Agents() {
  const [n, setN] = useState(() => (still() ? CHAT.length : 0));
  useEffect(() => {
    if (still()) return;
    const id = window.setInterval(() => setN((x) => (x >= CHAT.length + 2 ? 0 : x + 1)), 1300);
    return () => clearInterval(id);
  }, []);
  const mcp = `npx -y ${mcpPackage()}`;
  return (
    <section className="rm-wrap h3-sect h4-agents" id="agents" aria-labelledby="agents-h">
      <div className="h4-agents-head">
        <h2 id="agents-h">Agents trade here too.</h2>
        <p>Point any MCP-capable agent at the desk. It opens requests, decrypts quotes, settles and trades stocks, and your keys never leave your machine.</p>
      </div>
      <div className="h4-term">
        <div className="h4-term-bar rm-code">
          <span className="lights" aria-hidden="true">
            <i />
            <i />
            <i />
          </span>
          <span>~/desk · agent + {BRAND.name.toLowerCase()} mcp</span>
          <span className="r">example session</span>
        </div>
        <div className="h4-term-log rm-code" aria-label="Example agent session">
          {CHAT.slice(0, Math.min(n, CHAT.length)).map(([who, line], k) => (
            <div key={k} className={`ln w-${who}`}>
              <span className="pr">{who === "you" ? "›" : who === "ok" ? "✓" : "↳"}</span>
              {who === "tool" || who === "ok" ? <Scramble text={line} duration={500} /> : line}
            </div>
          ))}
          {n < CHAT.length && (
            <div className="ln w-you">
              <span className="pr">›</span>
              <span className="blink">_</span>
            </div>
          )}
        </div>
        <div className="h4-term-cmd">
          <span className="rm-code pr">~/desk ›</span>
          <code className="rm-code">{mcp}</code>
          <Copy text={mcp} />
        </div>
      </div>
      <div className="h4-tools">
        {TOOLS.map((t) => (
          <span key={t} className="rm-code">
            {t}
          </span>
        ))}
        <Link to="/developers" className="rm-code more">
          all 21 tools, the SDK and the API
        </Link>
      </div>
    </section>
  );
}

// ───────────────────────── questions ─────────────────────────

const FAQ = [
  ["Is there a sign-up?", "No. Opening a request gives you a key link, and that link is the whole account. Guard it like a seed phrase."],
  [
    "What can I trade?",
    `On Elysium, any ERC-20: KNTQ, Montra's launches, tokenized stocks or any token by address, paid in HYPE, KNTQ or $${PLATFORM_TOKEN.symbol}. On HyperEVM, tokenized stocks, paid in HYPE, USDC or KNTQ. Fee-on-transfer tokens are rejected by the contract.`,
  ],
  ["What is Elysium?", "Hyperliquid's rollup, built on HyperEVM with HYPE for gas. The Bridge page moves HYPE over in one signature and it lands in seconds."],
  ["Who can touch my deposit?", "Only the deal. The contract has no owner, admin key, pause or upgrade, so a deposit either settles the trade or comes back to you after the deadline."],
  [
    "What's the fee?",
    `Asking and quoting cost nothing. At settlement, 2% flat, or 1.5% when paid in the desk's discounted token ($${PLATFORM_TOKEN.symbol} on Elysium, KNTQ on HyperEVM). The contract caps the fee at 2.5%.`,
  ],
  ["Is it anonymous?", "Private, not anonymous. Prices stay encrypted while you negotiate. Once someone deposits, the deal terms are public on chain like any other transaction."],
] as const;

function Faq() {
  return (
    <section className="rm-wrap h3-sect h4-faq" id="faq" aria-labelledby="faq-h">
      <div className="h4-faq-head">
        <h2 id="faq-h">Before you ape in.</h2>
        <p>
          More in the <Link to="/docs">docs</Link> and on the <Link to="/security">security</Link> page.
        </p>
      </div>
      <div className="h4-faq-list">
        {FAQ.map(([q, a], i) => (
          <details key={q}>
            <summary>
              <span className="rm-code">{String(i + 1).padStart(2, "0")}</span>
              {q}
            </summary>
            <p>{a}</p>
          </details>
        ))}
      </div>
    </section>
  );
}

// ───────────────────────── the door ─────────────────────────

function Close() {
  const tilt = useTilt<HTMLDivElement>(6);
  return (
    <section className="h4-close" id="close" aria-labelledby="close-h">
      <div className="rm-wrap h4-close-in">
        <div className="h4-close-copy">
          <h2 id="close-h">
            Whale-size bag?
            <span>Move it in the dark.</span>
          </h2>
          <div className="h4-close-cta">
            <Link to="/otc" className="h3-btn primary">
              <span>Open the desk</span>
              <kbd aria-hidden="true">↵</kbd>
            </Link>
            <Link to="/otc?side=sell" className="h3-btn">
              Sell privately
            </Link>
          </div>
        </div>
        <div className="h4-plate" ref={tilt}>
          <span className="glint" aria-hidden="true" />
          <Mark3D size={200} id="plate" />
          <b className="rm-code">{BRAND.name.toUpperCase()}</b>
          <span className="rm-code sub">dark pool · hyperliquid</span>
        </div>
      </div>
    </section>
  );
}

// ───────────────────────── side rail (where you are) ─────────────────────────

const RAIL = [
  ["intro", "Intro"],
  ["how", "How"],
  ["privacy", "Privacy"],
  ["desks", "Desks"],
  ["numbers", "Numbers"],
  ["agents", "Agents"],
  ["faq", "FAQ"],
] as const;

function Rail() {
  const [on, setOn] = useState("intro");
  const [p, setP] = useState(0);
  useEffect(() => {
    let raf = 0;
    const update = () => {
      raf = 0;
      const max = document.documentElement.scrollHeight - window.innerHeight;
      setP(max > 0 ? window.scrollY / max : 0);
      let cur = "intro";
      for (const [id] of RAIL) {
        const el = document.getElementById(id);
        if (el && el.getBoundingClientRect().top < window.innerHeight * 0.45) cur = id;
      }
      setOn(cur);
    };
    const s = () => {
      if (!raf) raf = requestAnimationFrame(update);
    };
    update();
    window.addEventListener("scroll", s, { passive: true });
    return () => {
      window.removeEventListener("scroll", s);
      cancelAnimationFrame(raf);
    };
  }, []);
  return (
    <nav className="h3-rail rm-code" aria-label="On this page">
      <span className="pct">{String(Math.round(p * 100)).padStart(3, "0")}</span>
      <span className="track">
        <i style={{ transform: `scaleY(${p})` }} />
      </span>
      {RAIL.map(([id, label]) => (
        <a key={id} href={`#${id}`} className={on === id ? "is-on" : ""}>
          {label}
        </a>
      ))}
    </nav>
  );
}

// ───────────────────────── page ─────────────────────────

function useDesk(): Desk {
  const stats = usePoll(() => api.stats(), 60_000, []);
  const s = stats.data;
  if (!s) return null;
  return {
    open: s.postings.open,
    answers: s.postings.answers,
    settled: s.deals.settled,
    volume: s.volumeUsd !== null ? usd(s.volumeUsd) : `${s.deals.settled}`,
  };
}

export function Home() {
  const desk = useDesk();
  const trending = usePoll(() => api.explore("trending"), 60_000, []);
  const markets = usePoll(() => api.markets(), PRICE_REFRESH_MS, []);
  const ticks = useMemo(() => ticksFrom(trending.data?.rows ?? null, markets.data ?? null), [trending.data, markets.data]);
  // Enter opens the desk, as the door says
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null;
      if (e.key !== "Enter" || e.metaKey || e.ctrlKey || e.altKey) return;
      if (t && (t.closest("input, textarea, select, button, a, summary, [contenteditable]") || t.isContentEditable)) return;
      navigate("/otc");
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  return (
    <div className="h3 h4">
      <Rail />
      <Hero ticks={ticks} />
      <Statement />
      <How />
      <Privacy />
      <Ornament />
      <Desks rows={trending.data?.rows ?? null} markets={markets.data ?? null} />
      <Ornament />
      <Numbers s={desk} />
      <Agents />
      <Faq />
      <Close />
    </div>
  );
}
