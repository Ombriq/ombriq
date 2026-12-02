/**
 * Ombriq plugin for elizaOS: a private OTC desk on Elysium (Hyperliquid's rollup on HyperEVM) for your agent.
 *
 * The agent can list open blocks, post a sealed bid or listing, answer someone else's block with a
 * encrypted quote, read the offers on its own blocks, accept one, deposit its side and check the deal.
 * Everything goes through the Ombriq SDK: offers are encrypted and decrypted on this machine, the
 * server only ever sees ciphertext, and settlement is one transaction through an escrow with no admin.
 *
 * Settings (character `settings`/`secrets` or environment):
 *   OMBRIQ_PRIVATE_KEY  optional; a dedicated wallet. Without it, deposits return unsigned transactions.
 *   OMBRIQ_MAX_USD      hard cap per block the agent may post or accept, in USD (default 1000)
 *   OMBRIQ_API          the desk's API, e.g. https://<site>/api (default http://localhost:8787/api)
 *   OMBRIQ_RPC_URL      optional Elysium RPC override (default: the desk's own /api/rpc, which carries sends through Elysium's inbox)
 *   OMBRIQ_STATE        where the keys to the agent's blocks and offers are kept (default ~/.ombriq/eliza-state.json)
 *
 * Only type imports from @elizaos/core, so the plugin carries no runtime dependency on a core version.
 */
import { homedir } from "node:os";
import { join } from "node:path";
import type { Action, ActionResult, HandlerCallback, HandlerOptions, IAgentRuntime, Memory, Plugin, State } from "@elizaos/core";
import { getAddress, isAddress, type Hex } from "viem";
import { OtcAgent } from "../../../backend/src/sdk/client.ts";
import { FileStore } from "../../../backend/src/sdk/file-store.ts";

const DEFAULT_API = "http://localhost:8787/api";
const DEFAULT_MAX_USD = 1000;
const PAY = ["HYPE", "KNTQ", "PLATFORM"] as const;
type Pay = (typeof PAY)[number];

// ─────────────────────────── settings and the SDK client ───────────────────────────

/** A setting by its OMBRIQ_* name, from the agent's settings or the environment; blank counts as unset. */
function setting(runtime: IAgentRuntime, key: string): string | undefined {
  const v = runtime.getSetting(key) ?? process.env[key];
  return v === null || v === undefined || v === "" ? undefined : String(v);
}

/** Where the agent's keys live by default. */
const defaultState = () => join(homedir(), ".ombriq", "eliza-state.json");

const agents = new WeakMap<IAgentRuntime, OtcAgent>();

/** One SDK client per agent runtime. Exported for tests. */
export function ombriqFor(runtime: IAgentRuntime): OtcAgent {
  let a = agents.get(runtime);
  if (!a) {
    const key = setting(runtime, "OMBRIQ_PRIVATE_KEY");
    if (key && !/^0x[0-9a-fA-F]{64}$/.test(key)) throw new Error("OMBRIQ_PRIVATE_KEY must be a 0x-prefixed 64-hex private key");
    a = new OtcAgent({
      apiUrl: setting(runtime, "OMBRIQ_API") ?? DEFAULT_API,
      privateKey: key as Hex | undefined,
      rpcUrl: setting(runtime, "OMBRIQ_RPC_URL"),
      store: new FileStore(setting(runtime, "OMBRIQ_STATE") ?? defaultState()),
    });
    agents.set(runtime, a);
  }
  return a;
}

function maxUsd(runtime: IAgentRuntime): number {
  const n = Number(setting(runtime, "OMBRIQ_MAX_USD") ?? DEFAULT_MAX_USD);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_MAX_USD;
}

type MarketRow = { symbol: string; address: string; name?: string };

/** "wNVDAx", "kntq", "$OMBRIQ" or a 0x address → checksummed address. */
async function resolveToken(otc: OtcAgent, token: string): Promise<{ address: `0x${string}`; symbol: string }> {
  const t = token.trim().replace(/^\$/, "");
  if (isAddress(t)) return { address: getAddress(t), symbol: t };
  const markets = await otc.get<MarketRow[]>("/markets");
  const m = markets.find((x) => x.symbol.toUpperCase() === t.toUpperCase());
  if (!m) throw new Error(`Unknown token "${token}". Use one of ${markets.map((x) => x.symbol).join(", ")} or paste its 0x address.`);
  return { address: getAddress(m.address), symbol: m.symbol };
}

