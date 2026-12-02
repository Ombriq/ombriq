import { useEffect, useMemo, useState } from "react";
import { useMarket } from "../lib/market.ts";
import { HYPEREVM_PAY, payLabel, payLogo, payTitle, useKeepPayValid, usePayOptions, type PaySymbol } from "../lib/pay.ts";
import { DexImpact } from "./DexImpact.tsx";
import { allMarkets, HYPEREVM_STOCKS, type KnownToken } from "../lib/tokens.ts";
import { getAddress, isAddress, parseUnits, type Address } from "viem";
import { api, type Rfq, type StockQuote } from "../lib/api.ts";
import { chainName, HYPEREVM_ID, isHyperEvm, tokenInfo, type TokenInfo } from "../lib/chain.ts";
import { newBoxKeys, sideOf, toUrl } from "../lib/sealed.ts";
import { saved } from "../lib/store.ts";
import { Err, Link, navigate, useAction } from "../lib/ui.tsx";
import { compact, TokenAvatar } from "./Terminal.tsx";
import { toast } from "../lib/toast.tsx";
import { PageHead } from "../ui/PageHead.tsx";
import { PrivateMark, useRoomMin } from "../ui/PrivateRoom.tsx";
import { PLATFORM_TOKEN } from "../lib/brand.tsx";

/**
 * The desk: compose a private request on the left, watch it take shape on the right exactly as the room will see it
 * (and as you will), with the blocks already open in the room underneath.
 *
 * Two desks share this page: /otc for tokens on Elysium, /otc/stocks for tokenized stocks on HyperEVM, next to
 * their own order books on Hyperliquid (makers there can hedge on the book in seconds).
 */

const WINDOWS = [
  { label: "15 min", s: 900 },
  { label: "1 hour", s: 3600 },
  { label: "6 hours", s: 21600 },
  { label: "24 hours", s: 86400 },
];
const SIZES = [1_000, 10_000, 50_000, 250_000];

// ───────────────────────── token picker ─────────────────────────

function TokenPicker({ onPick, onClose, chainId, known }: { onPick: (t: TokenInfo) => void; onClose: () => void; chainId?: number; known: KnownToken[] }) {
  const where = chainName(chainId);
  const [list, setList] = useState<TokenInfo[]>([]);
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
        const addrs = [...new Set([...here, ...known.map((m) => m.address)].map((a) => getAddress(a)))];
        return Promise.all(addrs.map((a) => tokenInfo(a, chainId).catch(() => null)));
      })
      .then(async (ts) => {
        if (alive) setList(ts.filter((t): t is TokenInfo => !!t));
      });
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
                {t.address.slice(0, 6)}…{t.address.slice(-4)}
              </em>
            </button>
          ))}
          {!shown.length && lookup.state === "idle" && <p className="muted small picker-note">No match. Paste the token's contract address.</p>}
        </div>
        <p className="fine picker-note">Any ERC-20 on {where}. Always check the contract address.</p>
      </div>
    </div>
  );
}

// ───────────────────────── the block, as the room sees it ─────────────────────────

/** A small dot stamp that changes with every detail of the draft: decoration, so each block looks like its own. */
function Stamp({ seed }: { seed: string }) {
  let h = 2166136261;
  for (const c of seed) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  const cells: boolean[] = [];
  for (let i = 0; i < 49; i++) {
    h = Math.imul(h ^ (h >>> 13), 1274126177);
    cells.push(((h >>> 7) & 3) === 0);
  }
  return (
    <span className="dk-stamp" aria-hidden="true">
      {cells.map((on, i) => (
        <i key={i} className={on ? "is-on" : ""} />
      ))}
    </span>
  );
}

