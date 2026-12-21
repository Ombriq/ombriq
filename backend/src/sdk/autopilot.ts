/**
 * Autopilot: an agent that trades on the desk by rules, 24/7, with the owner's own key.
 *
 * Each tick it reads the open postings, answers the ones that match a rule with an encrypted, signed
 * price (a seller offer on someone's buy bid, or a buyer bid on someone's sell listing), and
 * deposits its side once its answer is accepted. It never posts, never accepts on anyone's
 * behalf, and never deposits before the deal says so (as seller it waits for the payment first).
 *
 * With a `desk` (the maker's own MakerDesk contract, funded beforehand) the answers are firm: signed prices the poster
 * fills in one transaction, with nothing left for this side to do. They last minutes, so while the request is open the
 * autopilot replaces them with fresh ones. A price already sent stays fillable until it runs out: `quoteTtlSec` is how
 * long the maker stands behind each one.
 *
 * Safety first: dry-run unless the rules say `"live": true`; hard caps per deal and in total;
 * optional price floor and ceiling per token; no reference price → no answer; balance checked
 * before every answer. Nothing here can raise a limit by itself.
 *
 * A rule trades on one of the desk's chains: Elysium by default, or `"chain": "hyperevm"` for the stocks desk on
 * HyperEVM, where a stock is priced from its own spot book on Hyperliquid and deals are paid in HYPE, USDC or KNTQ.
 */
import { formatUnits, getAddress, isAddress, parseUnits, zeroAddress, type Address, type Hex } from "viem";
import type { OtcAgent } from "./client.ts";

export interface AutopilotRule {
  /**
   * sell: answer buy bids with offers. buy: answer sell listings with bids.
   * both: a maker quote on both sides of one token, `spreadPct` above the market when selling and below it when buying.
   */
  side: "sell" | "buy" | "both";
  /** Token contract on the rule's chain, or a listed symbol like "wNVDAx" (resolved when the autopilot starts). */
  token: string;
  /** The desk's chain this rule trades on: "elysium" (default) or "hyperevm" (the stocks desk). */
  chain?: "elysium" | "hyperevm";
  /**
   * Which payment to accept (sell) or pay with (buy). Default: any. PLATFORM (the platform token) only on Elysium
   * where the server accepts it; USDC only on HyperEVM.
   */
  payWith?: "HYPE" | "KNTQ" | "USDC" | "PLATFORM" | "any";
  /** Most tokens to sell (or buy) over the whole run, whole tokens. */
  maxTotal: string;
  /** Most tokens per deal, whole tokens. */
  maxPerDeal: string;
  /** Price against the token's DEX price: +5 = 5% above, -3 = 3% below. (sell and buy rules) */
  priceVsMarketPct?: number;
  /** both rules: sell this many % above the market and buy this many % below it (0 < spread ≤ 20). */
  spreadPct?: number;
  /** Never sell below / never buy above this USD price per token. */
  minPriceUsd?: number;
  maxPriceUsd?: number;
  /** Seller only: where the payment goes. Default: the agent's own wallet. */
  payoutAddress?: string;
}

export interface AutopilotConfig {
  rules: AutopilotRule[];
  /** Must be exactly true to send answers and deposit. Anything else is a dry run. */
  live?: boolean;
  /** Seconds between ticks. Default 30, minimum 10. */
  intervalSec?: number;
  /** Most answers waiting for a reply at once. Default 5. */
  maxOpenAnswers?: number;
  /** Your MakerDesk on each chain, whose signer is this wallet: requests that take them get firm quotes from it. */
  desk?: { elysium?: string; hyperevm?: string };
  /** How long each firm price can be filled, in seconds. Default 600, from 300 to 3600. */
  quoteTtlSec?: number;
}

export interface MarketQuote {
  /** USD price of one whole token. */
  usd: number | null;
  /** USD price of one HYPE, to price HYPE-paid answers. */
  hypeUsd: number | null;
  /** USD price of one KNTQ, to price KNTQ-paid answers. */
  kntqUsd: number | null;
}

type Posting = {
  id: string;
  /** the chain the posting trades on (older servers leave it out: Elysium) */
  chainId?: number;
  side?: "buy" | "sell";
  token: Address;
  payToken: Address;
  amount: string | null;
  sizeUsd: number | null;
  status: string;
  expiresAt: number;
  partial?: boolean;
  filledAmount?: string | null;
  /** a locked sale: paid through LockedOtc, which the autopilot can't do */
  lock?: unknown;
  /** set when the request takes firm quotes (firm.ts) */
  fillKey?: string | null;
};

