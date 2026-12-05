import type { Address } from "viem";

/**
 * Elysium: an Arbitrum Nitro rollup that settles to HyperEVM (Hyperliquid's EVM), gas in HYPE.
 * Transactions reach it through its inbox contract on HyperEVM (`sendL2Message`), which Elysium reads in
 * order seconds later; direct access to its sequencer is limited to a few parties.
 * Every address here was read on chain (Elysium block ~11.4M, HyperEVM mainnet) or from Montra's registry.
 */
export const ELYSIUM = {
  chainId: 99901,
  name: "Elysium",
  rpcUrl: "https://rpc.elysium.kinetiq.xyz",
  explorer: "https://elysium.kinetiq.xyz/explorer",
  /** native gas token */
  native: { name: "HYPE", symbol: "HYPE", decimals: 18 },
} as const;

export const HYPEREVM = {
  chainId: 999,
  name: "HyperEVM",
  rpcUrl: "https://rpc.hyperliquid.xyz/evm",
  explorer: "https://hyperevmscan.io",
  /** Elysium's inbox on HyperEVM: `sendL2Message(bytes)` for signed Elysium transactions, `depositEth()` to bridge HYPE in */
  inbox: "0xce59f8B65ad41C9DAE4c07A0571a39824bD92cff" as Address,
  /** Circle's USDC on HyperEVM (6 decimals, EIP-2612 permit); not the USDC link in HyperCore's spotMeta, which isn't an ERC-20 */
  usdc: "0xb88339CB7199b77E23DB6E890353E22632Ba630f" as Address,
  /**
   * Circle's CoreDepositWallet: `deposit(amount, type(uint32).max)` moves USDC from the caller on HyperEVM to the
   * same address's HyperCore spot balance. Sending USDC to it directly loses it. Its `token()` is the USDC above
   * (checked on mainnet, 5 Dec 2026; it's the USDC evmContract in HyperCore's spotMeta).
   */
  usdcCoreDeposit: "0x6b9e773128f453f5c2c60935ee2de2cbc5390a24" as Address,
  /** KNTQ on HyperEVM (18 decimals, permit), linked to KNTQ on HyperCore */
  kntq: "0x000000000000780555bD0BCA3791f89f9542c2d6" as Address,
} as const;

/** Assets and contracts on Elysium that the desk uses. */
export const ELYSIUM_ADDRESSES = {
  /** Kinetiq governance token: the ERC-20 pay currency besides HYPE */
  kntq: "0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0" as Address,
  /** Montra's address book (factory, router, lens, PoolManager, ...) */
  montraRegistry: "0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7" as Address,
  /** Arbitrum's ArbSys precompile: withdrawEth(destination) starts a withdrawal to HyperEVM */
  arbSys: "0x0000000000000000000000000000000000000064" as Address,
} as const;

export const MONTRA = {
  site: "https://montramarkets.xyz",
  api: "https://api.montramarkets.xyz",
  tokenUrl: (a: string) => `https://montramarkets.xyz/token/${a.toLowerCase()}`,
} as const;

export const explorerAddress = (a: string) => `${ELYSIUM.explorer}/address/${a}`;
export const explorerTx = (h: string) => `${ELYSIUM.explorer}/tx/${h}`;
