import type { Address, Hex } from "viem";

const BASE = (import.meta.env.VITE_API_URL as string | undefined) ?? "/api";

export interface ServerConfig {
  /** product name; also the escrow's EIP-712 domain name, which veil-delivery signatures commit to */
  productName?: string;
  chainId: number;
  network?: {
    name: string;
    nativeCurrency: { name: string; symbol: string; decimals: number };
    /** the RPC wallets add for Elysium: the desk's own /api/rpc, which carries sends through Elysium's inbox */
    rpcUrl: string;
    /** Elysium's own public node, for reads */
    nodeRpcUrl: string;
    explorer: string;
    sendMode: "inbox" | "direct";
    hyperEvm: { chainId: number; rpcUrl: string; explorer: string; inbox: Address };
    /** Montra's contracts, read from its registry by the server (ghost swaps trade through the router) */
    montra?: { registry: Address; router: Address | null; lens: Address | null; poolManager?: Address | null } | null;
  };
  escrow: Address | null;
  /** KNTQ: the ERC-20 pay currency besides native HYPE */
  kntq: Address | null;
  feeVault?: Address | null;
  /** the timelock in front of the fee vault, and the Safe multisig that proposes to it (when set up) */
  timelock?: Address | null;
  teamSafe?: Address | null;
  /** LockedOtc on Elysium: the buyer side of locked-token deals (null = locked sales are off) */
  lockedOtc?: Address | null;
  /** the server's own check of its escrow (the site checks it again itself before any deposit) */
  escrowCheck?: { address: Address; code: boolean; ok: boolean; problems: string[] } | null;
  /** public WalletConnect / Reown project id; null = browser wallets only */
  walletConnectProjectId?: string | null;
  links?: { xHandle: string | null; repoUrl: string | null };
  /** the platform token, filled in from the server once it launches on Montra (PLATFORM_TOKEN_* env vars) */
  platformToken?: { address: Address | null; symbol: string; montraUrl: string | null; discountMin: string | null };
  relayer: { enabled: boolean; address: Address | null; minFee: { hype: string; kntq: string }; sendMode?: "inbox" | "direct" };
  /** the private room: requests only makers holding at least minHolding of the platform token see */
  privateRoom?: { enabled: boolean; token: Address | null; minHolding: string | null };
  /** what deals can be paid in: HYPE, KNTQ and (once live) the platform token, whose fee is burned */
  payTokens?: { symbol: string; address: Address; decimals: number; feeBps?: number; feeBurned?: boolean; native?: boolean }[];
  /** every chain the desk trades on, Elysium first: tokens there, tokenized stocks on HyperEVM (999) */
  desks?: {
    key: "elysium" | "hyperevm";
    chainId: number;
    name: string;
    rpcUrl: string;
    explorer: string;
    escrow: Address | null;
    feeVault: Address | null;
    payTokens: { symbol: string; address: Address; decimals: number; feeBps: number; native?: boolean; discounted?: boolean; feeBurned?: boolean }[];
    /** this chain's veil-delivery relayer; minFee per fee token: hype and kntq on Elysium, hype and usdc on HyperEVM */
    relayer: { enabled: boolean; address: Address | null; minFee: { hype: string; kntq?: string; usdc?: string } } | null;
    escrowCheck: { address: Address; code: boolean; ok: boolean; problems: string[] } | null;
  }[];
}

export interface Rfq {
  id: string;
  /** buy: a buyer posted it, sellers answer. sell: a seller posted it, buyers answer. */
  side?: "buy" | "sell";
  token: Address;
  payToken: Address;
  amount: string | null;
  sizeUsd: number | null;
  note: string | null;
  /** Poster's key: encrypt answers to this. */
  encPubKey: string;
  /** Its one-time fill key: makers can answer with a quote the poster fills in one transaction. */
  fillKey?: Address | null;
  createdAt?: number;
  expiresAt: number;
  status: "open" | "accepted" | "cancelled";
  quoteCount: number;
  /** several answers can each fill part of it */
  partial?: boolean;
  /** the chain it trades on: Elysium (99901) or HyperEVM (999, tokenized stocks) */
  chainId?: number;
  /** in the private room: only makers holding enough of the platform token see it */
  private?: boolean;
  filled?: number;
  /** token base units already covered by accepted fills (fixed-size postings) */
  filledAmount?: string | null;
  /** a locked sale: the buyer gets the tokens on this schedule, counted from when the deal is made */
  lock?: LockPlan | null;
}