/** USD value of `amount` whole units of what a deal is paid in. null when there's no price. */
async function payToUsd(otc: OtcAgent, pay: string, amount: number): Promise<number | null> {
  const health = await otc.config();
  if (pay === "HYPE" || pay === "KNTQ") {
    if (!health.kntq) return null;
    // KNTQ's market answer carries both quote prices (from Hyperliquid, via Montra)
    const m = await otc.get<{ hypeUsd?: number | null; kntqUsd?: number | null }>(`/token/${health.kntq}/market`).catch(() => null);
    const usd = pay === "HYPE" ? m?.hypeUsd : m?.kntqUsd;
    return usd ? amount * usd : null;
  }
  const platform = health.payTokens?.find((p) => p.feeBurned)?.address;
  if (!platform) return null;
  const m = await otc.get<{ priceUsd: number | null }>(`/token/${platform}/market`).catch(() => null);
  return m?.priceUsd ? amount * m.priceUsd : null;
}

// ─────────────────────────── action plumbing ───────────────────────────

type Params = Record<string, unknown>;
const params = (options: unknown): Params => ((options as HandlerOptions | undefined)?.parameters ?? {}) as Params;
const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v.replace(/[,$\s]/g, "")) : undefined);

async function reply(callback: HandlerCallback | undefined, text: string, action: string, data?: Record<string, unknown>): Promise<ActionResult> {
  await callback?.({ text, actions: [action] });
  return { success: true, text, data: data as ActionResult["data"] };
}
async function fail(callback: HandlerCallback | undefined, text: string, action: string): Promise<ActionResult> {
  await callback?.({ text, actions: [action] });
  return { success: false, text, error: text };
}

/** Wraps a handler: settings errors and SDK errors become a plain reply instead of a crash. */
function run(name: string, fn: (otc: OtcAgent, p: Params, runtime: IAgentRuntime) => Promise<{ text: string; data?: Record<string, unknown> }>): Action["handler"] {
  return async (runtime: IAgentRuntime, _message: Memory, _state?: State, options?: unknown, callback?: HandlerCallback) => {
    try {
      const out = await fn(ombriqFor(runtime), params(options), runtime);
      return reply(callback, out.text, name, out.data);
    } catch (e) {
      return fail(callback, `Ombriq: ${(e as Error).message}`, name);
    }
  };
}

