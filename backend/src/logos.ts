/**
 * Token logos, served from our own origin. Montra launch images live on Montra, IPFS gateways or wherever the
 * creator pointed them. Loading those straight in visitors' browsers would hand every gateway the visitor's IP,
 * and the URL is chosen by whoever launched the token. So the API never gives browsers those URLs. It gives
 * /api/logo/<address>, and the server fetches the image once, checks it and caches it.
 *
 * What the fetch accepts:
 *  - only https;
 *  - only hosts that resolve to public addresses (no loopback, private, link-local or metadata ranges), checked
 *    at connect time so a host can't pass the check and then rebind;
 *  - at most 3 redirects, each one checked again;
 *  - at most 8 MB fetched; anything over 48 KB is redrawn as a 128 px PNG before it's cached or served, so a
 *    creator's 3 MB upload costs visitors a few KB and the cache stays small;
 *  - only raster images recognised by their first bytes (PNG, JPEG, GIF, WebP, AVIF). SVG is refused, since it
 *    can carry script.
 * Served with nosniff and a CSP that allows nothing, so even a mislabelled file can't run on our origin.
 */
import dns from "node:dns";
import https from "node:https";
import { isIP } from "node:net";
import { Resvg } from "@resvg/resvg-js";
import { getAddress, type Address } from "viem";

const MAX_BYTES = 8_000_000;
/** logos up to this size are served as they are; larger ones are redrawn at SIZE px */
const SMALL = 48_000;
const SIZE = 128;
const sources = new Map<string, string>();

