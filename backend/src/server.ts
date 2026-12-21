import { fileURLToPath } from "node:url";
import { serve } from "@hono/node-server";
import { createApp } from "./app.ts";
import { clients, createSender, directPoster } from "./chain.ts";
import { loadConfig } from "./config.ts";
import { openDb } from "./db.ts";
import { readPrice, readTokenInfo } from "./price.ts";
import { readReceipt } from "./receipt.ts";
import { createRelayer } from "./relayer.ts";
import { createSite } from "./site.ts";
import { chainStats, type StatsChain } from "./stats.ts";
import { MakerDeskAbi } from "./abi/MakerDesk.ts";
import { OtcEscrowAbi } from "./abi/OtcEscrow.ts";
import { blockscoutScheduled, firstScheduled, creationBlock, readControl, rpcScheduled, type ScanStore } from "./control.ts";
import { getAddress, zeroAddress, type Address } from "viem";
import { createAutoBurn, DEFAULT_POLICY } from "./autoburn.ts";
import { createFeeForward, feeForwardDeps } from "./feeforward.ts";
import { LOCK_BOX_ABI, LOCKED_OTC_ABI, lockArg } from "./locked.ts";
import { createRpcProxy, upstreamRpc } from "./rpcproxy.ts";
import { montraAddresses } from "./montra.ts";
import { createQuotePrices } from "./quoteprices.ts";
import { createImpact } from "./impact.ts";
import { createPools } from "./pools.ts";
import { deskOfEscrow, desksOf } from "./desks.ts";
import { checkEscrow, type EscrowCheck } from "./escrow-check.ts";
import { createMonitor, DEFAULT_MIN_ELYSIUM, DEFAULT_MIN_HYPEREVM, webhookAlert } from "./monitor.ts";
import { scheduleBackups } from "./backup.ts";
import { offsiteFromEnv, type OffsiteConfig } from "./offsite.ts";
import { hyperEvmChain } from "./chain.ts";
import { createWithdrawals } from "./withdrawals.ts";
import { feedFromEnv } from "./feed.ts";
import { createShielded } from "./shielded-server.ts";
import { createPublicClient, erc20Abi, http, parseEther, verifyMessage, type PublicClient } from "viem";
import { privateKeyToAccount } from "viem/accounts";

try {
  process.loadEnvFile();
} catch {
  // no .env file: fall back to the real environment
}

const cfg = loadConfig();
// one set of clients for the whole process: every Elysium send shares one nonce queue
const { publicClient, sender, post, relayerAddress } = clients(cfg);

const db = openDb(cfg.dbPath);
// one alert line to ALERT_WEBHOOK_URL (Discord, Slack or any JSON receiver): low relayer balances, failing backups
const alert = process.env.ALERT_WEBHOOK_URL ? webhookAlert(process.env.ALERT_WEBHOOK_URL, cfg.productName) : undefined;
// copies of the database every BACKUP_EVERY_HOURS (default 6; 0 turns it off), the newest BACKUP_KEEP kept, and
// with the BACKUP_S3_* settings each one encrypted to object storage off this server (offsite.ts)
let offsite: OffsiteConfig | null = null;
let offsiteProblem: string | null = null;
try {
  offsite = offsiteFromEnv(process.env);
} catch (e) {
  offsiteProblem = `settings: ${(e as Error).message}`;
  console.error(`off-site backups are OFF: ${(e as Error).message}`);
}
const backups = scheduleBackups(db, cfg.dbPath, Number(process.env.BACKUP_EVERY_HOURS ?? 6), {
  keep: Number(process.env.BACKUP_KEEP ?? 8),
  offsite,
  configError: offsiteProblem,
  alert,
});

