import { getAddress, type Address, type Hex } from "viem";
import { ELYSIUM, ELYSIUM_ADDRESSES, HYPEREVM, MONTRA } from "./elysium.ts";
import { trimChars, trimEnd } from "./text.ts";
import type { ShieldedSettings } from "./shielded-server.ts";

export type SendMode = "inbox" | "direct";

export interface Config {
  port: number;
  publicUrl: string;
  dbPath: string;
  /** product name: the escrow's EIP-712 domain name (veil-delivery signatures commit to it) and the site's name */
  productName: string;
  chainId: number;
  rpcUrl: string;
  /** other Elysium nodes for reads, tried in turn when `rpcUrl` fails (never used to send) */
  rpcFallbacks: string[];
  explorerUrl: string;
  /** public WalletConnect / Reown project id for the web wallet modal (not a secret) */
  walletConnectProjectId: string | null;
  /** the project's X handle (no @) and source repository URL; null hides the links */
  links: { xHandle: string | null; repoUrl: string | null };
  escrow: Address | null;
  /** KNTQ: the ERC-20 pay currency besides native HYPE */
  kntq: Address | null;
  relayerKey: Hex | null;
  /** Why RELAYER_PRIVATE_KEY was ignored, if it was (never contains the value itself). */
  relayerKeyProblem: string | null;
  relayerMinFee: { hype: bigint; kntq: bigint };
  /**
   * The platform token, launched on Montra. Set PLATFORM_TOKEN_ADDRESS (and optionally PLATFORM_TOKEN_SYMBOL,
   * PLATFORM_TOKEN_DISCOUNT_MIN) on the server and the whole site picks it up: no code change, no rebuild.
   * The escrow also accepts it as payment and burns the fees on those deals.
   */
  platformToken: { address: Address | null; symbol: string; montraUrl: string | null; discountMin: string | null };
  /** whole platform tokens a maker must hold to see the private room (PRIVATE_ROOM_MIN); null = the room is off */
  privateRoomMin: string | null;
  /** the fee vault (BuyBurnVault) and the timelock that owns it, when deployed */
  feeVault: Address | null;
  timelock: Address | null;
  /** the Safe multisig: the timelock's proposer (TEAM_SAFE_ADDRESS), shown on the control panel and /safe */
  teamSafe: Address | null;
  /** LockedOtc on Elysium (LOCKED_OTC_ADDRESS): sell requests can lock the tokens for the buyer once it is set */
  lockedOtc: Address | null;
  /** the shielded pool (SHIELDED_ENTRYPOINT and SHIELDED_POOL), its association set policy and relay fee; null = off */
  shielded: ShieldedSettings | null;
  /**
   * How the server's own Elysium transactions (veil-delivery deposits, burns) and the transactions it relays for
   * wallets reach the chain: "inbox" signs them and posts them into Elysium's inbox on HyperEVM (paying that
   * HyperEVM gas from the relayer key), "direct" sends them to the Elysium RPC.
   */
  send: { mode: SendMode; hyperEvmRpcUrl: string; inbox: Address; batchWindowMs?: number };
  /**
   * The second desk, on HyperEVM (chain 999), for tokenized stocks: the same OtcEscrow code, deployed with USDC as
   * its pay token (2%) and KNTQ in the discounted slot (1.5%); HYPE pays 2% too. null when off (HYPEREVM_DESK=0, or
   * off mainnet unless HYPEREVM_DESK=1). Its escrow stays null until it is deployed: postings work, settlement waits.
   */
  hyperEvmDesk: {
    chainId: number;
    rpcUrl: string;
    explorerUrl: string;
    escrow: Address | null;
    usdc: Address;
    kntq: Address;
    feeVault: Address | null;
    relayerMinFee: { hype: bigint; usdc: bigint };
  } | null;
}

/** Lenient: a bad value is ignored (with a warning) rather than taking the site down. */
function parsePlatformToken(env: NodeJS.ProcessEnv): Config["platformToken"] {
  const raw = env.PLATFORM_TOKEN_ADDRESS?.trim();
  let address: Address | null = null;
  if (raw) {
    try {
      address = getAddress(raw);
    } catch {
      console.warn("PLATFORM_TOKEN_ADDRESS is not a valid address; ignored.");
    }
  }
  const sym = env.PLATFORM_TOKEN_SYMBOL?.trim().replace(/^\$/, "") || "OMBR";
  const symbol = /^[A-Za-z0-9]{1,12}$/.test(sym) ? sym.toUpperCase() : "OMBR";
  const min = env.PLATFORM_TOKEN_DISCOUNT_MIN?.replace(/[,_\s]/g, "") || null;
  const discountMin = min && /^\d{1,30}$/.test(min) ? Number(min).toLocaleString("en-US") : null;
  return { address, symbol, montraUrl: address ? MONTRA.tokenUrl(address) : null, discountMin };
}

