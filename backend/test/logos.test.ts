import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Resvg } from "@resvg/resvg-js";
import { createLogos, fetchLogo, logoUrl, privateIp, shrink, sniff, type Get } from "../src/logos.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const SVG = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const body = (b: Uint8Array) => (async function* () { yield b; })();
const answer = (status: number, b = PNG, location: string | null = null, length = b.length) => ({ status, location, length, body: body(b) });

describe("token logos", () => {
  it("hands browsers our own URL, never the creator's host", () => {
    assert.equal(logoUrl("0x1111111111111111111111111111111111111111", "https://gateway.example/ipfs/abc"), "/api/logo/0x1111111111111111111111111111111111111111");
    assert.equal(logoUrl("0x1111111111111111111111111111111111111111", "http://gateway.example/x.png"), null);
    assert.equal(logoUrl("0x1111111111111111111111111111111111111111", "javascript:alert(1)"), null);
    assert.equal(logoUrl("nope", "https://gateway.example/x.png"), null);
  });

  it("refuses private, loopback, link-local and metadata addresses", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "192.168.1.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"]) assert.equal(privateIp(ip), true, ip);
    for (const ip of ["1.1.1.1", "104.16.0.1", "2606:4700::1111"]) assert.equal(privateIp(ip), false, ip);
  });

  it("only accepts raster images by their first bytes, never SVG", () => {
    assert.equal(sniff(PNG), "image/png");
    assert.equal(sniff(new Uint8Array([0xff, 0xd8, 0xff, 0xe0])), "image/jpeg");
    assert.equal(sniff(SVG), null);
  });

  it("follows a few https redirects, and refuses http, SVG and oversize answers", async () => {
    const hops: string[] = [];
    const get: Get = async (u) => (hops.push(u.href), u.pathname === "/a" ? answer(302, PNG, "/b") : answer(200));
    assert.equal((await fetchLogo("https://img.example/a", get)).type, "image/png");
    assert.deepEqual(hops, ["https://img.example/a", "https://img.example/b"]);
    await assert.rejects(fetchLogo("https://img.example/a", async () => answer(302, PNG, "http://img.example/b")), /not https/);
    await assert.rejects(fetchLogo("https://img.example/x", async () => answer(200, SVG)), /not a raster image/);
    await assert.rejects(fetchLogo("https://img.example/x", async () => answer(200, PNG, null, 9_000_000)), /too large/);
    await assert.rejects(fetchLogo("https://img.example/x", async () => answer(302, PNG, "/x")), /too many redirects/);
    await assert.rejects(fetchLogo("https://169.254.169.254/latest", async () => answer(200)), /host not public/);
    await assert.rejects(fetchLogo("https://img.example/a", async () => answer(302, PNG, "https://[::1]/x")), /host not public/);
  });

  it("redraws a large logo as a small PNG and leaves small ones alone", () => {
    // a 1000 px grid of randomly coloured squares (it barely compresses): far too big for a 34 px avatar
    let rects = "", seed = 1;
    const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
    for (let y = 0; y < 1000; y += 10) for (let x = 0; x < 1000; x += 10) rects += `<rect x="${x}" y="${y}" width="10" height="10" fill="rgb(${(rnd() * 255) | 0},${(rnd() * 255) | 0},${(rnd() * 255) | 0})"/>`;
    const big = new Uint8Array(new Resvg(`<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000">${rects}</svg>`).render().asPng());
    assert.ok(big.length > 48_000, `test image is ${big.length} bytes`);
    const out = shrink({ type: "image/png", body: big })!;
    assert.equal(out.type, "image/png");
    assert.equal(sniff(out.body), "image/png");
    // the PNG header's width and height: redrawn at 128 px, and smaller than what came in
    const view = new DataView(out.body.buffer, out.body.byteOffset);
    assert.deepEqual([view.getUint32(16), view.getUint32(20)], [128, 128]);
    assert.ok(out.body.length < big.length);
    const small = { type: "image/png", body: PNG };
    assert.equal(shrink(small), small);
  });

  it("fetches each logo once and serves it from cache", async () => {
    logoUrl("0x2222222222222222222222222222222222222222", "https://img.example/two.png");
    let calls = 0;
    const logos = createLogos(async () => (calls++, { type: "image/png", body: PNG }));
    assert.equal((await logos("0x2222222222222222222222222222222222222222"))?.type, "image/png");
    await logos("0x2222222222222222222222222222222222222222");
    assert.equal(calls, 1);
    assert.equal(await logos("0x3333333333333333333333333333333333333333"), null);
  });
});
