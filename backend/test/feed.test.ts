import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { zeroAddress, type Address } from "viem";
import type { ActivityEvent } from "../src/activity.ts";
import { amountText, feedFromEnv, feedLine, startFeed, type FeedContext } from "../src/feed.ts";

const STOCK = "0xa8ddb5Cd96b5222AFe198316E9A57CAA642850D5" as Address;
const USDC = "0xb88339CB7199b77E23DB6E890353E22632Ba630f" as Address;
const OMBR = "0x6e50368e79439d13dEcc03206736FEB89f4436C9" as Address;
const TX = `0x${"ab".repeat(32)}`;

const ctx: FeedContext = {
  site: "https://ombriq.com/",
  chainOf: (id) => (id === "he" ? 999 : id === "gone" ? null : 99901),
  hyperEvmId: 999,
  tokenMeta: async (a) =>
    a === STOCK ? { symbol: "wNVDAx", decimals: 18 } : a === USDC ? { symbol: "USDC", decimals: 6 } : a === OMBR ? { symbol: "OMBR", decimals: 18 } : { symbol: "HYPE", decimals: 18 },
};

const ev = (e: Partial<ActivityEvent>): ActivityEvent => ({
  id: 1,
  kind: "posted",
  rfqId: "he",
  side: "buy",
  token: STOCK,
  payToken: USDC,
  amount: null,
  sizeUsd: 50_000,
  tx: null,
  dealId: null,
  at: 1,
  ...e,
});

describe("community feed", () => {
  it("posts a new request with its size, pay token and share link, never a price", async () => {
    assert.equal(
      await feedLine(ev({}), ctx),
      "Buying ~$50,000 of wNVDAx on the stocks desk, paid in USDC. Quotes are encrypted to the requester.\nhttps://ombriq.com/rfq/he",
    );
    assert.equal(
      await feedLine(ev({ rfqId: "l2", side: "sell", token: OMBR, payToken: zeroAddress, amount: (1_250_000n * 10n ** 18n).toString(), sizeUsd: null }), ctx),
      "Selling 1,250,000 OMBR, paid in HYPE. Quotes are encrypted to the requester.\nhttps://ombriq.com/rfq/l2",
    );
  });

  it("posts a settled deal with its receipt, on the right chain", async () => {
    assert.equal(
      await feedLine(ev({ kind: "settled", amount: (5n * 10n ** 18n).toString(), sizeUsd: null, tx: TX }), ctx),
      `Settled off the book: 5 wNVDAx, paid in USDC. Both legs swapped atomically on HyperEVM.\nhttps://ombriq.com/receipt/${TX}?chain=999`,
    );
  });

  it("leaves out quotes, acceptances and requests that are gone", async () => {
    assert.equal(await feedLine(ev({ kind: "answered" }), ctx), null);
    assert.equal(await feedLine(ev({ kind: "accepted" }), ctx), null);
    assert.equal(await feedLine(ev({ rfqId: "gone" }), ctx), null);
    assert.equal(await feedLine(ev({ kind: "settled", tx: null }), ctx), null);
  });

  it("formats sizes for people", () => {
    assert.equal(amountText((1_234_567n * 10n ** 17n).toString(), 18), "123,457");
    assert.equal(amountText("12500000", 6), "12.5");
    assert.equal(amountText("4200000000000000", 18), "0.0042");
  });

  it("only takes real Discord webhooks and Telegram bot settings", () => {
    assert.equal(feedFromEnv({}), null);
    assert.throws(() => feedFromEnv({ FEED_DISCORD_WEBHOOK_URL: "https://evil.example/api/webhooks/1/x" }), /Discord webhook/);
    assert.throws(() => feedFromEnv({ FEED_TELEGRAM_BOT_TOKEN: "123:short", FEED_TELEGRAM_CHAT_ID: "@ombriq" }), /bot token/);
    assert.throws(() => feedFromEnv({ FEED_TELEGRAM_BOT_TOKEN: `123456:${"a".repeat(35)}` }), /CHAT_ID/);
  });

  it("sends to every channel, without pings", async () => {
    const calls: { url: string; body: Record<string, unknown> }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(String(init.body)) });
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const send = feedFromEnv(
      { FEED_DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/1/abc", FEED_TELEGRAM_BOT_TOKEN: `123456:${"a".repeat(35)}`, FEED_TELEGRAM_CHAT_ID: "@ombriqtrade" },
      fetcher,
    )!;
    await send("hello");
    assert.equal(calls.length, 2);
    assert.deepEqual(calls[0].body, { content: "hello", allowed_mentions: { parse: [] } });
    assert.match(calls[1].url, /^https:\/\/api\.telegram\.org\/bot123456:a+\/sendMessage$/);
    assert.equal(calls[1].body.chat_id, "@ombriqtrade");
  });

  it("starts after the backlog and posts each new event once", async () => {
    let rows: ActivityEvent[] = [ev({ id: 1 })];
    const activity = {
      since(cursor: number | null) {
        const top = rows.length ? rows[rows.length - 1].id : 0;
        if (cursor === null) return { cursor: top, events: [] };
        return { cursor: top, events: rows.filter((r) => r.id > cursor) };
      },
    };
    const sent: string[] = [];
    const f = startFeed(activity, async (t) => void sent.push(t), ctx, { everyMs: 60_000 });
    await f.tick();
    assert.equal(sent.length, 0); // the event from before the start isn't repeated
    rows = [...rows, ev({ id: 2, rfqId: "he" }), ev({ id: 3, kind: "answered" })];
    await f.tick();
    await f.tick();
    f.stop();
    assert.equal(sent.length, 1);
    assert.match(sent[0], /^Buying ~\$50,000 of wNVDAx on the stocks desk/);
  });
});
