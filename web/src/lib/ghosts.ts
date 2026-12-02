import { getAddress, type Address, type Hex } from "viem";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

/**
 * One-time wallets made for ghost swaps, kept in this browser only (localStorage). Each holds its own key: losing
 * the browser's storage loses the key, so the page offers to export it.
 */
export interface SavedGhost {
  address: Address;
  key: Hex;
  createdAt: number;
  /** tokens this ghost has bought or held, to show its balances */
  tokens: Address[];
  label?: string;
}

const KEY = "ombriq.ghostswaps";

function read(): SavedGhost[] {
  try {
    const v = JSON.parse(localStorage.getItem(KEY) ?? "[]");
    return Array.isArray(v) ? v.filter((g) => g && typeof g.key === "string" && /^0x[0-9a-fA-F]{64}$/.test(g.key)) : [];
  } catch {
    return [];
  }
}

function write(list: SavedGhost[]) {
  localStorage.setItem(KEY, JSON.stringify(list.slice(0, 100)));
}

export const ghosts = {
  list: read,
  create(): SavedGhost {
    const key = generatePrivateKey();
    const g: SavedGhost = { address: privateKeyToAccount(key).address, key, createdAt: Date.now(), tokens: [] };
    // saved before anything is sent to it, so the key is never lost
    write([g, ...read()]);
    return g;
  },
  remember(address: Address, token: Address) {
    const list = read();
    const g = list.find((x) => x.address.toLowerCase() === address.toLowerCase());
    if (!g) return;
    const t = getAddress(token);
    if (!g.tokens.some((x) => x.toLowerCase() === t.toLowerCase())) g.tokens.push(t);
    write(list);
  },
  remove(address: Address) {
    write(read().filter((g) => g.address.toLowerCase() !== address.toLowerCase()));
  },
};
