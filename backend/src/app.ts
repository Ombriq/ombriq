import { Hono } from "hono";
import type { DealLock } from "./locked.ts";
import type { Address, Hex } from "viem";
import type { DatabaseSync } from "node:sqlite";
import type { Config } from "./config.ts";
import type { PriceQuote, PriceSource, TokenInfo } from "./price.ts";
import type { TokenMarket } from "./dexmarket.ts";
import type { DealReceipt } from "./receipt.ts";
import type { StatsChain } from "./stats.ts";
import type { Range, RefQuote } from "./markets.ts";
import type { QuotePrices } from "./quoteprices.ts";
import type { LaunchPrices, Trending } from "./trending.ts";
import type { ImpactFn } from "./impact.ts";
import type { BackupStatus } from "./backup.ts";
import type { PoolFn } from "./pools.ts";
import type { OpsStatus } from "./monitor.ts";
import type { Withdrawals } from "./withdrawals.ts";
import type { Relayer } from "./relayer.ts";
import type { ControlReport } from "./control.ts";
import type { EscrowCheck } from "./escrow-check.ts";
import type { Explore } from "./explore.ts";
import type { Logos } from "./logos.ts";
import { createContext } from "./routes/context.ts";
import { useMiddleware } from "./routes/middleware.ts";
import { systemRoutes } from "./routes/system.ts";
import { rfqRoutes } from "./routes/rfqs.ts";
import { receiptRoutes } from "./routes/receipts.ts";
import { tokenRoutes } from "./routes/tokens.ts";
import { statsRoutes } from "./routes/stats.ts";
import { marketRoutes } from "./routes/markets.ts";
import { hypercoreRoutes } from "./routes/hypercore.ts";
import { shieldedRoutes } from "./routes/shielded.ts";
import type { Shielded } from "./shielded-server.ts";
import { createHyperCore, type HyperCore } from "./hypercore/market.ts";
import { startFeed, type FeedSend } from "./feed.ts";

