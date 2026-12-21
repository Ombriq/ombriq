import { useEffect, useMemo, useState } from "react";
import { fillKeyAddress } from "../../../backend/src/firm.ts";
import { PageHead } from "../ui/PageHead.tsx";
import { formatUnits, getAddress, isAddress, parseUnits, zeroAddress, type Address } from "viem";
import { useAccount } from "wagmi";
import { api, type Rfq, type ServerConfig } from "../lib/api.ts";
import { KeyButton } from "../lib/buttons.tsx";
import { balanceOfAsset, connectWallet, tokenInfo, type TokenInfo } from "../lib/chain.ts";
import { parseIntent, WINDOWS } from "../lib/describe.ts";
import { newBoxKeys, sideOf, toUrl } from "../lib/sealed.ts";
import { saved } from "../lib/store.ts";
import { PAY_TOKENS, allMarkets, type KnownToken } from "../lib/tokens.ts";
import { Err, fmtLeft, Link, navigate, useAction, useNow, usePoll } from "../lib/ui.tsx";
import { TokenAvatar } from "./Terminal.tsx";
import { DexImpact } from "./DexImpact.tsx";
import { swapUrl } from "../lib/dex.ts";
import { PRICE_REFRESH_MS, useMarket } from "../lib/market.ts";
import { amountField, buyUsdFrom } from "../lib/quote-fill.ts";
import { useFill } from "../lib/autofill.ts";
import { PAY_TITLE, payLabel, payLogo, useKeepPayValid, usePayOptions, type PaySymbol } from "../lib/pay.ts";
import { toast } from "../lib/toast.tsx";

/**
 * /trade?ca=0x…&side=buy|sell — a trading page for one token: order ticket on the left,
 * your wallet and the open live requests for that token on the right. Shareable per token.
 */

const WINDOW_LABEL: Record<number, string> = { 900: "15 min", 3600: "1 hour", 21600: "6 hours", 86400: "24 hours" };
const PRESETS = [25, 50, 75, 100];

const usd = (n: number | null | undefined, digits = 2) => {
  if (n === null || n === undefined || !Number.isFinite(n)) return "—";
  const a = Math.abs(n);
  if (a >= 1e9) return `$${(n / 1e9).toFixed(2)}B`;
  if (a >= 1e6) return `$${(n / 1e6).toFixed(2)}M`;
  if (a >= 1e4) return `$${(n / 1e3).toFixed(1)}K`;
  if (a >= 1) return `$${n.toLocaleString("en-US", { maximumFractionDigits: digits })}`;
  return `$${n.toPrecision(4)}`;
};
const num = (n: number, max = 4) => n.toLocaleString("en-US", { maximumFractionDigits: max });
const bucket = (v: number | null) =>
  v === null ? "Size on request" : v < 500 ? "Under $500" : v < 5_000 ? "$500 – $5K" : v < 50_000 ? "$5K – $50K" : v < 250_000 ? "$50K – $250K" : "$250K+";

function readQuery() {
  const q = new URLSearchParams(window.location.search);
  const ca = q.get("ca") ?? q.get("token") ?? "";
  return { ca: isAddress(ca) ? getAddress(ca) : null, side: q.get("side") === "sell" ? ("sell" as const) : ("buy" as const) };
}

