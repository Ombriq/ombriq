import { useEffect, useState } from "react";
import { zeroAddress, type Address } from "viem";
import { api } from "./api.ts";
import { PLATFORM_TOKEN } from "./brand.tsx";
import { bundledLogo } from "./tokens.ts";

/** What a deal can be paid in: native HYPE, KNTQ, or the platform token (once the server takes it; its fee is burned). */
export type PaySymbol = "HYPE" | "KNTQ" | "PLATFORM";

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

/** Veil delivery (gasless relayed deposit) works only for deals paid in HYPE or KNTQ. */
export function ghostPayable(payToken: Address, kntq: Address | null | undefined): boolean {
  return payToken === zeroAddress || (!!kntq && payToken.toLowerCase() === kntq.toLowerCase());
}

/** Why the veil-delivery button is off on a deal paid in the platform token. */
export const NO_GHOST_PAY = () => `Veil delivery works for deals paid in HYPE or KNTQ. On a deal paid in $${PLATFORM_TOKEN.symbol}, deliver from your wallet.`;

export const PAY_TITLE: Record<PaySymbol, string | undefined> = {
  HYPE: "Native HYPE on Elysium: a flat 2% fee",
  KNTQ: "Kinetiq's KNTQ: a flat 2% fee",
  get PLATFORM() {
    return `Pay in $${PLATFORM_TOKEN.symbol}: a flat 1.5% fee, burned on settlement`;
  },
};
