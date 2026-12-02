import { stringToHex, type Address, type PublicClient } from "viem";
import { MontraRegistryAbi } from "./abi/Montra.ts";
import { ELYSIUM_ADDRESSES } from "./elysium.ts";

/**
 * Montra's addresses the desk uses, read from Montra's registry (never typed in): the LaunchRouter that ghost
 * swaps trade through, the LaunchLens that reads a launch's pool, and the Uniswap v4 PoolManager all its pools live in. Re-read every hour; the last good answer
 * is kept if a read fails.
 */
export interface MontraAddresses {
  registry: Address;
  router: Address | null;
  lens: Address | null;
  poolManager: Address | null;
}

export function montraAddresses(client: PublicClient, refreshMs = 3_600_000) {
  let current: MontraAddresses = { registry: ELYSIUM_ADDRESSES.montraRegistry, router: null, lens: null, poolManager: null };
  const get = (key: string) =>
    client.readContract({ address: ELYSIUM_ADDRESSES.montraRegistry, abi: MontraRegistryAbi, functionName: "get", args: [stringToHex(key, { size: 32 })] });
  const refresh = async () => {
    try {
      const [router, lens, poolManager] = await Promise.all([get("router"), get("lens"), get("poolManager")]);
      current = { registry: ELYSIUM_ADDRESSES.montraRegistry, router, lens, poolManager };
    } catch (e) {
      console.warn(`montra registry: ${((e as Error).message ?? String(e)).split("\n")[0].slice(0, 200)}`);
    }
  };
  const ready = refresh();
  setInterval(refresh, refreshMs).unref();
  return { ready, current: () => current };
}
