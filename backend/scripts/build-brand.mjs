// Render every brand image from one SVG mark: the logo tiles, the token coin, the listing logos and the
// link-preview image (og.png). Re-run after changing the mark, the name or the tagline:
//   node scripts/build-brand.mjs
//
// The mark ("Room"): a block inside a room whose two corners stand open, mint on black.
// Strokes on a 64 grid, so it holds up from the 16px tab to a 1024px token image. Same mark as web/src/lib/brand.tsx.
import { Resvg } from "@resvg/resvg-js";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = (p) => fileURLToPath(new URL(p, import.meta.url));
const FONTS = ["fonts/Geist-Regular.ttf", "fonts/Geist-Medium.ttf", "fonts/Geist-Bold.ttf", "fonts/GeistMono-Medium.ttf"].map((f) => here(`../assets/${f}`));
const NAME = process.env.BRAND_NAME ?? "ombriq";
const LINE = process.env.BRAND_LINE ?? "Whale-size OTC that bots never see. Zero slippage, settled atomically.";
const SITE = process.env.BRAND_SITE ?? "ombriq.com";

const ACCENT = "#8cf7de";
const BG = "#060708";
/** The mark on a 64-unit grid. */
export const MARK = `<path d="M10 22V14a4 4 0 0 1 4-4h36a4 4 0 0 1 4 4v36a4 4 0 0 1-4 4h-8" fill="none" stroke="#8cf7de" stroke-width="6" stroke-linecap="square"/><path d="M22 54h-8a4 4 0 0 1-4-4v-8" fill="none" stroke="#8cf7de" stroke-width="6" stroke-linecap="square"/><rect x="23" y="23" width="18" height="18" rx="2" fill="#8cf7de"/>`;
/** Logo tile: the mark on black (listings and avatars crop it to a circle; the mark survives that). */
const tile = (size) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64"><rect width="64" height="64" fill="${BG}"/><g transform="translate(32 32) scale(0.62) translate(-32 -32)">${MARK}</g></svg>`;
/** Token image: a black coin with a faint mint glow and rim, the mark in the middle. */
const coin = (size) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64"><defs><radialGradient id="g" cx="0.5" cy="0.42" r="0.6"><stop offset="0" stop-color="#103a32"/><stop offset="1" stop-color="${BG}"/></radialGradient></defs><circle cx="32" cy="32" r="31.5" fill="url(#g)"/><circle cx="32" cy="32" r="30" fill="none" stroke="${ACCENT}" stroke-opacity="0.35" stroke-width="0.8"/><g transform="translate(32 32) scale(0.56) translate(-32 -32)">${MARK}</g></svg>`;

/** App icon: the logo tile with rounded corners, for package stores and bundle icons. */
const appIcon = (size) =>
  `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 64 64"><rect width="64" height="64" rx="14" fill="${BG}"/><rect x="0.5" y="0.5" width="63" height="63" rx="13.5" fill="none" stroke="${ACCENT}" stroke-opacity="0.18"/><g transform="translate(32 32) scale(0.62) translate(-32 -32)">${MARK}</g></svg>`;

const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;");