function Ticket({
  side,
  token,
  sizeText,
  sizeHint,
  pay,
  win,
  partial,
  privateMin,
}: {
  side: "buy" | "sell";
  token: TokenInfo | null;
  sizeText: string | null;
  sizeHint: string | null;
  pay: string;
  win: number;
  partial: boolean;
  /** the private room's bar ("1,000,000") when this request is private */
  privateMin?: string | null;
}) {
  const [view, setView] = useState<"room" | "you">("room");
  const room = view === "room";
  const winLabel = WINDOWS.find((w) => w.s === win)?.label ?? "";
  return (
    <aside className={`dk-ticket is-${side}`} aria-label="Your request, as it will look">
      <div className="dk-ticket-top">
        <span className="rm-code">request · draft</span>
        <div className="dk-view" role="tablist" aria-label="See it as">
          <button type="button" role="tab" aria-selected={room} onClick={() => setView("room")}>
            Everyone
          </button>
          <button type="button" role="tab" aria-selected={!room} onClick={() => setView("you")}>
            You
          </button>
        </div>
      </div>

      <div className="dk-ticket-what">
        {token ? <TokenAvatar address={token.address} symbol={token.symbol} size={46} /> : <span className="dk-ph" />}
        <div>
          <span className={`dk-side ${side}`}>{side === "buy" ? "Buying" : "Selling"}</span>
          <b>{token ? token.symbol : "Pick a token"}</b>
          <span className="rm-muted">{token ? token.name : "it shows up here as you fill in the request"}</span>
        </div>
        <Stamp seed={`${side}|${token?.address ?? ""}|${sizeText ?? ""}|${pay}|${win}|${partial}`} />
      </div>

      <dl className="dk-rows">
        <div>
          <dt>Size</dt>
          <dd className="rm-code">
            {sizeText ?? "–"}
            {sizeHint && <small>{sizeHint}</small>}
          </dd>
        </div>
        <div>
          <dt>{side === "buy" ? "Pays in" : "Wants"}</dt>
          <dd className="rm-code dk-pay">
            <img className="dk-chip-ic" src={payLogo(pay)} alt="" width={18} height={18} />
            {payLabel(pay)}
          </dd>
        </div>
        <div>
          <dt>Open for</dt>
          <dd className="rm-code">{winLabel}</dd>
        </div>
        <div>
          <dt>Seen by</dt>
          <dd className="rm-code">{privateMin ? `makers holding ${privateMin} ${PLATFORM_TOKEN.symbol}` : "every maker"}</dd>
        </div>
        <div>
          <dt>Partial fills</dt>
          <dd className="rm-code">{partial ? "allowed" : "all or nothing"}</dd>
        </div>
        <div className="price">
          <dt>Price</dt>
          <dd>{room ? <span className="rm-redact" style={{ ["--w" as string]: "9em" }} /> : <span className="rm-code dk-you">each quote decrypts here, for you</span>}</dd>
        </div>
        <div>
          <dt>Your wallet</dt>
          <dd className="rm-code">{room ? "not attached" : "only when you deposit"}</dd>
        </div>
      </dl>

      <div className="dk-stub">
        <span className="rm-code">{room ? (privateMin ? `Only makers holding ${privateMin} ${PLATFORM_TOKEN.symbol} see this: token, amount and terms. Never a price.` : "This is everything the desk shows others: token, amount and terms. Never a price.") : "Your key is created in this browser when you open the request. The key link carries it, so keep it safe."}</span>
      </div>
    </aside>
  );
}

// ───────────────────────── open in the room ─────────────────────────

