import type { Address } from "viem";
import { PLATFORM_TOKEN } from "./brand.tsx";

/**
 * Tokens we know by address on Elysium (chain 99901). Every address was read on chain: the stock tokens are
 * Montra quote assets (wrapped xStocks with 18 decimals and EIP-2612 permit; EQX tokenized stocks with 8).
 * Logos are bundled with the site under /public/tokens (each token's own published logo, 128px), so showing a token never calls a
 * third-party server. The platform token joins the list once the server reports its address (see main.tsx).
 */
export type TokenIcon = {
  bg: string;
  fg?: string;
  /** 24×24 SVG path */
  path?: string;
  /** image under /public */
  img?: string;
  /** short ticker drawn as text */
  text?: string;
  /** hand-drawn marks for brands not in Simple Icons */
  mark?: "microsoft" | "amazon";
};
export type KnownToken = { symbol: string; name: string; address: Address; kind: "stock" | "etf" | "crypto" | "pay"; icon: TokenIcon; decimals?: number };

/** Tradeable markets shown across the site (any ERC-20 still works by address). */
export const MARKETS: KnownToken[] = [
  { symbol: "KNTQ", name: "Kinetiq", address: "0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0", kind: "crypto", icon: { img: "/tokens/kntq.png", bg: "#0b0d0e" }, decimals: 18 },
  { symbol: "MONTRA", name: "Montra", address: "0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327", kind: "crypto", icon: { img: "/tokens/montra.png", bg: "#0b0d0e" }, decimals: 18 },
  { symbol: "LiquidV", name: "LiquidV", address: "0xd12609Ddb1CD18280C7C14fB2CB5091CFEa37f2D", kind: "crypto", icon: { img: "/tokens/liquidv.png", bg: "#0b0d0e" }, decimals: 18 },
  { symbol: "BLOB", name: "Blob", address: "0x547A2a9C5AF6E4372EAD794e80EaF3F42dbBaaaC", kind: "crypto", icon: { img: "/tokens/blob.png", bg: "#0b0d0e" }, decimals: 18 },
  { symbol: "NUM", name: "Numpay", address: "0xE9C952CD198Ff412113a465D34Ff2C233F6F4ca1", kind: "crypto", icon: { img: "/tokens/num.png", bg: "#0b0d0e" }, decimals: 18 },
  { symbol: "wNVDAx", name: "NVIDIA xStock", address: "0x11265018bF2d5a99fb71EFaE73aD670203C1dF44", kind: "stock", icon: { img: "/tokens/wnvdax.png", bg: "#0b0d0e" }, decimals: 18 },
  { symbol: "EQTSLA", name: "Tesla (EQX)", address: "0x7559191F12413d122493Fe43dE6d0B4544C6579F", kind: "stock", icon: { img: "/tokens/eqtsla.png", bg: "#0b0d0e" }, decimals: 8 },
  { symbol: "wSPYx", name: "S&P 500 xStock", address: "0x437c847644ff22Cbcf0eA56896aA25504Aad93b4", kind: "etf", icon: { img: "/tokens/wspyx.png", bg: "#0b0d0e" }, decimals: 18 },
  { symbol: "wQQQx", name: "Nasdaq 100 xStock", address: "0x9039Ebd84eE2a0e198EB265E692390762995872C", kind: "etf", icon: { img: "/tokens/wqqqx.png", bg: "#0b0d0e" }, decimals: 18 },
  { symbol: "EQSPCX", name: "SPCX (EQX)", address: "0x8264c91CedFE6CC078116083d5a3e198c16B1898", kind: "stock", icon: { img: "/tokens/eqspcx.png", bg: "#0b0d0e" }, decimals: 8 },
  { symbol: "EQANT", name: "ANT (EQX)", address: "0x529F5B123D6782f0A09f59587Bc87D86aDC65652", kind: "stock", icon: { img: "/tokens/eqant.png", bg: "#0b0d0e" }, decimals: 8 },
];

/** Payment tokens: native HYPE and KNTQ (the platform token is added once it is live). */
export const PAY_TOKENS: KnownToken[] = [
  { symbol: "HYPE", name: "HYPE", address: "0x0000000000000000000000000000000000000000", kind: "pay", icon: { img: "/tokens/hype.png", bg: "#0b0d0e" }, decimals: 18 },
  { symbol: "KNTQ", name: "Kinetiq", address: "0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0", kind: "pay", icon: { img: "/tokens/kntq.png", bg: "#0b0d0e" }, decimals: 18 },
];

/** The platform token's entry, once the server has reported its address. */
export function platformKnown(): KnownToken | null {
  const a = PLATFORM_TOKEN.address;
  return a ? { symbol: PLATFORM_TOKEN.symbol, name: PLATFORM_TOKEN.symbol, address: a, kind: "crypto", icon: { img: "/brand/ombriq-token-1024.png", bg: "#1a120c" }, decimals: 18 } : null;
}

/** Markets with the platform token first once it is live. */
export function allMarkets(): KnownToken[] {
  const p = platformKnown();
  return p ? [p, ...MARKETS] : MARKETS;
}

const BY_ADDRESS = new Map([...PAY_TOKENS, ...MARKETS].map((t) => [t.address.toLowerCase(), t]));

export function knownToken(address: string | undefined | null): KnownToken | undefined {
  if (!address) return undefined;
  const p = platformKnown();
  if (p && p.address.toLowerCase() === address.toLowerCase()) return p;
  return BY_ADDRESS.get(address.toLowerCase());
}

export function market(symbol: string): KnownToken {
  const t = allMarkets().find((m) => m.symbol === symbol);
  if (!t) throw new Error(`unknown market ${symbol}`);
  return t;
}

/** The bundled logo for a listed token, by symbol or address; undefined when we don't ship one. */
export function bundledLogo(symbol?: string | null, address?: string | null): string | undefined {
  const byAddr = knownToken(address);
  if (byAddr?.icon.img) return byAddr.icon.img;
  if (!symbol) return undefined;
  const s = symbol.toLowerCase();
  return [...MARKETS, ...PAY_TOKENS].find((t) => t.symbol.toLowerCase() === s && t.icon.img)?.icon.img;
}
