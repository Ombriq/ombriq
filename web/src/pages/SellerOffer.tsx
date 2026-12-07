import { useEffect, useState } from "react";
import { formatUnits, getAddress, isAddress, parseUnits, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { useAccount } from "wagmi";
import { api, ApiError, withRetry, type Rfq } from "../lib/api.ts";
import { RoomGate } from "../ui/PrivateRoom.tsx";
import { balanceOf, chainName, connectWallet, deskFor, ghostSupported, isHyperEvm, NO_GHOST, tokenInfo, type DeskInfo, type TokenInfo } from "../lib/chain.ts";
import { amountField, marketTotal, payUsdOf, suggestAmount } from "../lib/quote-fill.ts";
import { ghostPayable, NO_GHOST_PAY, relayerMinFee } from "../lib/pay.ts";
import { answerMessage, seal, sideOf, unb64, type Offer } from "../lib/sealed.ts";
import { BuyerAnswer } from "./BuyerAnswer.tsx";
import { useMarket, usePayUsd, vsLabel, vsMarket } from "../lib/market.ts";
import { saved } from "../lib/store.ts";
import { Err, fmtAmount, fmtLeft, navigate, Pill, short, useAction, useNow } from "../lib/ui.tsx";
import { toast } from "../lib/toast.tsx";

/** /rfq/:id — a seller answers a bid with an encrypted quote. */
export function SellerOffer({ id }: { id: string }) {
  const now = useNow();
  const [rfq, setRfq] = useState<Rfq | null>(null);
  const [desk, setDesk] = useState<DeskInfo | null>(null);
  const [tok, setTok] = useState<TokenInfo | null>(null);
  const [pay, setPay] = useState<TokenInfo | null>(null);
  const [loadErr, setLoadErr] = useState<string | null>(null);
  // a private-room request opened without a pass: the room's sentence, and a reload once inside
  const [gate, setGate] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  // Veil delivery only works for tokens with EIP-2612 permits; null = not known yet
  const [ghostOk, setGhostOk] = useState<boolean | null>(null);

  const [mode, setMode] = useState<"wallet" | "ghost">("wallet");
  const [wallet, setWallet] = useState<string | null>(null);
  const [ghostKey] = useState<Hex>(() => generatePrivateKey());
  const ghostAddr = privateKeyToAccount(ghostKey).address;
  const [price, setPrice] = useState("");
  // Only used when the bid is sized in USD: the seller names how many tokens they offer.
  const [offerAmount, setOfferAmount] = useState("");
  const [payout, setPayout] = useState("");
  const [message, setMessage] = useState("");
  // DEX reference prices are Elysium's; a HyperEVM stock has its HyperCore book instead (see /stocks)
  const onElysium = !!rfq && !isHyperEvm(rfq.chainId);
  const market = useMarket(onElysium ? rfq.token : null);
  const payUsd = usePayUsd(onElysium ? rfq.payToken : null);

  // The wallet connected in the header is this form's wallet too: no second "Connect" click
  const { address: connected } = useAccount();
  useEffect(() => {
    if (!connected) return;
    // the payout follows the wallet unless the seller typed another address
    setPayout((p) => (!p || (wallet !== null && p.toLowerCase() === wallet.toLowerCase()) ? connected : p));
    setWallet(connected);
  }, [connected]); // eslint-disable-line react-hooks/exhaustive-deps

  // What the wallet holds of the token asked for (null = not known yet)
  const [held, setHeld] = useState<bigint | null>(null);
  useEffect(() => {
    setHeld(null);
    if (!rfq || !wallet || !isAddress(wallet)) return;
    let alive = true;
    balanceOf(rfq.token as Address, getAddress(wallet), rfq.chainId).then(
      (b) => alive && setHeld(b),
      () => {},
    );
    return () => {
      alive = false;
    };
  }, [rfq, wallet]);

  // Filled in from the wallet and the market price until the seller types in that field themselves
  const [amountTyped, setAmountTyped] = useState(false);
  const [priceTyped, setPriceTyped] = useState(false);
  const remaining = rfq?.amount ? BigInt(rfq.amount) - BigInt(rfq.filledAmount ?? "0") : null;
  const asksAmount = !!rfq && (!rfq.amount || rfq.partial); // the form asks how many tokens
  const suggested =
    rfq && tok && asksAmount
      ? suggestAmount({ held, left: rfq.amount ? remaining : null, sizeUsd: rfq.amount ? null : rfq.sizeUsd, priceUsd: market?.priceUsd ?? null, decimals: tok.decimals })
      : null;
  useEffect(() => {
    if (!amountTyped && suggested !== null && tok) setOfferAmount(amountField(suggested, tok.decimals));
  }, [suggested, amountTyped, tok]);
  // the amount the price is for: the whole request, or what the seller offers (empty on a partial one = all that's left)
  let quoted: bigint | null = null;
  if (rfq && tok) {
    if (!asksAmount) quoted = rfq.amount ? BigInt(rfq.amount) : null;
    else
      try {
        quoted = offerAmount.trim() ? parseUnits(offerAmount.replace(/[,\s]/g, ""), tok.decimals) : rfq.amount ? remaining : null;
      } catch {
        quoted = null;
      }
  }
  const atMarket =
    rfq && tok && pay ? marketTotal({ amount: quoted, decimals: tok.decimals, priceUsd: market?.priceUsd ?? null, payUsd: payUsdOf(market, rfq.payToken as Address, payUsd), payDecimals: pay.decimals }) : null;
  useEffect(() => {
    if (!priceTyped && atMarket !== null) setPrice(atMarket);
  }, [atMarket, priceTyped]);

  useEffect(() => {
    withRetry(() => api.getRfq(id), setLoadErr)
      .then(async (r) => {
        setLoadErr(null);
        setRfq(r);
        const [d, t, p] = await Promise.all([deskFor(r.chainId), tokenInfo(r.token, r.chainId), tokenInfo(r.payToken, r.chainId)]);
        setDesk(d);
        setTok(t);
        setPay(p);
        void ghostSupported(r.token, r.chainId).then(setGhostOk);
      })
      .catch((e) => (e instanceof ApiError && e.code === "private" ? setGate(e.message) : setLoadErr(`${e.message} Refresh the page to try again.`)));
  }, [id, reload]);

  const connect = useAction(async () => {
    const { account } = await connectWallet(rfq?.chainId);
    setWallet(account);
    if (!payout) setPayout(account);
  });

  const submit = useAction(async () => {
    if (!rfq || !tok || !pay || !desk) return;
    const seller = mode === "ghost" ? ghostAddr : wallet;
    if (!seller) throw new Error("Connect the wallet that holds the tokens.");
    if (!isAddress(payout)) throw new Error("Enter the address that should receive the payment.");
    const priceBase = parseUnits(price.replace(/,/g, ""), pay.decimals);
    if (priceBase <= 0n) throw new Error("Price must be above zero.");
    if (mode === "ghost" && !desk.relayer?.enabled) throw new Error("Veil delivery is unavailable: the relayer is offline.");
    const ghostFee = mode === "ghost" ? relayerMinFee(rfq.payToken, desk) : 0n;
    if (ghostFee === null) throw new Error(NO_GHOST_PAY(desk));
    const relayerFee = ghostFee;
    if (mode === "ghost" && (await ghostSupported(rfq.token, rfq.chainId)) === false) throw new Error(NO_GHOST(tok.symbol));

    let amount = rfq.amount;
    const left = rfq.amount ? BigInt(rfq.amount) - BigInt(rfq.filledAmount ?? "0") : null;
    if (rfq.amount && rfq.partial) {
      // part of a partial bid: default to everything that's left
      const base = offerAmount.trim() ? parseUnits(offerAmount.replace(/[,\s]/g, ""), tok.decimals) : left!;
      if (base <= 0n) throw new Error("Enter how many tokens you are offering.");
      if (base > left!) throw new Error(`Only ${fmtAmount(left!, tok.decimals, 4)} ${tok.symbol} is left to fill.`);
      amount = base.toString();
    } else if (!amount) {
      const base = parseUnits(offerAmount.replace(/[,\s]/g, "") || "0", tok.decimals);
      if (base <= 0n) throw new Error("Enter how many tokens you are offering.");
      amount = base.toString();
    }
    const offer: Offer = {
      amount,
      price: priceBase.toString(),
      seller,
      sellerPayout: getAddress(payout),
      relayerFee: relayerFee.toString(),
      ghost: mode === "ghost",
      message: message.trim() || undefined,
    };
    // Sign with the wallet the offer names, so the buyer can tell it isn't a fake in someone else's name.
    const msg = answerMessage(rfq.id, "buy", seller, offer.amount, offer.price);
    if (mode === "ghost") {
      offer.sig = await privateKeyToAccount(ghostKey).signMessage({ message: msg });
    } else {
      const { wallet: w, account } = await connectWallet(rfq.chainId);
      if (account !== getAddress(seller)) throw new Error(`Switch your wallet back to ${seller}.`);
      offer.sig = await w.signMessage({ account, message: msg });
    }
    const res = await api.submitQuote(rfq.id, seal(offer, unb64(rfq.encPubKey)));
    const link = `/offer/${res.quoteId}#t=${res.quoteToken}${mode === "ghost" ? `&g=${ghostKey}` : ""}`;
    saved.addOffer({ id: res.quoteId, rfqId: rfq.id, side: "buy", link, offer, createdAt: Date.now() });
    toast({ tone: "ok", title: "Quote sent", body: "Encrypted to the buyer alone. You'll get a notice here if they take it.", key: `quote:${res.quoteId}` });
    navigate(link);
  });

  if (gate)
    return (
      <RoomGate
        message={gate}
        onEntered={() => {
          setGate(null);
          setReload((n) => n + 1);
        }}
      />
    );
  if (loadErr) return <p className="err">{loadErr}</p>;
  if (!rfq || !tok || !pay) return <p className="muted">Loading…</p>;
  // veil delivery needs a deal paid in HYPE or KNTQ, and a token with gasless approvals
  const noGhost = desk && !ghostPayable(rfq.payToken, desk) ? NO_GHOST_PAY(desk) : ghostOk === false ? NO_GHOST(tok.symbol) : null;
  if (sideOf(rfq) === "sell") return <BuyerAnswer rfq={rfq} tok={tok} pay={pay} />;

  const left = rfq.expiresAt - now;
  const open = rfq.status === "open" && left > 0;
  // per token, for the amount this quote covers (a partial request: what the seller offers, not the whole request)
  const unit = quoted !== null && quoted > 0n && Number(price.replace(/,/g, "")) > 0 ? Number(price.replace(/,/g, "")) / Number(formatUnits(quoted, tok.decimals)) : null;

  return (
    <div className="narrow">
      <section className="card">
        <div className="card-head">
          <h2>
            Buying {rfq.amount ? `${fmtAmount(rfq.amount, tok.decimals, 2)} ${tok.symbol}` : `~$${(rfq.sizeUsd ?? 0).toLocaleString("en-US")} of ${tok.symbol}`}
          </h2>
          {open ? <Pill tone="info">{fmtLeft(left)} left</Pill> : <Pill tone="muted">{rfq.status === "open" ? "closed" : rfq.status}</Pill>}
        </div>
        <dl className="kv">
          <dt>Token</dt>
          <dd className="mono">{rfq.token}</dd>
          <dt>Chain</dt>
          <dd>{isHyperEvm(rfq.chainId) ? `${chainName(rfq.chainId)} · stocks desk` : chainName(rfq.chainId)}</dd>
          <dt>Buyer pays in</dt>
          <dd>{pay.symbol}</dd>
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
            <h2>Quote a price to sell</h2>
            <span className="muted">Encrypted to the buyer in your browser. Nobody else can read it, us included.</span>
          </div>

          <div className="seg wide">
            <button type="button" className={mode === "wallet" ? "on" : ""} onClick={() => setMode("wallet")}>
              From my wallet
            </button>
            <button
              type="button"
              className={mode === "ghost" ? "on" : ""}
              onClick={() => setMode("ghost")}
              disabled={!!noGhost}
              title={noGhost ?? undefined}
            >
              Veil delivery
            </button>
          </div>
          {noGhost && <p className="muted small">{noGhost}</p>}

          {mode === "wallet" ? (
            wallet ? (
              <p className="muted">Tokens will come from {short(wallet)}.</p>
            ) : (
              <button type="button" className="btn" onClick={() => connect.run()} disabled={connect.busy}>
                Connect wallet
              </button>
            )
          ) : (
            <div className="note">
              <p>
                A one-time wallet <span className="mono">{short(ghostAddr)}</span> was made in this browser. After the buyer
                accepts, you move the tokens into it and our relayer deposits them for you, so it never needs HYPE. The relayer
                fee is taken from the proceeds.
              </p>
              <p className="muted">
                The buyer sees only the one-time address. The transfer into it is still public on-chain, so this hides you from
                the counterparty and casual watchers, not from chain analysis.
              </p>
            </div>
          )}
          <Err msg={connect.error} />
          {wallet && held !== null && (
            <p className="muted small">
              {held === 0n
                ? `${short(wallet)} holds no ${tok.symbol}.`
                : `${short(wallet)} holds ${fmtAmount(held, tok.decimals, 4)} ${tok.symbol}${quoted !== null && held < quoted ? ", less than this quote covers" : ""}.`}
              {held > 0n && atMarket !== null && !priceTyped && " Amount and price are filled in at the market price: change them before you send if you like."}
            </p>
          )}

          {rfq.amount && rfq.partial && (
            <label>
              How many {tok.symbol} are you offering?{" "}
              <span className="muted">
                (partial fills allowed: up to {fmtAmount(BigInt(rfq.amount) - BigInt(rfq.filledAmount ?? "0"), tok.decimals, 4)} left; empty = all of it)
              </span>
              <input
                value={offerAmount}
                onChange={(e) => {
                  setAmountTyped(true);
                  setOfferAmount(e.target.value);
                }}
                inputMode="decimal"
                placeholder={fmtAmount(BigInt(rfq.amount) - BigInt(rfq.filledAmount ?? "0"), tok.decimals, 4)}
              />
            </label>
          )}
          {!rfq.amount && (
            <label>
              How many {tok.symbol} are you offering? <span className="muted">(the buyer asked for about ${(rfq.sizeUsd ?? 0).toLocaleString("en-US")} worth)</span>
              <input
                value={offerAmount}
                onChange={(e) => {
                  setAmountTyped(true);
                  setOfferAmount(e.target.value);
                }}
                inputMode="decimal"
                placeholder="0"
                required
              />
            </label>
          )}
          <label>
            Total price ({pay.symbol}) for {rfq.amount && !rfq.partial ? `the full ${fmtAmount(rfq.amount, tok.decimals, 2)}` : "your"} {tok.symbol}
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
                  try {
                    if (quoted === null) return null;
                    const pct = vsMarket({ market, amount: quoted, tokenDecimals: tok.decimals, price: parseUnits(price.replace(/,/g, ""), pay.decimals), payToken: rfq.payToken, payDecimals: pay.decimals, payUsd });
                    return pct === null ? null : ` · ${vsLabel(pct)}`;
                  } catch {
                    return null;
                  }
                })()}
              </small>
            )}
          </label>
          <label>
            Send payment to
            <input value={payout} onChange={(e) => setPayout(e.target.value)} placeholder="0x… (a fresh address keeps it private)" spellCheck={false} required />
          </label>
          <label>
            Message to buyer <span className="muted">(optional, encrypted)</span>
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