/** What a firm answer needs followed up: the desk's nonce for the request, and what it promises to pay out. */
type Firm = { desk: Address; chainId?: number; nonce: Hex; deadline: number; price: bigint; out: Address; outAmount: bigint; fromBlock?: bigint };
type Answer = { key: string; rfqId: string; amount: bigint; state: "waiting" | "accepted" | "settled" | "dropped"; firm?: Firm };

type Priced = { amount: bigint; decimals: number; pay: "HYPE" | "KNTQ" | "USDC" | "PLATFORM"; payAsset: Address; payDecimals: number; totalStr: string };

/** A new price is sent early when it moved by more than this, in tenths of a percent */
const MOVED = 3n;

export interface TickReport {
  live: boolean;
  actions: string[];
  skipped: string[];
  totals: { rule: number; side: "sell" | "buy"; token: string; done: string; pending: string; left: string }[];
}

const RULE_KEYS = new Set(["side", "token", "chain", "payWith", "maxTotal", "maxPerDeal", "priceVsMarketPct", "spreadPct", "minPriceUsd", "maxPriceUsd", "payoutAddress"]);

/** A one-sided rule, as the autopilot runs it (a `both` rule becomes one sell and one buy rule). */
type SidedRule = AutopilotRule & { side: "sell" | "buy"; priceVsMarketPct: number };

/** Turn `both` rules into a sell rule above the market and a buy rule below it, each with the same caps. */
export function expandRules(rules: AutopilotRule[]): SidedRule[] {
  const out: SidedRule[] = [];
  for (const r of rules) {
    if (r.side !== "both") {
      out.push(r as SidedRule);
      continue;
    }
    const { spreadPct, side: _side, minPriceUsd, maxPriceUsd, payoutAddress, ...common } = r;
    const s = Number(spreadPct);
    out.push({ ...common, side: "sell", priceVsMarketPct: s, ...(minPriceUsd !== undefined ? { minPriceUsd } : {}), ...(payoutAddress ? { payoutAddress } : {}) });
    out.push({ ...common, side: "buy", priceVsMarketPct: -s, ...(maxPriceUsd !== undefined ? { maxPriceUsd } : {}) });
  }
  return out;
}

/** Caps and settled totals are tracked per side, token and payment, so they survive edits to the rule list. */
const ruleKey = (r: SidedRule) => `${r.chain === "hyperevm" ? "hyperevm:" : ""}${r.side}:${String(r.token).toLowerCase()}:${r.payWith ?? "any"}`;

/** What the autopilot must remember across restarts: answers still in play (it owes a deposit once accepted) and what settled. */
export interface LedgerData {
  answers: { offerId: string; key: string; rfqId: string; amount: string; state: Answer["state"]; firm?: { desk: Address; chainId?: number; nonce: Hex; deadline: number; price: string; out: Address; outAmount: string; fromBlock?: string } }[];
  done: Record<string, string>;
}
export interface Ledger {
  load(): LedgerData | null;
  save(d: LedgerData): void;
}

