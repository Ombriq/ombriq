import { useEffect, useState } from "react";
import { zeroAddress, type Address } from "viem";
import { api } from "./api.ts";
import { PLATFORM_TOKEN } from "./brand.tsx";
import { isHyperEvm, type DeskInfo } from "./chain.ts";
import { bundledLogo } from "./tokens.ts";

/**
 * What a deal can be paid in. Elysium: native HYPE, KNTQ, or the platform token (its fee is burned). HyperEVM
 * (stocks): native HYPE, USDC, or KNTQ at the discounted fee.
 */
export type PaySymbol = "HYPE" | "KNTQ" | "USDC" | "PLATFORM";

/** The HyperEVM stocks desk's pay choices. */
export const HYPEREVM_PAY: PaySymbol[] = ["HYPE", "USDC", "KNTQ"];

/** The name to show for a pay choice ("PLATFORM" shows the token's own symbol). */
export const payLabel = (p: PaySymbol | string) => (p === "PLATFORM" ? PLATFORM_TOKEN.symbol : p);

/** The logo for a pay choice: HYPE and KNTQ from the bundled set, the platform token from the brand images. */
export const payLogo = (p: PaySymbol | string) => (p === "PLATFORM" ? "/brand/ombriq-token-1024.png" : bundledLogo(p));

let platform: Promise<Address | null> | null = null;

/** The platform token's address when paying in it is switched on (the server lists it in payTokens), else null. */
export function platformPayToken(): Promise<Address | null> {
  return (platform ??= api.config().then(
    (c) => c.payTokens?.find((p) => p.feeBurned)?.address ?? null,
    () => {
      platform = null;
      return null;
    },
  ));
}

/**
 * The pay options to show: `base`, plus the platform token when the server accepts it, except when the token
 * being traded is the platform token itself (a deal can't pay in the token it trades), and without KNTQ when
 * KNTQ is what is being traded.
 */
export function usePayOptions(base: readonly ("HYPE" | "KNTQ")[], token?: string | null): { options: PaySymbol[]; platform: Address | null } {
  const [addr, setAddr] = useState<Address | null>(null);
  const [kntq, setKntq] = useState<Address | null>(null);
  useEffect(() => {
    let alive = true;
    void platformPayToken().then((a) => alive && setAddr(a));
    api.config().then((c) => alive && setKntq(c.kntq), () => {});
    return () => {
      alive = false;
    };
  }, []);
  const t = token?.toLowerCase();
  const tradingPlatform = !!addr && t === addr.toLowerCase();
  const tradingKntq = !!kntq && t === kntq.toLowerCase();
  const list: PaySymbol[] = base.filter((b) => !(b === "KNTQ" && tradingKntq));
  return { options: addr && !tradingPlatform ? [...list, "PLATFORM"] : list, platform: addr };
}

/** Falls back to HYPE when the chosen currency stops being on offer (e.g. the token became the pay token). */
export function useKeepPayValid(pay: PaySymbol, options: PaySymbol[], setPay: (p: PaySymbol) => void) {
  const key = options.join();
  useEffect(() => {
    if (!options.includes(pay)) setPay("HYPE");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [pay, key]);
}

/**
 * The relayer fee a veil delivery pays on this desk, in the deal's pay token, or null when its relayer doesn't
 * take that token (it takes HYPE and KNTQ on Elysium, HYPE and USDC on HyperEVM).
 */
export function relayerMinFee(payToken: Address, desk: DeskInfo | null | undefined): bigint | null {
  const r = desk?.relayer;
  if (!r) return null;
  if (payToken === zeroAddress) return BigInt(r.minFee.hype);
  const sym = desk.payTokens.find((t) => t.address.toLowerCase() === payToken.toLowerCase())?.symbol.toLowerCase();
  const fee = sym === "kntq" ? r.minFee.kntq : sym === "usdc" ? r.minFee.usdc : undefined;
  return fee === undefined ? null : BigInt(fee);
}

/** Veil delivery (gasless relayed deposit) works only for deals paid in a token the desk's relayer takes as its fee. */
export function ghostPayable(payToken: Address, desk: DeskInfo | null | undefined): boolean {
  return relayerMinFee(payToken, desk) !== null;
}

/** Why the veil-delivery button is off for this pay token. */
export const NO_GHOST_PAY = (desk?: DeskInfo | null) =>
  isHyperEvm(desk?.chainId)
    ? "Veil delivery works for deals paid in HYPE or USDC. On a deal paid in KNTQ, deliver from your wallet."
    : `Veil delivery works for deals paid in HYPE or KNTQ. On a deal paid in $${PLATFORM_TOKEN.symbol}, deliver from your wallet.`;

export const PAY_TITLE: Record<PaySymbol, string | undefined> = {
  HYPE: "Native HYPE on Elysium: a flat 2% fee",
  KNTQ: "Kinetiq's KNTQ: a flat 2% fee",
  USDC: "USDC on HyperEVM: a flat 2% fee",
  get PLATFORM() {
    return `Pay in $${PLATFORM_TOKEN.symbol}: a flat 1.5% fee, burned on settlement`;
  },
};

/** The hover text for a pay choice on a desk's chain. */
export function payTitle(p: PaySymbol, chainId?: number | null): string | undefined {
  if (!isHyperEvm(chainId)) return PAY_TITLE[p];
  return p === "HYPE" ? "Native HYPE on HyperEVM: a flat 2% fee" : p === "USDC" ? "USDC on HyperEVM: a flat 2% fee" : p === "KNTQ" ? "Kinetiq's KNTQ on HyperEVM: a discounted 1.5% fee" : undefined;
}