export type { LockPlan, DealLock } from "../../../backend/src/locked.ts";
import type { LockPlan, DealLock } from "../../../backend/src/locked.ts";

/** A position on LockedOtc, read from the contract by the server (GET /locks). */
export interface LockPosition {
  dealId: Hex;
  /** the deal's own lock contract (its LockBox), which holds and releases the tokens */
  box: Address;
  rfqId: string;
  beneficiary: Address;
  token: Address;
  amount: string;
  start: number;
  cliff: number;
  end: number;
  claimed: string;
  claimable: string;
  reclaimed: boolean;
  settled: boolean;
}

export interface Fills {
  partial: boolean;
  complete: boolean;
  filledAmount: string | null;
  escrow: Address | null;
  chainId: number;
  /** each deal's own escrow (deals made before an escrow switch stay on the old one) */
  deals: { quoteId: string; dealId: Hex; terms: TermsJson; settleTx: Hex | null; escrow?: Address | null; lock?: DealLock | null }[];
}

export interface SealedQuote {
  id: string;
  sellerEncPubKey: string;
  nonce: string;
  ciphertext: string;
  createdAt: number;
  status: "pending" | "accepted" | "rejected";
}

export type TermsJson = Record<
  "buyer" | "seller" | "token" | "amount" | "payToken" | "price" | "sellerPayout" | "referrer" | "relayerFee" | "deadline" | "salt",
  string
>;

/** GET /makers: listed makers and their track record, checked on-chain */
export interface Maker {
  address: Address;
  name: string;
  listedAt: number;
  stats: { accepted: number; settled: number; open: number; unsettled: number; settleRate: number | null };
}

/** The exact text a maker signs to list or unlist (the server builds the same). */
export const makerMessage = (action: "list" | "unlist", address: Address, name: string, issuedAt: number) =>
  `Ombriq maker\nAction: ${action}\nName: ${name}\nWallet: ${address}\nIssued: ${issuedAt}`;

/** GET /activity: public desk events for the live notifications (never prices or addresses) */
export interface ActivityEvent {
  id: number;
  kind: "posted" | "answered" | "accepted" | "settled";
  rfqId: string;
  side: "buy" | "sell";
  token: Address;
  payToken: Address;
  amount: string | null;
  sizeUsd: number | null;
  tx: Hex | null;
  dealId: Hex | null;
  at: number;
}

export interface DealInfo {
  dealId: Hex;
  terms: TermsJson;
  escrow: Address | null;
  chainId: number;
  /** a locked deal's schedule, beneficiary and nonce (null for an ordinary deal) */
  lock?: DealLock | null;
}

/**
 * A page's first load, riding out a server restart or a dropped connection: a 5xx answer or a network failure is
 * tried again every few seconds (onRetry says so on the page) instead of leaving the page on an error.
 */
export async function withRetry<T>(fn: () => Promise<T>, onRetry?: (msg: string) => void, tries = 10, waitMs = 3000): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await fn();
    } catch (e) {
      const transient = (e instanceof ApiError && e.status >= 500) || e instanceof TypeError;
      if (!transient || i >= tries) throw e;
      onRetry?.(`The desk didn't answer just now (${e instanceof ApiError ? `HTTP ${e.status}` : "connection lost"}). Trying again…`);
      await new Promise((r) => setTimeout(r, waitMs));
    }
  }
}