const always = async () => true;
const left = (s: number) => (s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` : `${Math.max(0, Math.floor(s / 60))}m`);

// ─────────────────────────── actions ───────────────────────────

export const listBlocks: Action = {
  name: "OMBRIQ_LIST_BLOCKS",
  similes: ["OMBRIQ_OPEN_BLOCKS", "LIST_OTC_BLOCKS", "OTC_ORDER_BOOK"],
  description: "List open OTC blocks on Ombriq (Elysium): buy bids and sell listings for crypto, tokenized stocks and other tokens. Prices are sealed, so it shows size, side, pay token and time left.",
  routingHint: "user asks what is open / for sale / wanted on Ombriq or the OTC desk -> OMBRIQ_LIST_BLOCKS",
  parameters: [{ name: "token", description: "Optional symbol (wNVDAx, EQTSLA, KNTQ) or 0x address to filter by", required: false, schema: { type: "string" } }],
  validate: always,
  handler: run("OMBRIQ_LIST_BLOCKS", async (otc, p) => {
    const want = str(p.token)?.replace(/^\$/, "").toUpperCase();
    const rows = (await otc.listBids()).filter((b) => b.secondsLeft > 0 && (!want || b.symbol?.toUpperCase() === want || b.token.toUpperCase() === want));
    if (!rows.length) return { text: want ? `No open blocks for ${want} right now.` : "No open blocks on Ombriq right now.", data: { blocks: [] } };
    const lines = rows.slice(0, 15).map(
      (b) => `• ${b.side === "sell" ? "SELL" : "BUY"} ${b.amount ? `${b.amount} ` : "a USD-sized block of "}${b.symbol ?? b.token} for ${b.payWith} · ${b.offers} encrypted quote(s) · ${left(b.secondsLeft)} left · id ${b.bidId}`,
    );
    return { text: `Open blocks on Ombriq (prices are encrypted):\n${lines.join("\n")}`, data: { blocks: rows } };
  }),
  examples: [
    [
      { name: "{{user}}", content: { text: "What OTC blocks are open on Ombriq?" } },
      { name: "{{agent}}", content: { text: "Open blocks on Ombriq (prices are encrypted): …", actions: ["OMBRIQ_LIST_BLOCKS"] } },
    ],
  ],
};

export const postBlock: Action = {
  name: "OMBRIQ_POST_BLOCK",
  similes: ["OMBRIQ_POST_BID", "OMBRIQ_LIST_FOR_SALE", "POST_OTC_BID", "SELL_PRIVATELY"],
  description:
    "Post a sealed OTC block on Ombriq. side=buy posts a bid (size in USD or tokens) and sellers answer with encrypted prices; side=sell lists tokens and buyers answer. Free to post. Capped by OMBRIQ_MAX_USD.",
  routingHint: "user wants to buy or sell a block privately / OTC on Ombriq -> OMBRIQ_POST_BLOCK; don't use for DEX swaps",
  parameters: [
    { name: "side", description: "buy (post a bid) or sell (list tokens)", required: true, schema: { type: "string", enum: ["buy", "sell"] } },
    { name: "token", description: "Token symbol (wNVDAx, EQTSLA, KNTQ…) or 0x address", required: true, schema: { type: "string" } },
    { name: "sizeUsd", description: "Buy only: size in USD (use this or amount)", required: false, schema: { type: "number" } },
    { name: "amount", description: "Size in whole tokens (required to sell)", required: false, schema: { type: "string" } },
    { name: "payWith", description: "What the buyer pays in", required: false, schema: { type: "string", enum: [...PAY], default: "KNTQ" } },
    { name: "replyMinutes", description: "How long answers are accepted, 15 to 1440 minutes", required: false, schema: { type: "number", default: 60 } },
  ],
  validate: always,
  handler: run("OMBRIQ_POST_BLOCK", async (otc, p, runtime) => {
    const side = str(p.side) === "sell" ? "sell" : "buy";
    const tok = await resolveToken(otc, str(p.token) ?? "");
    const payWith = (str(p.payWith)?.toUpperCase() ?? "KNTQ") as Pay;
    if (!PAY.includes(payWith)) throw new Error("payWith must be HYPE, KNTQ or PLATFORM");
    const replyMinutes = Math.min(1440, Math.max(15, Math.round(num(p.replyMinutes) ?? 60)));
    const amount = str(p.amount)?.replace(/,/g, "");
    const sizeUsd = num(p.sizeUsd);
    const cap = maxUsd(runtime);
    // the cap: a USD size directly, a token amount at its market price
    let usd = side === "buy" && !amount ? sizeUsd : undefined;
    if (amount) {
      const m = await otc.get<{ priceUsd: number | null }>(`/token/${tok.address}/market`).catch(() => null);
      usd = m?.priceUsd ? Number(amount) * m.priceUsd : undefined;
    }
    if (usd === undefined || !Number.isFinite(usd) || usd <= 0) {
      if (!amount && !sizeUsd) throw new Error(side === "buy" ? "Say the size: a USD amount or a number of tokens." : "Say how many tokens to sell.");
      throw new Error(`No market price for ${tok.symbol}, so the OMBRIQ_MAX_USD cap can't be checked. Not posting.`);
    }
    if (usd > cap) throw new Error(`That block is about $${Math.round(usd).toLocaleString("en-US")}, over this agent's cap of $${cap.toLocaleString("en-US")} (OMBRIQ_MAX_USD).`);
    const res =
      side === "buy"
        ? await otc.createBid({ token: tok.address, amount, sizeUsd: amount ? undefined : sizeUsd, payWith, replyMinutes })
        : await otc.createListing({ token: tok.address, amount: amount!, payWith, replyMinutes });
    const what = side === "buy" ? `Bid to buy ${amount ? `${amount} ${res.token}` : `~$${sizeUsd} of ${res.token}`}` : `Listing of ${amount} ${res.token}`;
    return {
      text: `${what} posted on Ombriq, paid in ${payWith}, open for ${replyMinutes} min. Answers arrive sealed to this agent. Block id ${res.bidId}. Share: ${res.shareUrl}`,
      data: { ...res },
    };
  }),
  examples: [
    [
      { name: "{{user}}", content: { text: "Post a bid on Ombriq for $500 of wNVDAx, pay in KNTQ, open for an hour" } },
      { name: "{{agent}}", content: { text: "Bid to buy ~$500 of wNVDAx posted on Ombriq…", actions: ["OMBRIQ_POST_BLOCK"] } },
    ],
    [
      { name: "{{user}}", content: { text: "List 2 EQTSLA for sale privately on Ombriq, paid in HYPE" } },
      { name: "{{agent}}", content: { text: "Listing of 2 EQTSLA posted on Ombriq, paid in HYPE…", actions: ["OMBRIQ_POST_BLOCK"] } },
    ],
  ],
};