/** Check a config before anything runs. Returns the problems, empty when it's fine. */
export function validateConfig(c: unknown): string[] {
  const out: string[] = [];
  if (!c || typeof c !== "object") return ["config must be an object with rules"];
  const cfg = c as AutopilotConfig;
  if (!Array.isArray(cfg.rules) || cfg.rules.length === 0) out.push("rules must be a non-empty list");
  if (cfg.live !== undefined && typeof cfg.live !== "boolean") out.push("live must be true or false");
  if (cfg.intervalSec !== undefined && !(Number(cfg.intervalSec) >= 10)) out.push("intervalSec must be at least 10");
  if (cfg.desk !== undefined) {
    if (!cfg.desk || typeof cfg.desk !== "object") out.push('desk must name your MakerDesk per chain, e.g. { "elysium": "0x..." }');
    else for (const [k, v] of Object.entries(cfg.desk)) if ((k !== "elysium" && k !== "hyperevm") || !isAddress(String(v))) out.push(`desk: "${k}" must be elysium or hyperevm with your MakerDesk's address`);
  }
  if (cfg.quoteTtlSec !== undefined && !(Number(cfg.quoteTtlSec) >= 300 && Number(cfg.quoteTtlSec) <= 3600)) out.push("quoteTtlSec must be from 300 to 3600 seconds");
  (Array.isArray(cfg.rules) ? cfg.rules : []).forEach((r, i) => {
    const at = `rule ${i + 1}`;
    for (const k of Object.keys(r ?? {})) if (!RULE_KEYS.has(k)) out.push(`${at}: unknown field "${k}"`);
    if (r?.side !== "sell" && r?.side !== "buy" && r?.side !== "both") out.push(`${at}: side must be "sell", "buy" or "both"`);
    if (!isAddress(String(r?.token))) out.push(`${at}: token must be a contract address`);
    if (r?.chain !== undefined && r.chain !== "elysium" && r.chain !== "hyperevm") out.push(`${at}: chain must be "elysium" or "hyperevm"`);
    if (r?.payWith && !["HYPE", "KNTQ", "USDC", "PLATFORM", "any"].includes(r.payWith)) out.push(`${at}: payWith must be HYPE, KNTQ, USDC, PLATFORM or any`);
    else if (r?.payWith === "USDC" && r.chain !== "hyperevm") out.push(`${at}: USDC is paid on the HyperEVM desk only (add "chain": "hyperevm")`);
    else if (r?.payWith === "PLATFORM" && r.chain === "hyperevm") out.push(`${at}: the platform token is paid on Elysium only`);
    for (const k of ["maxTotal", "maxPerDeal"] as const) if (!/^\d+(\.\d+)?$/.test(String(r?.[k])) || Number(r?.[k]) <= 0) out.push(`${at}: ${k} must be a positive number of tokens`);
    if (Number(r?.maxPerDeal) > Number(r?.maxTotal)) out.push(`${at}: maxPerDeal can't exceed maxTotal`);
    if (r?.side === "both") {
      if (r.priceVsMarketPct !== undefined) out.push(`${at}: a "both" rule takes spreadPct, not priceVsMarketPct`);
      if (typeof r.spreadPct !== "number" || !Number.isFinite(r.spreadPct) || r.spreadPct <= 0 || r.spreadPct > 20) out.push(`${at}: spreadPct must be a number above 0 and at most 20`);
    } else {
      if (r?.spreadPct !== undefined) out.push(`${at}: spreadPct is for "both" rules`);
      if (typeof r?.priceVsMarketPct !== "number" || !Number.isFinite(r.priceVsMarketPct) || Math.abs(r.priceVsMarketPct) > 50) out.push(`${at}: priceVsMarketPct must be a number between -50 and 50`);
      else if (r.side === "sell" && r.priceVsMarketPct < -20) out.push(`${at}: selling more than 20% under market looks like a mistake`);
      else if (r.side === "buy" && r.priceVsMarketPct > 20) out.push(`${at}: buying more than 20% over market looks like a mistake`);
    }
    if (r?.payoutAddress && !isAddress(r.payoutAddress)) out.push(`${at}: payoutAddress must be an address`);
    if (r?.payoutAddress && cfg.desk?.[r.chain ?? "elysium"]) out.push(`${at}: with a desk the payment stays in the desk (withdraw it as its owner); remove payoutAddress`);
    if (r?.payoutAddress && r.side === "buy") out.push(`${at}: payoutAddress is for sell rules`);
    if (r?.minPriceUsd !== undefined && r.side === "buy") out.push(`${at}: minPriceUsd is for sell rules (use maxPriceUsd)`);
    if (r?.maxPriceUsd !== undefined && r.side === "sell") out.push(`${at}: maxPriceUsd is for buy rules (use minPriceUsd)`);
  });
  return out;
}

export interface AutopilotDeps {
  api: <T>(path: string) => Promise<T>;
  /** prices on Elysium, or (chainId given) on the HyperEVM desk */
  quote: (token: Address, chainId?: number) => Promise<MarketQuote>;
  balanceOf: (asset: Address, who: Address, chainId?: number) => Promise<bigint>;
  decimals: (token: Address, chainId?: number) => Promise<number>;
  kntq: Address | null;
  /** the HyperEVM stocks desk, when the server runs it: its chain id and ERC-20 pay tokens */
  hyperEvm?: { chainId: number; usdc: Address; kntq: Address } | null;
  /** the platform token, when the server's escrow accepts it as payment */
  burnToken?: Address | null;
  now?: () => number;
  log?: (line: string) => void;
  /** Where answers in play and settled totals are kept, so a restart still deposits on accepted answers. Default: memory only. */
  ledger?: Ledger;
}

export class Autopilot {
  private answers = new Map<string, Answer>();
  private decCache = new Map<string, number>();
  private done = new Map<string, bigint>();
  private agent: OtcAgent;
  private cfg: AutopilotConfig;
  private rules: SidedRule[];
  private deps: AutopilotDeps;

  constructor(agent: OtcAgent, cfg: AutopilotConfig, deps: AutopilotDeps) {
    const problems = validateConfig(cfg);
    if (problems.length) throw new Error("Autopilot config: " + problems.join("; "));
    this.agent = agent;
    this.cfg = cfg;
    this.rules = expandRules(cfg.rules);
    this.deps = deps;
    const saved = deps.ledger?.load();
    if (saved) {
      for (const a of saved.answers ?? []) {
        const f = a.firm;
        const firm = f ? { ...f, price: BigInt(f.price), outAmount: BigInt(f.outAmount), fromBlock: f.fromBlock === undefined ? undefined : BigInt(f.fromBlock) } : undefined;
        this.answers.set(a.offerId, { key: a.key, rfqId: a.rfqId, amount: BigInt(a.amount), state: a.state, ...(firm ? { firm } : {}) });
      }
      for (const [k, v] of Object.entries(saved.done ?? {})) this.done.set(k, BigInt(v));
    }
  }