function addr(v: string | undefined): Address | null {
  return v?.trim() ? getAddress(v.trim()) : null;
}

/** A public repository link: https with a host and a path, without trailing slashes; null otherwise. */
function httpsRepo(raw: string | undefined): string | null {
  const v = trimEnd(raw?.trim() ?? "", "/");
  try {
    const u = new URL(v);
    return u.protocol === "https:" && u.pathname.length > 1 && !u.search && !u.hash ? v : null;
  } catch {
    return null;
  }
}

/** Normalizes a pasted key: strips whitespace and quotes, adds 0x (MetaMask exports without it). */
function parseRelayerKey(raw: string | undefined, name = "RELAYER_PRIVATE_KEY", off = "Relayer disabled."): { key: Hex | null; problem: string | null } {
  const cleaned = raw === undefined ? undefined : trimChars(raw.replace(/\s+/g, ""), "\"'");
  if (!cleaned) return { key: null, problem: null };
  const key = cleaned.startsWith("0x") ? cleaned : `0x${cleaned}`;
  if (/^0x[0-9a-fA-F]{64}$/.test(key)) return { key: key as Hex, problem: null };
  // Never echo the value: it must not end up in logs.
  const problem = /^0x[0-9a-fA-F]{40}$/.test(key)
    ? `${name} looks like a wallet ADDRESS (40 hex chars), not a private key (64 hex chars). ${off}`
    : `${name} is not 64 hex characters (got ${key.length - 2}). ${off}`;
  return { key: null, problem };
}

/** A non-negative whole number of wei (or seconds, or bps) from the environment, else the default. */
function wholeOr(raw: string | undefined, fallback: bigint): bigint {
  const v = raw?.replace(/[,_\s]/g, "");
  return v && /^\d{1,40}$/.test(v) ? BigInt(v) : fallback;
}

