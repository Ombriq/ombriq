import { useEffect, useState } from "react";
import type { Hex } from "viem";
import { api, type DealReceipt } from "../lib/api.ts";
import { explorerAddr, explorerTx, isHyperEvm, tokenInfo, type Terms, type TokenInfo } from "../lib/chain.ts";
import { fmtAmount, Link, Pill, short } from "../lib/ui.tsx";

/** A filled firm quote: the deal settled in one transaction, so there is nothing left to do but show it. */
export function FilledPanel({ dealId, terms, role, chainId, tx }: { dealId: Hex; terms: Terms; role: "buyer" | "seller"; chainId?: number; tx: Hex | null }) {
  const [tok, setTok] = useState<TokenInfo | null>(null);
  const [pay, setPay] = useState<TokenInfo | null>(null);
  const [rec, setRec] = useState<DealReceipt | null>(null);
  useEffect(() => {
    let alive = true;
    tokenInfo(terms.token, chainId).then((t) => alive && setTok(t), () => {});
    tokenInfo(terms.payToken, chainId).then((t) => alive && setPay(t), () => {});
    const receipt = (h: Hex) => api.receipt(h, isHyperEvm(chainId) ? chainId : undefined);
    (tx ? receipt(tx) : api.dealReceipt(dealId).then((x) => receipt(x.txHash))).then((r) => alive && setRec(r), () => {});
    return () => {
      alive = false;
    };
    // the deal id is the hash of the terms
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [dealId, tx, chainId]);
  const hash = tx ?? rec?.txHash ?? null;
  const tokens = tok ? `${fmtAmount(terms.amount, tok.decimals)} ${tok.symbol}` : "…";
  const price = pay ? `${fmtAmount(terms.price, pay.decimals)} ${pay.symbol}` : "…";
  const proceeds = pay && rec ? `${fmtAmount(rec.sellerProceeds, pay.decimals, 6)} ${pay.symbol}` : null;
  return (
    <section className="card">
      <div className="card-head">
        <h2>Filled</h2>
        <Pill tone="ok">settled</Pill>
      </div>
      <div className="swap">
        <div>
          <span className="muted">You {role === "buyer" ? "paid" : "sold"}</span>
          <strong>{role === "buyer" ? price : tokens}</strong>
        </div>
        <span className="arrow">⇄</span>
        <div>
          <span className="muted">You received</span>
          <strong>{role === "buyer" ? tokens : (proceeds ?? price)}</strong>
          {role === "seller" && proceeds && <span className="muted small">{price} minus the fee</span>}
        </div>
      </div>
      <p className="muted small">
        One transaction settled both sides through the escrow
        {rec?.fill && (
          <>
            {" "}and sent {role === "buyer" ? "the tokens" : "the payment"} to{" "}
            <a href={explorerAddr(rec.fill.to, chainId)} target="_blank" rel="noreferrer" className="mono">
              {short(rec.fill.to)}
            </a>
          </>
        )}
        . Nothing is left to do.
      </p>
      {hash && (
        <p className="small">
          <Link to={`/receipt/${hash}${isHyperEvm(chainId) ? `?chain=${chainId}` : ""}`}>Open the receipt</Link>{" "}
          <a href={explorerTx(hash, chainId)} target="_blank" rel="noreferrer" className="mono muted">
            {short(hash)} ↗
          </a>
        </p>
      )}
    </section>
  );
}
