import { useEffect, useMemo, useRef, useState } from "react";
import { useAccount } from "wagmi";
import { formatUnits, getAddress, isAddress, toHex, zeroAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";
import { api, ApiError, withRetry, type DealInfo, type Fills, type Maker, type Rfq, type SealedQuote } from "../lib/api.ts";
import { balanceOfAsset, chainName, connectWallet, deskFor, ghostSupported, isHyperEvm, NO_GHOST, termsFromJson, termsToJson, tokenInfo, verifyAnswerSig, type DeskInfo, type Terms, type TokenInfo } from "../lib/chain.ts";
import { ghostPayable, NO_GHOST_PAY, relayerMinFee } from "../lib/pay.ts";
import { answerMessage, fromUrl, hashParams, keysFromSecret, sideOf, unseal, type BuyerBid as BuyerBidMsg, type Offer } from "../lib/sealed.ts";
import { referral, saved } from "../lib/store.ts";
import { Copy, Err, fmtAmount, fmtLeft, Pill, short, useAction, useNow, usePoll } from "../lib/ui.tsx";
import { firmMismatch, parseFirm, type SignedFirm } from "../../../backend/src/firm.ts";
import { checkFirm, fillNow, finishFill, MIN_FILL_SECONDS, pendingFill, secondsLeft, type FillStep, type FirmCheck } from "../lib/fill.ts";
import { DealPanel } from "./DealPanel.tsx";
import { FilledPanel } from "./FilledPanel.tsx";
import { useMarket, usePayUsd, vsLabel, vsMarket } from "../lib/market.ts";
import { toast } from "../lib/toast.tsx";
import { boxFor, describeLock, lockFromPlan, lockSalt, type DealLock } from "../lib/locked.ts";

const FUND_WINDOWS = [
  { label: "1 hour", s: 3600 },
  { label: "6 hours", s: 21600 },
  { label: "24 hours", s: 86400 },
];

type Answer = { q: SealedQuote; price: bigint; amount: string; from: string; ghost: boolean; message?: string; raw: Offer | BuyerBidMsg; /** a firm quote: filled in one transaction instead of accepted */ firm?: SignedFirm };

/** What a signature check was made for: the quote and everything it says once decrypted. Not its ciphertext, which can be made
 *  to open to different contents under another key or nonce. */
const contentsOf = (a: Answer) => JSON.stringify([a.q.id, a.raw]);

const STEPS: Record<FillStep, string> = {
  check: "Checking the price…",
  sign: "Sign in your wallet…",
  approve: "Approve in your wallet…",
  send: "Confirm in your wallet…",
  landing: "Settling…",
};

/**
 * /bid/:id#t=<manageToken>&k=<boxSecret>[&g=<ghostKey>] — private page for something you posted.
 * A buy bid (you are the buyer, sellers answer) or a sell listing (you are the seller, buyers answer).
 */
export function BuyerBid({ id }: { id: string }) {
  const params = hashParams();
  const token = params.get("t") ?? "";
  const secret = useMemo(() => {
    try {
      return keysFromSecret(fromUrl(params.get("k") ?? "")).secretKey;
    } catch {
      return null;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  const [ghostKey, setGhostKey] = useState<Hex | undefined>(() => (params.get("g") as Hex | null) ?? undefined);
  const now = useNow();
  const [rfq, setRfq] = useState<Rfq | null>(null);
  const [desk, setDesk] = useState<DeskInfo | null>(null);
  const [tok, setTok] = useState<TokenInfo | null>(null);
  const [pay, setPay] = useState<TokenInfo | null>(null);
  const [deal, setDeal] = useState<DealInfo | null>(null);
  const [fills, setFills] = useState<Fills | null>(null);
  const [fundWindow, setFundWindow] = useState(3600);
  const [err, setErr] = useState<string | null>(null);
  // sell listings only: how the seller wants to settle
  const [ghost, setGhost] = useState(false);
  const [ghostOk, setGhostOk] = useState<boolean | null>(null);
  const [payout, setPayout] = useState("");

  useEffect(() => {
    withRetry(() => api.getRfq(id, token), setErr)
      .then(async (r) => {
        setErr(null);
        setRfq(r);
        // the request's own chain: Elysium, or HyperEVM for the stocks desk
        setDesk(await deskFor(r.chainId));
        setTok(await tokenInfo(r.token, r.chainId));
        setPay(await tokenInfo(r.payToken, r.chainId));
        if (sideOf(r) === "sell") void ghostSupported(r.token, r.chainId).then(setGhostOk);
        if (r.partial) setFills(await api.deals(id, token));
        else if (r.status === "accepted") setDeal(await api.getDeal(id, token));
      })
      .catch((e) => setErr(`${e.message} Refresh the page to try again.`));
  }, [id, token]);

  const side = rfq ? sideOf(rfq) : "buy";
  // DEX reference prices are Elysium's; a HyperEVM stock has its HyperCore book instead (see /stocks)
  const onElysium = !!rfq && !isHyperEvm(rfq.chainId);
  const market = useMarket(onElysium ? rfq.token : null);
  const payUsd = usePayUsd(onElysium ? rfq.payToken : null);
  const role = side === "buy" ? "buyer" : "seller";

  const quotes = usePoll(
    () => (rfq && rfq.status === "open" ? api.listQuotes(id, token) : Promise.resolve([] as SealedQuote[])),
    5000,
    [id, token, rfq?.status],
  );

  // Buy bid: seller offers, cheapest first. Sell listing: buyer bids, highest first.
  const answers = useMemo<Answer[]>(() => {
    if (!secret || !quotes.data || !rfq) return [];
    const out: Answer[] = [];
    for (const q of quotes.data) {
      const o = unseal<Offer & BuyerBidMsg>(q, secret);
      // Hostile input: skip anything malformed instead of breaking the list.
      const uint = (v: unknown) => typeof v === "string" && /^\d{1,78}$/.test(v);
      if (!o || typeof o !== "object") continue;
      if ((o as { firm?: unknown }).firm !== undefined) {
        const firm = parseFirm((o as { firm?: unknown }).firm);
        if (!firm || q.status !== "pending" || firmMismatch(firm, { ...rfq, side })) continue;
        out.push({ q, price: firm.quote.price, amount: firm.quote.amount.toString(), from: firm.desk, ghost: false, message: typeof o.message === "string" ? o.message : undefined, raw: o, firm });
        continue;
      }
      if (!uint(o.price) || !uint(o.amount) || BigInt(o.amount) === 0n) continue;
      // Fixed-size postings only take answers for exactly that size; USD-sized bids take any size.
      if (rfq.partial && q.status !== "pending") continue; // already taken (or turned down)
      if (rfq.amount && !rfq.partial && o.amount !== rfq.amount) continue;
      if (rfq.amount && rfq.partial && BigInt(o.amount) > BigInt(rfq.amount) - BigInt(rfq.filledAmount ?? "0")) continue;
      if (side === "buy" && (!isAddress(String(o.sellerPayout)) || !uint(o.relayerFee))) continue;
      const from = side === "buy" ? o.seller : o.buyer;
      if (!from || !isAddress(from)) continue;
      out.push({ q, price: BigInt(o.price), amount: o.amount, from, ghost: side === "buy" && !!o.ghost, message: o.message, raw: o });
    }
    // Rank by price per token (amounts can differ on USD-sized bids). Cross-multiply to stay exact.
    const cmp = (a: Answer, b: Answer) => {
      const l = a.price * BigInt(b.amount);
      const r = b.price * BigInt(a.amount);
      return l === r ? 0 : l < r ? -1 : 1;
    };
    return out.sort((a, b) => (side === "buy" ? cmp(a, b) : cmp(b, a)));
  }, [quotes.data, secret, rfq, side]);

  // Listed makers, to badge answers signed by one (the badge needs the signature check below to pass)
  const [makers, setMakers] = useState<Map<string, Maker>>(new Map());
  useEffect(() => {
    api.makers().then((list) => setMakers(new Map(list.map((m) => [m.address.toLowerCase(), m]))), () => {});
  }, []);

  // Per answer: signed by the wallet it names? Does that wallet hold enough right now? Kept by the quote's
  // contents (contentsOf), so a verdict never carries over to others.
  const [checks, setChecks] = useState<Record<string, { verified: boolean; hasFunds: boolean | null }>>({});
  useEffect(() => {
    if (!rfq) return;
    let alive = true;
    for (const a of answers) {
      if (a.firm || checks[contentsOf(a)]) continue;
      const who = getAddress(a.from);
      Promise.all([
        verifyAnswerSig(who, answerMessage(id, side, who, a.amount, a.price.toString()), (a.raw as { sig?: unknown }).sig, rfq.chainId),
        a.ghost
          ? Promise.resolve(null) // a one-time wallet is only funded after acceptance
          : (side === "buy" ? balanceOfAsset(rfq.token, who, rfq.chainId).then((b) => b >= BigInt(a.amount)) : balanceOfAsset(rfq.payToken, who, rfq.chainId).then((b) => b >= a.price)).catch(
              () => null,
            ),
      ])
        .then(([verified, hasFunds]) => alive && setChecks((c) => ({ ...c, [contentsOf(a)]: { verified, hasFunds } })))
        // a signature that can't even be checked counts as unverified, so the answer is never left without a label
        .catch(() => alive && setChecks((c) => ({ ...c, [contentsOf(a)]: { verified: false, hasFunds: null } })));
    }
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [answers, rfq, side, id]);

  // Firm quotes: is it a real desk, and would it fill this price now? Asked again as prices and inventory change.
  const [firmChecks, setFirmChecks] = useState<Record<string, FirmCheck>>({});
  const firmAnswers = useRef<Answer[]>([]);
  firmAnswers.current = answers.filter((a) => a.firm);
  const firmKey = firmAnswers.current.map((a) => a.firm!.sig).join();
  useEffect(() => {
    if (!rfq?.chainId || !firmKey) return;
    let alive = true;
    const look = () => {
      for (const a of firmAnswers.current)
        checkFirm(a.firm!, rfq.chainId!).then(
          (r) => alive && setFirmChecks((c) => ({ ...c, [a.firm!.sig]: r })),
          () => {}, // the chain couldn't be read: keep what was known, and ask again
        );
    };
    look();
    const t = setInterval(look, 15_000);
    return () => {
      alive = false;
      clearInterval(t);
    };
  }, [firmKey, rfq?.chainId]);
  const good = (a: Answer) => (a.firm ? (firmChecks[a.firm.sig]?.ok ?? false) : (checks[contentsOf(a)]?.verified ?? false));

  // Verified answers first, then best price.
  const ranked = useMemo(
    () => [...answers].sort((a, b) => Number(good(b)) - Number(good(a))),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [answers, checks, firmChecks],
  );

  // "Fill now": one transaction settles a firm quote
  const [filling, setFilling] = useState<{ quoteId: string; step: FillStep } | null>(null);
  const afterFill = async (tx: Hex) => {
    toast({ tone: "ok", title: "Filled", body: "The deal settled in one transaction.", key: `fill:${tx}` });
    const r2 = await api.getRfq(id, token);
    if (r2.partial) setFills(await api.deals(id, token));
    else if (r2.status === "accepted") setDeal(await api.getDeal(id, token));
    setRfq(r2);
  };
  const fill = useAction(async (a: Answer) => {
    if (!rfq?.chainId || !secret || !a.firm) return;
    if (payout && !isAddress(payout)) throw new Error(`That isn't an address to send the ${side === "buy" ? "tokens" : "payment"} to.`);
    try {
      const tx = await fillNow({
        rfqId: id,
        quoteId: a.q.id,
        manageToken: token,
        boxSecret: secret,
        firm: a.firm,
        chainId: rfq.chainId,
        to: payout ? getAddress(payout) : undefined,
        onStep: (step) => setFilling({ quoteId: a.q.id, step }),
      });
      await afterFill(tx);
    } finally {
      setFilling(null);
    }
  });
  // a fill sent earlier from this browser (the page was closed while it was landing)
  const resume = useAction(async () => {
    const p = pendingFill(id);
    if (!p) return;
    setFilling({ quoteId: p.quoteId, step: "landing" });
    try {
      await afterFill(await finishFill(p, token));
    } finally {
      setFilling(null);
    }
  });
  useEffect(() => {
    if (token && pendingFill(id)) void resume.run();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);

  // the wallet that deposits after accepting: the buyer on a bid, the seller on a listing (unless veil delivery)
  const { address: walletAddr, isConnected: walletOn } = useAccount();
  const needsWallet = side === "buy" || !ghost;
  const connect = useAction(async () => {
    await connectWallet(rfq?.chainId);
  });
  const accept = useAction(async (a: Answer) => {
    if (!rfq) return;
    if (!checks[contentsOf(a)]?.verified) {
      const ok = window.confirm(
        "This quote isn't signed by the wallet it names. It may be fake: someone using another wallet's address to tie up your deal until the deadline. Take it anyway?",
      );
      if (!ok) return;
    }
    const salt = toHex(crypto.getRandomValues(new Uint8Array(32))) as Hex;
    const ref = referral();
    const referrer = (ref ? getAddress(ref) : zeroAddress) as Address;
    const deadline = BigInt(Math.floor(Date.now() / 1000) + fundWindow);
    let terms: Terms;

    if (side === "buy") {
      const o = a.raw as Offer;
      const { account } = await connectWallet(rfq.chainId);
      terms = {
        buyer: account,
        seller: getAddress(o.seller),
        token: rfq.token,
        amount: BigInt(o.amount),
        payToken: rfq.payToken,
        price: BigInt(o.price),
        sellerPayout: getAddress(o.sellerPayout),
        referrer,
        relayerFee: BigInt(o.relayerFee),
        deadline,
        salt,
      };
    } else {
      const b = a.raw as BuyerBidMsg;
      if (!isAddress(payout)) throw new Error("Enter the address that should receive the payment.");
      let seller: Address;
      let relayerFee = 0n;
      if (ghost) {
        if (!desk?.relayer?.enabled) throw new Error("Veil delivery is unavailable: the relayer is offline.");
        const fee = relayerMinFee(rfq.payToken, desk);
        if (fee === null) throw new Error(NO_GHOST_PAY(desk));
        if ((await ghostSupported(rfq.token, rfq.chainId)) === false) throw new Error(NO_GHOST(tok?.symbol ?? "This token"));
        const key = ghostKey ?? generatePrivateKey();
        seller = privateKeyToAccount(key).address;
        relayerFee = fee;
        // Put the one-time key in this page's link before telling the server anything,
        // so reloading or reopening the saved link never loses it.
        const p = hashParams();
        p.set("g", key);
        const link = `/bid/${id}#${p.toString()}`;
        window.history.replaceState(null, "", link);
        saved.addBid({ id, side: "sell", link, token: tok?.symbol ?? "", createdAt: Date.now() });
        setGhostKey(key);
      } else {
        seller = (await connectWallet(rfq.chainId)).account;
      }
      terms = {
        buyer: getAddress(b.buyer),
        seller,
        token: rfq.token,
        amount: BigInt(b.amount),
        payToken: rfq.payToken,
        price: BigInt(b.price),
        sellerPayout: getAddress(payout),
        referrer,
        relayerFee,
        deadline,
        salt,
      };
    }
    // A referral link that names one of this deal's own parties can't earn on it (the server
    // refuses self-referral), so drop it rather than fail the accept.
    if ([terms.buyer, terms.seller, terms.sellerPayout].some((p) => p.toLowerCase() === terms.referrer.toLowerCase())) {
      terms = { ...terms, referrer: zeroAddress };
    }
    // a locked sale: the deal's buyer is the lock LockedOtc makes for the buyer's wallet and the schedule, and its
    // salt binds both too (the buyer's wallet was already checked above as a referrer, so a self-referral is dropped)
    let lock: DealLock | undefined;
    if (rfq.lock) {
      if (side !== "sell") throw new Error("Only a sell request can be locked.");
      lock = lockFromPlan(rfq.lock, Math.floor(Date.now() / 1000), terms.buyer, toHex(crypto.getRandomValues(new Uint8Array(32))) as Hex);
      terms = { ...terms, buyer: await boxFor(lock), salt: lockSalt(lock) };
    }
    const res = await api.accept(id, token, a.q.id, termsToJson(terms), lock);
    toast({ tone: "ok", title: "Quote taken", body: "The deal is set. Payment goes in first, then the tokens, and both legs swap atomically.", key: `accept:${res.dealId}` });
    if (rfq.partial) {
      // the posting stays open until fills cover it; refresh what's filled
      const [r2, f2] = await Promise.all([api.getRfq(id, token), api.deals(id, token)]);
      setRfq(r2);
      setFills(f2);
    } else {
      setDeal(res);
      setRfq({ ...rfq, status: "accepted" });
    }
  });

  const cancel = useAction(async () => {
    await api.cancelRfq(id, token);
    setRfq((r) => (r ? { ...r, status: "cancelled" } : r));
  });

  if (!token || !secret) return <p className="err">This key link is incomplete. Open the full link you saved when you opened the request.</p>;
  if (err) return <p className="err">{err}</p>;
  if (!rfq || !tok || !pay) return <p className="muted">Loading…</p>;
  // veil delivery needs a deal paid in HYPE or KNTQ, and a token with gasless approvals
  const sizeText = rfq.amount ? `${fmtAmount(rfq.amount, tok.decimals, 2)} ${tok.symbol}` : `~$${(rfq.sizeUsd ?? 0).toLocaleString("en-US")} of ${tok.symbol}`;
  const shareText =
    sideOf(rfq) === "sell"
      ? `Selling ${sizeText} off the book, paid in ${pay.symbol}. Quotes are encrypted to me; both legs swap atomically on chain.`
      : `Buying ${sizeText} off the book, paid in ${pay.symbol}. Quotes are encrypted to me; both legs swap atomically on chain.`;
  const shareOnX = `https://x.com/intent/post?text=${encodeURIComponent(shareText)}&url=${encodeURIComponent(`${window.location.origin}/rfq/${id}`)}`;
  const noGhost = desk && !ghostPayable(rfq.payToken, desk) ? NO_GHOST_PAY(desk) : ghostOk === false ? NO_GHOST(tok.symbol) : null;

  const anyFirm = answers.some((a) => a.firm);
  const anyOrdinary = answers.some((a) => !a.firm);
  /** the listed maker a wallet belongs to, with its track record; only for a wallet whose signature was checked */
  const makerPill = (wallet?: string | null) => {
    const m = wallet ? makers.get(wallet.toLowerCase()) : undefined;
    if (!m) return null;
    const finished = m.stats.settled + m.stats.unsettled;
    return (
      <span title={`Listed maker "${m.name}": ${m.stats.accepted} deals accepted, ${m.stats.settled} settled, ${m.stats.unsettled} didn't settle (checked on-chain).`}>
        <Pill tone="info">
          Maker · {m.name}
          {finished > 0 ? ` · ${m.stats.settled}/${finished} settled` : " · new"}
        </Pill>
      </span>
    );
  };
  /** what a firm quote's button says, whether it can be pressed, and why not */
  const fillState = (f: SignedFirm): { label: string; off: boolean; note?: string } => {
    const c = firmChecks[f.sig];
    if (!c) return { label: "Checking…", off: true };
    if (secondsLeft(f, now) < MIN_FILL_SECONDS) return { label: "Updating price…", off: true, note: "This price is running out. The maker sends a fresh one while your request is open." };
    if (c.problem) return { label: "Fill now", off: true, note: `Can't be filled right now: ${c.problem}.` };
    return { label: "Fill now", off: false };
  };

  const left = rfq.expiresAt - now;
  const others = side === "buy" ? "sellers" : "buyers";
  const answerNoun = "quotes";

  return (
    <div className="narrow">
      <section className="card">
        <div className="card-head">
          <h2>
            {side === "buy" ? "Your buy request" : "Your sell request"}:{" "}
            {rfq.amount ? `${fmtAmount(rfq.amount, tok.decimals, 2)} ${tok.symbol}` : `~$${(rfq.sizeUsd ?? 0).toLocaleString("en-US")} of ${tok.symbol}`}
          </h2>
          {rfq.status === "open" ? (
            <Pill tone={left > 0 ? "info" : "warn"}>{left > 0 ? `${fmtLeft(left)} for ${answerNoun}` : `${answerNoun} closed`}</Pill>
          ) : (
            <Pill tone={rfq.status === "accepted" ? "ok" : "muted"}>{rfq.status}</Pill>
          )}
        </div>
        {isHyperEvm(rfq.chainId) && <p className="muted small">Stocks desk · trades and settles on {chainName(rfq.chainId)}.</p>}
        {rfq.lock && <p className="small">Locked sale: the buyer gets the tokens on a schedule, {describeLock(rfq.lock)}, counted from the deal. The contract holds them until then.</p>}
        <p className="muted">
          This page is your key. Keep the link private: anyone with it can take {answerNoun} on your behalf
          {ghostKey ? " and controls your one-time wallet" : ""}. <Copy text={window.location.href} label="Copy key link" />
        </p>
        <p className="muted">
          Share with {others}: <span className="mono">{`${window.location.origin}/rfq/${id}`}</span>{" "}
          <Copy text={`${window.location.origin}/rfq/${id}`} />
          {rfq.status === "open" && left > 0 && (
            <>
              {" "}
              <a className="btn ghost sm" href={shareOnX} target="_blank" rel="noreferrer">
                Share on X
              </a>
            </>
          )}
        </p>
        {rfq.status === "open" && left > 0 && <p className="muted small">The post shows the amount and the token, never a price: quotes stay encrypted to you.</p>}
      </section>

      {rfq.status === "open" && (
        <section className="card">
          <div className="card-head">
            <h2>Your quotes</h2>
            <span className="muted">Decrypted here, in your browser. {side === "buy" ? "Cheapest" : "Highest"} first.</span>
          </div>
          {quotes.error && <p className="err">{quotes.error}</p>}
          {answers.length === 0 && <p className="muted empty">No {answerNoun} yet. They'll appear here as they arrive.</p>}

          {anyFirm && (
            <p className="muted small">
              Quotes with <b>Fill now</b> settle in one transaction: you pay and receive in the same moment, or nothing happens and you only lose the gas.
              {anyOrdinary && " With the others you accept first, then both sides deposit."}
            </p>
          )}
          {side === "buy" && anyFirm && (
            <div className="form">
              <label>
                Send the tokens to (optional, for Fill now)
                <input value={payout} onChange={(e) => setPayout(e.target.value.trim())} placeholder={walletAddr ? `${short(walletAddr)}, your connected wallet` : "your connected wallet"} spellCheck={false} />
              </label>
            </div>
          )}
          {side === "sell" && answers.length > 0 && (
            <div className="form">
              {anyOrdinary && (
                <div className="seg wide">
                  <button type="button" className={!ghost ? "on" : ""} onClick={() => setGhost(false)}>
                    Deliver from my wallet
                  </button>
                  <button
                    type="button"
                    className={ghost ? "on" : ""}
                    onClick={() => setGhost(true)}
                    disabled={!!noGhost}
                    title={noGhost ?? undefined}
                  >
                    Veil delivery
                  </button>
                </div>
              )}
              {anyOrdinary && noGhost && <p className="muted small">{noGhost}</p>}
              {ghost && anyOrdinary && (
                <p className="muted small">
                  A one-time wallet is made in this browser. After accepting you move the tokens into it and the relayer deposits
                  them for you. The buyer sees only the one-time address; the relayer fee comes out of the proceeds.
                </p>
              )}
              <label>
                Send payment to
                <input
                  value={payout}
                  onChange={(e) => setPayout(e.target.value.trim())}
                  placeholder={anyOrdinary ? "0x… (a fresh address keeps it private)" : "0x… (optional: your connected wallet otherwise)"}
                  spellCheck={false}
                />
              </label>
            </div>
          )}

          {answers.length > 0 && (needsWallet || anyFirm) && (
            <div className="accept-who">
              {walletOn ? (
                <p className="muted small">
                  Trading as <span className="mono">{short(walletAddr!)}</span>: this wallet {side === "buy" ? "pays" : "delivers the tokens"}
                  {anyFirm ? (anyOrdinary ? " when you fill, or when you deposit after accepting" : " when you fill") : " when you deposit"}. To use another one, switch accounts in your wallet first.
                </p>
              ) : (
                <>
                  <p className="warn-text small">Connect the wallet that will {side === "buy" ? "pay" : "deliver the tokens"} first. The deal is written for that wallet.</p>
                  <button className="btn primary sm" disabled={connect.busy} onClick={() => connect.run()}>
                    Connect wallet
                  </button>
                  <Err msg={connect.error} />
                </>
              )}
            </div>
          )}

          <div className="offers">
            {ranked.map((a, i) => (
              <div key={a.q.id} className={i === 0 && good(a) ? "offer best" : "offer"}>
                <div>
                  <strong>
                    {fmtAmount(a.price, pay.decimals)} {pay.symbol}
                  </strong>
                  <span className="muted">
                    {" "}
                    {" "}for {fmtAmount(a.amount, tok.decimals, 4)} {tok.symbol} · {(Number(formatUnits(a.price, pay.decimals)) / Number(formatUnits(BigInt(a.amount), tok.decimals))).toPrecision(6)} {pay.symbol}/{tok.symbol}
                  </span>
                  <div className="muted small">
                    {a.firm ? "from the maker's desk " : "from "}
                    <span className="mono">{short(a.from)}</span>
                    {a.firm && side === "sell" && firmChecks[a.firm.sig]?.proceeds != null && ` · you receive ${fmtAmount(firmChecks[a.firm.sig].proceeds!, pay.decimals, 6)} ${pay.symbol} after the fee`}
                    {a.firm && side === "buy" && " · the fee is the maker's: you pay exactly this, plus gas"}
                    {a.ghost && " · veil delivery"}
                    {a.message && ` · "${a.message.slice(0, 200)}"`}
                  </div>
                  <div className="checks">
                    {(() => {
                      // a buyer wants under market, a seller wants over
                      const pct = vsMarket({ market, amount: BigInt(a.amount), tokenDecimals: tok.decimals, price: a.price, payToken: rfq.payToken, payDecimals: pay.decimals, payUsd });
                      if (pct === null) return null;
                      const good = side === "buy" ? pct <= 0 : pct >= 0;
                      return (
                        <span title="Against the token's on-chain DEX price. Reference only.">
                          <Pill tone={Math.abs(pct) < 0.05 ? "muted" : good ? "ok" : "warn"}>{vsLabel(pct)}</Pill>
                        </span>
                      );
                    })()}
                    {a.firm ? (
                      <>
                        {firmChecks[a.firm.sig]?.ok && <Pill tone="ok">ready to settle</Pill>}
                        {makerPill(firmChecks[a.firm.sig]?.signer)}
                        {!fillState(a.firm).off && <Pill tone="info">price holds {fmtLeft(secondsLeft(a.firm, now))}</Pill>}
                        {fillState(a.firm).note && <span className="warn-text small">{fillState(a.firm).note}</span>}
                      </>
                    ) : !checks[contentsOf(a)] ? (
                      <Pill tone="muted">checking…</Pill>
                    ) : (
                      <>
                        <Pill tone={checks[contentsOf(a)].verified ? "ok" : "warn"}>{checks[contentsOf(a)].verified ? "signed by this wallet" : "unverified"}</Pill>
                        {checks[contentsOf(a)].verified && !a.ghost && makerPill(a.from)}
                        {checks[contentsOf(a)].hasFunds === true && <Pill tone="ok">{side === "buy" ? "holds the tokens" : "has the funds"}</Pill>}
                        {checks[contentsOf(a)].hasFunds === false && <Pill tone="warn">{side === "buy" ? "doesn't hold the tokens" : "not enough funds"}</Pill>}
                        {checks[contentsOf(a)].hasFunds === null && a.ghost && <Pill tone="muted">funded after accept</Pill>}
                      </>
                    )}
                  </div>
                </div>
                {a.firm ? (
                  <button
                    className="btn primary sm"
                    disabled={fill.busy || resume.busy || accept.busy || !walletOn || fillState(a.firm).off}
                    title={!walletOn ? "Connect your wallet first" : undefined}
                    onClick={() => fill.run(a)}
                  >
                    {filling?.quoteId === a.q.id ? STEPS[filling.step] : fillState(a.firm).label}
                  </button>
                ) : (
                  <button className="btn primary sm" disabled={accept.busy || fill.busy || (needsWallet && !walletOn)} title={needsWallet && !walletOn ? "Connect your wallet first" : undefined} onClick={() => accept.run(a)}>
                    Accept
                  </button>
                )}
              </div>
            ))}
          </div>
          {filling?.step === "landing" && <p className="muted small">Sent. It usually lands on {chainName(rfq.chainId)} within a minute. You can close this page: it settles completely or not at all.</p>}
          <Err msg={fill.error ?? resume.error} />
          {anyOrdinary && (
            <label className="inline">
              Funding window after accepting
              <select value={fundWindow} onChange={(e) => setFundWindow(Number(e.target.value))}>
                {FUND_WINDOWS.map((w) => (
                  <option key={w.s} value={w.s}>
                    {w.label}
                  </option>
                ))}
              </select>
            </label>
          )}
          <Err msg={accept.error} />
          <button className="btn ghost sm" disabled={cancel.busy} onClick={() => cancel.run()}>
            Cancel the request
          </button>
          <Err msg={cancel.error} />
        </section>
      )}

      {rfq.partial && fills && (fills.deals.length > 0 || rfq.amount) && (
        <section className="card fills">
          <div className="card-head">
            <h2>Fills</h2>
            <span className="muted">
              {rfq.amount
                ? `${fmtAmount(BigInt(fills.filledAmount ?? "0"), tok.decimals, 4)} of ${fmtAmount(rfq.amount, tok.decimals, 4)} ${tok.symbol} filled`
                : `${fills.deals.length} fill${fills.deals.length === 1 ? "" : "s"} so far`}
              {" · "}each fill is its own deal
            </span>
          </div>
          {rfq.amount && (
            <div className="fill-bar" aria-hidden="true">
              <span style={{ width: `${Math.min(100, Number((BigInt(fills.filledAmount ?? "0") * 1000n) / BigInt(rfq.amount)) / 10)}%` }} />
            </div>
          )}
          {fills.deals.length === 0 && <p className="muted small">Take one or more quotes above. Each one settles on its own.</p>}
        </section>
      )}
      {rfq.partial &&
        fills?.escrow &&
        fills.deals.map((d) =>
          d.terms.buyer === d.terms.seller ? (
          <FilledPanel key={d.dealId} dealId={d.dealId} terms={termsFromJson(d.terms)} role={role} chainId={rfq.chainId} tx={d.settleTx ?? null} />
        ) : (
          <DealPanel key={d.dealId} escrow={d.escrow ?? fills.escrow!} dealId={d.dealId} terms={termsFromJson(d.terms)} role={role} ghostKey={role === "seller" ? ghostKey : undefined} rfqId={id} lock={d.lock ?? null} />
        ))}
      {deal && deal.terms.buyer === deal.terms.seller && <FilledPanel dealId={deal.dealId} terms={termsFromJson(deal.terms)} role={role} chainId={rfq.chainId} tx={null} />}
      {deal && deal.escrow && deal.terms.buyer !== deal.terms.seller && (
        <DealPanel
          escrow={deal.escrow}
          dealId={deal.dealId}
          terms={termsFromJson(deal.terms)}
          role={role}
          ghostKey={role === "seller" ? ghostKey : undefined}
          rfqId={id}
          lock={deal.lock ?? null}
        />
      )}
      {deal && !deal.escrow && <p className="err">Trading isn't live yet: the server has no contract address configured.</p>}
      {rfq.status === "accepted" && !deal && !rfq.partial && <p className="muted">Loading deal…</p>}
    </div>
  );
}

export { ApiError };