/** The shielded pool's settings: on when both its addresses are set (a bad one turns it off, with a warning). */
function parseShielded(env: NodeJS.ProcessEnv): ShieldedSettings | null {
  if (!env.SHIELDED_ENTRYPOINT?.trim() || !env.SHIELDED_POOL?.trim()) return null;
  let entrypoint: Address;
  let pool: Address;
  try {
    entrypoint = getAddress(env.SHIELDED_ENTRYPOINT.trim());
    pool = getAddress(env.SHIELDED_POOL.trim());
  } catch {
    console.warn("SHIELDED_ENTRYPOINT or SHIELDED_POOL is not a valid address; the shielded pool is off.");
    return null;
  }
  const { key, problem } = parseRelayerKey(env.ASP_POSTMAN_KEY, "ASP_POSTMAN_KEY", "The association set won't be posted.");
  const deny = new Set<string>();
  for (const a of (env.SHIELDED_DENY ?? "").split(",").map((v) => v.trim()).filter(Boolean)) {
    try {
      deny.add(getAddress(a).toLowerCase());
    } catch {
      console.warn("SHIELDED_DENY has an entry that isn't an address; skipped.");
    }
  }
  const max = env.SHIELDED_MAX_DEPOSIT?.trim();
  return {
    entrypoint,
    pool,
    fromBlock: wholeOr(env.SHIELDED_FROM_BLOCK, 0n),
    postmanKey: key,
    postmanKeyProblem: problem,
    approveAfterSeconds: Number(wholeOr(env.SHIELDED_APPROVE_AFTER, 3600n)),
    deny,
    relayFeeBps: Number(wholeOr(env.SHIELDED_RELAY_FEE_BPS, 50n)),
    relayMinFee: wholeOr(env.SHIELDED_RELAY_MIN_FEE, 1_000_000_000_000_000n), // 0.001 HYPE
    // 100 HYPE by default; 0 lifts the cap
    maxDeposit: max === "0" ? null : wholeOr(max, 100_000_000_000_000_000_000n),
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // A bad relayer key disables the relayer instead of taking the whole site down.
  const { key, problem } = parseRelayerKey(env.RELAYER_PRIVATE_KEY);
  const chainId = Number(env.CHAIN_ID ?? ELYSIUM.chainId);
  const mainnet = chainId === ELYSIUM.chainId;
  const name = env.PRODUCT_NAME?.trim() || "Ombriq";
  const mode = (env.SEND_MODE ?? (mainnet ? "inbox" : "direct")).trim().toLowerCase();
  return {
    port: Number(env.PORT ?? 8787),
    publicUrl: env.PUBLIC_URL ?? "http://localhost:8787",
    dbPath: env.DB_PATH ?? "./data/desk.db",
    productName: /^[\w .-]{1,40}$/.test(name) ? name : "Ombriq",
    chainId,
    rpcUrl: env.RPC_URL ?? ELYSIUM.rpcUrl,
    rpcFallbacks: (env.ELYSIUM_FALLBACK_RPCS ?? (mainnet ? "https://rpc.montramarkets.xyz" : ""))
      .split(",")
      .map((u) => u.trim())
      .filter((u) => /^https?:\/\/\S+$/.test(u) && u !== (env.RPC_URL ?? ELYSIUM.rpcUrl)),
    explorerUrl: env.EXPLORER_URL ?? ELYSIUM.explorer,
    walletConnectProjectId: env.WALLETCONNECT_PROJECT_ID?.trim() || null,
    links: {
      xHandle: /^\w{1,30}$/.test(env.X_HANDLE?.trim().replace(/^@/, "") ?? "") ? env.X_HANDLE!.trim().replace(/^@/, "") : null,
      repoUrl: httpsRepo(env.REPO_URL),
    },
    escrow: addr(env.ESCROW_ADDRESS),
    kntq: addr(env.KNTQ_ADDRESS) ?? (mainnet ? ELYSIUM_ADDRESSES.kntq : null),
    relayerKey: key,
    relayerKeyProblem: problem,
    relayerMinFee: {
      hype: BigInt(env.RELAYER_MIN_FEE_HYPE ?? "5000000000000000"), // 0.005 HYPE
      kntq: BigInt(env.RELAYER_MIN_FEE_KNTQ ?? "2000000000000000000"), // 2 KNTQ
    },
    platformToken: parsePlatformToken(env),
    // the private room asks the same holding as the fee discount unless PRIVATE_ROOM_MIN says otherwise; 0 turns it off
    privateRoomMin: ((v) => (v && /^\d+$/.test(v) && v !== "0" ? v : null))((env.PRIVATE_ROOM_MIN ?? env.PLATFORM_TOKEN_DISCOUNT_MIN ?? "1000000").replace(/[,_\s]/g, "")),
    feeVault: addr(env.FEE_VAULT_ADDRESS),
    timelock: addr(env.TIMELOCK_ADDRESS),
    teamSafe: addr(env.TEAM_SAFE_ADDRESS),
    lockedOtc: addr(env.LOCKED_OTC_ADDRESS),
    shielded: parseShielded(env),
    send: {
      mode: mode === "direct" ? "direct" : "inbox",
      hyperEvmRpcUrl: env.HYPEREVM_RPC_URL ?? HYPEREVM.rpcUrl,
      inbox: addr(env.INBOX_ADDRESS) ?? HYPEREVM.inbox,
      batchWindowMs: Math.max(0, Math.min(5_000, Number(env.INBOX_BATCH_WINDOW_MS ?? 800) || 0)),
    },
    hyperEvmDesk:
      env.HYPEREVM_DESK === "0" || (!mainnet && env.HYPEREVM_DESK !== "1")
        ? null
        : {
            chainId: Number(env.HYPEREVM_CHAIN_ID ?? HYPEREVM.chainId),
            rpcUrl: env.HYPEREVM_RPC_URL ?? HYPEREVM.rpcUrl,
            explorerUrl: env.HYPEREVM_EXPLORER_URL ?? HYPEREVM.explorer,
            escrow: addr(env.HYPEREVM_ESCROW_ADDRESS),
            usdc: addr(env.HYPEREVM_USDC_ADDRESS) ?? HYPEREVM.usdc,
            kntq: addr(env.HYPEREVM_KNTQ_ADDRESS) ?? HYPEREVM.kntq,
            feeVault: addr(env.HYPEREVM_FEE_VAULT_ADDRESS),
            relayerMinFee: {
              hype: BigInt(env.HYPEREVM_RELAYER_MIN_FEE_HYPE ?? "5000000000000000"), // 0.005 HYPE
              usdc: BigInt(env.HYPEREVM_RELAYER_MIN_FEE_USDC ?? "300000"), // 0.30 USDC (6 decimals)
            },
          },
  };
}