/** The relayer's HYPE on HyperEVM and Elysium, checked every 2 minutes; low balances alert ALERT_WEBHOOK_URL. */
const hyperEvmReader = createPublicClient({ chain: hyperEvmChain(cfg.send.hyperEvmRpcUrl), transport: http(cfg.send.hyperEvmRpcUrl, { timeout: 10_000 }) });
const ethOr = (v: string | undefined, d: bigint) => {
  try {
    return v ? parseEther(v) : d;
  } catch {
    return d;
  }
};
const monitor = createMonitor({
  relayer: relayerAddress,
  elysium: publicClient,
  hyperEvm: hyperEvmReader,
  minHyperEvm: ethOr(process.env.LOW_HYPEREVM_HYPE, DEFAULT_MIN_HYPEREVM),
  minElysium: ethOr(process.env.LOW_ELYSIUM_HYPE, DEFAULT_MIN_ELYSIUM),
  alert,
});
if (relayerAddress) {
  const tick = () => void monitor.check().catch(() => {});
  tick();
  setInterval(tick, 120_000).unref();
}

/**
 * Timelock queue: the explorer's log API when EXPLORER_API is set (a Blockscout instance), else CallScheduled
 * logs read from the Elysium node in small ranges, with the scan position kept in the database.
 */
// where the scan starts: TIMELOCK_SCAN_FROM, else the block the timelock was created in (found on-chain once)
const TIMELOCK_SCAN_FROM = process.env.TIMELOCK_SCAN_FROM ? BigInt(process.env.TIMELOCK_SCAN_FROM) : null;
db.exec("CREATE TABLE IF NOT EXISTS scan_state (key TEXT PRIMARY KEY, json TEXT NOT NULL)");
const scanGet = db.prepare("SELECT json FROM scan_state WHERE key = ?");
const scanPut = db.prepare("INSERT INTO scan_state (key, json) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET json = excluded.json");
const scanStore: ScanStore = {
  get: (k) => {
    const row = scanGet.get(`timelock:${k}`) as { json: string } | undefined;
    return row ? JSON.parse(row.json) : null;
  },
  set: (k, v) => void scanPut.run(`timelock:${k}`, JSON.stringify(v)),
};
const scanFrom = async (tl: Address) => {
  if (TIMELOCK_SCAN_FROM !== null) return TIMELOCK_SCAN_FROM;
  try {
    return await creationBlock(publicClient, tl);
  } catch (e) {
    const why = (e as Error).message.split(/\r?\n/)[0];
    console.warn(`timelock queue: couldn't find the timelock's creation block (${why}); scanning from block 0`);
    return 0n;
  }
};
const rpcQueue = rpcScheduled([publicClient], scanFrom, { store: scanStore, span: 1_000n });
const scheduledReader = process.env.EXPLORER_API ? firstScheduled(blockscoutScheduled(process.env.EXPLORER_API), rpcQueue) : rpcQueue;
// keep the scan caught up with the chain even when nobody is looking (about one RPC call per tick)
if (cfg.timelock) {
  let lastWarn = 0;
  const tl = cfg.timelock;
  const tick = () =>
    rpcQueue(tl).catch((e: Error) => {
      if (Date.now() - lastWarn > 600_000) {
        lastWarn = Date.now();
        console.warn(`timelock queue scan: ${(e?.message ?? String(e)).split(/\r?\n/)[0].slice(0, 300)}`);
      }
    });
  void tick();
  setInterval(tick, 30_000).unref();
}

/**
 * Automatic burns, when the relayer key is the fee vault's keeper: every 5 minutes, quote the vault's route
 * through Montra and burn with that quote (less slippage) as the minimum. Off with AUTO_BURN=0.
 */
if (cfg.feeVault && sender && process.env.AUTO_BURN !== "0") {
  const step = createAutoBurn(publicClient, sender, cfg.feeVault, {
    ...DEFAULT_POLICY,
    ...(process.env.BURN_SLIPPAGE_BPS ? { slippageBps: BigInt(process.env.BURN_SLIPPAGE_BPS) } : {}),
  });
  let last = "";
  let busy = false;
  const run = async () => {
    if (busy) return;
    busy = true;
    try {
      const r = await step();
      if (!r.startsWith("wait") || r !== last) console.log(`auto-burn ${r}`);
      last = r;
    } catch (e) {
      console.warn(`auto-burn: ${((e as Error).message ?? String(e)).split(/\r?\n/)[0].slice(0, 300)}`);
      last = "";
    } finally {
      busy = false;
    }
  };
  setTimeout(run, 20_000).unref();
  setInterval(run, 300_000).unref();
}