  /** Write the ledger (answers still in play, and settled totals). Finished answers are dropped from it. */
  private persist() {
    if (!this.deps.ledger) return;
    const answers: LedgerData["answers"] = [];
    for (const [offerId, a] of this.answers) if (a.state === "waiting" || a.state === "accepted") {
      const f = a.firm;
      const firm = f ? { ...f, price: f.price.toString(), outAmount: f.outAmount.toString(), fromBlock: f.fromBlock?.toString() } : undefined;
      answers.push({ offerId, key: a.key, rfqId: a.rfqId, amount: a.amount.toString(), state: a.state, ...(firm ? { firm } : {}) });
    }
    const done: Record<string, string> = {};
    for (const [k, v] of this.done) done[k] = v.toString();
    this.deps.ledger.save({ answers, done });
  }

  get live() {
    return this.cfg.live === true;
  }

  private log(line: string) {
    this.deps.log?.(line);
  }

  /** what the last tick skipped: a reason is logged when it appears, not again every tick while it stays */
  private lastSkipped = new Set<string>();

  private async units(token: Address, whole: string, chainId?: number) {
    const d = await this.deps.decimals(token, chainId);
    this.decCache.set(`${chainId ?? ""}:${token.toLowerCase()}`, d);
    return parseUnits(whole, d);
  }

  /** Tokens committed under a rule: settled plus answers still in play. */
  private committed(key: string) {
    let pending = 0n;
    for (const a of this.answers.values()) if (a.key === key && (a.state === "waiting" || a.state === "accepted")) pending += a.amount;
    return { done: this.done.get(key) ?? 0n, pending };
  }

  /** The desk a rule's firm quotes come from, if its chain has one. */
  private deskFor(r: SidedRule): Address | null {
    const d = this.cfg.desk?.[r.chain ?? "elysium"];
    return d ? getAddress(d) : null;
  }

  private get ttl() {
    return this.cfg.quoteTtlSec ?? 600;
  }

  /**
   * Can the desk stand behind paying out `need` of `asset` now, on top of the firm quotes already out? null when it
   * can, else why not. `except` is the answer being refreshed, whose own amount is free again.
   */
  private async deskCovers(desk: Address, chainId: number | undefined, asset: Address, need: bigint, except?: string): Promise<string | null> {
    const s = await this.agent.deskState(desk, [asset], chainId);
    if (this.agent.address && s.signer !== this.agent.address) return `this wallet isn't the desk's signer (that is ${s.signer})`;
    let out = 0n;
    for (const [id, a] of this.answers) if (id !== except && a.firm && a.state === "waiting" && a.firm.desk === desk && a.firm.out === asset) out += a.firm.outAmount;
    const { balance, leftToday, perDay } = s.assets[0];
    if (perDay === 0n) return "the desk has no daily limit set for what it would pay out (desk limit)";
    if (out + need > leftToday) return "it is over what the desk may pay out today";
    if (out + need > balance) return "the desk doesn't hold enough to cover it";
    return null;
  }

