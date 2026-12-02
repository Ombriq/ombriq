import { useEffect } from "react";
import { BRAND } from "./lib/brand.tsx";
import { Link, usePath } from "./lib/ui.tsx";
import { ActivityFeed, Toaster } from "./lib/toast.tsx";
import { BuyerBid } from "./pages/BuyerBid.tsx";
import { Developers } from "./pages/Developers.tsx";
import { How } from "./pages/How.tsx";
import { Security } from "./pages/Security.tsx";
import { SellerOffer } from "./pages/SellerOffer.tsx";
import { SellerStatus } from "./pages/SellerStatus.tsx";
import { MyLinks, Terminal } from "./pages/Terminal.tsx";
import { Otc } from "./pages/Otc.tsx";
import { Trade } from "./pages/Trade.tsx";
import { Receipt } from "./pages/Receipt.tsx";
import { Roadmap } from "./pages/Roadmap.tsx";
import { Docs } from "./pages/Docs.tsx";
import { Refer } from "./pages/Refer.tsx";
import { Stats } from "./pages/Stats.tsx";
import { Slippage } from "./pages/Slippage.tsx";
import { Makers } from "./pages/Makers.tsx";
import { Bridge } from "./pages/Bridge.tsx";
import { Swap } from "./pages/Swap.tsx";
import { Explore } from "./ui/Explore.tsx";
import { Home } from "./ui/Home.tsx";
import { Stocks } from "./ui/Stocks.tsx";
import { RoomFoot, RoomTop } from "./ui/Shell.tsx";

/** Marketing pages get the site header; everything else is the app. */

function route(path: string) {
  let m: RegExpExecArray | null;
  if ((m = /^\/bid\/([\w-]+)$/.exec(path))) return <BuyerBid id={m[1]} />;
  if ((m = /^\/rfq\/([\w-]+)$/.exec(path))) return <SellerOffer id={m[1]} />;
  if ((m = /^\/offer\/([\w-]+)$/.exec(path))) return <SellerStatus id={m[1]} />;
  if ((m = /^\/receipt\/(0x[0-9a-fA-F]{64})$/.exec(path))) return <Receipt tx={m[1] as `0x${string}`} />;
  switch (path) {
    case "/":
      return <Home />;
    case "/markets":
      return <Explore />;
    case "/about":
      return <Home />;
    case "/app":
      return <Terminal />;
    case "/otc":
      return <Otc />;
    case "/trade":
      return <Trade />;
    case "/mine":
      return <MyLinks />;
    case "/how":
      return <How />;
    case "/developers":
      return <Developers />;
    case "/security":
      return <Security />;
    case "/roadmap":
      return <Roadmap />;
    case "/docs":
      return <Docs />;
    case "/stats":
      return <Stats />;
    case "/refer":
      return <Refer />;
    case "/slippage":
      return <Slippage />;
    case "/makers":
      return <Makers />;
    case "/bridge":
      return <Bridge />;
    case "/stocks":
      return <Stocks />;
    case "/swap":
      return <Swap />;
  }
  return (
    <div className="narrow">
      <h1>Not found</h1>
      <Link to="/">Back home</Link>
    </div>
  );
}

/** Page titles: the page's own name, then the product's. */
const TITLES: Record<string, string> = {
  "/markets": "Markets",
  "/stocks": "Stocks",
  "/otc": "OTC desk",
  "/app": "Open requests",
  "/trade": "Trade",
  "/swap": "Veil swap",
  "/bridge": "Bridge",
  "/mine": "Portfolio",
  "/stats": "Stats",
  "/refer": "Referrals",
  "/slippage": "Slippage calculator",
  "/makers": "Makers",
  "/about": "About",
};

export function App() {
  const path = usePath();
  useEffect(() => {
    document.title = path === "/" ? `${BRAND.name} · ${BRAND.tagline}` : TITLES[path] ? `${TITLES[path]} · ${BRAND.name}` : BRAND.name;
  }, [path]);
  return (
    <>
      <RoomTop path={path} />
      <main key={path} className={path === "/" || path === "/markets" ? "rm-main" : "site-main"}>
        {route(path)}
      </main>
      <RoomFoot />
      <Toaster />
      <ActivityFeed />
    </>
  );
}