export const getOffers: Action = {
  name: "OMBRIQ_GET_OFFERS",
  similes: ["OMBRIQ_READ_OFFERS", "OMBRIQ_SEALED_ANSWERS"],
  description: "Decrypt and show the encrypted quotes on one of this agent's Ombriq blocks: price, amount, whether the sender's wallet signature checks out and whether it holds the funds.",
  routingHint: "user asks what offers / answers / bids came in on their Ombriq block -> OMBRIQ_GET_OFFERS",
  parameters: [{ name: "bidId", description: "The block id returned when it was posted", required: true, schema: { type: "string" } }],
  validate: always,
  handler: run("OMBRIQ_GET_OFFERS", async (otc, p) => {
    const bidId = str(p.bidId);
    if (!bidId) throw new Error("Which block? Give its id.");
    const offers = (await otc.getOffers(bidId)) as { offerId: string; totalPrice: string; payWith: string; amount: string; unitPrice: number; verified: boolean; hasFunds: boolean | null; status: string }[];
    if (!offers.length) return { text: `No answers on block ${bidId} yet.`, data: { offers: [] } };
    const lines = offers.map(
      (o) =>
        `• ${o.amount} for ${o.totalPrice} ${o.payWith} (${o.unitPrice.toPrecision(6)} each) · ${o.verified ? "signed by its wallet" : "UNVERIFIED signature"} · ${o.hasFunds === false ? "wallet can't cover it" : o.hasFunds ? "funds checked" : "funds unknown"} · ${o.status} · offer ${o.offerId}`,
    );
    return { text: `Encrypted quotes on ${bidId}:\n${lines.join("\n")}`, data: { offers: offers.map(({ ...o }) => ({ ...o, _offer: undefined })) } };
  }),
  examples: [
    [
      { name: "{{user}}", content: { text: "Any offers on my Ombriq bid abc123?" } },
      { name: "{{agent}}", content: { text: "Encrypted quotes on abc123: …", actions: ["OMBRIQ_GET_OFFERS"] } },
    ],
  ],
};