  /**
   * What this rule quotes for a posting now: how much, and the whole price in what the deal is paid in. null when the
   * rule doesn't take that payment; `skip` says why there is no price.
   */
  private async price(r: SidedRule, p: Posting, he: { chainId: number; usdc: Address; kntq: Address } | null, maxPer: bigint, left: bigint): Promise<Priced | { skip: string } | null> {
    const chainId = he?.chainId;
    const token = getAddress(r.token);
    const burnToken = this.deps.burnToken ?? null;
    const pt = p.payToken === zeroAddress ? zeroAddress : getAddress(p.payToken);
    const pay: Priced["pay"] | null = he
      ? pt === zeroAddress
        ? "HYPE"
        : pt === getAddress(he.usdc)
          ? "USDC"
          : pt === getAddress(he.kntq)
            ? "KNTQ"
            : null
      : pt === zeroAddress
        ? "HYPE"
        : this.deps.kntq && pt === getAddress(this.deps.kntq)
          ? "KNTQ"
          : burnToken && pt === getAddress(burnToken)
            ? "PLATFORM"
            : null;
    if (!pay || (r.payWith && r.payWith !== "any" && r.payWith !== pay)) return null;

    const q = await this.deps.quote(token, chainId).catch(() => ({ usd: null, hypeUsd: null, kntqUsd: null }));
    if (!q.usd || q.usd <= 0) return { skip: "no reference price for the token, not answering" };
    const perToken = q.usd * (1 + r.priceVsMarketPct / 100);
    if (r.side === "sell" && r.minPriceUsd !== undefined && perToken < r.minPriceUsd) return { skip: `${perToken.toPrecision(4)} USD is under the floor ${r.minPriceUsd}` };
    if (r.side === "buy" && r.maxPriceUsd !== undefined && perToken > r.maxPriceUsd) return { skip: `${perToken.toPrecision(4)} USD is over the ceiling ${r.maxPriceUsd}` };

    // size: a fixed block must be taken whole unless it allows partial fills
    const decimals = await this.deps.decimals(token, chainId);
    let amount: bigint;
    if (p.amount) {
      const full = BigInt(p.amount) - BigInt(p.filledAmount ?? "0");
      amount = p.partial ? [maxPer, left].reduce((a, b) => (a < b ? a : b), full) : full;
      if (!p.partial && (full > maxPer || full > left)) return { skip: `block of ${formatUnits(full, decimals)} is over this rule's limit` };
    } else {
      const bySize = p.sizeUsd ? parseUnits((p.sizeUsd / perToken).toFixed(Math.min(decimals, 8)), decimals) : maxPer;
      amount = [maxPer, left].reduce((a, b) => (a < b ? a : b), bySize);
    }
    if (amount <= 0n) return null;

    const totalUsd = Number(formatUnits(amount, decimals)) * perToken;
    // the price in what the deal is paid in: HYPE and KNTQ from the server's quote prices, the platform token at its
    // market price; USDC counts as a dollar
    let payUsd: number | null = pay === "KNTQ" ? q.kntqUsd : pay === "HYPE" ? q.hypeUsd : pay === "USDC" ? 1 : null;
    if (pay === "PLATFORM") payUsd = (await this.deps.quote(burnToken!).catch(() => ({ usd: null }))).usd;
    const total = payUsd && payUsd > 0 ? totalUsd / payUsd : null;
    if (!total || !Number.isFinite(total) || total <= 0) return { skip: `no ${pay} price to quote in ${pay}` };
    const payAsset = pay === "HYPE" ? zeroAddress : pay === "PLATFORM" ? getAddress(burnToken!) : pay === "USDC" ? getAddress(he!.usdc) : getAddress(he ? he.kntq : this.deps.kntq!);
    return { amount, decimals, pay, payAsset, payDecimals: pay === "USDC" ? 6 : 18, totalStr: total.toFixed(pay === "HYPE" ? 12 : 6) };
  }

  /**
   * A firm answer: was it filled? If not, and the request is still open, keep its price fresh: a new one when half its
   * time has passed or the price moved. The desk takes only one of them, whichever the poster fills.
   */
  private async followFirm(offerId: string, a: Answer, f: Firm, report: TickReport) {
    const s = await this.agent.firmStatus({ desk: f.desk, nonce: f.nonce, chainId: f.chainId, fromBlock: f.fromBlock });
    if (s.state === "filled") {
      a.state = "settled";
      this.done.set(a.key, (this.done.get(a.key) ?? 0n) + s.amount);
      await this.agent.reportFill({ rfqId: a.rfqId, offerId, txHash: s.txHash });
      report.actions.push(`firm quote on ${a.rfqId} filled in ${s.txHash}`);
      return;
    }
    if (s.state === "cancelled") {
      a.state = "dropped";
      report.actions.push(`firm quote on ${a.rfqId} was taken back; released`);
      return;
    }
    if (s.state === "unknown") return;
    f.fromBlock = s.block;
    const now = this.deps.now?.() ?? Math.floor(Date.now() / 1000);
    const p = await this.deps.api<Posting>(`/rfqs/${a.rfqId}`);
    if (p.status !== "open" || p.expiresAt <= now) {
      // the last price can still be filled until it runs out (and a fill sent just before lands a little later)
      if (f.deadline + 120 <= now) {
        a.state = "dropped";
        report.actions.push(`request ${a.rfqId} closed; its firm quote ran out`);
      }
      return;
    }
    const r = this.rules.find((x) => ruleKey(x) === a.key);
    if (!r) return; // its rule is gone: the last price runs out by itself
    const he = r.chain === "hyperevm" ? (this.deps.hyperEvm ?? null) : null;
    const { done, pending } = this.committed(a.key);
    const left = (await this.units(getAddress(r.token), r.maxTotal, he?.chainId)) - done - pending + a.amount;
    const px = await this.price(r, p, he, await this.units(getAddress(r.token), r.maxPerDeal, he?.chainId), left);
    if (!px || "skip" in px) {
      report.skipped.push(`request ${a.rfqId}: its price isn't being refreshed (${px ? px.skip : "nothing left to quote"})`);
      return;
    }
    const price = parseUnits(px.totalStr, px.payDecimals);
    const diff = price > f.price ? price - f.price : f.price - price;
    if (px.amount === a.amount && diff * 1000n <= f.price * MOVED && f.deadline - now > this.ttl / 2) return;
    const [out, outAmount] = r.side === "sell" ? [getAddress(r.token), px.amount] : [px.payAsset, price];
    const why = await this.deskCovers(f.desk, f.chainId, out, outAmount, offerId);
    if (why) {
      report.skipped.push(`request ${a.rfqId}: its price isn't being refreshed (${why})`);
      return;
    }
    const sent = await this.agent.sendFirmOffer({ bidId: a.rfqId, desk: f.desk, amount: px.amount, price, ttlSec: this.ttl, offerId });
    a.amount = px.amount;
    Object.assign(f, { deadline: sent.deadline, price, out, outAmount });
    report.actions.push(`refreshed the firm quote on ${a.rfqId}: ${formatUnits(px.amount, px.decimals)} for ${px.totalStr} ${px.pay}`);
  }

