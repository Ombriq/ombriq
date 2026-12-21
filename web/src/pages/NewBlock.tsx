import { useEffect, useRef, useState } from "react";
import { fillKeyAddress } from "../../../backend/src/firm.ts";
import { getAddress, parseUnits, zeroAddress, type Address } from "viem";
import { api } from "../lib/api.ts";
import { tokenInfo, type TokenInfo } from "../lib/chain.ts";
import { newBoxKeys, toUrl } from "../lib/sealed.ts";
import { saved } from "../lib/store.ts";
import { Err, fmtAmount, navigate, useAction } from "../lib/ui.tsx";
import { useDealPrices } from "../lib/market.ts";
import { affordable, amountField } from "../lib/quote-fill.ts";
import { useConnected, useFill, useHeld } from "../lib/autofill.ts";
import { TokenAvatar } from "./Terminal.tsx";
import { PAY_TITLE, payLabel, payLogo, useKeepPayValid, usePayOptions, type PaySymbol } from "../lib/pay.ts";
import { toast } from "../lib/toast.tsx";
import { allMarkets, PAY_TOKENS } from "../lib/tokens.ts";
import { TokenPicker } from "../ui/TokenPicker.tsx";
import { describeLock, lockedOpen, monthSeconds } from "../lib/locked.ts";

/** a month here is 30 days, as the schedule is described */
const CLIFFS = [0, 1, 3, 6, 12];
const ENDS = [3, 6, 12, 24, 36];

const WINDOWS = [
  { label: "15m", s: 900 },
  { label: "1h", s: 3600 },
  { label: "4h", s: 14400 },
  { label: "24h", s: 86400 },
];

