import "@rainbow-me/rainbowkit/styles.css";
import { connectorsForWallets, darkTheme, RainbowKitProvider, useConnectModal, type Theme } from "@rainbow-me/rainbowkit";
import {
  coinbaseWallet,
  injectedWallet,
  metaMaskWallet,
  rabbyWallet,
  rainbowWallet,
  walletConnectWallet,
} from "@rainbow-me/rainbowkit/wallets";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { useEffect, type ReactNode } from "react";
import { getAddress, type Account, type Address, type Chain, type Transport, type WalletClient } from "viem";
import { createConfig, http, WagmiProvider, type Config } from "wagmi";
import { getAccount, getWalletClient, switchChain, watchAccount } from "wagmi/actions";
import type { ServerConfig } from "./api.ts";
import { BRAND } from "./brand.tsx";
import { chainFor, hyperEvmFor } from "./chain.ts";

/**
 * Wallet connection through RainbowKit + wagmi.
 * The chain comes from the server's /health (same as the rest of the app). WalletConnect-based
 * wallets (mobile, QR) only appear when the server provides a public WalletConnect project id;
 * without one, browser-extension wallets still work.
 */

let wagmiConfig: Config | null = null;
let serverCfg: ServerConfig | null = null;

export function makeWalletConfig(cfg: ServerConfig): Config {
  serverCfg = cfg;
  const chain = chainFor(cfg);
  // HyperEVM too: the bridge deposits HYPE into Elysium's inbox from there
  const l1 = hyperEvmFor(cfg);
  const projectId = cfg.walletConnectProjectId ?? "";
  const connectors = connectorsForWallets(
    [
      {
        groupName: "Recommended",
        wallets: projectId
          ? [metaMaskWallet, rabbyWallet, rainbowWallet, coinbaseWallet, walletConnectWallet]
          : [injectedWallet, rabbyWallet, coinbaseWallet],
      },
    ],
    { appName: BRAND.name, projectId: projectId || "browser-wallets-only" },
  );
  wagmiConfig = createConfig({
    chains: [chain, l1],
    connectors,
    transports: { [chain.id]: http(chain.rpcUrls.default.http[0]), [l1.id]: http(l1.rpcUrls.default.http[0]) },
  });
  return wagmiConfig;
}

// ── the ember palette for the modal ──
const theme: Theme = (() => {
  const t = darkTheme({
    accentColor: "#8cf7de",
    accentColorForeground: "#00140f",
    borderRadius: "medium",
    overlayBlur: "small",
  });
  t.fonts.body = '"Geist", system-ui, -apple-system, "Segoe UI", sans-serif';
  t.colors.modalBackground = "#0f1113";
  t.colors.modalBorder = "#2a3035";
  t.colors.generalBorder = "#1f2327";
  t.colors.menuItemBackground = "#15181b";
  t.colors.profileForeground = "#0f1113";
  t.colors.closeButtonBackground = "#15181b";
  t.colors.actionButtonSecondaryBackground = "#15181b";
  t.colors.modalTextSecondary = "#a3abaa";
  t.colors.connectButtonBackground = "#0f1113";
  t.colors.error = "#ff5c74";
  t.shadows.dialog = "0 40px 80px -30px rgb(0 0 0 / 0.9)";
  return t;
})();

// ── bridge: let plain async code (connectWallet) open the React modal and wait for it ──
let openModal: (() => void) | undefined;
const modalListeners = new Set<(open: boolean) => void>();

function ModalBridge() {
  const { openConnectModal, connectModalOpen } = useConnectModal();
  useEffect(() => {
    openModal = openConnectModal;
  }, [openConnectModal]);
  useEffect(() => {
    modalListeners.forEach((f) => f(connectModalOpen));
  }, [connectModalOpen]);
  return null;
}

const queryClient = new QueryClient();

export function WalletProviders({ config, children }: { config: Config; children: ReactNode }) {
  return (
    <WagmiProvider config={config}>
      <QueryClientProvider client={queryClient}>
        <RainbowKitProvider theme={theme} modalSize="compact" appInfo={{ appName: BRAND.name, learnMoreUrl: "/how" }}>
          <ModalBridge />
          {children}
        </RainbowKitProvider>
      </QueryClientProvider>
    </WagmiProvider>
  );
}

/** Wait out a page-load reconnect so we don't open the modal over a wallet that is coming back. */
function settled(config: Config): Promise<void> {
  const s = getAccount(config).status;
  if (s !== "reconnecting" && s !== "connecting") return Promise.resolve();
  return new Promise((resolve) => {
    const un = watchAccount(config, {
      onChange(a) {
        if (a.status !== "reconnecting" && a.status !== "connecting") {
          un();
          resolve();
        }
      },
    });
    setTimeout(() => (un(), resolve()), 4000);
  });
}

/** Open the RainbowKit modal and resolve once a wallet is connected; reject if it is closed first. */
function connectViaModal(config: Config): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!openModal) return reject(new Error("The wallet picker isn't ready yet. Try again in a second."));
    let sawOpen = false;
    const done = (fn: () => void) => {
      un();
      modalListeners.delete(onModal);
      fn();
    };
    const un = watchAccount(config, {
      onChange(a) {
        if (a.status === "connected") done(resolve);
      },
    });
    const onModal = (open: boolean) => {
      if (open) sawOpen = true;
      else if (sawOpen)
        // closed: give a just-approved connection a moment to land before calling it cancelled
        setTimeout(() => {
          if (getAccount(config).status !== "connected") done(() => reject(new Error("Wallet connection cancelled.")));
        }, 400);
    };
    modalListeners.add(onModal);
    openModal();
  });
}

/**
 * Connected wallet client on the desk's chain, Elysium (switching or adding it if needed), or on HyperEVM
 * when `chainId` names it (bridge deposits). Adding Elysium puts the desk's RPC in the wallet, which carries
 * its sends through Elysium's inbox.
 */
export async function connectWithKit(chainId?: number) {
  const config = wagmiConfig;
  const cfg = serverCfg;
  if (!config || !cfg) throw new Error("Wallet support is still loading.");
  const want = chainId ?? cfg.chainId;
  await settled(config);
  if (getAccount(config).status !== "connected") await connectViaModal(config);
  // Ask the wallet itself which chain it's on: wagmi's own record goes stale when the wallet switches without
  // telling it (the stocks desk on HyperEVM, or a switch made in the wallet), and then every signature fails with
  // "the current chain of the connector does not match the connection's chain".
  const onChain = async () => {
    const acc = getAccount(config);
    const real = acc.connector ? await acc.connector.getChainId().catch(() => acc.chainId) : acc.chainId;
    return real === want && acc.chainId === want;
  };
  if (!(await onChain())) await switchChain(config, { chainId: want } as never);
  // the config holds two chains (Elysium and HyperEVM); the client is on the one asked for
  const client = () => getWalletClient(config, { chainId: want } as never) as unknown as Promise<WalletClient<Transport, Chain, Account>>;
  let wallet: WalletClient<Transport, Chain, Account>;
  try {
    wallet = await client();
  } catch (e) {
    // still out of step (a wallet that switched again meanwhile): switch once more and retry once
    if ((e as Error)?.name !== "ConnectorChainMismatchError") throw e;
    await switchChain(config, { chainId: want } as never);
    wallet = await client();
  }
  return { wallet, account: getAddress(wallet.account.address) as Address };
}