export function Trade() {
  const init = useMemo(readQuery, []);
  const [side, setSide] = useState<"buy" | "sell">(init.side);
  const [caInput, setCaInput] = useState(init.ca ?? "");
  const [token, setToken] = useState<TokenInfo | null>(null);
  const [tokErr, setTokErr] = useState<string | null>(null);
  const [pay, setPay] = useState<PaySymbol>("HYPE");
  const [size, setSize] = useState(""); // USD on buy, tokens on sell
  const [win, setWin] = useState(86400);
  const [note, setNote] = useState("");
  const [partial, setPartial] = useState(true);
  const [describe, setDescribe] = useState("");
  const [cfg, setCfg] = useState<ServerConfig | null>(null);
  const now = useNow();
  const { address: account, status } = useAccount();

  useEffect(() => {
    api.config().then(setCfg, () => {});
  }, []);

  // resolve the pasted address into a token + its market snapshot
  const ca = isAddress(caInput.trim()) ? getAddress(caInput.trim()) : null;
  useEffect(() => {
    setToken(null);
    setTokErr(null);
    if (!ca) return;
    let alive = true;
    tokenInfo(ca).then(
      (t) => alive && setToken(t),
      (e) => alive && setTokErr(e.message),
    );
    return () => {
      alive = false;
    };
  }, [ca]);

  // its market, kept fresh like every price on the site
  const mkt = useMarket(ca);

  // keep the URL shareable: /trade?ca=…&side=…
  useEffect(() => {
    const q = new URLSearchParams();
    if (ca) q.set("ca", ca);
    if (side === "sell") q.set("side", "sell");
    const url = `/trade${q.toString() ? `?${q}` : ""}`;
    if (window.location.pathname + window.location.search !== url) window.history.replaceState(null, "", url);
  }, [ca, side]);

  // wallet balances: pay tokens, the selected token, and the listed markets (for "Sell privately")
  const kntqAddr = (cfg?.kntq ?? PAY_TOKENS.find((p) => p.symbol === "KNTQ")?.address ?? null) as Address | null;
  const watch = useMemo(() => {
    const set = new Map<string, Address>();
    if (ca) set.set(ca, ca);
    for (const m of allMarkets()) set.set(m.address, m.address);
    return [...set.values()];
  }, [ca]);
  const balances = usePoll(
    async () => {
      if (!account) return null;
      const who = getAddress(account);
      const [hype, kntq, ...toks] = await Promise.all([
        balanceOfAsset(zeroAddress, who).catch(() => null),
        kntqAddr ? balanceOfAsset(kntqAddr, who).catch(() => null) : Promise.resolve(null),
        ...watch.map((t) => balanceOfAsset(t, who).catch(() => null)),
      ]);
      return { hype, kntq, toks: Object.fromEntries(watch.map((t, i) => [t, toks[i]])) as Record<string, bigint | null> };
    },
    PRICE_REFRESH_MS,
    [account, kntqAddr, watch.join()],
  );

  const payOpts = usePayOptions(["HYPE", "KNTQ"], ca);
  useKeepPayValid(pay, payOpts.options, setPay);
  const platformMkt = useMarket(pay === "PLATFORM" ? payOpts.platform : null);
  const hypeUsd = mkt?.hypeUsd ?? null;
  const kntqUsd = mkt?.kntqUsd ?? null;
  const price = mkt?.priceUsd ?? null;
  const tokenBal = ca && balances.data ? balances.data.toks[ca] ?? null : null;
  const platformBal = payOpts.platform && balances.data ? (balances.data.toks[payOpts.platform] ?? null) : null;
  const buyingPower = !balances.data
    ? null
    : pay === "KNTQ"
      ? balances.data.kntq !== null && kntqUsd
        ? Number(formatUnits(balances.data.kntq, 18)) * kntqUsd
        : null
      : pay === "PLATFORM"
        ? platformBal !== null && platformMkt?.priceUsd
          ? Number(formatUnits(platformBal, 18)) * platformMkt.priceUsd
          : null
        : balances.data.hype !== null && hypeUsd
          ? Number(formatUnits(balances.data.hype, 18)) * hypeUsd
          : null;
  // The size fills itself in from the wallet (all of the token on a sale, what the pay token is worth on a buy) until
  // the user sets it: typing, a preset, or the describe box
  const [sizeTyped, setSizeTyped] = useState(false);
  const payAddr: Address | null = pay === "HYPE" ? zeroAddress : pay === "KNTQ" ? kntqAddr : payOpts.platform;
  const payHeld = !balances.data ? null : pay === "HYPE" ? balances.data.hype : pay === "KNTQ" ? balances.data.kntq : platformBal;
  const payUsd = pay === "HYPE" ? hypeUsd : pay === "KNTQ" ? kntqUsd : (platformMkt?.priceUsd ?? null);
  const sizeSuggestion =
    side === "sell"
      ? token && tokenBal !== null && tokenBal > 0n
        ? amountField(tokenBal, token.decimals)
        : null
      : payAddr
        ? buyUsdFrom({ payHeld, payToken: payAddr, payDecimals: 18, payUsd })
        : null;
  useFill(sizeSuggestion, sizeTyped, setSize, true);
  const setSizeBy = (v: string) => {
    setSizeTyped(true);
    setSize(v);
  };
  const sizeNum = Number(size.replace(/[,\s$]/g, ""));
  const estimate = !size || !Number.isFinite(sizeNum) || sizeNum <= 0 || !price ? null : side === "buy" ? sizeNum / price : sizeNum * price;

  const preset = (pct: number) => {
    if (side === "buy") {
      if (buyingPower === null) return;
      setSizeBy(String(Math.floor((buyingPower * pct) / 100)));
    } else {
      if (tokenBal === null || !token) return;
      const v = (tokenBal * BigInt(pct)) / 100n;
      setSizeBy(formatUnits(v, token.decimals));
    }
  };

  const fill = () => {
    const syms = [...allMarkets().map((m) => m.symbol), "HYPE", "KNTQ"];
    const it = parseIntent(describe, syms);
    if (it.side) setSide(it.side);
    if (it.token) {
      if (isAddress(it.token)) setCaInput(getAddress(it.token));
      else {
        const m = allMarkets().find((x) => x.symbol.toUpperCase() === it.token!.toUpperCase());
        if (m) setCaInput(m.address);
      }
    }
    if (it.pay) setPay(it.pay);
    if (it.window && (WINDOWS as readonly number[]).includes(it.window)) setWin(it.window);
    const s = it.side ?? side;
    if (s === "buy" && it.usd) setSizeBy(String(it.usd));
    if (s === "sell" && it.amount) setSizeBy(it.amount);
    if (s === "sell" && !it.amount && it.usd && price) setSizeBy(String(+(it.usd / price).toPrecision(6)));
  };

  const connect = useAction(async () => {
    await connectWallet();
  });

  const submit = useAction(async () => {
    if (!ca) throw new Error("Paste the token's contract address first.");
    if (!token) throw new Error(tokErr ?? "Still reading the token. Try again in a second.");
    const keys = newBoxKeys();
    const encPubKey = btoa(String.fromCharCode(...keys.publicKey));
    const fillKey = fillKeyAddress(keys.secretKey);
    let body: Parameters<typeof api.createRfq>[0];
    if (side === "buy") {
      if (!Number.isFinite(sizeNum) || sizeNum < 5) throw new Error("Minimum $5.");
      body = { side, token: token.address, payToken: pay, sizeUsd: sizeNum, replySeconds: win, encPubKey, fillKey };
    } else {
      const base = parseUnits(size.replace(/[,\s]/g, "") || "0", token.decimals);
      if (base <= 0n) throw new Error("Enter how many tokens you are selling.");
      if (tokenBal !== null && base > tokenBal) throw new Error(`You hold ${num(Number(formatUnits(tokenBal, token.decimals)))} ${token.symbol}.`);
      body = { side, token: token.address, payToken: pay, amount: base.toString(), replySeconds: win, encPubKey, fillKey };
    }
    if (note.trim()) body.note = note.trim().slice(0, 140);
    body.allowPartial = partial;
    const res = await api.createRfq(body);
    const link = `/bid/${res.id}#t=${res.manageToken}&k=${toUrl(keys.secretKey)}`;
    saved.addBid({ id: res.id, side, link, token: token.symbol, createdAt: Date.now() });
    toast({ tone: "ok", title: side === "buy" ? "Buy request open" : "Sell request open", body: "Quotes land on your request page, encrypted to you. Save its link.", key: `post:${res.id}` });
    navigate(link);
  });

  // open live requests: for this token if one is set, else across the desk
  const rfqs = usePoll(api.listRfqs, 15_000, []);
  const open = (rfqs.data ?? []).filter((r) => r.status === "open" && r.expiresAt > now && (!ca || getAddress(r.token) === ca));
  const listings = open.filter((r) => sideOf(r) === "sell");
  const bids = open.filter((r) => sideOf(r) === "buy");
  const mine = saved.bids().filter((b) => !token || b.token === token.symbol).slice(0, 5);

  const holdings = balances.data
    ? watch
        .map((a) => ({ a, bal: balances.data!.toks[a] }))
        .filter((h): h is { a: Address; bal: bigint } => !!h.bal && h.bal > 0n)
        .map((h) => ({ ...h, m: allMarkets().find((x) => x.address === h.a) }))
    : [];

  const sellThis = (a: Address) => {
    setSide("sell");
    setCaInput(a);
    setSize("");
    setSizeTyped(false);
    window.scrollTo({ top: 0, behavior: "smooth" });
  };

  const sym = token?.symbol ?? mkt?.symbol ?? "token";
  const BlockList = ({ rows, kind }: { rows: Rfq[]; kind: "supply" | "demand" }) => (
    <div className="tr-rows">
      {rows.length === 0 && (
        <p className="muted small">
          {kind === "supply" ? `Nobody selling${ca ? ` ${sym}` : ""} right now.` : `Nobody buying${ca ? ` ${sym}` : ""} right now.`}
        </p>
      )}
      {rows.slice(0, 6).map((r) => {
        const known = allMarkets().find((m) => m.address === getAddress(r.token));
        const value = r.sizeUsd ?? (r.amount && token && price && getAddress(r.token) === ca ? Number(formatUnits(BigInt(r.amount), token.decimals)) * price : null);
        return (
          <div className="tr-row" key={r.id}>
            <TokenAvatar address={r.token} symbol={known?.symbol} size={34} side={kind === "supply" ? "sell" : "buy"} />
            <div className="tr-row-main">
              <b>{known?.symbol ?? (getAddress(r.token) === ca ? sym : `${r.token.slice(0, 6)}…`)}</b>
              <span className="muted small">
                {r.sizeUsd ? `~${usd(r.sizeUsd, 0)}` : bucket(value)} · {r.payToken === zeroAddress ? "HYPE" : payOpts.platform && r.payToken.toLowerCase() === payOpts.platform.toLowerCase() ? payLabel("PLATFORM") : "KNTQ"} · {fmtLeft(r.expiresAt - now)} left
              </span>
            </div>
            <span className="tr-row-n mono">
              {r.quoteCount} quote
              {r.quoteCount === 1 ? "" : "s"}
            </span>
            <Link to={`/rfq/${r.id}`} className={`tr-go ${kind === "supply" ? "buy" : "sell"}`}>
              {kind === "supply" ? "Quote to buy" : "Quote to sell"}
            </Link>
          </div>
        );
      })}
    </div>
  );

  return (
    <div className="trade">
      <PageHead
        slug={side === "buy" ? "buy" : "sell"}
        label={side === "buy" ? "Buy OTC" : "Sell OTC"}
        title="Name your size."
        accent={side === "buy" ? "Sellers come to you." : "Buyers come to you."}
        sub={
          <>
            Every quote decrypts for you alone. Take one, both sides deposit into the contract, and both legs swap
            atomically. <Link to="/how">How it works</Link>
          </>
        }
      />

      <form
        className="tr-describe"
        onSubmit={(e) => {
          e.preventDefault();
          fill();
        }}
      >
        <span className="tr-spark" aria-hidden="true">
          ✦
        </span>
        <input
          value={describe}
          onChange={(e) => setDescribe(e.target.value)}
          placeholder={`Describe it: "Sell 50 wNVDAx for HYPE within 1 hour"`}
          aria-label="Describe your trade"
          spellCheck={false}
        />
        <button type="submit" className="btn sm" disabled={!describe.trim()}>
          Fill
        </button>
        <small>Read in your browser only. Don't type personal details.</small>
      </form>

      <div className="tr-grid">
        <form
          className={`tr-ticket ${side}`}
          onSubmit={(e) => {
            e.preventDefault();
            submit.run();
          }}
        >
          <div className="tr-ticket-head">
            <h2>Order ticket</h2>
            <div className="seg-mini" role="tablist">
              <button type="button" role="tab" aria-selected={side === "buy"} className={side === "buy" ? "on buy" : ""} onClick={() => (setSide("buy"), setSize(""), setSizeTyped(false))}>
                Buy
              </button>
              <button type="button" role="tab" aria-selected={side === "sell"} className={side === "sell" ? "on sell" : ""} onClick={() => (setSide("sell"), setSize(""), setSizeTyped(false))}>
                Sell
              </button>
            </div>
          </div>

          <div className="tr-label">
            <label htmlFor="tr-ca">Contract address</label>
            <TokenCombo value={caInput} onChange={setCaInput} selected={ca} />
          </div>
          <div className="tr-chips" aria-label="Listed markets">
            {allMarkets().map((m) => (
              <button type="button" key={m.address} className={ca === m.address ? "on" : ""} onClick={() => setCaInput(m.address)}>
                {m.symbol}
              </button>
            ))}
          </div>

          {ca && (
            <div className="tr-token">
              {mkt?.imageUrl && !allMarkets().some((m) => m.address === ca) ? (
                <img src={mkt.imageUrl} alt="" width={44} height={44} className="tr-logo" />
              ) : (
                <TokenAvatar address={ca} symbol={token?.symbol} size={44} />
              )}
              <div>
                <b>
                  {token ? token.symbol : tokErr ? "Not a token" : "Reading…"}
                  {token && token.name && token.name !== token.symbol ? <span className="muted"> · {token.name}</span> : null}
                </b>
                <span className="muted small">
                  {tokErr ?? (
                    <>
                      Elysium · MC {usd(mkt?.marketCap)} · Price {usd(price, 6)}
                      {mkt?.change24h !== null && mkt?.change24h !== undefined && (
                        <i className={mkt.change24h >= 0 ? "up" : "down"}>
                          {" "}
                          {mkt.change24h >= 0 ? "+" : ""}
                          {mkt.change24h.toFixed(1)}%
                        </i>
                      )}
                      {mkt?.pairUrl && (
                        <>
                          {" · "}
                          <a href={mkt.pairUrl} target="_blank" rel="noreferrer">
                            chart ↗
                          </a>
                        </>
                      )}
                      {!tokErr && token && (
                        <>
                          {" · "}
                          <a href={swapUrl(ca, allMarkets().find((m) => m.address === ca)?.kind)} target="_blank" rel="noreferrer" title="Small size on Montra; size goes to the desk">
                            swap on Montra ↗
                          </a>
                        </>
                      )}
                    </>
                  )}
                </span>
              </div>
            </div>
          )}

          <div className="tr-power">
            <span>{side === "buy" ? "Buying power" : `Your ${sym}`}</span>
            {!account ? (
              <button type="button" className="text-link" onClick={() => connect.run()} disabled={connect.busy || status === "connecting"}>
                Connect wallet
              </button>
            ) : side === "buy" ? (
              <b>
                {buyingPower === null ? "…" : usd(buyingPower)} <span className="muted">in {pay}</span>
              </b>
            ) : (
              <b>{tokenBal === null || !token ? "…" : `${num(Number(formatUnits(tokenBal, token.decimals)))} ${token.symbol}`}</b>
            )}
          </div>

          <label className="tr-label">
            {side === "buy" ? "Size (USD)" : `Amount (${sym})`}
            <input className="tr-input big" value={size} onChange={(e) => setSizeBy(e.target.value)} inputMode="decimal" placeholder="0" aria-label={side === "buy" ? "Size in USD" : "Amount of tokens"} />
          </label>
          <div className="tr-presets">
            {PRESETS.map((p) => (
              <button type="button" key={p} onClick={() => preset(p)} disabled={side === "buy" ? buyingPower === null : tokenBal === null}>
                {p === 100 ? "MAX" : `${p}%`}
              </button>
            ))}
          </div>
          <div className="tr-est">
            <span>{side === "buy" ? "≈ Tokens at market" : "≈ Value at market"}</span>
            <b>{estimate === null ? "–" : side === "buy" ? `${num(estimate)} ${sym}` : usd(estimate)}</b>
          </div>
          <DexImpact side={side} sizeUsd={side === "buy" ? (Number.isFinite(sizeNum) && sizeNum > 0 ? sizeNum : null) : estimate} market={mkt} />

          <div className="tr-opts">
            <div>
              <span className="muted small">{side === "buy" ? "Pay with" : "Get paid in"}</span>
              <div className="seg-mini">
                {payOpts.options.map((p) => (
                  <button type="button" key={p} className={`pay-ic ${pay === p ? "on" : ""}`} onClick={() => setPay(p)} title={PAY_TITLE[p]}>
                    <img className="dk-chip-ic" src={payLogo(p)} alt="" width={18} height={18} />
                    {payLabel(p)}
                  </button>
                ))}
              </div>
            </div>
            <div>
              <span className="muted small">{side === "buy" ? "Offer window" : "Bid window"}</span>
              <div className="seg-mini">
                {WINDOWS.map((w) => (
                  <button type="button" key={w} className={win === w ? "on" : ""} onClick={() => setWin(w)}>
                    {WINDOW_LABEL[w]}
                  </button>
                ))}
              </div>
            </div>
          </div>

          <label className="tr-partial" aria-label="Allow partial fills">
            <input type="checkbox" checked={partial} onChange={(e) => setPartial(e.target.checked)} />
            <span>
              <b>Allow partial fills</b>
              <i>{side === "buy" ? "Several sellers can each fill part of your size." : "Several buyers can each take part of your amount."} Each part settles as its own deal.</i>
            </span>
          </label>
          <details className="tr-adv">
            <summary>Advanced</summary>
            <label className="tr-label">
              Note to {side === "buy" ? "sellers" : "buyers"} <span className="muted">(public, optional)</span>
              <input className="tr-input" value={note} onChange={(e) => setNote(e.target.value)} maxLength={140} placeholder="e.g. can split, prefer KNTQ" />
            </label>
          </details>

          <Err msg={submit.error ?? connect.error} />
          <KeyButton type="submit" block tone={side === "buy" ? "green" : "red"} disabled={submit.busy}>
            {submit.busy ? "Encrypting…" : side === "buy" ? "Open the buy request" : "Open the sell request"}
          </KeyButton>
          <p className="tr-fine">Free to ask. Quotes are encrypted to you. A fee only when it settles (2% flat, 2.5% max in code).</p>
        </form>

        <aside className="tr-side">
          <section className="tr-card">
            <div className="tr-card-head">
              <h3>Your wallet</h3>
              <span className="muted small">Elysium</span>
            </div>
            {!account ? (
              <>
                <p className="muted">Connect your wallet to see your tokens and sell them privately in one click.</p>
                <button type="button" className="btn" onClick={() => connect.run()} disabled={connect.busy}>
                  Connect wallet
                </button>
              </>
            ) : !balances.data ? (
              <p className="muted small">Reading balances…</p>
            ) : (
              <div className="tr-rows">
                <div className="tr-row plain">
                  <span className="muted small">Buying power</span>
                  <span className="mono small">
                    {balances.data.hype !== null ? `${num(Number(formatUnits(balances.data.hype, 18)), 4)} HYPE` : "—"} ·{" "}
                    {balances.data.kntq !== null ? `${num(Number(formatUnits(balances.data.kntq, 18)), 2)} KNTQ` : "—"}
                  </span>
                </div>
                {holdings.length === 0 && <p className="muted small">No listed tokens in this wallet. Paste any token's address to sell it.</p>}
                {holdings.map((h) => (
                  <div className="tr-row" key={h.a}>
                    <TokenAvatar address={h.a} symbol={h.m?.symbol ?? (h.a === ca ? sym : undefined)} size={34} />
                    <div className="tr-row-main">
                      <b>{h.m?.symbol ?? (h.a === ca ? sym : `${h.a.slice(0, 6)}…`)}</b>
                      <span className="muted small mono">{num(Number(formatUnits(h.bal, h.a === ca && token ? token.decimals : 18)))}</span>
                    </div>
                    <button type="button" className="tr-go sell" onClick={() => sellThis(h.a)}>
                      Sell privately
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          {side === "sell" ? (
            <>
              <section className="tr-card">
                <div className="tr-card-head">
                  <h3>Buyers waiting{ca ? ` for ${sym}` : ""}</h3>
                  <span className="muted small">quote one, the quickest exit</span>
                </div>
                <BlockList rows={bids} kind="demand" />
              </section>
              <section className="tr-card">
                <div className="tr-card-head">
                  <h3>Other sellers</h3>
                  <span className="muted small">anonymous</span>
                </div>
                <BlockList rows={listings} kind="supply" />
              </section>
            </>
          ) : (
            <section className="tr-card">
              <div className="tr-card-head">
                <h3>Sell-side supply</h3>
                <span className="muted small">anonymous</span>
              </div>
              <BlockList rows={listings} kind="supply" />
            </section>
          )}

          <section className="tr-card">
            <div className="tr-card-head">
              <h3>Your requests</h3>
              <Link to="/mine" className="muted small">
                all →
              </Link>
            </div>
            {mine.length === 0 ? (
              <p className="muted small">Your buy and sell requests show up here. Key links stay in this browser.</p>
            ) : (
              <div className="tr-rows">
                {mine.map((b) => (
                  <div className="tr-row plain" key={b.id}>
                    <span className={`tag ${b.side}`}>{b.side === "buy" ? "BID" : "LISTING"}</span>
                    <b>{b.token}</b>
                    <span className="muted small">{new Date(b.createdAt).toLocaleString()}</span>
                    <Link to={b.link} className="tr-go">
                      Open
                    </Link>
                  </div>
                ))}
              </div>
            )}
          </section>
        </aside>
      </div>
    </div>
  );
}

const KIND_LABEL: Record<string, string> = { stock: "Stock", etf: "ETF", crypto: "Token", pay: "Pay" };

/**
 * Contract address field with a searchable list of our markets (crypto, Montra launches, tokenized stocks and ETFs).
 * Typing filters by symbol, name or address; any other 0x address can still be pasted.
 */
function TokenCombo({ value, onChange, selected }: { value: string; onChange: (v: string) => void; selected: Address | null }) {
  const [open, setOpen] = useState(false);
  const [hi, setHi] = useState(0);
  const q = value.trim().toLowerCase();
  // a picked market shows its address in the field: list everything again rather than one match
  const picked = !!selected && allMarkets().some((m) => m.address === selected);
  const list = useMemo(
    () =>
      !q || picked
        ? allMarkets()
        : allMarkets().filter((m) => m.symbol.toLowerCase().includes(q) || m.name.toLowerCase().includes(q) || m.address.toLowerCase().startsWith(q)),
    [q, picked],
  );
  useEffect(() => setHi(0), [q, open]);
  const pick = (m: KnownToken) => {
    onChange(m.address);
    setOpen(false);
  };
  const onKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (!open) setOpen(true);
      else setHi((i) => Math.min(i + 1, list.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setHi((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter" && open && list[hi]) {
      e.preventDefault();
      pick(list[hi]);
    } else if (e.key === "Escape") setOpen(false);
  };
  return (
    <div className="tr-combo" onBlur={(e) => !e.currentTarget.contains(e.relatedTarget as Node | null) && setOpen(false)}>
      <input
        id="tr-ca"
        className="tr-input mono"
        value={value}
        onChange={(e) => (onChange(e.target.value), setOpen(true))}
        onFocus={() => setOpen(true)}
        onClick={() => setOpen(true)}
        onKeyDown={onKey}
        placeholder="Pick a token or paste 0x…"
        spellCheck={false}
        autoComplete="off"
        role="combobox"
        aria-expanded={open}
        aria-controls="tr-ca-list"
        aria-autocomplete="list"
      />
      <button type="button" className="tr-combo-btn" aria-label={open ? "Close the list" : "Show stocks and tokens"} tabIndex={-1} onMouseDown={(e) => e.preventDefault()} onClick={() => setOpen((o) => !o)}>
        <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden="true">
          <path d={open ? "M6 15l6-6 6 6" : "M6 9l6 6 6-6"} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
        </svg>
      </button>
      {open && (
        <ul className="tr-dd" id="tr-ca-list" role="listbox" aria-label="Stocks and tokens">
          {list.length === 0 && (
            <li className="tr-dd-empty">{isAddress(value.trim()) ? "Not one of our listed markets. That's fine: any token on Elysium works." : "No match. Paste the token's 0x address instead."}</li>
          )}
          {list.map((m, i) => (
            <li
              key={m.address}
              role="option"
              aria-selected={selected === m.address}
              className={`${i === hi ? "hi" : ""}${selected === m.address ? " on" : ""}`}
              onMouseDown={(e) => e.preventDefault()}
              onMouseEnter={() => setHi(i)}
              onClick={() => pick(m)}
            >
              <TokenAvatar address={m.address} symbol={m.symbol} size={28} />
              <span className="tr-dd-name">
                <b>{m.symbol}</b>
                <i>{m.name}</i>
              </span>
              <span className="tr-dd-meta">
                <em>{KIND_LABEL[m.kind] ?? m.kind}</em>
                <span className="mono">{m.address.slice(0, 6)}…{m.address.slice(-4)}</span>
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