export const acceptOffer: Action = {
  name: "OMBRIQ_ACCEPT_OFFER",
  similes: ["OMBRIQ_TAKE_OFFER"],
  description: "Accept one encrypted quote on this agent's Ombriq block. This fixes the deal terms; both sides then deposit. Refuses unverified answers and anything over OMBRIQ_MAX_USD.",
  routingHint: "user explicitly accepts a specific offer id on their Ombriq block -> OMBRIQ_ACCEPT_OFFER; never accept without the user naming the offer",
  tags: ["capability:execute"],
  parameters: [
    { name: "bidId", description: "The block id", required: true, schema: { type: "string" } },
    { name: "offerId", description: "The answer to accept", required: true, schema: { type: "string" } },
    { name: "fundingMinutes", description: "How long both sides have to deposit, 10 to 1440 minutes", required: false, schema: { type: "number", default: 60 } },
  ],
  validate: always,
  handler: run("OMBRIQ_ACCEPT_OFFER", async (otc, p, runtime) => {
    const bidId = str(p.bidId);
    const offerId = str(p.offerId);
    if (!bidId || !offerId) throw new Error("Give the block id and the offer id to accept.");
    const offers = (await otc.getOffers(bidId)) as { offerId: string; totalPrice: string; payWith: string; verified: boolean }[];
    const o = offers.find((x) => x.offerId === offerId);
    if (!o) throw new Error(`No answer ${offerId} on block ${bidId}.`);
    if (!o.verified) throw new Error("That answer's wallet signature doesn't check out. Not accepting it.");
    const usd = await payToUsd(otc, o.payWith, Number(o.totalPrice));
    const cap = maxUsd(runtime);
    if (usd === null) throw new Error(`No ${o.payWith} price to check the OMBRIQ_MAX_USD cap. Not accepting.`);
    if (usd > cap) throw new Error(`That deal is about $${Math.round(usd).toLocaleString("en-US")}, over this agent's cap of $${cap.toLocaleString("en-US")} (OMBRIQ_MAX_USD).`);
    const fundingMinutes = Math.min(1440, Math.max(10, Math.round(num(p.fundingMinutes) ?? 60)));
    const res = (await otc.acceptOffer({ bidId, offerId, fundingMinutes })) as Record<string, unknown>;
    return { text: `Accepted ${o.totalPrice} ${o.payWith} on block ${bidId}. Both sides now have ${fundingMinutes} min to deposit (OMBRIQ_DEPOSIT).`, data: res };
  }),
  examples: [
    [
      { name: "{{user}}", content: { text: "Accept offer q1 on my bid abc123" } },
      { name: "{{agent}}", content: { text: "Accepted … Both sides now have 60 min to deposit.", actions: ["OMBRIQ_ACCEPT_OFFER"] } },
    ],
  ],
};

export const sendOffer: Action = {
  name: "OMBRIQ_SEND_OFFER",
  similes: ["OMBRIQ_ANSWER_BLOCK", "OMBRIQ_QUOTE"],
  description: "Answer someone else's open Ombriq block with an encrypted, signed price: an offer to sell into a bid, or a bid on a listing. Only the poster can read it.",
  routingHint: "user wants to answer / quote / make an offer on an existing Ombriq block id -> OMBRIQ_SEND_OFFER",
  parameters: [
    { name: "bidId", description: "The block to answer", required: true, schema: { type: "string" } },
    { name: "totalPrice", description: "Total price for the whole amount, in the block's pay token", required: true, schema: { type: "string" } },
    { name: "amount", description: "Whole tokens, when the block is sized in USD or allows partial fills", required: false, schema: { type: "string" } },
  ],
  validate: always,
  handler: run("OMBRIQ_SEND_OFFER", async (otc, p) => {
    const bidId = str(p.bidId);
    const totalPrice = str(p.totalPrice)?.replace(/,/g, "");
    if (!bidId || !totalPrice) throw new Error("Give the block id and your total price.");
    const res = (await otc.sendOffer({ bidId, totalPrice, amount: str(p.amount)?.replace(/,/g, "") })) as { offerId: string };
    return { text: `Sealed answer sent on block ${bidId} (answer ${res.offerId}). Only the poster can read the price.`, data: res };
  }),
  examples: [
    [
      { name: "{{user}}", content: { text: "Offer 4,400 KNTQ on Ombriq bid abc123" } },
      { name: "{{agent}}", content: { text: "Sealed answer sent on block abc123…", actions: ["OMBRIQ_SEND_OFFER"] } },
    ],
  ],
};

