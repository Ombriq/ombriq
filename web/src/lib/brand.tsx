/** Change the product name here; every page, the logo wordmark and the tab title follow it. */
export const BRAND = {
  name: "Ombriq",
  tagline: "The dark pool for Hyperliquid",
  description: "The dark pool for Hyperliquid: whale-size OTC on Elysium, Hyperliquid's rollup on HyperEVM",
  /** filled in from the server's X_HANDLE and REPO_URL (see main.tsx); empty hides the links */
  x: "",
  xHandle: "",
  github: "",
};

/** A file in the source repository, or null while no public repository is set. */
export const repoFile = (path?: string) => (BRAND.github ? (path ? `${BRAND.github}/blob/main/${path}` : BRAND.github) : null);

/** How people mention the desk in a post: its X handle once set, else its name. */
export const mention = () => BRAND.xHandle || BRAND.name;

/** The MCP server package, served by this site (no GitHub needed). */
export const MCP_VERSION = "0.5.0";
export const mcpPackage = () => `${window.location.origin}/downloads/ombriq-mcp-${MCP_VERSION}.tgz`;

/** The GitHub mark. */
export function GitHubIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
      <path d="M12 .297c-6.63 0-12 5.373-12 12 0 5.303 3.438 9.8 8.205 11.385.6.113.82-.258.82-.577 0-.285-.01-1.04-.015-2.04-3.338.724-4.042-1.61-4.042-1.61C4.422 18.07 3.633 17.7 3.633 17.7c-1.087-.744.084-.729.084-.729 1.205.084 1.838 1.236 1.838 1.236 1.07 1.835 2.809 1.305 3.495.998.108-.776.417-1.305.76-1.605-2.665-.3-5.466-1.332-5.466-5.93 0-1.31.465-2.38 1.235-3.22-.135-.303-.54-1.523.105-3.176 0 0 1.005-.322 3.3 1.23.96-.267 1.98-.399 3-.405 1.02.006 2.04.138 3 .405 2.28-1.552 3.285-1.23 3.285-1.23.645 1.653.24 2.873.12 3.176.765.84 1.23 1.91 1.23 3.22 0 4.61-2.805 5.625-5.475 5.92.42.36.81 1.096.81 2.22 0 1.606-.015 2.896-.015 3.286 0 .315.21.69.825.57C20.565 22.092 24 17.592 24 12.297c0-6.627-5.373-12-12-12" />
    </svg>
  );
}

/** The X (Twitter) logo. */
export function XIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" aria-hidden="true" fill="currentColor">
      <path d="M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 3.24H4.298Z" />
    </svg>
  );
}

/**
 * The platform token, launched on Montra. The server fills these in from its PLATFORM_TOKEN_* settings
 * (see main.tsx), so the launch needs no rebuild:
 *  - address: the token's contract address on Elysium
 *  - montraUrl: its page on Montra
 *  - discountMin: the holding (whole tokens) set in BuyBurnVault.setPlatformToken
 */
export const PLATFORM_TOKEN = {
  symbol: "OMBRIQ",
  address: null as `0x${string}` | null,
  montraUrl: null as string | null,
  discountMin: null as string | null,
};

/**
 * Logo mark ("Room"): a block inside a room whose two corners stand open, one colour on black. The block is
 * the trade; the room is the desk it happens in. Strokes on a 64 grid, so it holds from the 16px tab up.
 * Same mark as backend/scripts/build-brand.mjs (which renders the PNGs).
 */
export function LogoMark({ size = 28 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true" className="logo-mark">
      <path d="M10 22V14a4 4 0 0 1 4-4h36a4 4 0 0 1 4 4v36a4 4 0 0 1-4 4h-8" fill="none" stroke="#8cf7de" strokeWidth="6" strokeLinecap="square" />
      <path d="M22 54h-8a4 4 0 0 1-4-4v-8" fill="none" stroke="#8cf7de" strokeWidth="6" strokeLinecap="square" />
      <rect x="23" y="23" width="18" height="18" rx="2" fill="#8cf7de" />
    </svg>
  );
}

export function Wordmark() {
  return (
    <span className="wordmark">
      <LogoMark />
      <span>{BRAND.name}</span>
    </span>
  );
}
