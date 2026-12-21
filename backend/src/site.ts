import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { renderIndex, type SiteFacts } from "./seo.ts";
import { extname, join, relative, resolve, sep } from "node:path";
import { promisify } from "node:util";
import { brotliCompress, constants as zlibConstants, gzipSync } from "node:zlib";
import { Hono } from "hono";
import { trimEnd } from "./text.ts";

const brotli = promisify(brotliCompress);

/** Text files worth compressing (images and fonts are compressed already). */
const COMPRESSIBLE = new Set([".html", ".js", ".mjs", ".css", ".svg", ".json", ".txt"]);

/** The encodings a browser's Accept-Encoding takes; one with q=0 is refused, as the header says. */
export function acceptedEncodings(accept: string | null | undefined): Set<string> {
  const ok = new Set<string>();
  for (const part of (accept ?? "").toLowerCase().split(",")) {
    const [name, ...params] = part.split(";").map((s) => s.trim());
    if (!name) continue;
    const q = params.find((p) => p.startsWith("q="));
    if (q && !(Number(q.slice(2)) > 0)) continue;
    ok.add(name);
  }
  return ok;
}

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".json": "application/json",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};

/**
 * Content Security Policy for the web app. Scripts only from our own origin (Vite bundles
 * everything); styles allow inline because React and the wallet modal set style attributes;
 * network calls may go to https/wss because wallets reach their own relays and RPCs.
 * The shielded pool proves in the browser (snarkjs): it compiles WebAssembly ('wasm-unsafe-eval' allows only that,
 * never eval of JavaScript) and runs it in workers it starts from blob: URLs.
 */
const CSP = [
  "default-src 'self'",
  "script-src 'self' 'wasm-unsafe-eval'",
  "worker-src 'self' blob:",
  "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com",
  "font-src 'self' data: https://fonts.gstatic.com",
  "img-src 'self' data: blob: https:",
  "connect-src 'self' https: wss:",
  // dexscreener.com: the live $OMBR chart embedded in the token section
  "frame-src https://verify.walletconnect.com https://verify.walletconnect.org https://secure.walletconnect.com https://secure.walletconnect.org https://keys.coinbase.com https://dexscreener.com",
  "frame-ancestors 'none'",
  "base-uri 'self'",
  "form-action 'self'",
  "object-src 'none'",
].join("; ");

/** Every path the web app has a page for. Keep in step with route() in web/src/App.tsx. */
const PAGES = new Set(["/", "/markets", "/about", "/app", "/otc", "/trade", "/mine", "/how", "/developers", "/security", "/roadmap", "/docs", "/stats", "/refer", "/slippage", "/makers", "/desk", "/bridge", "/stocks", "/otc/stocks", "/swap", "/safe", "/locks", "/shielded"]);
const PAGE_ROUTES = [/^\/bid\/[\w-]+$/, /^\/rfq\/[\w-]+$/, /^\/offer\/[\w-]+$/, /^\/receipt\/0x[0-9a-fA-F]{64}$/];
export const appPath = (path: string) => {
  const p = path.length > 1 ? trimEnd(path, "/") : path;
  return PAGES.has(p) || PAGE_ROUTES.some((r) => r.test(p));
};

/**
 * One public origin: the API under /api, the built web app everywhere else.
 * Unknown paths fall back to index.html so client-side routes (/bid/…, /rfq/…) work on reload; a path the app
 * has no page for gets the app too (it shows "Nothing here."), but with a 404 so search engines skip it.
 */
