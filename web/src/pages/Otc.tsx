import { useEffect, useMemo, useState } from "react";
import { useMarket } from "../lib/market.ts";
import { PAY_TITLE, payLabel, payLogo, useKeepPayValid, usePayOptions, type PaySymbol } from "../lib/pay.ts";
import { DexImpact } from "./DexImpact.tsx";
import { allMarkets } from "../lib/tokens.ts";
import { getAddress, isAddress, parseUnits, type Address } from "viem";
import { api, type Rfq } from "../lib/api.ts";
import { tokenInfo, type TokenInfo } from "../lib/chain.ts";
import { newBoxKeys, sideOf, toUrl } from "../lib/sealed.ts";
import { saved } from "../lib/store.ts";
import { Err, Link, navigate, useAction } from "../lib/ui.tsx";
import { compact, TokenAvatar } from "./Terminal.tsx";
import { toast } from "../lib/toast.tsx";
import { PageHead } from "../ui/PageHead.tsx";

/**
 * The desk: compose a private request on the left, watch it take shape on the right exactly as the room will see it
 * (and as you will), with the blocks already open in the room underneath.
 */

const WINDOWS = [
  { label: "15 min", s: 900 },
  { label: "1 hour", s: 3600 },
  { label: "6 hours", s: 21600 },
  { label: "24 hours", s: 86400 },
];
const SIZES = [1_000, 10_000, 50_000, 250_000];

/** Known real tokens on Elysium, plus whatever is being traded on the desk right now. */
const KNOWN: Address[] = allMarkets().map((m) => m.address);

// ───────────────────────── token picker ─────────────────────────