export class ApiError extends Error {
  status: number;
  /** the server's short error code, e.g. "private" for a private-room request without a pass */
  code: string | null;
  constructor(status: number, message: string, code: string | null = null) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

// ─────────────────────────── the private room pass (kept for this tab only) ───────────────────────────

const ROOM_KEY = "ombriq.roomPass";
export type RoomPass = { pass: string; address: Address; expiresAt: number };
/** This tab's room pass while it has at least a minute left, else null. */
export function roomPass(): RoomPass | null {
  try {
    const p = JSON.parse(sessionStorage.getItem(ROOM_KEY) ?? "null") as RoomPass | null;
    return p && p.expiresAt - 60 > Date.now() / 1000 ? p : null;
  } catch {
    return null;
  }
}
export function setRoomPass(p: RoomPass | null) {
  if (p) sessionStorage.setItem(ROOM_KEY, JSON.stringify(p));
  else sessionStorage.removeItem(ROOM_KEY);
  window.dispatchEvent(new Event("ombriq:room"));
}

/** An API path with every interpolated value encoded: an id from a page's URL can't step into another route. */
function route(parts: TemplateStringsArray, ...values: (string | number)[]): string {
  return parts.reduce((out, part, i) => out + part + (i < values.length ? encodeURIComponent(String(values[i])) : ""), "");
}

async function req<T>(method: string, path: string, body?: unknown, token?: string): Promise<T> {
  const res = await fetch(BASE + path, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      // makers who entered the private room see its requests
      ...(roomPass() ? { "x-room-pass": roomPass()!.pass } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detail = json.problems ? `: ${json.problems.join("; ")}` : json.issues ? `: ${json.issues.map((i: any) => i.message).join("; ")}` : "";
    // a private-room refusal carries a sentence for people in `message`
    const text = json.error === "private" && json.message ? json.message : (json.error ?? `HTTP ${res.status}`) + detail;
    throw new ApiError(res.status, text, typeof json.error === "string" ? json.error : null);
  }
  return json as T;
}

export interface MarketRow {
  symbol: string;
  name: string;
  address: Address;
  kind: "stock" | "etf" | "crypto";
  decimals?: number;
  /** the token's own dollar price on Elysium (quote assets, priced from Hyperliquid), when known */
  onchainUsd?: number | null;
  /** one of the busiest Montra launches right now, added by the server on top of the fixed list */
  trending?: boolean;
  imageUrl?: string | null;
  /** live reference price from the token's HyperCore spot market; null when there is none or it is unreachable */
  ref: {
    source: string;
    ticker: string;
    exchange: string | null;
    currency: string;
    price: number;
    prevClose: number | null;
    changePct: number | null;
    weekChangePct: number | null;
    volume24hUsd?: number | null;
    time: number;
    spark: number[];
  } | null;
  desk: { open: number; buy: number; sell: number };
}
/** Public receipt of a settled deal, rebuilt from the chain */
/** per pay currency, base units (18 decimals each): HYPE, KNTQ and the platform token */
type Amounts = { hype: string; kntq: string; platform: string };

/** GET /stats: settled volume and fees in base units, plus the fee vault. */
/** the Explore board: Montra launches by tab, each with the live requests open on this desk */
/** GET /hypercore/quote: a walk of the live book for one size (no order is sent) */
export interface StockQuote {
  symbol: string;
  pair: string;
  side: "buy" | "sell";
  mid: number;
  avgPx: number;
  worstPx: number;
  size: number;
  notionalUsd: number;
  impactPct: number;
  feePct: number;
  feeAsset: string;
  receive: { asset: string; amount: number };
  costPct: number;
  complete: boolean;
  bookTime: number;
}
export type ExploreTab = "trending" | "new" | "graduating" | "graduated";
export interface ExploreRow {
  address: Address;
  name: string;
  symbol: string;
  imageUrl: string | null;
  quote: { symbol: string; address: Address };
  priceUsd: number | null;
  marketCapUsd: number | null;
  volume24hUsd: number | null;
  volume1hUsd: number | null;
  change24hPct: number | null;
  holders: number | null;
  swaps24h: number | null;
  traders1h: number | null;
  launchedAt: number | null;
  lastTradeAt: number | null;
  feePct: number | null;
  graduation: { stage: string; progressPct: number; graduatedAt: number | null } | null;
  feeTo: string | null;
  desk: { open: number; buy: number; sell: number };
}
export interface ExplorePage {
  tab: ExploreTab;
  page: number;
  pages: number;
  total: number;
  rows: ExploreRow[];
}

export interface DeskStats {
  deals: { accepted: number; settled: number; refunded: number; open: number };
  volume: Amounts;
  fees: { protocol: Amounts; referrer: Amounts };
  /** platform tokens the escrow burned itself at settlement (the fee on deals paid in it) */
  burnedOnSettle?: string;
  /** totals over settled deals with a DEX snapshot: what buyers saved and sellers gained vs DEX market orders */
  vsDex?: { deals: number; buyersSavedUsd: number; sellersGainedUsd: number };
  volumeUsd: number | null;
  hypeUsd: number | null;
  kntqUsd: number | null;
  postings: { total: number; open: number; answers: number };
  tokensTraded: number;
  vault: {
    address: string;
    hypeWaiting: string;
    kntqWaiting: string;
    totalBurned: string;
    burnedAtDead: string | null;
    /** buy route in use, and one queued behind the 2-day timelock (eta in unix seconds, 0 = none) */
    route: { active: string; pending: string; pendingEta: number } | null;
  } | null;
  updatedAt: number;
}

export interface ReferralSummary {
  referrer: string;
  deals: { accepted: number; settled: number };
  earned: Amounts;
  recent: { dealId: string; payToken: string; fee: string; settleTx: string | null; acceptedAt: number }[];
}

export interface DealReceipt {
  txHash: Hex;
  dealId: Hex;
  block: string;
  timestamp: number;
  settledBy: "depositPayment" | "depositTokens" | "depositTokensFor" | "fill";
  /** a firm quote filled in one transaction: the maker's desk stood on both sides of the escrow deal */
  fill?: { desk: Address; taker: Address; to: Address; deskSells: boolean };
  terms: Record<string, string>;
  protocolFee: string;
  referrerFee: string;
  relayerFee: string;
  sellerProceeds: string;
  /** the block against a DEX market order of the same size, at settlement (null: no snapshot) */
  vsDex?: VsDex | null;
}

/** GET /control: who controls what, read live from the chain. */
export interface ControlReport {
  escrow: { address: Address | null; owner: null; note: string };
  vault: {
    address: Address;
    owner: Address;
    ownerKind: "safe" | "timelock" | "account" | "contract";
    keeper: Address;
    keeperKind: "safe" | "timelock" | "account" | "contract";
    pendingOwner: Address | null;
    route: { active: Address | null; pending: Address | null; pendingEta: number };
    holds: { hype: string; kntq: string };
    totalBurned: string;
  };
  safe: { address: Address; threshold: number; signers: { address: Address }[]; version: string | null } | null;
  timelock: { address: Address; minDelay: number; queued: { id: Hex; target: Address; selector: string; label: string; readyAt: number }[]; queuedKnown: boolean } | null;
  burnedAtDead: string | null;
  updatedAt: number;
}

export interface VsDex {
  sizeUsd: number;
  dealUsd: number;
  tokenUsd: number;
  liquidityUsd: number;
  buyerSavedUsd: number | null;
  sellerGainedUsd: number | null;
  buyImpactPct: number | null;
  sellImpactPct: number | null;
  thin: boolean;
}
/** DEX snapshot of any token (reference only; deals settle at the sealed price) */
export interface TokenMarket {
  address: Address;
  symbol: string | null;
  name: string | null;
  priceUsd: number | null;
  marketCap: number | null;
  liquidityUsd: number | null;
  change24h: number | null;
  volume24h: number | null;
  imageUrl: string | null;
  pairUrl: string | null;
  pools: number;
  hypeUsd: number | null;
  kntqUsd: number | null;
}
export type ChartRange ="1d" | "5d" | "1mo" | "6mo" | "1y";
export interface Candle {
  t: number;
  o: number;
  h: number;
  l: number;
  c: number;
  v: number;
}
export interface MarketChart {
  symbol: string;
  range: ChartRange;
  exchange: string | null;
  currency: string;
  price: number;
  prevClose: number | null;
  changePct: number | null;
  rangeChangePct: number | null;
  time: number;
  candles: Candle[];
}

/** what a posting is paid in: native HYPE, KNTQ, or the platform token */
export type PayChoice = "HYPE" | "KNTQ" | "USDC" | "PLATFORM";

let cfgPromise: Promise<ServerConfig> | null = null;

export const api = {
  config: () => (cfgPromise ??= req<ServerConfig>("GET", "/health")),
  listRfqs: () => req<Rfq[]>("GET", "/rfqs"),
  markets: () => req<MarketRow[]>("GET", "/markets"),
  explore: (tab: ExploreTab, page = 1) => req<ExplorePage>("GET", route`/explore?tab=${tab}&page=${page}`),
  /** what a market order of this size would cost on the stock's own HyperCore book, right now */
  stockQuote: (symbol: string, side: "buy" | "sell", usd: number) =>
    req<StockQuote>("GET", route`/hypercore/quote?symbol=${symbol}&side=${side}&usd=${usd}`),
  marketChart: (symbol: string, range: ChartRange) => req<MarketChart>("GET", route`/markets/${symbol}/chart?range=${range}`),
  /** the poster passes its manage token: that also opens its own private-room request */
  getRfq: (id: string, t?: string) => req<Rfq>("GET", route`/rfqs/${id}`, undefined, t),
  /** trade a signed room message for a pass (the desk checks the wallet's holding) */
  roomPass: (body: { address: Address; issuedAt: number; signature: Hex }) => req<RoomPass>("POST", "/room/pass", body),
  createRfq: (body: {
    side: "buy" | "sell";
    token: string;
    payToken: PayChoice;
    amount?: string;
    sizeUsd?: number;
    replySeconds: number;
    encPubKey: string;
    /** the address of the request's one-time fill key, so makers can send quotes you fill in one transaction */
    fillKey?: Address;
    note?: string;
    allowPartial?: boolean;
    /** omitted: Elysium. 999: the HyperEVM stocks desk */
    chainId?: number;
    /** the private room: only makers holding enough of the platform token see it */
    private?: boolean;
    /** a locked sale (sell requests on Elysium): the buyer gets the tokens on this schedule */
    lock?: LockPlan;
  }) => req<{ id: string; manageToken: string; expiresAt: number }>("POST", "/rfqs", body),
  cancelRfq: (id: string, t: string) => req<{ ok: true }>("POST", route`/rfqs/${id}/cancel`, {}, t),
  listQuotes: (id: string, t: string) => req<SealedQuote[]>("GET", route`/rfqs/${id}/quotes`, undefined, t),
  submitQuote: (id: string, body: { sellerEncPubKey: string; nonce: string; ciphertext: string }) =>
    req<{ quoteId: string; quoteToken: string }>("POST", route`/rfqs/${id}/quotes`, body),
  accept: (id: string, t: string, quoteId: string, terms: TermsJson, lock?: DealLock) =>
    req<DealInfo & { complete?: boolean }>("POST", route`/rfqs/${id}/accept`, lock ? { quoteId, terms, lock } : { quoteId, terms }, t),
  /** a wallet's locked positions, once paid in */
  locks: (beneficiary: string) => req<{ lockedOtc: Address | null; positions: LockPosition[] }>("GET", route`/locks?beneficiary=${beneficiary}`),
  deals: (id: string, t: string) => req<Fills>("GET", route`/rfqs/${id}/deals`, undefined, t),
  getDeal: (id: string, t: string) => req<DealInfo & { quoteId: string }>("GET", route`/rfqs/${id}/deal`, undefined, t),
  getQuote: (id: string, t: string) =>
    req<{ id: string; status: SealedQuote["status"]; rfq: Rfq; dealId: Hex | null; terms: TermsJson | null; escrow: Address | null; lock?: DealLock | null }>(
      "GET",
      route`/quotes/${id}`,
      undefined,
      t,
    ),
  token: (address: string, chainId?: number) =>
    req<{ address: Address; isContract: boolean; name: string | null; symbol: string | null; decimals: number | null; permit: boolean }>(
      "GET",
      chainId ? route`/token/${address}?chainId=${chainId}` : route`/token/${address}`,
    ),
  tokenMarket: (address: string) => req<TokenMarket>("GET", route`/token/${address}/market`),
  receipt: (tx: string, chainId?: number) => req<DealReceipt>("GET", chainId ? route`/receipts/${tx}?chainId=${chainId}` : route`/receipts/${tx}`),
  dealReceipt: (dealId: string) => req<{ txHash: Hex }>("GET", route`/deals/${dealId}/receipt`),
  control: () => req<ControlReport>("GET", "/control"),
  dealState: (escrow: string, id: string) => req<{ status: number; buyerFunded: boolean; sellerFunded: boolean }>("GET", route`/deals/${id}/state?escrow=${escrow}`),
  stats: () => req<DeskStats>("GET", "/stats"),
  makers: () => req<Maker[]>("GET", "/makers"),
  setMaker: (body: { action: "list" | "unlist"; address: Address; name: string; issuedAt: number; signature: Hex }) =>
    req<{ address: Address; name: string; listed: boolean }>("POST", "/makers", body),
  activity: (after: number | null) => req<{ cursor: number; events: ActivityEvent[] }>("GET", after === null ? "/activity" : route`/activity?after=${after}`),
  referrals: (address: string) => req<ReferralSummary>("GET", route`/referrals/${address}`),
  /** a firm quote was filled: the server reads the deal from this transaction */
  reportFilled: (rfqId: string, t: string, quoteId: string, txHash: string) =>
    req<{ ok: true; dealId: Hex; txHash: Hex }>("POST", route`/rfqs/${rfqId}/filled`, { quoteId, txHash }, t),
  reportSettled: (rfqId: string, txHash: string) => req<{ ok: true; txHash: Hex }>("POST", route`/rfqs/${rfqId}/settled`, { txHash }),
  relayDeposit: (body: unknown) => req<{ txHash: Hex; dealId: Hex }>("POST", "/relay/deposit", body),
};