const quotePrices = createQuotePrices();
// Montra's router, lens and PoolManager, read from its registry (mainnet only): ghost swaps trade through the router
const montra = cfg.chainId === 99901 ? montraAddresses(publicClient) : null;
// the pool each token is quoted and ghost-swapped in: a Montra launch's, or a market's pinned HYPE pool
const pools = montra ? createPools({ client: publicClient, lens: () => montra.current().lens, poolManager: () => montra.current().poolManager }) : null;
/**
 * Is ESCROW_ADDRESS really Ombriq's escrow (escrow-check.ts), deployed with this server's name, KNTQ, platform
 * token and fee vault? Until it passes, the relayer deposits nothing and /api/rpc carries nothing to it. Retried
 * every minute while the chain can't be read; a contract's code never changes, so one pass is enough.
 */
let escrowCheck: EscrowCheck | null = null;
if (cfg.escrow) {
  const run = () =>
    checkEscrow(publicClient, cfg.escrow!, { chainId: cfg.chainId, productName: cfg.productName, quoteToken: cfg.kntq, burnToken: cfg.platformToken.address ?? undefined, feeRecipient: cfg.feeVault }).then(
      (r) => {
        escrowCheck = r;
        if (r.ok) console.log(`escrow ${r.address}: code and settings check out`);
        else console.error(`ESCROW CHECK FAILED for ${r.address}: ${r.problems.join("; ")}. The relayer and /api/rpc won't touch it.`);
      },
      (e) => {
        console.warn(`escrow check: couldn't read the chain (${(e as Error).message.split(/\r?\n/)[0]}); trying again in a minute`);
        setTimeout(run, 60_000).unref();
      },
    );
  void run();
}
const rpc = createRpcProxy({
  chainId: cfg.chainId,
  upstream: upstreamRpc([cfg.rpcUrl, ...cfg.rpcFallbacks]),
  client: publicClient,
  escrow: cfg.escrow,
  escrowUsable: () => !cfg.escrow || escrowCheck?.ok === true,
  post,
  router: () => montra?.current().router ?? null,
  feeVault: cfg.feeVault,
  contracts: {
    lockedOtc: cfg.lockedOtc,
    safe: cfg.teamSafe,
    timelock: cfg.timelock,
    shielded: cfg.shielded ? { entrypoint: cfg.shielded.entrypoint, pool: cfg.shielded.pool, maxDeposit: cfg.shielded.maxDeposit } : null,
  },
});

/**
 * The shielded pool (shielded-server.ts): its index, and with ASP_POSTMAN_KEY the association set. The relayer key
 * relays withdrawals (it pays their gas and takes their fee); the postman key only signs updateRoot, and its posts
 * reach Elysium the same way as the relayer's (inbox), so it needs a little HYPE on Elysium only.
 */
const shielded = cfg.shielded
  ? createShielded({
      settings: cfg.shielded,
      chainId: cfg.chainId,
      client: publicClient,
      relaySender: sender,
      postman: cfg.shielded.postmanKey && post ? createSender(cfg, publicClient, privateKeyToAccount(cfg.shielded.postmanKey), post) : null,
    })
  : null;
if (cfg.shielded) {
  if (cfg.shielded.postmanKeyProblem) console.warn(cfg.shielded.postmanKeyProblem);
  else if (!cfg.shielded.postmanKey) console.warn("ASP_POSTMAN_KEY not set: this server won't post the shielded pool's association set");
  else console.log(`shielded pool: the association set is posted by ${privateKeyToAccount(cfg.shielded.postmanKey).address}`);
  shielded!.start();
}