export const deposit: Action = {
  name: "OMBRIQ_DEPOSIT",
  similes: ["OMBRIQ_FUND_DEAL", "OMBRIQ_SETTLE"],
  description:
    "Deposit this agent's side of an accepted Ombriq deal into the escrow (the buyer's payment, or the seller's tokens once the payment is locked). Signs with OMBRIQ_PRIVATE_KEY; without it, returns the unsigned transactions.",
  routingHint: "user wants to deposit / fund / settle an accepted Ombriq deal -> OMBRIQ_DEPOSIT",
  tags: ["capability:execute"],
  parameters: [
    { name: "bidId", description: "A block this agent posted", required: false, schema: { type: "string" } },
    { name: "offerId", description: "An answer this agent sent", required: false, schema: { type: "string" } },
  ],
  validate: always,
  handler: run("OMBRIQ_DEPOSIT", async (otc, p) => {
    const bidId = str(p.bidId);
    const offerId = str(p.offerId);
    if (!bidId && !offerId) throw new Error("Give the block id (if this agent posted it) or the offer id (if it answered).");
    const r = (await otc.deposit({ bidId, offerId })) as { done?: boolean; message?: string; signed?: boolean; transactions?: { description: string; to: string }[]; steps?: string[] };
    if (r.signed === false && r.transactions) {
      return { text: `Ready to deposit. No OMBRIQ_PRIVATE_KEY is set, so sign and send these yourself:\n${r.transactions.map((t, i) => `${i + 1}. ${t.description} → ${t.to}`).join("\n")}`, data: r };
    }
    return { text: r.message ?? (r.steps?.length ? r.steps.join("\n") : "Deposited."), data: r };
  }),
  examples: [
    [
      { name: "{{user}}", content: { text: "Deposit for my Ombriq bid abc123" } },
      { name: "{{agent}}", content: { text: "Payment deposited…", actions: ["OMBRIQ_DEPOSIT"] } },
    ],
  ],
};

export const dealStatus: Action = {
  name: "OMBRIQ_DEAL_STATUS",
  similes: ["OMBRIQ_CHECK_DEAL"],
  description: "Check an Ombriq deal on-chain: funded sides, settled or refunded, time left, what each side gets.",
  routingHint: "user asks about the state of their Ombriq deal -> OMBRIQ_DEAL_STATUS",
  parameters: [
    { name: "bidId", description: "A block this agent posted", required: false, schema: { type: "string" } },
    { name: "offerId", description: "An answer this agent sent", required: false, schema: { type: "string" } },
  ],
  validate: always,
  handler: run("OMBRIQ_DEAL_STATUS", async (otc, p) => {
    const bidId = str(p.bidId);
    const offerId = str(p.offerId);
    if (!bidId && !offerId) throw new Error("Give the block id or the offer id.");
    const s = (await otc.dealStatus({ bidId, offerId })) as Record<string, unknown> & { deal?: null; offer?: string };
    if (s.deal === null) return { text: `No deal yet: the answer is ${s.offer}.`, data: s };
    return {
      text: `Deal ${String(s.dealId).slice(0, 10)}…: ${s.status}. Buyer funded: ${s.buyerFunded ? "yes" : "no"}, seller funded: ${s.sellerFunded ? "yes" : "no"}. Buyer gets ${s.buyerGets}; seller gets ${s.sellerGets}.${s.expired ? " Deadline passed: either side can refund." : ""}`,
      data: s,
    };
  }),
  examples: [
    [
      { name: "{{user}}", content: { text: "What's the status of my Ombriq deal abc123?" } },
      { name: "{{agent}}", content: { text: "Deal 0x5f0d…: settled…", actions: ["OMBRIQ_DEAL_STATUS"] } },
    ],
  ],
};

export const ombriqPlugin: Plugin = {
  name: "ombriq",
  description: "Private OTC block trades on Elysium (Hyperliquid's rollup on HyperEVM): encrypted quotes and listings for crypto, tokenized stocks and any ERC-20, paid in HYPE or KNTQ, settled through an escrow with no admin key.",
  actions: [listBlocks, postBlock, sendOffer, getOffers, acceptOffer, deposit, dealStatus],
  config: {
    OMBRIQ_API: process.env.OMBRIQ_API ?? null,
    OMBRIQ_RPC_URL: process.env.OMBRIQ_RPC_URL ?? null,
    OMBRIQ_MAX_USD: process.env.OMBRIQ_MAX_USD ?? null,
    OMBRIQ_STATE: process.env.OMBRIQ_STATE ?? null,
  },
};

export default ombriqPlugin;
