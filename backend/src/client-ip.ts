import { BlockList, isIP } from "node:net";

/**
 * Cloudflare's edge addresses, as it publishes them (https://www.cloudflare.com/ips-v4 and /ips-v6, read
 * 2026-12-13). A request whose proxy peer is one of these came through Cloudflare, which puts the visitor's own
 * address in CF-Connecting-IP.
 */
const CLOUDFLARE_V4 = [
  "173.245.48.0/20",
  "103.21.244.0/22",
  "103.22.200.0/22",
  "103.31.4.0/22",
  "141.101.64.0/18",
  "108.162.192.0/18",
  "190.93.240.0/20",
  "188.114.96.0/20",
  "197.234.240.0/22",
  "198.41.128.0/17",
  "162.158.0.0/15",
  "104.16.0.0/13",
  "104.24.0.0/14",
  "172.64.0.0/13",
  "131.0.72.0/22",
];
const CLOUDFLARE_V6 = ["2400:cb00::/32", "2606:4700::/32", "2803:f800::/32", "2405:b500::/32", "2405:8100::/32", "2a06:98c0::/29", "2c0f:f248::/32"];

const cloudflare = new BlockList();
for (const c of CLOUDFLARE_V4) {
  const [net, bits] = c.split("/");
  cloudflare.addSubnet(net!, Number(bits), "ipv4");
}
for (const c of CLOUDFLARE_V6) {
  const [net, bits] = c.split("/");
  cloudflare.addSubnet(net!, Number(bits), "ipv6");
}

/** Is `ip` one of Cloudflare's edge addresses? (an IPv4 address written as IPv6, ::ffff:a.b.c.d, counts too) */
export function isCloudflare(ip: string): boolean {
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  if (v4) return cloudflare.check(v4, "ipv4");
  const kind = isIP(ip);
  return kind === 4 ? cloudflare.check(ip, "ipv4") : kind === 6 ? cloudflare.check(ip, "ipv6") : false;
}

/**
 * The visitor's address, for rate limits. The proxy in front (Traefik) names its peer in X-Real-IP, else as the
 * LAST X-Forwarded-For entry (the first entries are whatever the client sent, so they can't be trusted). When
 * that peer is Cloudflare, the visitor is whoever Cloudflare says in CF-Connecting-IP; from anyone else that
 * header is ignored, so it can't be used to pose as someone else.
 */
export function clientIp(header: (name: string) => string | undefined): string {
  const peer = header("x-real-ip")?.trim() || header("x-forwarded-for")?.split(",").pop()?.trim() || "local";
  if (isCloudflare(peer)) {
    const visitor = header("cf-connecting-ip")?.trim();
    if (visitor && isIP(visitor)) return visitor;
  }
  return peer;
}