/**
 * The HyperEVM desk (stocks): its own reader, a direct sender from the relayer key (same address and balance the
 * inbox posts use on HyperEVM), its own relayer, and the same code check for its escrow (USDC and KNTQ as its pay and
 * discounted tokens, this server's name). Until that escrow passes, its relayer deposits nothing.
 */
const desks = desksOf(cfg);
const heDesk = desks.find((d) => d.key === "hyperevm") ?? null;
const heClient = heDesk ? (createPublicClient({ chain: hyperEvmChain(heDesk.rpcUrl), transport: http(heDesk.rpcUrl, { timeout: 10_000 }) }) as PublicClient) : null;
let heEscrowCheck: EscrowCheck | null = null;
if (heDesk?.escrow && heClient) {
  const run = () =>
    checkEscrow(heClient, heDesk.escrow!, { chainId: heDesk.chainId, productName: cfg.productName, quoteToken: heDesk.quoteToken, burnToken: heDesk.discountToken, feeRecipient: heDesk.feeVault ?? undefined }).then(
      (r) => {
        heEscrowCheck = r;
        if (r.ok) console.log(`HyperEVM escrow ${r.address}: code and settings check out`);
        else console.error(`HYPEREVM ESCROW CHECK FAILED for ${r.address}: ${r.problems.join("; ")}. Its relayer won't touch it.`);
      },
      (e) => {
        console.warn(`HyperEVM escrow check: couldn't read the chain (${(e as Error).message.split(/\r?\n/)[0]}); trying again in a minute`);
        setTimeout(run, 60_000).unref();
      },
    );
  void run();
}
const heSender = heDesk && heClient && cfg.relayerKey ? createSender(cfg, heClient, privateKeyToAccount(cfg.relayerKey), directPoster(heClient), heDesk.chainId) : null;
const heRelayer = heDesk && heClient ? createRelayer(cfg, { publicClient: heClient, sender: heSender, desk: heDesk, escrowCheck: () => heEscrowCheck }) : null;
/**
 * The stocks desk's fees into the $OMBR burn (feeforward.ts): with FEE_FORWARDER_KEY set, every 10 minutes the
 * wallet it names moves what the HyperEVM escrow paid it (USDC through HyperCore into HYPE, and HYPE) over to the
 * fee vault on Elysium, where auto-burn spends it. Off with FEE_FORWARD=0.
 */
const forwarderKey = process.env.FEE_FORWARDER_KEY?.trim();
if (forwarderKey && process.env.FEE_FORWARD !== "0") {
  if (!/^0x[0-9a-fA-F]{64}$/.test(forwarderKey)) console.error("FEE_FORWARDER_KEY is not a 64-hex-character private key; fee forwarding is OFF");
  else if (!cfg.feeVault) console.error("fee forwarding is OFF: no FEE_VAULT_ADDRESS to send to");
  // the relayer's own HYPE would be swept into the burn, and the two would race each other's nonces
  else if (cfg.relayerKey && privateKeyToAccount(cfg.relayerKey).address === privateKeyToAccount(forwarderKey as `0x${string}`).address) {
    console.error("fee forwarding is OFF: FEE_FORWARDER_KEY is the relayer's key; give the fee wallet a key of its own");
  }
  else {
    const { address, deps } = feeForwardDeps(cfg, forwarderKey as `0x${string}`, publicClient, cfg.feeVault, heDesk?.rpcUrl);
    if (!heDesk?.feeVault || heDesk.feeVault.toLowerCase() !== address.toLowerCase()) {
      console.warn(`fee forwarding: the HyperEVM desk's fee address (${heDesk?.feeVault ?? "none"}) isn't this wallet (${address}); only what reaches ${address} is forwarded`);
    }
    const step = createFeeForward(deps);
    let busy = false;
    const run = async () => {
      if (busy) return;
      busy = true;
      try {
        for (const line of await step()) console.log(`fee forward: ${line}`);
      } catch (e) {
        console.warn(`fee forward: ${((e as Error).message ?? String(e)).split(/\r?\n/)[0].slice(0, 300)}`);
      } finally {
        busy = false;
      }
    };
    console.log(`fee forwarding on: ${address} -> fee vault ${cfg.feeVault}`);
    setTimeout(run, 60_000).unref();
    setInterval(run, 600_000).unref();
  }
}