export function createSite(api: Hono, webDist: string | null, publicUrl = "", facts: SiteFacts = {}) {
  const site = new Hono();

  site.use("*", async (c, next) => {
    await next();
    c.header("x-content-type-options", "nosniff");
    c.header("referrer-policy", "no-referrer");
    c.header("x-frame-options", "DENY");
    c.header("strict-transport-security", "max-age=31536000; includeSubDomains");
    c.header("permissions-policy", "camera=(), microphone=(), geolocation=(), payment=(), usb=()");
    // wallet SDKs (Coinbase, WalletConnect) open popups and need to talk back to us
    c.header("cross-origin-opener-policy", "same-origin-allow-popups");
    c.header("content-security-policy", CSP);
  });

  site.route("/api", api);
  // an unknown API path is a 404 in JSON, never the web app's HTML
  site.all("/api/*", (c) => c.json({ error: "not found" }, 404));

  // files for crawlers, written from the site's own origin
  const originOf = (url: string) => trimEnd(publicUrl, "/") || new URL(url).origin;
  const text = (body: string, type = "text/plain; charset=utf-8") => new Response(body, { headers: { "content-type": type, "cache-control": "public, max-age=3600" } });
  site.get("/robots.txt", (c) =>
    // request and quote pages are someone's private deal: nothing there for a search engine
    // (the API's own description, the SDK and health stay readable: llms.txt points agents at them)
    text(`User-agent: *\nAllow: /\nAllow: /api/openapi.json\nAllow: /api/sdk/\nAllow: /api/health\nDisallow: /api/\nDisallow: /bid/\nDisallow: /offer/\nDisallow: /mine\n\nSitemap: ${originOf(c.req.url)}/sitemap.xml\n`),
  );
  site.get("/sitemap.xml", (c) => {
    const o = originOf(c.req.url);
    const urls = [...PAGES].filter((p) => p !== "/about" && p !== "/mine").map((p) => `  <url><loc>${o}${p === "/" ? "/" : p}</loc></url>`);
    return text(`<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${urls.join("\n")}\n</urlset>\n`, "application/xml; charset=utf-8");
  });
  site.get("/.well-known/security.txt", (c) => {
    const o = originOf(c.req.url);
    const expires = new Date(Date.now() + 365 * 86_400_000).toISOString().replace(/\.\d+Z$/, "Z");
    const contact = facts.repoUrl ? `${trimEnd(facts.repoUrl, "/")}/security/advisories/new` : `${o}/security`;
    const lines = [`Contact: ${contact}`, ...(facts.xHandle ? [`Contact: https://x.com/${facts.xHandle}`] : []), `Expires: ${expires}`, `Policy: ${o}/security`, `Preferred-Languages: en, id`, `Canonical: ${o}/.well-known/security.txt`];
    return text(lines.join("\n") + "\n");
  });
  site.get("/llms.txt", (c) => {
    const o = originOf(c.req.url);
    const n = facts.productName ?? "Ombriq";
    return text(
      [
        `# ${n}`,
        "",
        `> The dark pool for Hyperliquid: an OTC desk on Elysium (Hyperliquid's rollup on HyperEVM, chain id 99901). Quotes are encrypted to the requester's key, and an escrow with no admin swaps both legs atomically.`,
        "",
        "## Pages",
        `- [How it works](${o}/how): from request to settlement in four steps`,
        `- [Security](${o}/security): who controls what, read live from the chain`,
        `- [Docs](${o}/docs): fees, contracts, the privacy model and every feature`,
        `- [Markets](${o}/markets): the tokens and tokenized stocks the desk trades`,
        `- [Developers](${o}/developers): the MCP server, the SDK and the API`,
        "",
        "## For agents",
        `- [OpenAPI](${o}/api/openapi.json): every route, described`,
        `- [JavaScript SDK](${o}/api/sdk/ombriq.mjs)`,
        `- [Health and network facts](${o}/api/health)`,
        ...(facts.repoUrl ? ["", "## Source", `- [${facts.repoUrl.replace(/^https:\/\//, "")}](${facts.repoUrl})`] : []),
        "",
      ].join("\n"),
      "text/markdown; charset=utf-8",
    );
  });

  const root = webDist ? resolve(webDist) : null;
  if (!root || !existsSync(join(root, "index.html"))) {
    site.get("/", (c) => c.text("API is running at /api. Web app not built."));
    return site;
  }
  // Read per request (it is tiny) so a rebuilt dist never serves a stale index pointing at deleted assets.
  // Every file the build contains, by its URL path, listed once at start. A request can only ever name one of
  // these: a URL never becomes a path on disk, so nothing outside the build folder can be reached.
  const files = new Map<string, string>();
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) files.set("/" + relative(root, full).split(sep).join("/"), full);
    }
  };
  walk(root);
  const index = (path: string) => renderIndex(readFileSync(join(root, "index.html"), "utf8"), path, trimEnd(publicUrl, "/"), facts);

  // Compressed copies of the text files. The app's main bundle is 1.5 MB raw and about 0.37 MB in brotli, and
  // on a slow line that is the difference between the page working and showing its bare fallback for a minute.
  // gzip is made on first ask (milliseconds), brotli in the background after start (slower to make, smaller).
  const packed = new Map<string, { gzip?: Buffer; br?: Buffer }>();
  const worth = (full: string) => COMPRESSIBLE.has(extname(full)) && statSync(full).size >= 1024;
  void (async () => {
    // the biggest first: that's the app's own bundle and stylesheet, which every page loads
    const todo = [...files].filter(([, full]) => worth(full)).sort((a, b) => statSync(b[1]).size - statSync(a[1]).size);
    for (const [rel, full] of todo) {
      try {
        const raw = readFileSync(full);
        const br = await brotli(raw, { params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 11, [zlibConstants.BROTLI_PARAM_SIZE_HINT]: raw.length } });
        packed.set(rel, { ...packed.get(rel), br });
      } catch {
        // served as gzip or raw instead
      }
    }
  })();
  /** The body for `rel` in the encoding the browser takes, and that encoding (null = as it is). */
  const bodyFor = (rel: string, full: string, accept: string | undefined): { body: Buffer; encoding: "br" | "gzip" | null } => {
    const raw = readFileSync(full);
    if (!COMPRESSIBLE.has(extname(full)) || raw.length < 1024) return { body: raw, encoding: null };
    const takes = acceptedEncodings(accept);
    const have = packed.get(rel) ?? {};
    if (takes.has("br") && have.br) return { body: have.br, encoding: "br" };
    if (!takes.has("gzip")) return { body: raw, encoding: null };
    const gz = have.gzip ?? gzipSync(raw, { level: 9 });
    if (!have.gzip) packed.set(rel, { ...have, gzip: gz });
    return { body: gz, encoding: "gzip" };
  };
  /** The app's HTML (made per request, a few kB), gzipped when the browser takes it. */
  const htmlBody = (text: string, accept: string | undefined): { body: Buffer; encoding: "gzip" | null } =>
    acceptedEncodings(accept).has("gzip") ? { body: gzipSync(Buffer.from(text)), encoding: "gzip" } : { body: Buffer.from(text), encoding: null };

  site.get("*", (c) => {
    let rel: string;
    try {
      rel = decodeURIComponent(new URL(c.req.url).pathname);
    } catch {
      return c.text("bad request", 400); // malformed percent-encoding
    }
    const file = files.get(rel);
    if (file) {
      const immutable = rel.startsWith("/assets/"); // hashed filenames from vite
      const { body, encoding } = bodyFor(rel, file, c.req.header("accept-encoding"));
      return c.body(new Uint8Array(body), 200, {
        "content-type": TYPES[extname(file)] ?? "application/octet-stream",
        "cache-control": immutable ? "public, max-age=31536000, immutable" : "public, max-age=300",
        ...(COMPRESSIBLE.has(extname(file)) ? { vary: "accept-encoding" } : {}),
        ...(encoding ? { "content-encoding": encoding } : {}),
      });
    }
    let html = index(rel);
    // a deal receipt previews as its own share card on X and elsewhere
    const rx = /^\/receipt\/(0x[0-9a-fA-F]{64})\/?$/.exec(rel);
    if (rx) {
      const origin = trimEnd(publicUrl, "/") || new URL(c.req.url).origin;
      // ?chain=999: settled on the HyperEVM stocks desk
      const he = new URL(c.req.url).searchParams.get("chain") === "999";
      const card = `${origin}/api/receipts/${rx[1]}/card.png${he ? "?chainId=999" : ""}`;
      const title = "Settled off the book on Ombriq";
      const desc = he
        ? "One fixed price, zero slippage, both legs swapped atomically on HyperEVM, next to the stock's own book on Hyperliquid."
        : "One fixed price, zero slippage, both legs swapped atomically on Elysium. See how it compares with a DEX market order.";
      html = html
        .replace(/<title>[^<]*<\/title>/, `<title>${title}</title>`)
        .replace(/(<meta property="og:title" content=")[^"]*/, `$1${title}`)
        .replace(/(<meta name="twitter:title" content=")[^"]*/, `$1${title}`)
        .replace(/(<meta property="og:description" content=")[^"]*/, `$1${desc}`)
        .replace(/(<meta name="twitter:description" content=")[^"]*/, `$1${desc}`)
        .replace(/(<meta property="og:url" content=")[^"]*/, `$1${origin}${rel}${he ? "?chain=999" : ""}`)
        .replace(/(<meta property="og:image" content=")[^"]*/, `$1${card}`)
        .replace(/(<meta name="twitter:image" content=")[^"]*/, `$1${card}`);
    }
    // a live request's share link previews as its own card (size and token, never a price)
    const bx = /^\/rfq\/([\w-]{6,64})\/?$/.exec(rel);
    if (bx) {
      const origin = trimEnd(publicUrl, "/") || new URL(c.req.url).origin;
      const card = `${origin}/api/rfqs/${bx[1]}/card.png`;
      const title = "Live OTC request on Ombriq";
      const desc = "Quote it with an encrypted price. Only the requester can read it, and both legs swap atomically through an escrow with no admin key.";
      html = html
        .replace(/<title>[^<]*<\/title>/, `<title>${title}</title>`)
        .replace(/(<meta property="og:title" content=")[^"]*/, `$1${title}`)
        .replace(/(<meta name="twitter:title" content=")[^"]*/, `$1${title}`)
        .replace(/(<meta property="og:description" content=")[^"]*/, `$1${desc}`)
        .replace(/(<meta name="twitter:description" content=")[^"]*/, `$1${desc}`)
        .replace(/(<meta property="og:url" content=")[^"]*/, `$1${origin}${rel}`)
        .replace(/(<meta property="og:image" content=")[^"]*/, `$1${card}`)
        .replace(/(<meta name="twitter:image" content=")[^"]*/, `$1${card}`);
    }
    const page = htmlBody(html, c.req.header("accept-encoding"));
    return c.body(new Uint8Array(page.body), appPath(rel) ? 200 : 404, {
      "content-type": TYPES[".html"],
      "cache-control": "no-cache",
      vary: "accept-encoding",
      ...(page.encoding ? { "content-encoding": page.encoding } : {}),
    });
  });

  return site;
}
