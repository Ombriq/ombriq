/**
 * Links out to a pool for small trades. The desk never routes these swaps: the user trades on Montra
 * (Uniswap v4 pools on Elysium) directly, from their own wallet. Big size belongs on the desk (no slippage).
 */
export function swapUrl(token: string, kind: "stock" | "etf" | "crypto" | "pay" = "crypto") {
  // a Montra launch has its own page with its pool; quote assets (stocks, KNTQ) trade from the swap page
  return kind === "crypto" ? `https://montramarkets.xyz/token/${token.toLowerCase()}` : "https://montramarkets.xyz/swap";
}