/** Record where a token's logo lives and return the URL browsers should use; null when there's no usable image. */
export function logoUrl(address: Address | string, raw: unknown): string | null {
  if (typeof raw !== "string" || !/^https:\/\/[^\s"'<>]+$/.test(raw)) return null;
  let a: Address;
  try {
    a = getAddress(address);
    new URL(raw);
  } catch {
    return null;
  }
  if (sources.size > 5000) sources.clear();
  sources.set(a.toLowerCase(), raw);
  return `/api/logo/${a}`;
}

export const logoSource = (address: string) => sources.get(address.toLowerCase()) ?? null;

/** True for addresses a server must never be made to fetch from. */
export function privateIp(ip: string): boolean {
  const v = isIP(ip);
  if (v === 4) {
    const [a, b] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 198 && (b === 18 || b === 19)) || a >= 224;
  }
  if (v === 6) {
    const s = ip.toLowerCase();
    if (s === "::" || s === "::1") return true;
    const m = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (m) return privateIp(m[1]);
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(s);
  }
  return true;
}

/** What kind of raster image these bytes start with, or null. */
export function sniff(b: Uint8Array): string | null {
  const at = (i: number, ...xs: number[]) => xs.every((x, k) => b[i + k] === x);
  if (at(0, 0x89, 0x50, 0x4e, 0x47)) return "image/png";
  if (at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (at(0, 0x47, 0x49, 0x46, 0x38)) return "image/gif";
  if (at(0, 0x52, 0x49, 0x46, 0x46) && at(8, 0x57, 0x45, 0x42, 0x50)) return "image/webp";
  if (at(4, 0x66, 0x74, 0x79, 0x70) && (at(8, 0x61, 0x76, 0x69, 0x66) || at(8, 0x61, 0x76, 0x69, 0x73))) return "image/avif";
  return null;
}

/** One HTTP GET: status, the Location header, the declared length and the body. */
export type Get = (url: URL) => Promise<{ status: number; location: string | null; length: number; body: AsyncIterable<Uint8Array> }>;

/** DNS lookup that refuses private addresses at connect time, so a host can't pass a check and then rebind. */
const safeLookup = ((host: string, opts: { all?: boolean }, cb: (e: Error | null, a?: unknown, f?: number) => void) => {
  dns.lookup(host, { all: true }, (err, addrs) => {
    if (err) return cb(err);
    if (!addrs.length || addrs.some((a) => privateIp(a.address))) return cb(new Error("host not public"));
    if (opts?.all) cb(null, addrs);
    else cb(null, addrs[0].address, addrs[0].family);
  });
}) as unknown as typeof dns.lookup;

const defaultGet: Get = (url) =>
  new Promise((resolve, reject) => {
    const req = https.get(url, { lookup: safeLookup, headers: { accept: "image/*", "user-agent": "logo-fetch" }, timeout: 8000 }, (res) => {
      resolve({ status: res.statusCode ?? 0, location: (res.headers.location as string | undefined) ?? null, length: Number(res.headers["content-length"] ?? 0), body: res });
    });
    req.on("timeout", () => req.destroy(new Error("timed out")));
    req.on("error", reject);
  });

/** Fetch one image under the rules above. Throws with a short reason when it isn't acceptable. */
export async function fetchLogo(url: string, get: Get = defaultGet): Promise<{ type: string; body: Uint8Array }> {
  let u = new URL(url);
  for (let hop = 0; hop <= 3; hop++) {
    if (u.protocol !== "https:") throw new Error("not https");
    // an IP literal skips DNS (and so the connect-time lookup check): judge it here
    const host = u.hostname.startsWith("[") ? u.hostname.slice(1, -1) : u.hostname;
    if (isIP(host) && privateIp(host)) throw new Error("host not public");
    const r = await get(u);
    if (r.status >= 300 && r.status < 400) {
      if (!r.location) throw new Error("redirect without location");
      u = new URL(r.location, u);
      continue;
    }
    if (r.status !== 200) throw new Error(`answered ${r.status}`);
    if (r.length > MAX_BYTES) throw new Error("too large");
    const chunks: Uint8Array[] = [];
    let size = 0;
    for await (const c of r.body) {
      size += c.length;
      if (size > MAX_BYTES) throw new Error("too large");
      chunks.push(c);
    }
    const body = new Uint8Array(size);
    let o = 0;
    for (const c of chunks) {
      body.set(c, o);
      o += c.length;
    }
    const type = sniff(body);
    if (!type) throw new Error("not a raster image");
    return { type, body };
  }
  throw new Error("too many redirects");
}

/** A large logo redrawn as a SIZE px PNG (covering the square, like an avatar); small ones pass through. */
export function shrink(img: { type: string; body: Uint8Array }): { type: string; body: Uint8Array } | null {
  if (img.body.length <= SMALL) return img;
  try {
    const href = `data:${img.type};base64,${Buffer.from(img.body).toString("base64")}`;
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${SIZE}" height="${SIZE}"><image width="${SIZE}" height="${SIZE}" preserveAspectRatio="xMidYMid slice" xlink:href="${href}"/></svg>`;
    const png = new Resvg(svg, { fitTo: { mode: "width", value: SIZE } }).render().asPng();
    return { type: "image/png", body: new Uint8Array(png) };
  } catch {
    // a format the renderer can't draw (AVIF): serve it as it is if it isn't huge
    return img.body.length <= 2_000_000 ? img : null;
  }
}

/** Cached logos: a day for hits, ten minutes for failures; concurrent misses share one fetch. */
export function createLogos(fetcher = fetchLogo, nowMs = () => Date.now()) {
  const cache = new Map<string, { at: number; p: Promise<{ type: string; body: Uint8Array } | null> }>();
  return function get(address: string): Promise<{ type: string; body: Uint8Array } | null> {
    const key = address.toLowerCase();
    const src = logoSource(key);
    if (!src) return Promise.resolve(null);
    const hit = cache.get(key);
    if (hit) {
      const ttl = 86_400_000;
      if (nowMs() - hit.at < ttl) return hit.p;
    }
    if (cache.size > 2000) cache.clear();
    const p = fetcher(src).then(shrink).catch(() => null);
    const entry = { at: nowMs(), p };
    cache.set(key, entry);
    void p.then((v) => {
      // retry failures sooner than successes
      if (v === null && cache.get(key) === entry) entry.at = nowMs() - 86_400_000 + 600_000;
    });
    return p;
  };
}
export type Logos = ReturnType<typeof createLogos>;
