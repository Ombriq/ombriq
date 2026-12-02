// first: move storage from the earlier names before anything reads it
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { api, type ServerConfig } from "./lib/api.ts";
import { captureReferral } from "./lib/store.ts";
import { BRAND, PLATFORM_TOKEN } from "./lib/brand.tsx";
import { makeWalletConfig, WalletProviders } from "./lib/wallet.tsx";
import "./styles.css";
import "./ui/room.css";
import "./ui/explore.css";
import "./ui/home.css";
import "./ui/home4.css";
import "./ui/pages.css";
import "./ui/stocks.css";
import "./ui/desk.css";
import "./ui/blocks.css";
// phones last, so it wins
import "./ui/mobile.css";

document.body.classList.add("rm");

captureReferral();

// The wallet config needs the chain from the server; fall back to Elysium mainnet if it can't be read.
const FALLBACK: ServerConfig = {
  chainId: 99901,
  escrow: null,
  kntq: "0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0",
  walletConnectProjectId: null,
  relayer: { enabled: false, address: null, minFee: { hype: "0", kntq: "0" } },
};

void api
  .config()
  .catch(() => FALLBACK)
  .then((cfg) => {
    // the platform token's details come from the server, so launching it on Montra needs no rebuild
    const pt = cfg.platformToken;
    if (pt?.symbol) PLATFORM_TOKEN.symbol = pt.symbol;
    if (pt?.address) Object.assign(PLATFORM_TOKEN, { address: pt.address, montraUrl: pt.montraUrl, discountMin: pt.discountMin });
    // the X and GitHub links appear once the server has them
    if (cfg.links?.xHandle) Object.assign(BRAND, { x: `https://x.com/${cfg.links.xHandle}`, xHandle: `@${cfg.links.xHandle}` });
    if (cfg.links?.repoUrl) BRAND.github = cfg.links.repoUrl;
    createRoot(document.getElementById("root")!).render(
      <StrictMode>
        <WalletProviders config={makeWalletConfig(cfg)}>
          <App />
        </WalletProviders>
      </StrictMode>,
    );
  });