function TokenPicker({ onPick, onClose }: { onPick: (t: TokenInfo) => void; onClose: () => void }) {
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
        const addrs = [...new Set([...rows.map((r) => r.token), ...KNOWN].map((a) => getAddress(a)))];
        return Promise.all(addrs.map((a) => tokenInfo(a).catch(() => null)));
      })
      .then(async (ts) => {
        if (alive) setList(ts.filter((t): t is TokenInfo => !!t));
      });
    return () => {
      alive = false;
    };
  }, []);

  // pasted contract address → look it up on-chain, and pick it as soon as it resolves
  // (a full address is unambiguous; waiting for a second click lost users while the read took a few seconds)
  useEffect(() => {
    const v = q.trim();
    if (!isAddress(v)) return setLookup({ state: "idle" });
    let alive = true;
    setLookup({ state: "loading" });
    tokenInfo(getAddress(v)).then(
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
          msg: m.startsWith("No token contract") ? m : "Couldn't read this token from Elysium right now. Check the address, or try again in a moment.",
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
        {lookup.state === "loading" && <p className="muted small picker-note">Reading the contract on Elysium… it's selected automatically when ready.</p>}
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
        <p className="fine picker-note">Any ERC-20 on Elysium. Always check the contract address.</p>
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
}: {
  side: "buy" | "sell";
  token: TokenInfo | null;
  sizeText: string | null;
  sizeHint: string | null;
  pay: string;
  win: number;
  partial: boolean;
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
        <span className="rm-code">{room ? "This is everything the desk shows others: token, amount and terms. Never a price." : "Your key is created in this browser when you open the request. The key link carries it, so keep it safe."}</span>
      </div>
    </aside>
  );
}

// ───────────────────────── open in the room ─────────────────────────

function Room() {
  const [open, setOpen] = useState<Rfq[] | null>(null);
  const [toks, setToks] = useState<Record<string, TokenInfo>>({});
  useEffect(() => {
    let alive = true;
    const load = () =>
      api.listRfqs().then(
        (r) => {
          if (!alive) return;
          const live = r.filter((x) => x.status === "open" && x.expiresAt > Date.now() / 1000);
          setOpen(live);
          for (const a of new Set(live.map((x) => x.token))) tokenInfo(a).then((t) => alive && setToks((s) => ({ ...s, [a]: t })), () => {});
        },
        () => alive && setOpen([]),
      );
    void load();
    const id = setInterval(load, 15_000);
    return () => {
      alive = false;
      clearInterval(id);
    };
  }, []);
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

// ───────────────────────── page ─────────────────────────

export function Otc() {
  const params = new URLSearchParams(window.location.search);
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
  const fromStocks = params.get("chain") === "hyperevm";
  useEffect(() => {
    const t = params.get("token");
    const sym = params.get("symbol");
    const addr = t && isAddress(t) ? t : sym ? allMarkets().find((m) => m.symbol.toLowerCase() === sym.toLowerCase())?.address : null;
    if (addr) tokenInfo(getAddress(addr)).then(setToken, () => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [win, setWin] = useState(86400);
  const [picking, setPicking] = useState(false);
  const [partial, setPartial] = useState(true);
  const market = useMarket(token?.address);
  const payOpts = usePayOptions(["HYPE", "KNTQ"], token?.address);
  useKeepPayValid(pay, payOpts.options, setPay);
  const usdNum = Number(usd.replace(/[,\s$]/g, ""));
  const amtNum = Number(amount.replace(/[,\s]/g, ""));
  const sellUsd = market?.priceUsd && amtNum > 0 ? amtNum * market.priceUsd : null;

  const submit = useAction(async () => {
    if (!token) throw new Error("Select the token first.");
    const keys = newBoxKeys();
    const encPubKey = btoa(String.fromCharCode(...keys.publicKey));
    let body: Parameters<typeof api.createRfq>[0];
    if (side === "buy") {
      const v = Number(usd.replace(/[,\s$]/g, ""));
      if (!Number.isFinite(v) || v < 5) throw new Error("Minimum $5.");
      body = { side, token: token.address, payToken: pay, sizeUsd: v, replySeconds: win, encPubKey, allowPartial: partial };
    } else {
      const base = parseUnits(amount.replace(/[,\s]/g, "") || "0", token.decimals);
      if (base <= 0n) throw new Error("Enter how many tokens you are selling.");
      body = { side, token: token.address, payToken: pay, amount: base.toString(), replySeconds: win, encPubKey, allowPartial: partial };
    }
    const res = await api.createRfq(body);
    const link = `/bid/${res.id}#t=${res.manageToken}&k=${toUrl(keys.secretKey)}`;
    saved.addBid({ id: res.id, side, link, token: token.symbol, createdAt: Date.now() });
    toast({ tone: "ok", title: side === "buy" ? "Buy request open" : "Sell request open", body: "Quotes land on your request page, encrypted to you. Save its link.", key: `post:${res.id}` });
    navigate(link);
  });

  const pickKnown = (a: Address) => tokenInfo(getAddress(a)).then(setToken, () => {});
  const quick = allMarkets().slice(0, 9);
  const money = (n: number) => `$${n.toLocaleString("en-US", { maximumFractionDigits: n >= 100 ? 0 : 2 })}`;
  const sizeText = side === "buy" ? (usdNum > 0 ? money(usdNum) : null) : amtNum > 0 ? `${amtNum.toLocaleString("en-US")} ${token?.symbol ?? ""}` : null;
  const sizeHint = side === "sell" && sellUsd ? `≈ ${money(sellUsd)}` : null;

  return (
    <div className="dk">
      <PageHead
        compact
        slug="desk"
        label="The desk · Elysium"
        title="Name your size."
        accent="Bots get nothing."
        sub="Name the token, the amount and your terms. Makers see what you want; the prices they send back decrypt for you and nobody else."
      />

      {fromStocks && (
        <p className="dk-note">
          The HyperEVM stocks desk takes requests from agents through the SDK and the MCP server for now. Here you trade the same stock as its token on
          Elysium. <Link to="/developers">Agents and the SDK</Link>
        </p>
      )}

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
                <span>{token ? token.name : "Search, or paste any contract on Elysium"}</span>
              </span>
              {market?.priceUsd ? <span className="px rm-code">{money(market.priceUsd)}</span> : null}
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
            <DexImpact side={side} sizeUsd={side === "buy" ? (usdNum > 0 ? usdNum : null) : sellUsd} market={market} />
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
                    <button type="button" key={p} className={pay === p ? "is-on" : ""} onClick={() => setPay(p)} title={PAY_TITLE[p]}>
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
          </fieldset>

          <Err msg={submit.error} />
          <button type="submit" className={`dk-submit ${side}`} disabled={submit.busy}>
            <span>{submit.busy ? "Encrypting…" : side === "buy" ? "Open the buy request" : "Open the sell request"}</span>
            <kbd aria-hidden="true">↵</kbd>
          </button>
          <p className="dk-fine">
            Non-custodial: nothing moves until you take a quote, then both legs swap atomically. Opening a request is free; 2% at settlement.
          </p>
        </form>

        <div className="dk-side-col">
          <Ticket side={side} token={token} sizeText={sizeText} sizeHint={sizeHint} pay={pay} win={win} partial={partial} />
          <Room />
        </div>
      </div>

      {picking && (
        <TokenPicker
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
