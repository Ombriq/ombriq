import assert from "node:assert/strict";
import { it } from "node:test";
import { clientIp, isCloudflare } from "../src/client-ip.ts";

const from = (h: Record<string, string>) => (n: string) => h[n];

it("knows Cloudflare's edge addresses, in IPv4, IPv6 and IPv4-mapped IPv6", () => {
  for (const ip of ["104.16.0.1", "172.71.255.254", "162.158.10.20", "2606:4700::1", "2a06:98c7:ffff::1", "::ffff:104.16.0.1"]) assert.ok(isCloudflare(ip), ip);
  for (const ip of ["2.24.205.219", "8.8.8.8", "104.32.0.1", "2001:db8::1", "local", "", "not an ip"]) assert.ok(!isCloudflare(ip), ip);
});

it("takes the visitor from CF-Connecting-IP only when the proxy's peer is Cloudflare", () => {
  // through Cloudflare: Traefik's peer is a Cloudflare edge, which names the visitor
  assert.equal(clientIp(from({ "x-real-ip": "162.158.10.20", "cf-connecting-ip": "36.80.1.2" })), "36.80.1.2");
  assert.equal(clientIp(from({ "x-forwarded-for": "1.1.1.1, 2606:4700::6810:1", "cf-connecting-ip": "2001:448a::5" })), "2001:448a::5");
  // straight to the server: a CF-Connecting-IP the visitor wrote themselves is ignored
  assert.equal(clientIp(from({ "x-real-ip": "36.80.1.2", "cf-connecting-ip": "9.9.9.9" })), "36.80.1.2");
  // from Cloudflare but with no usable visitor header: the edge itself
  assert.equal(clientIp(from({ "x-real-ip": "162.158.10.20", "cf-connecting-ip": "garbage" })), "162.158.10.20");
  // as before: X-Real-IP, else the last X-Forwarded-For entry, else "local"
  assert.equal(clientIp(from({ "x-forwarded-for": "6.6.6.6, 36.80.1.2" })), "36.80.1.2");
  assert.equal(clientIp(from({})), "local");
});
