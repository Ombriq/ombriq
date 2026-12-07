import { useEffect, useState } from "react";
import { getAddress, isAddress, type Address } from "viem";
import { useAccount } from "wagmi";
import { balanceOfAsset } from "./chain.ts";
import { everyRefresh } from "./market.ts";

/**
 * Forms that fill themselves in from the connected wallet and live prices. A field is filled until the user types in
 * it; from then on it is theirs.
 */

/** The wallet connected in the header (null when none). */
export function useConnected(): Address | null {
  const { address } = useAccount();
  return address ? getAddress(address) : null;
}

/** What `who` holds of `asset` (address(0) = HYPE) on Elysium or, with chainId, HyperEVM; kept fresh. null = not known. */
export function useHeld(asset: Address | null | undefined, who: string | null | undefined, chainId?: number | null): bigint | null {
  const [v, setV] = useState<bigint | null>(null);
  useEffect(() => {
    setV(null);
    if (!asset || !who || !isAddress(who)) return;
    let alive = true;
    const stop = everyRefresh(
      () =>
        void balanceOfAsset(asset, getAddress(who), chainId).then(
          (b) => alive && setV(b),
          () => {},
        ),
    );
    return () => {
      alive = false;
      stop();
    };
  }, [asset, who, chainId]);
  return v;
}

/**
 * Put `suggestion` into a field (through `set`) whenever it changes, until `typed` says the user wrote there.
 * With `clear`, a suggestion that goes away (another token picked, one the wallet doesn't hold) empties the field
 * rather than leaving the last one standing.
 */
export function useFill(suggestion: string | null, typed: boolean, set: (v: string) => void, clear = false) {
  useEffect(() => {
    if (typed) return;
    if (suggestion !== null) set(suggestion);
    else if (clear) set("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [suggestion, typed]);
}