/** the reader for a desk's chain */
const clientFor = (chainId?: number): PublicClient => (heDesk && heClient && chainId === heDesk.chainId ? heClient : publicClient);

const api = createApp({
  cfg,
  db,
  relayer: createRelayer(cfg, { publicClient, sender, escrowCheck: () => escrowCheck }),
  relayers: heDesk && heRelayer ? { [heDesk.chainId]: heRelayer } : undefined,
  escrowCheck: () => escrowCheck,
  escrowChecks: () => ({ [cfg.chainId]: escrowCheck, ...(heDesk ? { [heDesk.chainId]: heEscrowCheck } : {}) }),
  // new requests and settled deals to the community channels, when FEED_* is set
  feed: feedFromEnv(process.env) ?? undefined,
  // the private room: the platform token held on Elysium, and wallet signatures (plain wallets offline, smart wallets on-chain)
  roomBalance: cfg.platformToken.address
    ? (holder) => publicClient.readContract({ address: cfg.platformToken.address!, abi: erc20Abi, functionName: "balanceOf", args: [holder] })
    : undefined,
  verifySig: async (address, message, signature) => (await verifyMessage({ address, message, signature }).catch(() => false)) || publicClient.verifyMessage({ address, message, signature }).catch(() => false),
  rpc,
  montra: montra ? () => montra.current() : undefined,
  quotePrices,
  pool: pools ?? undefined,
  impact: montra && pools ? createImpact({ client: publicClient, pool: pools, router: () => montra.current().router, usd: (a) => quotePrices.usd(a) }) : undefined,
  ops: () => monitor.status(),
  backups: () => backups.status(),
  withdrawals: cfg.chainId === 99901 ? createWithdrawals({ l2: publicClient, l1: hyperEvmReader as never, inbox: cfg.send.inbox }) : undefined,
  readPrice: (token, src) => readPrice(publicClient, token, src),
  readToken: (token, chainId) => readTokenInfo(clientFor(chainId), token),
  readReceipt:
    cfg.escrow || heDesk?.escrow
      ? (tx, chainId) => {
          const desk = desks.find((d) => d.chainId === (chainId ?? cfg.chainId));
          if (!desk?.escrow) return Promise.reject(new Error(`no escrow on chain ${chainId ?? cfg.chainId} yet`));
          return readReceipt(clientFor(desk.chainId), desk.escrow, tx);
        }
      : undefined,
  // an escrow is read on its own desk's chain
  readDeal: async (escrow, id) => {
    const desk = deskOfEscrow(desks, escrow);
    const [status, buyerFunded, sellerFunded] = await clientFor(desk?.chainId).readContract({ address: escrow, abi: OtcEscrowAbi, functionName: "deals", args: [id] });
    return { status: Number(status), buyerFunded, sellerFunded };
  },
  readDeskKeys: (desk, escrow) => {
    const c = clientFor(deskOfEscrow(desks, escrow)?.chainId);
    return Promise.all((["owner", "signer"] as const).map((functionName) => c.readContract({ address: desk, abi: MakerDeskAbi, functionName })));
  },
  // LockedOtc lives on Elysium, next to the escrow it is the buyer on
  readLock: cfg.lockedOtc
    ? async (id) => {
        const box = await publicClient.readContract({ address: cfg.lockedOtc!, abi: LOCKED_OTC_ABI, functionName: "boxOf", args: [id] });
        if (box === zeroAddress) return null;
        const r = <F extends "beneficiary" | "token" | "amount" | "start" | "cliff" | "end" | "claimed" | "claimable" | "reclaimed" | "settled">(f: F) =>
          publicClient.readContract({ address: box, abi: LOCK_BOX_ABI, functionName: f } as never) as Promise<unknown>;
        const [beneficiary, token, amount, start, cliff, end, claimed, claimable, reclaimed, settled] = await Promise.all(
          (["beneficiary", "token", "amount", "start", "cliff", "end", "claimed", "claimable", "reclaimed", "settled"] as const).map(r),
        );
        return {
          box,
          beneficiary: beneficiary as Address,
          token: token as Address,
          amount: amount as bigint,
          start: Number(start),
          cliff: Number(cliff),
          end: Number(end),
          claimed: claimed as bigint,
          claimable: claimable as bigint,
          reclaimed: reclaimed as boolean,
          settled: settled as boolean,
        };
      }
    : undefined,
  lockBoxAddress: cfg.lockedOtc
    ? (l) => publicClient.readContract({ address: cfg.lockedOtc!, abi: LOCKED_OTC_ABI, functionName: "boxAddress", args: [l.beneficiary, lockArg(l), l.nonce] })
    : undefined,
  controlReader: cfg.feeVault
    ? () =>
        readControl({
          client: publicClient,
          vault: cfg.feeVault!,
          escrow: cfg.escrow,
          token: cfg.platformToken.address,
          teamSafe: cfg.teamSafe,
          scheduledIds: scheduledReader,
          now: () => Math.floor(Date.now() / 1000),
        })
    : undefined,
  shielded: shielded ?? undefined,
  statsChain: cfg.escrow ? routedStats(chainStats(publicClient, cfg.escrow, cfg.platformToken.address), heDesk?.escrow && heClient ? { escrow: heDesk.escrow, stats: chainStats(heClient, heDesk.escrow, null) } : null) : undefined,
});
/** Deal reads for the stats: a deal on the HyperEVM escrow is read there; the vault and everything else on Elysium. */
function routedStats(primary: StatsChain, other: { escrow: Address; stats: StatsChain } | null): StatsChain {
  if (!other) return primary;
  const on = (escrow?: Address | null) => (escrow && escrow.toLowerCase() === other.escrow.toLowerCase() ? other.stats : primary);
  return { ...primary, dealStatus: (id, escrow) => on(escrow).dealStatus(id, escrow), fees: (t, escrow) => on(escrow).fees(t, escrow) };
}
/** the public host for share cards, or nothing while the server runs on localhost */
function siteHost(url: string): string | undefined {
  try {
    const h = new URL(url).host;
    return /^(localhost|127\.|0\.0\.0\.0)/.test(h) ? undefined : h;
  } catch {
    return undefined;
  }
}
const site = createSite(api, process.env.WEB_DIST ?? fileURLToPath(new URL("../../web/dist", import.meta.url)), cfg.publicUrl, {
  tokenAddress: cfg.platformToken.address,
  escrow: cfg.escrow,
  productName: cfg.productName,
  tokenSymbol: cfg.platformToken.symbol,
  explorerUrl: cfg.explorerUrl,
  xHandle: cfg.links.xHandle,
  repoUrl: cfg.links.repoUrl,
  site: siteHost(cfg.publicUrl),
});

if (cfg.relayerKeyProblem) console.warn(cfg.relayerKeyProblem);
if (!cfg.escrow) console.warn("ESCROW_ADDRESS not set: accepted deals will have no escrow address, relayer disabled");
if (!post) console.warn("RELAYER_PRIVATE_KEY not set: /api/rpc serves reads only, veil delivery and auto-burn are off");

const server = serve({ fetch: site.fetch, port: cfg.port, hostname: "0.0.0.0" }, (info) => {
  console.log(`${cfg.productName} on port ${info.port} (Elysium chain ${cfg.chainId}, sends via ${cfg.send.mode}); API at /api`);
});

// Docker sends SIGTERM on redeploy: finish in-flight requests, then exit.
process.on("SIGTERM", () => server.close(() => process.exit(0)));