export interface Deps {
  cfg: Config;
  db: DatabaseSync;
  relayer: Relayer;
  /** veil-delivery relayers of the other desks' chains, by chain id (desks.ts) */
  relayers?: Record<number, Relayer>;
  readPrice: (token: Address, src: PriceSource) => Promise<PriceQuote>;
  readToken?: (token: Address, chainId?: number) => Promise<TokenInfo>;
  /** live reference price of a market on Hyperliquid's own spot market (defaults to a cached HyperCore reader) */
  refQuote?: (ticker: string, range: Range) => Promise<RefQuote>;
  /** DEX market snapshot of any token (defaults to cached DexScreener lookups) */
  tokenMarket?: (token: Address) => Promise<TokenMarket>;
  /** dollar prices of Elysium's quote assets: HYPE, KNTQ, the tokenized stocks (defaults to Montra's API) */
  quotePrices?: QuotePrices;
  /** crypto trading now on Elysium, added to the market board (defaults to Montra's busiest launches) */
  trending?: Trending;
  /** the desk's Elysium JSON-RPC for wallets (reads, and sends carried through the inbox) */
  rpc?: (body: unknown) => Promise<unknown>;
  /** the true cost of a market order of some size on a Montra launch's pool, from Montra's quote */
  impact?: ImpactFn;
  /** the pool a token is quoted and ghost-swapped in (pools.ts) */
  pool?: PoolFn;
  /** dollar price of a Montra launch (defaults to Montra's API) */
  launchPrices?: LaunchPrices;
  /** withdrawals from Elysium to HyperEVM: status and the claim call */
  withdrawals?: Withdrawals;
  /** the relayer's balances and what is running low */
  ops?: () => OpsStatus;
  /** database backups: last local and off-site copy, and why off-site last failed */
  backups?: () => BackupStatus;
  /** Montra's registry, router and lens, as last read from the registry */
  montra?: () => { registry: Address; router: Address | null; lens: Address | null; poolManager: Address | null };
  /** rebuild a settled deal's receipt from its settlement transaction */
  readReceipt?: (txHash: Hex, chainId?: number) => Promise<DealReceipt>;
  /** a deal's state on an escrow: 0 none, 1 open, 2 settled, 3 refunded, and which sides have deposited */
  readDeal?: (escrow: Address, id: Hex) => Promise<{ status: number; buyerFunded: boolean; sellerFunded: boolean }>;
  /** the owner and signer of a maker's desk (MakerDesk), on its escrow's chain, for the makers' track record */
  readDeskKeys?: (desk: Address, escrow: Address) => Promise<Address[]>;
  /** a locked deal's box on LockedOtc, null until the deal is paid in (no box yet) */
  readLock?: (id: Hex) => Promise<{ box: Address; beneficiary: Address; token: Address; amount: bigint; start: number; cliff: number; end: number; claimed: bigint; claimable: bigint; reclaimed: boolean; settled: boolean } | null>;
  /** the box LockedOtc would make for this beneficiary, schedule and nonce (LockedOtc.boxAddress) */
  lockBoxAddress?: (lock: DealLock) => Promise<Address>;
  /** on-chain reads for the stats and referral pages (deal status, fees, the fee vault) */
  statsChain?: StatsChain;
  /** live read of who controls the fee vault (owner, keeper, Safe, timelock and its queue) */
  controlReader?: () => Promise<ControlReport>;
  /** the escrow's code check: null while it runs (or with no escrow) */
  escrowCheck?: () => EscrowCheck | null;
  /** every desk's escrow check, by chain id (null while it runs) */
  escrowChecks?: () => Record<number, EscrowCheck | null>;
  /** Montra's launches for the Explore board (defaults to Montra's public API) */
  explore?: Explore;
  /** token logos fetched and checked server-side, served at /api/logo/:address (see logos.ts) */
  logos?: Logos;
  /** Hyperliquid's own order book for the listed stocks (defaults to the public info API) */
  hypercore?: HyperCore;
  /** the public feed for community channels (feed.ts): new requests and settled deals, never a price */
  feed?: FeedSend;
  /** the private room (room.ts): a wallet's platform-token balance on the primary chain, and a signature check */
  roomBalance?: (holder: Address) => Promise<bigint>;
  verifySig?: (address: Address, message: string, signature: Hex) => Promise<boolean>;
  /** the shielded pool (shielded-server.ts): its index, the association set and the withdrawal relayer */
  shielded?: Shielded;
  now?: () => number; // unix seconds, injectable for tests
}

/**
 * The API (mounted at /api by site.ts). Each part lives in src/routes: middleware.ts (CORS, size cap, rate
 * limits, errors), system.ts (health, bridge, RPC, relayer, docs), rfqs.ts (postings, encrypted quotes, deals),
 * receipts.ts, tokens.ts, stats.ts, markets.ts and hypercore.ts (stocks on Hyperliquid's order book), all sharing
 * one context (context.ts).
 */
export function createApp(deps: Deps) {
  const x = createContext(deps);
  const app = new Hono();
  useMiddleware(app, x);
  systemRoutes(app, x);
  rfqRoutes(app, x);
  receiptRoutes(app, x);
  tokenRoutes(app, x);
  statsRoutes(app, x);
  marketRoutes(app, x);
  hypercoreRoutes(app, x, deps.hypercore ?? createHyperCore());
  shieldedRoutes(app, deps.shielded);
  if (deps.feed) {
    startFeed(x.activity, deps.feed, {
      site: x.cfg.publicUrl,
      chainOf: (id) => {
        const r = x.rfq(id);
        return r ? x.deskOf(r).chainId : null;
      },
      hyperEvmId: x.desks.find((d) => d.key === "hyperevm")?.chainId ?? null,
      tokenMeta: x.tokenMeta,
    }, { log: (l) => console.warn(l) });
  }
  return app;
}