/** Slide-over panel: post a buy bid or a sell listing. */
export function NewBlock({ initialSide, onClose }: { initialSide: "buy" | "sell"; onClose: () => void }) {
  const [side, setSide] = useState<"buy" | "sell">(initialSide);
  // the desk's listed tokens, one click away; anything else through the picker (search, or paste a contract)
  const known = allMarkets();
  const [info, setInfo] = useState<TokenInfo | null>(null);
  const [picking, setPicking] = useState(false);
  const [pickErr, setPickErr] = useState<string | null>(null);
  // only the last click counts: two quick clicks can resolve out of order
  const pickSeq = useRef(0);
  const pickKnown = (a: Address) => {
    const n = ++pickSeq.current;
    setPickErr(null);
    tokenInfo(getAddress(a)).then(
      (t) => n === pickSeq.current && setInfo(t),
      () => n === pickSeq.current && setPickErr("Couldn't read this token from Elysium. Try again in a moment."),
    );
  };
  const [amount, setAmount] = useState("");
  const [pay, setPay] = useState<PaySymbol>("HYPE");
  const [win, setWin] = useState(3600);
  const [note, setNote] = useState("");
  // several makers can each fill part of it, so a maker without the whole size can still quote
  const [partial, setPartial] = useState(true);
  // a locked sale: the buyer gets the tokens on a schedule (LockedOtc), when this desk has it
  const [canLock, setCanLock] = useState(false);
  const [locked, setLocked] = useState(false);
  const [cliffM, setCliffM] = useState(3);
  const [endM, setEndM] = useState(12);
  useEffect(() => {
    void lockedOpen().then(setCanLock, () => setCanLock(false));
  }, []);
  const lockOn = side === "sell" && canLock && locked;
  const plan = { cliffSeconds: monthSeconds(Math.min(cliffM, endM)), endSeconds: monthSeconds(endM) };
  const payOpts = usePayOptions(["HYPE", "KNTQ"], info?.address);
  useKeepPayValid(pay, payOpts.options, setPay);

  // The size fills itself in from the wallet connected in the header until it's typed in: on a sale all of the token
  // it holds, on a buy what its balance of the pay token buys at the market price
  const connected = useConnected();
  const [amountTyped, setAmountTyped] = useState(false);
  const payAddr: Address | null = pay === "HYPE" ? zeroAddress : pay === "KNTQ" ? PAY_TOKENS[1]!.address : payOpts.platform;
  const { priceUsd, payUsd } = useDealPrices(side === "buy" ? info?.address : null, payAddr);
  const held = useHeld(side === "sell" ? info?.address : null, connected);
  const payHeld = useHeld(side === "buy" ? payAddr : null, connected);
  const canBuy = side === "buy" && info && payAddr ? affordable({ payHeld, payToken: payAddr, payDecimals: 18, payUsd, priceUsd, decimals: info.decimals }) : null;
  const sized = side === "sell" ? held : canBuy;
  useFill(info && sized !== null && sized > 0n ? amountField(sized, info.decimals) : null, amountTyped, setAmount, true);
  const heldNote =
    !connected || !info
      ? null
      : side === "sell"
        ? held !== null
          ? `Your wallet holds ${fmtAmount(held, info.decimals, 4)} ${info.symbol}.`
          : null
        : payHeld !== null
          ? `Your wallet holds ${fmtAmount(payHeld, 18, 4)} ${payLabel(pay)}${canBuy !== null && canBuy > 0n ? `: about ${fmtAmount(canBuy, info.decimals, 4)} ${info.symbol} at the market price` : ""}.`
          : null;

  useEffect(() => {
    if (picking) return;
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, picking]);

  const submit = useAction(async () => {
    if (!info) throw new Error("Choose a token first.");
    const base = parseUnits(amount.replace(/[,\s]/g, ""), info.decimals);
    if (base <= 0n) throw new Error("Size must be above zero.");
    const keys = newBoxKeys();
    const res = await api.createRfq({
      side,
      token: info.address,
      payToken: pay,
      amount: base.toString(),
      replySeconds: win,
      encPubKey: btoa(String.fromCharCode(...keys.publicKey)),
      fillKey: fillKeyAddress(keys.secretKey),
      note: note.trim() || undefined,
      lock: lockOn ? plan : undefined,
      // a locked sale is taken whole: one buyer, one lock contract
      allowPartial: partial && !lockOn,
    });
    const link = `/bid/${res.id}#t=${res.manageToken}&k=${toUrl(keys.secretKey)}`;
    saved.addBid({ id: res.id, side, link, token: info.symbol, createdAt: Date.now() });
    toast({ tone: "ok", title: side === "buy" ? "Buy request open" : "Sell request open", body: "Quotes land on your request page, encrypted to you. Save its link.", key: `post:${res.id}` });
    navigate(link);
  });

  const other = side === "buy" ? "Sellers" : "Buyers";

  return (
    <div className="sheet-backdrop" role="presentation" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <form
        className={`sheet ${side}`}
        role="dialog"
        aria-modal="true"
        aria-label="New request"
        onSubmit={(e) => {
          e.preventDefault();
          submit.run();
        }}
      >
        <div className="sheet-head">
          <h2>New request</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            ✕
          </button>
        </div>

        <div className="side-switch">
          <button type="button" className={side === "buy" ? "on buy" : ""} onClick={() => (setSide("buy"), setAmountTyped(false))}>
            Buy
          </button>
          <button type="button" className={side === "sell" ? "on sell" : ""} onClick={() => (setSide("sell"), setAmountTyped(false))}>
            Sell privately
          </button>
        </div>

        <div className="field">
          <span>Token</span>
          <button type="button" className={`dk-token ${info ? "is-set" : ""}`} onClick={() => setPicking(true)} aria-haspopup="dialog">
            {info ? <TokenAvatar address={info.address} symbol={info.symbol} size={32} /> : <span className="dk-ph" />}
            <span className="nm">
              <b>{info ? info.symbol : "Choose a token"}</b>
              <span>{info ? `${info.name} · ${info.address.slice(0, 6)}…${info.address.slice(-4)}` : "Pick one below, or paste any contract"}</span>
            </span>
            <span className="chev" aria-hidden="true">
              ▾
            </span>
          </button>
          <div className="dk-quick" aria-label="Popular">
            {known.slice(0, 6).map((m) => (
              <button key={m.address} type="button" className={info?.address.toLowerCase() === m.address.toLowerCase() ? "is-on" : ""} onClick={() => pickKnown(m.address)}>
                <TokenAvatar address={m.address} symbol={m.symbol} size={18} />
                {m.symbol}
              </button>
            ))}
          </div>
          {pickErr && <small className="err">{pickErr}</small>}
        </div>

        <label className="field">
          <span>Size {info && <em>{info.symbol}</em>}</span>
          <input
            className="big"
            value={amount}
            onChange={(e) => {
              setAmountTyped(true);
              setAmount(e.target.value);
            }}
            placeholder="250,000"
            inputMode="decimal"
            required
          />
          {heldNote && <small className="muted">{heldNote}</small>}
        </label>

        <div className="row2">
          <div className="field">
            <span>{side === "buy" ? "Pay with" : "Get paid in"}</span>
            <div className="chips">
              {payOpts.options.map((p) => (
                <button type="button" key={p} className={`pay-ic ${pay === p ? "on" : ""}`} onClick={() => setPay(p)} title={PAY_TITLE[p]}>
                  <img className="dk-chip-ic" src={payLogo(p)} alt="" width={18} height={18} />
                  {payLabel(p)}
                </button>
              ))}
            </div>
          </div>
          <div className="field">
            <span>{other} reply for</span>
            <div className="chips">
              {WINDOWS.map((w) => (
                <button type="button" key={w.s} className={win === w.s ? "on" : ""} onClick={() => setWin(w.s)}>
                  {w.label}
                </button>
              ))}
            </div>
          </div>
        </div>

        {side === "sell" && canLock && (
          <div className="field">
            <span>
              Lock for the buyer <em>optional</em>
            </span>
            <div className="chips">
              <button type="button" className={!locked ? "on" : ""} onClick={() => setLocked(false)}>
                Tokens at settlement
              </button>
              <button type="button" className={locked ? "on" : ""} onClick={() => setLocked(true)}>
                Unlock on a schedule
              </button>
            </div>
            {locked && (
              <>
                <span className="muted small">Nothing unlocks for</span>
                <div className="chips">
                  {CLIFFS.map((m) => (
                    <button type="button" key={m} className={cliffM === m ? "on" : ""} disabled={m > endM} onClick={() => setCliffM(m)}>
                      {m === 0 ? "No cliff" : `${m} mo`}
                    </button>
                  ))}
                </div>
                <span className="muted small">All of it unlocked after</span>
                <div className="chips">
                  {ENDS.map((m) => (
                    <button type="button" key={m} className={endM === m ? "on" : ""} disabled={m < cliffM} onClick={() => setEndM(m)}>
                      {m} mo
                    </button>
                  ))}
                </div>
                <small className="muted">
                  The buyer gets the tokens through a contract that holds them: {describeLock(plan)}, counted from the deal. Buyers see this before they quote.
                </small>
              </>
            )}
          </div>
        )}

        {!lockOn && (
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
        )}

        <label className="field">
          <span>
            Public note <em>optional</em>
          </span>
          <input value={note} onChange={(e) => setNote(e.target.value)} maxLength={280} placeholder="Ready to settle today" />
        </label>

        <ul className="sheet-facts">
          <li>No account. You get a key link, the only way back into this request.</li>
          <li>
            {other} reply with quotes encrypted to you and signed by their wallet. Nobody else can read them.
          </li>
          <li>Both legs swap atomically, or everyone is refunded.</li>
        </ul>

        <Err msg={submit.error} />
        <button type="submit" className={`cta ${side}`} disabled={submit.busy}>
          {submit.busy ? "Encrypting…" : side === "buy" ? "Open the buy request" : "Open the sell request"}
        </button>
      </form>
      {/* outside the form: the picker's buttons must not submit it */}
      {picking && (
        <TokenPicker
          known={known}
          onClose={() => setPicking(false)}
          onPick={(t) => {
            pickSeq.current++;
            setInfo(t);
            setPicking(false);
          }}
        />
      )}
    </div>
  );
}