function Room({ chainId }: { chainId?: number }) {
  const [open, setOpen] = useState<Rfq[] | null>(null);
  const [toks, setToks] = useState<Record<string, TokenInfo>>({});
  useEffect(() => {
    let alive = true;
    const load = () =>
      api.listRfqs().then(
        (r) => {
          if (!alive) return;
          const live = r.filter((x) => x.status === "open" && x.expiresAt > Date.now() / 1000 && isHyperEvm(x.chainId) === isHyperEvm(chainId));
          setOpen(live);
          for (const a of new Set(live.map((x) => x.token))) tokenInfo(a, chainId).then((t) => alive && setToks((s) => ({ ...s, [a]: t })), () => {});
        },
        () => alive && setOpen([]),
      );
    void load();
    const id = setInterval(load, 15_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, [chainId]);
  const now = Date.now() / 1000;
  const left = (s: number) => (s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` : `${Math.max(1, Math.floor(s / 60))}m`);
  return (
    <section className="dk-room" aria-labelledby="dk-room-h">
      <div className="dk-room-head">
        <h2 id="dk-room-h">Live requests</h2>
        <Link to="/app" className="rm-code">
          see them all
        </Link>
      </div>
      {open === null && <p className="rm-muted">Loading requests…</p>}
      {open && open.length === 0 && <p className="rm-muted dk-room-empty">Nothing live right now. Yours would be the first.</p>}
      <div className="dk-room-list">
        {open?.slice(0, 8).map((r) => {
          const t = toks[r.token];
          const s = sideOf(r);
          return (
            <Link key={r.id} to={`/rfq/${r.id}`} className="dk-room-row">
              <TokenAvatar address={r.token} symbol={t?.symbol} size={30} />
              <span className="nm">
                <b>{t?.symbol ?? `${r.token.slice(0, 6)}…`}</b>
                {r.private && <PrivateMark />}
                <span className={`dk-side ${s}`}>{s === "buy" ? "Buying" : "Selling"}</span>
              </span>
              <span className="rm-code">{r.amount && t ? compact(r.amount, t.decimals) : r.sizeUsd ? `~$${compact(BigInt(Math.round(r.sizeUsd)), 0)}` : ""}</span>
              <span className="rm-redact" style={{ ["--w" as string]: "4.5em" }} />
              <span className="rm-code rm-muted">
                {r.quoteCount} {r.quoteCount === 1 ? "quote" : "quotes"} · {left(r.expiresAt - now)}
              </span>
              <span className="dk-go">{s === "buy" ? "Quote to sell" : "Quote to buy"}</span>
            </Link>
          );
        })}
      </div>
    </section>
  );
}

// ───────────────────────── stocks: priced from their book on Hyperliquid ─────────────────────────

/** A stock's live price from its HyperCore spot market (the markets list carries it), or null. */
function useStockPrice(symbol: string | null): number | null {
  const [px, setPx] = useState<number | null>(null);
  useEffect(() => {
    setPx(null);
    if (!symbol) return;
    let alive = true;
    api.markets().then(
      (rows) => alive && setPx(rows.find((r) => r.symbol === symbol)?.ref?.price ?? null),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [symbol]);
  return px;
}

/** What the same size costs as a market order on the stock's own book on Hyperliquid, right now. */
function BookImpact({ symbol, side, sizeUsd }: { symbol: string | null; side: "buy" | "sell"; sizeUsd: number | null }) {
  const [q, setQ] = useState<StockQuote | null>(null);
  useEffect(() => {
    setQ(null);
    if (!symbol || !sizeUsd || sizeUsd < 10) return;
    let alive = true;
    const t = setTimeout(() => api.stockQuote(symbol, side, sizeUsd).then((r) => alive && setQ(r), () => {}), 350);
    return () => {
      alive = false;
      clearTimeout(t);
    };
  }, [symbol, side, sizeUsd]);
  if (!q || !sizeUsd) return null;
  const pct = q.costPct;
  const tone = !q.complete || pct >= 5 ? "hot" : pct >= 1 ? "warm" : "cool";
  const money = (n: number) => `$${n >= 1000 ? Math.round(n).toLocaleString("en-US") : n.toFixed(2)}`;
  return (
    <div className={`dex-impact ${tone}`} title="Walks the live order book for this size, fees included. Reference only.">
      <span>
        Same size as a market order on Hyperliquid's book:{" "}
        <b>{!q.complete ? "more than the book holds right now" : `${pct < 10 ? pct.toFixed(2) : pct.toFixed(0)}% all in`}</b>
        {q.complete && <i> (≈ {money((sizeUsd * pct) / 100)})</i>}
      </span>
      <span className="muted small">OTC fills at the price you agree, off the book. Read live from the {q.pair} book.</span>
    </div>
  );
}

// ───────────────────────── page ─────────────────────────

export function Otc({ stocks = false }: { stocks?: boolean }) {
  const params = new URLSearchParams(window.location.search);
  // the stocks desk trades on HyperEVM; the token desk on Elysium (chainId left out, the server's default)
  const chainId = stocks ? HYPEREVM_ID : undefined;
  const known = stocks ? HYPEREVM_STOCKS : allMarkets();
  const [side, setSide] = useState<"buy" | "sell">(() => (params.get("side") === "sell" ? "sell" : "buy"));
  // /otc?usd=50000 or ?side=sell&amount=... (from the slippage calculator) prefills the size
  const [usd, setUsd] = useState(() => {
    const v = Number(params.get("usd"));
    return Number.isFinite(v) && v > 0 ? String(v) : "";
  });
  const [amount, setAmount] = useState(() => {
    const v = Number(params.get("amount"));
    return Number.isFinite(v) && v > 0 ? String(v) : "";
  });
  const [pay, setPay] = useState<PaySymbol>("HYPE");
  const [token, setToken] = useState<TokenInfo | null>(null);
  // /otc?token=0x… (from the market board) or ?symbol=wNVDAx (from the stocks page) preselects the token
  useEffect(() => {
    const t = params.get("token");
    const sym = params.get("symbol");
    const addr = t && isAddress(t) ? t : sym ? known.find((m) => m.symbol.toLowerCase() === sym.toLowerCase())?.address : null;
    if (addr) tokenInfo(getAddress(addr), chainId).then(setToken, () => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [win, setWin] = useState(86400);
  const [picking, setPicking] = useState(false);
  const [partial, setPartial] = useState(true);
  // the private room: only makers holding the platform token minimum see the request
  const roomMin = useRoomMin();
  const [priv, setPriv] = useState(false);
  // Elysium tokens are priced from their DEX pool; a stock from its own book on Hyperliquid
  const market = useMarket(stocks ? null : token?.address);
  const stockPx = useStockPrice(stocks ? (known.find((m) => m.address.toLowerCase() === token?.address.toLowerCase())?.symbol ?? null) : null);
  const pxUsd = stocks ? stockPx : (market?.priceUsd ?? null);
  const elysiumPay = usePayOptions(["HYPE", "KNTQ"], token?.address);
  const payOpts = stocks ? { options: HYPEREVM_PAY } : elysiumPay;
  useKeepPayValid(pay, payOpts.options, setPay);
  const usdNum = Number(usd.replace(/[,\s$]/g, ""));
  const amtNum = Number(amount.replace(/[,\s]/g, ""));
  const sellUsd = pxUsd && amtNum > 0 ? amtNum * pxUsd : null;

  const submit = useAction(async () => {
    if (!token) throw new Error("Select the token first.");
    const keys = newBoxKeys();
    const encPubKey = btoa(String.fromCharCode(...keys.publicKey));
    let body: Parameters<typeof api.createRfq>[0];
    if (side === "buy") {
      const v = Number(usd.replace(/[,\s$]/g, ""));
      if (!Number.isFinite(v) || v < 5) throw new Error("Minimum $5.");
      body = { side, token: token.address, payToken: pay, sizeUsd: v, replySeconds: win, encPubKey, allowPartial: partial, chainId, private: (priv && !!roomMin) || undefined };
    } else {
      const base = parseUnits(amount.replace(/[,\s]/g, "") || "0", token.decimals);
      if (base <= 0n) throw new Error("Enter how many tokens you are selling.");
      body = { side, token: token.address, payToken: pay, amount: base.toString(), replySeconds: win, encPubKey, allowPartial: partial, chainId, private: (priv && !!roomMin) || undefined };
    }
    const res = await api.createRfq(body);
    const link = `/bid/${res.id}#t=${res.manageToken}&k=${toUrl(keys.secretKey)}`;
    saved.addBid({ id: res.id, side, link, token: token.symbol, createdAt: Date.now() });
    toast({ tone: "ok", title: side === "buy" ? "Buy request open" : "Sell request open", body: "Quotes land on your request page, encrypted to you. Save its link.", key: `post:${res.id}` });
    navigate(link);
  });

  const pickKnown = (a: Address) => tokenInfo(getAddress(a), chainId).then(setToken, () => {});
  const quick = known.slice(0, 9);
  const money = (n: number) => `$${n.toLocaleString("en-US", { maximumFractionDigits: n >= 100 ? 0 : 2 })}`;
  const sizeText = side === "buy" ? (usdNum > 0 ? money(usdNum) : null) : amtNum > 0 ? `${amtNum.toLocaleString("en-US")} ${token?.symbol ?? ""}` : null;
  const sizeHint = side === "sell" && sellUsd ? `≈ ${money(sellUsd)}` : null;

  return (
    <div className="dk">
      {stocks ? (
        <PageHead
          compact
          slug="desk-stocks"
          label="The desk · Stocks on HyperEVM"
          title="Stocks in size."
          accent="Nothing hits the tape."
          sub="NVIDIA, the S&P 500, the Nasdaq 100 and more, as tokens on HyperEVM. Makers quote privately and hedge on Hyperliquid's own book; the prices decrypt for you alone."
        />
      ) : (
        <PageHead
          compact
          slug="desk"
          label="The desk · Elysium"
          title="Name your size."
          accent="Bots get nothing."
          sub="Name the token, the amount and your terms. Makers see what you want; the prices they send back decrypt for you and nobody else."
        />
      )}

      <nav className="dk-desks" aria-label="Desk">
        <Link to="/otc" className={stocks ? "" : "is-on"} aria-current={stocks ? undefined : "page"}>
          <b>Tokens</b>
          <span>on Elysium</span>
        </Link>
        <Link to="/otc/stocks" className={stocks ? "is-on" : ""} aria-current={stocks ? "page" : undefined}>
          <b>Stocks</b>
          <span>on HyperEVM</span>
        </Link>
      </nav>

      <div className="dk-grid">
        <form
          className="dk-compose"
          onSubmit={(e) => {
            e.preventDefault();
            submit.run();
          }}
        >
          <div className="dk-sides" role="tablist" aria-label="Side">
            <button type="button" role="tab" aria-selected={side === "buy"} className={`buy ${side === "buy" ? "is-on" : ""}`} onClick={() => setSide("buy")}>
              <b>Buy</b>
              <span>Ask sellers for a price.</span>
            </button>
            <button type="button" role="tab" aria-selected={side === "sell"} className={`sell ${side === "sell" ? "is-on" : ""}`} onClick={() => setSide("sell")}>
              <b>Sell</b>
              <span>Ask buyers for a price.</span>
            </button>
          </div>

          <fieldset className="dk-step">
            <legend>
              <span className="n rm-code">01</span> Token
            </legend>
            <button type="button" className={`dk-token ${token ? "is-set" : ""}`} onClick={() => setPicking(true)}>
              {token ? <TokenAvatar address={token.address} symbol={token.symbol} size={40} /> : <span className="dk-ph" />}
              <span className="nm">
                <b>{token ? token.symbol : "Choose a token"}</b>
                <span>{token ? token.name : stocks ? "Pick a stock, or paste its contract on HyperEVM" : "Search, or paste any contract on Elysium"}</span>
              </span>
              {pxUsd ? <span className="px rm-code">{money(pxUsd)}</span> : null}
              <span className="chev" aria-hidden="true">
                ▾
              </span>
            </button>
            <div className="dk-quick" aria-label="Popular">
              {quick.map((m) => (
                <button key={m.address} type="button" className={token?.address.toLowerCase() === m.address.toLowerCase() ? "is-on" : ""} onClick={() => pickKnown(m.address)}>
                  <TokenAvatar address={m.address} symbol={m.symbol} size={18} />
                  {m.symbol}
                </button>
              ))}
            </div>
          </fieldset>

          <fieldset className="dk-step">
            <legend>
              <span className="n rm-code">02</span> {side === "buy" ? "How much you'll spend" : "How much you're selling"}
            </legend>
            <label className="dk-amt">
              <span className="rm-sr">{side === "buy" ? "Amount in US dollars" : "Amount of tokens"}</span>
              {side === "buy" && <span className="cur">$</span>}
              {side === "buy" ? (
                <input value={usd} onChange={(e) => setUsd(e.target.value)} inputMode="decimal" placeholder="0" />
              ) : (
                <input value={amount} onChange={(e) => setAmount(e.target.value)} inputMode="decimal" placeholder="0" />
              )}
              <span className="unit rm-code">{side === "buy" ? "USD" : (token?.symbol ?? "tokens")}</span>
            </label>
            {side === "buy" ? (
              <div className="dk-sizes">
                {SIZES.map((v) => (
                  <button key={v} type="button" className={usdNum === v ? "is-on" : ""} onClick={() => setUsd(String(v))}>
                    {money(v)}
                  </button>
                ))}
              </div>
            ) : (
              <p className="dk-hint rm-code">{sellUsd ? `≈ ${money(sellUsd)} at the market price` : token ? "Enter the number of tokens." : "Choose the token first."}</p>
            )}
            {stocks ? (
              <BookImpact
                symbol={known.find((m) => m.address.toLowerCase() === token?.address.toLowerCase())?.symbol ?? null}
                side={side}
                sizeUsd={side === "buy" ? (usdNum > 0 ? usdNum : null) : sellUsd}
              />
            ) : (
              <DexImpact side={side} sizeUsd={side === "buy" ? (usdNum > 0 ? usdNum : null) : sellUsd} market={market} />
            )}
          </fieldset>

          <fieldset className="dk-step">
            <legend>
              <span className="n rm-code">03</span> Terms
            </legend>
            <div className="dk-terms">
              <div>
                <span className="k">{side === "buy" ? "Pay with" : "Get paid in"}</span>
                <div className="dk-chips">
                  {payOpts.options.map((p) => (
                    <button type="button" key={p} className={pay === p ? "is-on" : ""} onClick={() => setPay(p)} title={payTitle(p, chainId)}>
                      <img className="dk-chip-ic" src={payLogo(p)} alt="" width={18} height={18} />
                      {payLabel(p)}
                    </button>
                  ))}
                </div>
              </div>
              <div>
                <span className="k">Open for</span>
                <div className="dk-chips">
                  {WINDOWS.map((w) => (
                    <button type="button" key={w.s} className={win === w.s ? "is-on" : ""} onClick={() => setWin(w.s)}>
                      {w.label}
                    </button>
                  ))}
                </div>
              </div>
            </div>
            <label className="dk-switch" aria-label="Allow partial fills">
              <input type="checkbox" checked={partial} onChange={(e) => setPartial(e.target.checked)} />
              <span className="track" aria-hidden="true">
                <i />
              </span>
              <span>
                <b>Allow partial fills</b>
                <small>{side === "buy" ? "Several sellers can each fill part of your size." : "Several buyers can each take part of the amount."}</small>
              </span>
            </label>
            {roomMin && (
              <label className="dk-switch" aria-label="Private room">
                <input type="checkbox" checked={priv} onChange={(e) => setPriv(e.target.checked)} />
                <span className="track" aria-hidden="true">
                  <i />
                </span>
                <span>
                  <b>Private room</b>
                  <small>
                    Only makers holding {roomMin} ${PLATFORM_TOKEN.symbol} see it. It stays off the public list and the live feed.
                  </small>
                </span>
              </label>
            )}
          </fieldset>

          <Err msg={submit.error} />
          <button type="submit" className={`dk-submit ${side}`} disabled={submit.busy}>
            <span>{submit.busy ? "Encrypting…" : side === "buy" ? "Open the buy request" : "Open the sell request"}</span>
            <kbd aria-hidden="true">↵</kbd>
          </button>
          <p className="dk-fine">
            {stocks
              ? "Non-custodial: nothing moves until you take a quote, then both legs swap atomically on HyperEVM. Opening a request is free; 2% at settlement, 1.5% paid in KNTQ."
              : "Non-custodial: nothing moves until you take a quote, then both legs swap atomically. Opening a request is free; 2% at settlement."}
          </p>
        </form>

        <div className="dk-side-col">
          <Ticket side={side} token={token} sizeText={sizeText} sizeHint={sizeHint} pay={pay} win={win} partial={partial} privateMin={priv ? roomMin : null} />
          <Room chainId={chainId} />
        </div>
      </div>

      {picking && (
        <TokenPicker
          chainId={chainId}
          known={known}
          onClose={() => setPicking(false)}
          onPick={(t) => {
            setToken(t);
            setPicking(false);
          }}
        />
      )}
    </div>
  );
}