  async tick(): Promise<TickReport> {
    const report: TickReport = { live: this.live, actions: [], skipped: [], totals: [] };
    const me = this.agent.address;
    if (this.live && !me) throw new Error("Live autopilot needs the agent's wallet key (OMBRIQ_PRIVATE_KEY).");

    // 1. follow up on answers already sent: deposit when accepted, count what settled
    for (const [offerId, a] of this.answers) {
      if (a.state === "settled" || a.state === "dropped") continue;
      try {
        if (a.firm) {
          await this.followFirm(offerId, a, a.firm, report);
          continue;
        }
        const s = await this.agent.dealStatus({ offerId });
        if (!s.deal && "offer" in s && s.offer && s.offer !== "pending") {
          a.state = "dropped";
          report.actions.push(`answer ${offerId} was ${s.offer}; released`);
          continue;
        }
        if (!("dealId" in s) || !s.dealId) continue;
        if (s.status === "settled") {
          a.state = "settled";
          this.done.set(a.key, (this.done.get(a.key) ?? 0n) + a.amount);
          report.actions.push(`deal ${s.dealId.slice(0, 10)}… settled`);
          continue;
        }
        if (s.status === "refunded" || s.expired) {
          a.state = "dropped";
          report.actions.push(`deal ${s.dealId.slice(0, 10)}… ${s.status === "refunded" ? "refunded" : "expired"}; released`);
          continue;
        }
        a.state = "accepted";
        const mine = s.role === "seller" ? s.sellerFunded : s.buyerFunded;
        if (mine) continue;
        if (s.role === "seller" && !s.buyerFunded) continue; // payment locks first
        const r = await this.agent.deposit({ offerId });
        report.actions.push(`deposited as ${s.role} on deal ${s.dealId.slice(0, 10)}…: ${JSON.stringify(r).slice(0, 120)}`);
      } catch (e) {
        const msg = (e as Error).message;
        if (/wasn't sent by this agent/.test(msg)) {
          // the ledger names an answer this wallet's state store doesn't know (another key or state file): stop tracking it
          a.state = "dropped";
          report.actions.push(`answer ${offerId} isn't in this agent's state store (another wallet or state file?); no longer tracked`);
        } else report.skipped.push(`answer ${offerId}: ${msg}`);
      }
    }

    this.persist();

    // 2. answer new postings that match a rule
    const open = [...this.answers.values()].filter((a) => a.state === "waiting").length;
    let room = Math.max(0, (this.cfg.maxOpenAnswers ?? 5) - open);
    const postings = await this.deps.api<Posting[]>("/rfqs");
    const now = this.deps.now?.() ?? Math.floor(Date.now() / 1000);
    const answered = new Set([...this.answers.values()].map((a) => a.rfqId));

    for (let i = 0; i < this.rules.length; i++) {
      const r = this.rules[i];
      const key = ruleKey(r);
      const token = getAddress(r.token);
      const want = r.side === "sell" ? "buy" : "sell"; // we answer the opposite side
      // the rule's chain: Elysium (chainId left out) or the HyperEVM stocks desk
      const he = r.chain === "hyperevm" ? (this.deps.hyperEvm ?? null) : null;
      if (r.chain === "hyperevm" && !he) {
        report.skipped.push(`rule ${i + 1}: this desk doesn't run the HyperEVM stocks desk`);
        continue;
      }
      const chainId = he?.chainId;
      const { done, pending } = this.committed(key);
      const maxTotal = await this.units(token, r.maxTotal, chainId);
      const maxPer = await this.units(token, r.maxPerDeal, chainId);
      let left = maxTotal - done - pending;

      for (const p of postings) {
        if (room <= 0 || left <= 0n) break;
        if (he ? p.chainId !== he.chainId : this.deps.hyperEvm && p.chainId === this.deps.hyperEvm.chainId) continue; // another chain's posting
        if ((p.side ?? "buy") !== want || getAddress(p.token) !== token || p.status !== "open" || p.expiresAt <= now) continue;
        if (answered.has(p.id)) continue;
        if (p.lock) {
          report.skipped.push(`posting ${p.id}: a locked sale (paid through LockedOtc), which the autopilot doesn't take part in`);
          continue;
        }
        const px = await this.price(r, p, he, maxPer, left);
        if (!px) continue; // paid in something this rule doesn't take
        if ("skip" in px) {
          report.skipped.push(`posting ${p.id}: ${px.skip}`);
          continue;
        }
        const { amount, decimals, pay, payAsset, payDecimals, totalStr } = px;

        // with a desk, a firm quote: the poster fills it in one transaction, from what the desk holds
        const desk = this.deskFor(r);
        let firm = false;
        if (desk && p.fillKey) {
          const why = await this.deskCovers(desk, chainId, r.side === "sell" ? token : payAsset, r.side === "sell" ? amount : parseUnits(totalStr, payDecimals)).catch((e: Error) => e.message);
          if (why) report.skipped.push(`posting ${p.id}: no firm quote, ${why}`);
          else firm = true;
        }

        // funds: what we'd hand over must already be in the wallet, on the rule's chain
        if (me && !firm) {
          const asset = r.side === "sell" ? token : payAsset;
          const need = r.side === "sell" ? amount : parseUnits(totalStr, payDecimals);
          const have = await this.deps.balanceOf(asset, me, chainId).catch(() => 0n);
          if (have < need) {
            report.skipped.push(`posting ${p.id}: wallet doesn't hold enough to cover it`);
            continue;
          }
        }

        const what = `${firm ? "firm " : ""}${r.side === "sell" ? "offer" : "bid"} ${formatUnits(amount, decimals)} for ${totalStr} ${pay} (${r.priceVsMarketPct >= 0 ? "+" : ""}${r.priceVsMarketPct}% vs market) on posting ${p.id}${he ? " (HyperEVM)" : ""}`;
        if (!this.live) {
          report.actions.push(`[dry run] would ${what}`);
          left -= amount;
          room--;
          continue;
        }
        if (firm) {
          const price = parseUnits(totalStr, payDecimals);
          // a request this desk already filled (its ledger was lost, say) isn't quoted again: only one fill can happen
          const before = await this.agent.firmStatus({ desk: desk!, nonce: await this.agent.firmNonceFor(desk!, p.id, chainId), chainId });
          if (before.state !== "open") {
            answered.add(p.id);
            report.skipped.push(`posting ${p.id}: this desk already had its fill on it`);
            continue;
          }
          const sent = await this.agent.sendFirmOffer({ bidId: p.id, desk: desk!, amount, price, ttlSec: this.ttl });
          const [out, outAmount] = r.side === "sell" ? [token, amount] : [payAsset, price];
          this.answers.set(sent.offerId, { key, rfqId: p.id, amount, state: "waiting", firm: { desk: desk!, chainId, nonce: sent.nonce, deadline: sent.deadline, price, out, outAmount, fromBlock: before.block } });
          this.persist();
          answered.add(p.id);
          left -= amount;
          room--;
          report.actions.push(`sent ${what}`);
          continue;
        }
        const res = await this.agent.sendOffer({
          bidId: p.id,
          totalPrice: totalStr,
          amount: formatUnits(amount, decimals),
          payoutAddress: r.side === "sell" ? r.payoutAddress : undefined,
        });
        this.answers.set(res.offerId, { key, rfqId: p.id, amount, state: "waiting" });
        this.persist(); // right away: a crash before the end of the tick must not forget an answer we owe a deposit on
        answered.add(p.id);
        left -= amount;
        room--;
        report.actions.push(`sent ${what}`);
      }
    }

    this.rules.forEach((r, i) => {
      const { done, pending } = this.committed(ruleKey(r));
      const dec = this.decCache.get(`${r.chain === "hyperevm" ? (this.deps.hyperEvm?.chainId ?? "") : ""}:${getAddress(r.token).toLowerCase()}`);
      const f = (v: bigint) => (dec === undefined ? v.toString() : formatUnits(v, dec));
      report.totals.push({ rule: i + 1, side: r.side, token: r.token, done: f(done), pending: f(pending), left: (Number(r.maxTotal) - Number(f(done)) - Number(f(pending))).toString() });
    });
    for (const line of report.actions) this.log(line);
    // the report keeps every skip; the log only shows the new ones (the same posting skipped for the same reason
    // every 30 seconds would bury everything else)
    for (const line of report.skipped) if (!this.lastSkipped.has(line)) this.log(line);
    this.lastSkipped = new Set(report.skipped);
    return report;
  }

