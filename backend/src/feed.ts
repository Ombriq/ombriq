/**
 * The desk's public feed for community channels: a new request and a settled deal, posted to a Discord channel
 * (a webhook) and/or a Telegram channel (a bot the channel added as admin). Only what the site already shows
 * everyone: side, token, size, pay token, the request's share link and the settlement's receipt. Never a price,
 * an address or anything from an encrypted quote.
 *
 *   FEED_DISCORD_WEBHOOK_URL                       a channel's webhook URL
 *   FEED_TELEGRAM_BOT_TOKEN + FEED_TELEGRAM_CHAT_ID a bot's token and the channel (@name or its numeric id)
 */
import { formatUnits, getAddress, isAddress, type Address } from "viem";
import type { ActivityEvent } from "./activity.ts";
import { trimEnd } from "./text.ts";

export type FeedSend = (text: string) => Promise<void>;

/** The senders the environment configures, as one function; null when none is. */
export function feedFromEnv(env: Record<string, string | undefined>, fetcher: typeof fetch = fetch): FeedSend | null {
  const sends: FeedSend[] = [];
  const discord = env.FEED_DISCORD_WEBHOOK_URL?.trim();
  if (discord) {
    if (!/^https:\/\/(discord\.com|discordapp\.com|ptb\.discord\.com|canary\.discord\.com)\/api\/webhooks\//.test(discord)) throw new Error("FEED_DISCORD_WEBHOOK_URL must be a Discord webhook URL");
    sends.push(async (text) => {
      const r = await fetcher(discord, {
        method: "POST",
        headers: { "content-type": "application/json" },
        // no pings: the feed never mentions anyone
        body: JSON.stringify({ content: text, allowed_mentions: { parse: [] } }),
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) throw new Error(`Discord answered ${r.status}`);
    });
  }
  const tgToken = env.FEED_TELEGRAM_BOT_TOKEN?.trim();
  const tgChat = env.FEED_TELEGRAM_CHAT_ID?.trim();
  if (tgToken || tgChat) {
    if (!tgToken || !/^\d+:[\w-]{30,}$/.test(tgToken)) throw new Error("FEED_TELEGRAM_BOT_TOKEN must be a bot token from BotFather");
    if (!tgChat || !/^(@\w{5,}|-?\d+)$/.test(tgChat)) throw new Error("FEED_TELEGRAM_CHAT_ID must be @channelname or a numeric chat id");
    sends.push(async (text) => {
      const r = await fetcher(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: tgChat, text, disable_notification: false }),
        signal: AbortSignal.timeout(8000),
      });
      if (!r.ok) throw new Error(`Telegram answered ${r.status}`);
    });
  }
  if (!sends.length) return null;
  // every channel gets the line; one failing doesn't stop the others
  return async (text) => {
    const res = await Promise.allSettled(sends.map((s) => s(text)));
    const bad = res.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (bad) throw bad.reason;
  };
}

/** A size for people: 1,250,000 / 12.5 / 0.0042, never more than 4 significant decimals. */
export function amountText(base: string, decimals: number): string {
  const n = Number(formatUnits(BigInt(base), decimals));
  if (n >= 1000) return Math.round(n).toLocaleString("en-US");
  return n.toLocaleString("en-US", { maximumSignificantDigits: 4 });
}

const usdText = (v: number) => `$${Math.round(v).toLocaleString("en-US")}`;

export interface FeedContext {
  site: string;
  /** the chain a request trades on (null when it is gone) */
  chainOf: (rfqId: string) => number | null;
  hyperEvmId: number | null;
  tokenMeta: (a: Address, chainId: number) => Promise<{ symbol: string; decimals: number }>;
}

/** One feed line for an event, or null for the kinds the feed leaves out (quotes sent, deals accepted). */
export async function feedLine(e: ActivityEvent, x: FeedContext): Promise<string | null> {
  if (e.kind !== "posted" && e.kind !== "settled") return null;
  const chainId = x.chainOf(e.rfqId);
  if (chainId === null || !isAddress(e.token) || !isAddress(e.payToken)) return null;
  const stocks = x.hyperEvmId !== null && chainId === x.hyperEvmId;
  const [tok, pay] = await Promise.all([x.tokenMeta(getAddress(e.token), chainId), x.tokenMeta(getAddress(e.payToken), chainId)]);
  const site = trimEnd(x.site, "/");
  const size = e.amount && /^\d+$/.test(e.amount) ? `${amountText(e.amount, tok.decimals)} ${tok.symbol}` : e.sizeUsd ? `~${usdText(e.sizeUsd)} of ${tok.symbol}` : tok.symbol;
  const where = stocks ? " on the stocks desk" : "";
  if (e.kind === "posted") {
    const verb = e.side === "sell" ? "Selling" : "Buying";
    return `${verb} ${size}${where}, paid in ${pay.symbol}. Quotes are encrypted to the requester.\n${site}/rfq/${e.rfqId}`;
  }
  if (!e.tx) return null;
  return `Settled off the book: ${size}, paid in ${pay.symbol}. Both legs swapped atomically on ${stocks ? "HyperEVM" : "Elysium"}.\n${site}/receipt/${e.tx}${stocks ? `?chain=${chainId}` : ""}`;
}

/**
 * Post new desk events to the feed every `everyMs`. Starts after the events already recorded (a restart doesn't
 * repeat the backlog); a failed post is logged and dropped, so one channel being down never blocks the desk.
 */
export function startFeed(
  activity: { since(cursor: number | null, limit?: number): { cursor: number; events: ActivityEvent[] } },
  send: FeedSend,
  x: FeedContext,
  opts: { everyMs?: number; log?: (line: string) => void } = {},
) {
  let cursor = activity.since(null).cursor;
  let busy = false;
  const tick = async () => {
    if (busy) return;
    busy = true;
    try {
      const { cursor: next, events } = activity.since(cursor, 20);
      cursor = next;
      for (const e of events) {
        const line = await feedLine(e, x).catch(() => null);
        if (!line) continue;
        await send(line).catch((err: Error) => opts.log?.(`feed: couldn't post (${err.message.split(/\r?\n/)[0].slice(0, 120)})`));
      }
    } finally {
      busy = false;
    }
  };
  const t = setInterval(() => void tick(), opts.everyMs ?? 15_000);
  t.unref?.();
  return { tick, stop: () => clearInterval(t) };
}