/** The elizaOS plugin's banner, in the same language as the link preview. */
const banner = () => `<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="640" viewBox="0 0 1280 640">
  <defs>
    <radialGradient id="bglow" cx="0.9" cy="0.1" r="0.8">
      <stop offset="0" stop-color="#0f5a4b" stop-opacity="0.55"/>
      <stop offset="1" stop-color="${BG}" stop-opacity="0"/>
    </radialGradient>
    <pattern id="bgrid" width="40" height="40" patternUnits="userSpaceOnUse">
      <path d="M40 0H0V40" fill="none" stroke="#ffffff" stroke-opacity="0.035"/>
    </pattern>
  </defs>
  <rect width="1280" height="640" fill="${BG}"/>
  <rect width="1280" height="640" fill="url(#bgrid)"/>
  <rect width="1280" height="640" fill="url(#bglow)"/>
  <g transform="translate(80 76) scale(0.9)">${MARK}</g>
  <text x="150" y="122" font-family="Geist" font-weight="700" font-size="42" fill="#f2f5f4">${esc(NAME)}</text>
  <text x="84" y="248" font-family="Geist Mono" font-weight="500" font-size="22" fill="#6f7d78">Plugin for elizaOS</text>
  <text x="80" y="350" font-family="Geist" font-weight="700" font-size="96" letter-spacing="-3" fill="#f2f5f4">The dark pool</text>
  <text x="80" y="452" font-family="Geist" font-weight="700" font-size="96" letter-spacing="-3" fill="${ACCENT}">for your agent.</text>
  <text x="84" y="512" font-family="Geist" font-weight="400" font-size="26" fill="#8a9893">OTC requests, encrypted quotes and atomic settlement on Elysium, from a chat.</text>
  <text x="84" y="584" font-family="Geist Mono" font-weight="500" font-size="20" fill="#6f7d78">plugin-ombriq · ${esc(SITE)}</text>
</svg>`;
const og = () => `<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630">
  <defs>
    <radialGradient id="glow" cx="0.92" cy="1" r="0.75">
      <stop offset="0" stop-color="#0f5a4b" stop-opacity="0.6"/>
      <stop offset="1" stop-color="${BG}" stop-opacity="0"/>
    </radialGradient>
    <pattern id="grid" width="40" height="40" patternUnits="userSpaceOnUse">
      <path d="M40 0H0V40" fill="none" stroke="#ffffff" stroke-opacity="0.035"/>
    </pattern>
  </defs>
  <rect width="1200" height="630" fill="${BG}"/>
  <rect width="1200" height="630" fill="url(#grid)"/>
  <rect width="1200" height="630" fill="url(#glow)"/>
  <g transform="translate(86 62) scale(0.86)">${MARK}</g>
  <text x="152" y="105" font-family="Geist" font-weight="700" font-size="40" fill="#f2f5f4">${esc(NAME)}</text>
  <text x="1110" y="103" text-anchor="end" font-family="Geist Mono" font-weight="500" font-size="22" fill="#6f7d78">${esc(SITE)}</text>
  <text x="84" y="292" font-family="Geist" font-weight="700" font-size="118" letter-spacing="-4" fill="#f2f5f4">The dark pool</text>
  <text x="84" y="410" font-family="Geist" font-weight="700" font-size="118" letter-spacing="-4" fill="${ACCENT}">for Hyperliquid.</text>
  <text x="88" y="466" font-family="Geist" font-weight="400" font-size="27" fill="#8a9893">${esc(LINE)}</text>
  <path d="${flat()}" fill="none" stroke="${ACCENT}" stroke-opacity="0.55" stroke-width="2"/>
  <line x1="842" y1="512" x2="842" y2="584" stroke="${ACCENT}" stroke-opacity="0.35" stroke-dasharray="3 5"/>
  <circle cx="842" cy="${FLAT_Y}" r="7" fill="${ACCENT}"/>
  <circle cx="842" cy="${FLAT_Y}" r="16" fill="none" stroke="${ACCENT}" stroke-opacity="0.4"/>
  <text x="866" y="526" font-family="Geist Mono" font-weight="500" font-size="19" fill="#f2f5f4">2,500,000 KNTQ filled</text>
  <text x="866" y="552" font-family="Geist Mono" font-weight="500" font-size="19" fill="#6f7d78">price impact 0.00%</text>
</svg>`;
/** A price line that barely moves: the chart while a block fills off-book. */
const FLAT_Y = 572;
function flat() {
  let d = "", seed = 7;
  for (let x = 0; x <= 1200; x += 12) {
    seed = (seed * 9301 + 49297) % 233280;
    const y = FLAT_Y + (seed / 233280 - 0.5) * 7;
    d += `${x ? "L" : "M"}${x} ${y.toFixed(1)}`;
  }
  return d;
}

const render = (svg, width) => new Resvg(svg, { fitTo: { mode: "width", value: width }, font: { fontFiles: FONTS, loadSystemFonts: false, defaultFontFamily: "Geist" } }).render().asPng();
const out = (rel, png) => {
  const p = here(rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, png);
  console.log("wrote", rel, png.length, "bytes");
};

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  out("../assets/ombriq-logo-400.png", render(tile(400), 400));
  out("../../web/public/brand/ombriq-logo-400.png", render(tile(400), 400));
  out("../../web/public/brand/ombriq-logo-1024.png", render(tile(1024), 1024));
  out("../../web/public/brand/ombriq-token-1024.png", render(coin(1024), 1024));
  out("../../listing-kit/ombriq-logo-250.png", render(tile(250), 250));
  out("../../listing-kit/ombriq-logo-512.png", render(tile(512), 512));
  // the packages: the MCP bundle's icon and the elizaOS plugin's logo and banner
  out("../../packages/ombriq-mcp/mcpb/icon.png", render(appIcon(512), 512));
  out("../../packages/plugin-ombriq/images/logo.png", render(appIcon(400), 400));
  out("../../packages/plugin-ombriq/images/banner.png", render(banner(), 1280));
  const ogPng = render(og(), 1200);
  out("../../web/public/brand/og.png", ogPng);
  // Link previews (Discord, X, Telegram) cache the image by its URL, so a new image needs a new URL:
  // stamp index.html's og:image and twitter:image with a hash of the picture.
  const v = createHash("sha256").update(ogPng).digest("hex").slice(0, 10);
  const index = here("../../web/index.html");
  const html = readFileSync(index, "utf8");
  const stamped = html.replace(/(<meta (?:property="og:image"|name="twitter:image") content="\/brand\/og\.png)(?:\?v=[0-9a-f]+)?"/g, `$1?v=${v}"`);
  if (stamped !== html) writeFileSync(index, stamped);
  console.log("og.png version", v);
}