  /** Run until `stop()` (or the process ends), one tick every intervalSec. */
  async run(signal?: { stopped: boolean }) {
    const every = Math.max(10, this.cfg.intervalSec ?? 30) * 1000;
    this.log(`autopilot ${this.live ? "LIVE" : "dry run"}: ${this.rules.length} rule(s), every ${every / 1000}s${this.answers.size ? `, ${this.answers.size} answer(s) in play from the ledger` : ""}`);
    while (!signal?.stopped) {
      try {
        await this.tick();
      } catch (e) {
        this.log(`tick failed: ${(e as Error).message}`);
      }
      await new Promise((r) => setTimeout(r, every));
    }
  }

}

/**
 * An autopilot wired to the Ombriq API and chain through `agent`. Elysium tokens are priced from their deepest DEX
 * pool; a HyperEVM stock from its own spot book on Hyperliquid (the price the desk's markets list carries).
 */
export async function createAutopilot(agent: OtcAgent, cfg: AutopilotConfig, log?: (line: string) => void, ledger?: Ledger) {
  const server = await agent.config();
  const heDesk = server.desks?.find((d) => d.key === "hyperevm") ?? null;
  const usdc = heDesk?.payTokens.find((t) => t.symbol === "USDC")?.address;
  const heKntq = heDesk?.payTokens.find((t) => t.discounted)?.address;
  const hyperEvm = heDesk && usdc && heKntq ? { chainId: heDesk.chainId, usdc: getAddress(usdc), kntq: getAddress(heKntq) } : null;

  // HyperEVM stocks by symbol and address, from Hyperliquid's spot metadata as the server lists it
  type Pairs = { pairs: { symbol: string; base: { evm?: { address: string } | null } }[] };
  let stocks: Promise<{ symbol: string; address: Address }[]> | null = null;
  const heStocks = () =>
    (stocks ??= agent.get<Pairs>("/hypercore/pairs").then(
      (r) => r.pairs.filter((p) => p.base.evm?.address).map((p) => ({ symbol: p.symbol, address: getAddress(p.base.evm!.address) })),
      (e) => {
        stocks = null;
        throw e;
      },
    ));
  const resolve = async (r: AutopilotRule): Promise<Address> => {
    if (r.chain !== "hyperevm") return agent.resolveToken(String(r.token));
    const t = String(r.token).trim().replace(/^\$/, "");
    if (isAddress(t)) return getAddress(t);
    const m = (await heStocks()).find((x) => x.symbol.toUpperCase() === t.toUpperCase());
    if (!m) throw new Error(`Unknown HyperEVM stock "${r.token}". Listed: ${(await heStocks()).map((x) => x.symbol).join(", ")}. Any other token works by its 0x address.`);
    return m.address;
  };
  // rules may name tokens by symbol ("wNVDAx", "KNTQ"); the autopilot works on addresses
  cfg = { ...cfg, rules: await Promise.all(cfg.rules.map(async (r) => ({ ...r, token: await resolve(r) }))) };

  type MarketView = { priceUsd: number | null; hypeUsd?: number | null; kntqUsd?: number | null };
  return new Autopilot(agent, cfg, {
    api: (path) => agent.get(path),
    quote: async (token, chainId) => {
      if (hyperEvm && chainId === hyperEvm.chainId) {
        // the stock's live price from its HyperCore book; HYPE and KNTQ in USD from the server's quote prices
        const [list, rows, ref] = await Promise.all([
          heStocks(),
          agent.get<{ symbol: string; ref: { price: number } | null }[]>("/markets"),
          server.kntq ? agent.get<MarketView>(`/token/${server.kntq}/market`) : Promise.resolve(null),
        ]);
        const sym = list.find((x) => x.address === getAddress(token))?.symbol;
        const px = rows.find((m) => m.symbol === sym)?.ref?.price ?? null;
        return { usd: px && px > 0 ? px : null, hypeUsd: ref?.hypeUsd ?? null, kntqUsd: ref?.kntqUsd ?? null };
      }
      const m = await agent.get<MarketView>(`/token/${token}/market`);
      return { usd: m.priceUsd, hypeUsd: m.hypeUsd ?? null, kntqUsd: m.kntqUsd ?? null };
    },
    balanceOf: (asset, who, chainId) => agent.balanceOf(asset, who, chainId),
    decimals: (token, chainId) => agent.decimalsOf(token, chainId),
    kntq: server.kntq,
    hyperEvm,
    burnToken: server.payTokens?.find((p) => p.feeBurned)?.address ?? null,
    log,
    ledger,
  });
}
