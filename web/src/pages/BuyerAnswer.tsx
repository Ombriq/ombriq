import { useEffect, useState } from "react";
import { formatUnits, getAddress, parseUnits, type Address } from "viem";
import { api, type Rfq } from "../lib/api.ts";
import { connectWallet, type TokenInfo } from "../lib/chain.ts";
import { answerMessage, seal, unb64, type BuyerBid } from "../lib/sealed.ts";
import { saved } from "../lib/store.ts";
import { useDealPrices, vsLabel } from "../lib/market.ts";
import { affordable, amountField, marketTotal, suggestAmount, vsAt } from "../lib/quote-fill.ts";
import { useConnected, useFill, useHeld } from "../lib/autofill.ts";
import { Err, fmtAmount, fmtLeft, navigate, Pill, short, useAction, useNow } from "../lib/ui.tsx";
import { toast } from "../lib/toast.tsx";
import { describeLock } from "../lib/locked.ts";

/** /rfq/:id on a sell listing: a buyer answers with a sealed bid. */
export function BuyerAnswer({ rfq, tok, pay }: { rfq: Rfq; tok: TokenInfo; pay: TokenInfo }) {
  const now = useNow();
  const [wallet, setWallet] = useState<string | null>(null);
  const [price, setPrice] = useState("");
  const [message, setMessage] = useState("");
  const [part, setPart] = useState("");
  const remaining = rfq.amount ? BigInt(rfq.amount) - BigInt(rfq.filledAmount ?? "0") : 0n;
  // the token and what it's paid in, each at its own live price, on either desk
  const { priceUsd, payUsd } = useDealPrices(rfq.token as Address, rfq.payToken as Address, rfq.chainId);

  // The wallet connected in the header is this form's wallet too
  const connected = useConnected();
  useEffect(() => {
    if (connected) setWallet(connected);
  }, [connected]);
  // what it holds of the pay token, kept fresh: the buyer pays only the price (the fee comes out of the seller's side)
  const payHeld = useHeld(rfq.payToken as Address, wallet, rfq.chainId);

  // Filled in from the wallet and the market price until the buyer types in that field themselves
  const [partTyped, setPartTyped] = useState(false);
  const [priceTyped, setPriceTyped] = useState(false);
  const canBuy = affordable({ payHeld, payToken: rfq.payToken as Address, payDecimals: pay.decimals, payUsd, priceUsd, decimals: tok.decimals });
  const suggested = rfq.partial ? suggestAmount({ held: canBuy, left: remaining, sizeUsd: null, priceUsd, decimals: tok.decimals }) : null;
  useFill(suggested !== null ? amountField(suggested, tok.decimals) : null, partTyped, setPart);
  // the amount the price is for: all of it, or on a partial listing what the buyer asks for (empty = all that's left)
  let quoted: bigint | null = rfq.amount ? BigInt(rfq.amount) : null;
  if (rfq.partial) {
    try {
      quoted = part.trim() ? parseUnits(part.replace(/[,\s]/g, ""), tok.decimals) : remaining;
    } catch {
      quoted = null;
    }
  }
  const atMarket = marketTotal({ amount: quoted, decimals: tok.decimals, priceUsd, payUsd, payDecimals: pay.decimals });
  useFill(atMarket, priceTyped, setPrice);
  let priceBase: bigint | null = null;
  try {
    priceBase = price.trim() ? parseUnits(price.replace(/,/g, ""), pay.decimals) : null;
  } catch {
    priceBase = null;
  }

  const connect = useAction(async () => {
    const { account } = await connectWallet(rfq.chainId);
    setWallet(account);
  });

  const submit = useAction(async () => {
    if (!rfq.amount) throw new Error("This sell request has no fixed amount.");
    if (!wallet) throw new Error("Connect the wallet you'll pay from.");
    const priceBase = parseUnits(price.replace(/,/g, ""), pay.decimals);
    if (priceBase <= 0n) throw new Error("Price must be above zero.");
    let amount = rfq.amount;
    if (rfq.partial && part.trim()) {
      const base = parseUnits(part.replace(/[,\s]/g, ""), tok.decimals);
      if (base <= 0n || base > remaining) throw new Error(`You can quote for up to ${fmtAmount(remaining, tok.decimals, 4)} ${tok.symbol}.`);
      amount = base.toString();
    } else if (rfq.partial) amount = remaining.toString();
    const bid: BuyerBid = { amount, price: priceBase.toString(), buyer: wallet, message: message.trim() || undefined };
    // Sign with the wallet the bid names, so the seller can tell it isn't a fake in someone else's name.
    const { wallet: w, account } = await connectWallet(rfq.chainId);
    if (account !== getAddress(wallet)) throw new Error(`Switch your wallet back to ${wallet}.`);
    bid.sig = await w.signMessage({ account, message: answerMessage(rfq.id, "sell", wallet, bid.amount, bid.price) });
    const res = await api.submitQuote(rfq.id, seal(bid, unb64(rfq.encPubKey)));
    const link = `/offer/${res.quoteId}#t=${res.quoteToken}`;
    saved.addOffer({ id: res.quoteId, rfqId: rfq.id, side: "sell", link, offer: bid, createdAt: Date.now() });
    toast({ tone: "ok", title: "Quote sent", body: "Encrypted to the seller alone. You'll get a notice here if they take it.", key: `quote:${res.quoteId}` });
    navigate(link);
  });

  const left = rfq.expiresAt - now;
  const open = rfq.status === "open" && left > 0;
  // per token, for the amount this quote covers (a partial listing: what the buyer asks for, not the whole listing)
  const unit = quoted !== null && quoted > 0n && priceBase !== null && priceBase > 0n ? Number(formatUnits(priceBase, pay.decimals)) / Number(formatUnits(quoted, tok.decimals)) : null;

  return (
    <div className="narrow">
      <section className="card">
        <div className="card-head">
          <h2>
            For sale: {rfq.amount ? fmtAmount(rfq.amount, tok.decimals, 2) : "—"} {tok.symbol}
          </h2>
          {open ? <Pill tone="info">{fmtLeft(left)} left</Pill> : <Pill tone="muted">{rfq.status === "open" ? "closed" : rfq.status}</Pill>}
        </div>
        <dl className="kv">
          <dt>Token</dt>
          <dd className="mono">{rfq.token}</dd>
          <dt>Seller wants</dt>
          <dd>{pay.symbol}</dd>
          {rfq.lock && (
            <>
              <dt>Locked</dt>
              <dd>You get the tokens on a schedule: {describeLock(rfq.lock)}, counted from the deal. A contract holds them until they unlock.</dd>
            </>
          )}
          <dt>Quotes so far</dt>
          <dd>{rfq.quoteCount}</dd>
          {rfq.note && (
            <>
              <dt>Note</dt>
              <dd>{rfq.note}</dd>
            </>
          )}
        </dl>
      </section>

      {open && (
        <form
          className="card form"
          onSubmit={(e) => {
            e.preventDefault();
            submit.run();
          }}
        >
          <div className="card-head">
            <h2>Quote a price to buy</h2>
            <span className="muted">Encrypted to the seller in your browser. Other buyers can't see it, and neither can we.</span>
          </div>

          {wallet ? (
            <p className="muted">You'll pay from {short(wallet)} and receive the tokens there{rfq.lock ? ", as they unlock" : ""}.</p>
          ) : (
            <button type="button" className="btn" onClick={() => connect.run()} disabled={connect.busy}>
              Connect wallet
            </button>
          )}
          <Err msg={connect.error} />
          {wallet && payHeld !== null && (
            <p className="muted small">
              {payHeld === 0n
                ? `${short(wallet)} holds no ${pay.symbol}.`
                : `${short(wallet)} holds ${fmtAmount(payHeld, pay.decimals, 4)} ${pay.symbol}${priceBase !== null && payHeld < priceBase ? ", less than this quote pays" : ""}.`}
              {payHeld > 0n && atMarket !== null && !priceTyped && ` ${rfq.partial ? "Amount and price are" : "The price is"} filled in at the market price: change ${rfq.partial ? "them" : "it"} before you send if you like.`}
            </p>
          )}

          {rfq.partial && (
            <label>
              How many {tok.symbol} do you want? <span className="muted">(partial fills allowed: up to {fmtAmount(remaining, tok.decimals, 4)}; empty = all of it)</span>
              <input
                value={part}
                onChange={(e) => {
                  setPartTyped(true);
                  setPart(e.target.value);
                }}
                inputMode="decimal"
                placeholder={fmtAmount(remaining, tok.decimals, 4)}
              />
            </label>
          )}
          <label>
            Total you'd pay ({pay.symbol}) for {rfq.partial ? "your" : `all ${fmtAmount(rfq.amount ?? "0", tok.decimals, 2)}`} {tok.symbol}
            <input
              value={price}
              onChange={(e) => {
                setPriceTyped(true);
                setPrice(e.target.value);
              }}
              inputMode="decimal"
              placeholder="0.0"
              required
            />
            {unit !== null && Number.isFinite(unit) && (
              <small className="muted">
                ≈ {unit.toPrecision(6)} {pay.symbol} per {tok.symbol}
                {(() => {
                  const pct = vsAt({ amount: quoted, decimals: tok.decimals, total: priceBase, payDecimals: pay.decimals, priceUsd, payUsd });
                  return pct === null ? null : ` · ${vsLabel(pct)}`;
                })()}
              </small>
            )}
          </label>
          <label>
            Message to seller <span className="muted">(optional, encrypted)</span>
            <input value={message} onChange={(e) => setMessage(e.target.value)} maxLength={200} />
          </label>
          <Err msg={submit.error} />
          <button type="submit" className="btn primary" disabled={submit.busy}>
            {submit.busy ? "Encrypting…" : "Encrypt and send the quote"}
          </button>
        </form>
      )}
    </div>
  );
}
