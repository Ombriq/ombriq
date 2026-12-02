import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { dropZeros, trimChars, trimEnd } from "../src/text.ts";
import { OtcAgent } from "../src/sdk/client.ts";

describe("text helpers", () => {
  it("trims a trailing run of one character, and nothing else", () => {
    assert.equal(trimEnd("https://x.com//", "/"), "https://x.com");
    assert.equal(trimEnd("https://x.com", "/"), "https://x.com");
    assert.equal(trimEnd("////", "/"), "");
    assert.equal(trimEnd("a".repeat(5) + "/".repeat(100_000) + "b", "/").length, 100_006); // a long run in the middle is left alone, fast
  });

  it("trims quotes from both ends", () => {
    assert.equal(trimChars(`"0xab"`, `"'`), "0xab");
    assert.equal(trimChars(`'"0xab'"`, `"'`), "0xab");
    assert.equal(trimChars("0xab", `"'`), "0xab");
  });

  it("drops zeros after the point only", () => {
    assert.equal(dropZeros("1.500"), "1.5");
    assert.equal(dropZeros("2.00"), "2");
    assert.equal(dropZeros("100"), "100"); // the old /\.?0+$/ turned this into "1"
    assert.equal(dropZeros("0.000120"), "0.00012");
  });
});

describe("SDK paths", () => {
  it("encodes ids from callers, so one can't reach another route", async () => {
    const seen: string[] = [];
    const agent = new OtcAgent({
      apiUrl: "https://desk.example/api/",
      fetch: (async (url: string) => {
        seen.push(url);
        return new Response(JSON.stringify({ id: "x" }), { status: 200, headers: { "content-type": "application/json" } });
      }) as never,
    });
    await (agent as unknown as { api: (m: string, p: string) => Promise<unknown> }).api("GET", "/rfqs/abc_123");
    await (agent as unknown as { api: (m: string, p: string) => Promise<unknown> }).api("GET", "/rfqs/a b?x=1");
    assert.deepEqual(seen, ["https://desk.example/api/rfqs/abc_123", "https://desk.example/api/rfqs/a%20b?x=1"]);
    await assert.rejects((agent as unknown as { api: (m: string, p: string) => Promise<unknown> }).api("GET", "/rfqs/../admin"), /bad API path/);
  });
});
