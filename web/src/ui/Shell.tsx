import { useEffect, useRef, useState, type FormEvent } from "react";
import { ConnectButton } from "@rainbow-me/rainbowkit";
import { isAddress } from "viem";
import { BRAND, GitHubIcon, LogoMark, XIcon } from "../lib/brand.tsx";
import { Link, navigate, short } from "../lib/ui.tsx";

/** The pages people trade on, in the bar; everything else under More. */
const MAIN: { to: string; label: string; match?: RegExp }[] = [
  { to: "/otc", label: "OTC", match: /^\/(otc(?!\/stocks)|bid)/ },
  // the live list of open requests, and the maker pages opened from it
  { to: "/app", label: "Requests", match: /^\/(app|rfq|offer)/ },
  { to: "/stocks", label: "Stocks", match: /^\/(stocks|otc\/stocks)/ },
  { to: "/markets", label: "Markets", match: /^\/(markets|trade)/ },
  { to: "/swap", label: "Swap" },
  { to: "/bridge", label: "Bridge" },
  { to: "/mine", label: "Portfolio" },
];
const MORE: { to: string; label: string; hint: string }[] = [
  { to: "/shielded", label: "Shielded pool", hint: "Move HYPE to a new wallet with no link back" },
  { to: "/stats", label: "Stats", hint: "Deals, volume, fees and burns, read from the chain" },
  { to: "/refer", label: "Refer and earn", hint: "Half the fee on every deal you bring" },
  { to: "/makers", label: "Become a maker", hint: "Quote requests by rule with the autopilot" },
  { to: "/slippage", label: "Slippage calculator", hint: "What your size costs as a market order" },
  { to: "/how", label: "How it works", hint: "From request to settlement, step by step" },
  { to: "/security", label: "Security", hint: "Who controls what, live from the chain" },
  { to: "/docs", label: "Docs", hint: "Fees, contracts, privacy, every feature" },
  { to: "/developers", label: "Developers", hint: "MCP server, SDK and API for agents" },
  { to: "/roadmap", label: "Roadmap", hint: "What's live and what's next" },
];

function Wallet() {
  return (
    <ConnectButton.Custom>
      {({ account, chain, openAccountModal, openChainModal, openConnectModal, mounted }) => {
        if (!mounted || !account)
          return (
            <button className="rm-btn primary" onClick={openConnectModal} style={mounted ? undefined : { opacity: 0 }}>
              Connect wallet
            </button>
          );
        if (chain?.unsupported)
          return (
            <button className="rm-btn sell" onClick={openChainModal}>
              Switch network
            </button>
          );
        return (
          <button className="rm-btn" onClick={openAccountModal} title={account.address}>
            {account.ensName ?? short(account.address)}
          </button>
        );
      }}
    </ConnectButton.Custom>
  );
}

/** Find a token: a contract address opens its page; anything else searches Explore. Press / to focus. */
function Search() {
  const ref = useRef<HTMLInputElement>(null);
  const [q, setQ] = useState("");
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "/" && !/input|textarea|select/i.test((e.target as HTMLElement).tagName)) {
        e.preventDefault();
        ref.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const go = (e: FormEvent) => {
    e.preventDefault();
    const v = q.trim();
    if (!v) return;
    navigate(isAddress(v) ? `/trade?ca=${v}` : `/?q=${encodeURIComponent(v)}`);
    setQ("");
    ref.current?.blur();
  };
  return (
    <form className="rm-field rm-search" role="search" onSubmit={go}>
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" aria-hidden="true" className="rm-muted">
        <circle cx="11" cy="11" r="7" />
        <path d="m20 20-3.5-3.5" />
      </svg>
      <input ref={ref} value={q} onChange={(e) => setQ(e.target.value)} placeholder="Search a token or paste its address" aria-label="Search a token or paste its address" />
      <span className="rm-kbd" aria-hidden="true">
        /
      </span>
    </form>
  );
}

export function RoomTop({ path }: { path: string }) {
  const [more, setMore] = useState(false);
  const [menu, setMenu] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    setMore(false);
    setMenu(false);
  }, [path]);
  useEffect(() => {
    if (!more) return;
    const close = (e: MouseEvent) => moreRef.current && !moreRef.current.contains(e.target as Node) && setMore(false);
    const esc = (e: KeyboardEvent) => e.key === "Escape" && setMore(false);
    document.addEventListener("mousedown", close);
    window.addEventListener("keydown", esc);
    return () => {
      document.removeEventListener("mousedown", close);
      window.removeEventListener("keydown", esc);
    };
  }, [more]);
  const on = (i: (typeof MAIN)[number]) => (i.match ? i.match.test(path) : path === i.to || path.startsWith(`${i.to}/`));
  return (
    <header className="rm-top">
      <div className="rm-wrap">
        <Link to="/" className="rm-brand" aria-label={`${BRAND.name}, home`}>
          <LogoMark size={28} />
          <span>{BRAND.name.toUpperCase()}</span>
        </Link>
        <nav className={`rm-nav ${menu ? "open" : ""}`} aria-label="Main">
          {MAIN.map((i) => (
            <Link key={i.to} to={i.to} aria-current={on(i) ? "page" : undefined}>
              {i.label}
            </Link>
          ))}
          <div className="rm-more" ref={moreRef}>
            <button aria-expanded={more} aria-haspopup="true" onClick={() => setMore((v) => !v)}>
              More
              <svg width="10" height="10" viewBox="0 0 10 10" aria-hidden="true">
                <path d="M2 3.5 5 6.5 8 3.5" fill="none" stroke="currentColor" strokeWidth="1.5" />
              </svg>
            </button>
            {more && (
              <div className="rm-menu" role="menu">
                {MORE.map((m) => (
                  <Link key={m.to} to={m.to} role="menuitem">
                    {m.label}
                    <small>{m.hint}</small>
                  </Link>
                ))}
              </div>
            )}
          </div>
        </nav>
        {/^\/(markets|trade|stocks)/.test(path) && <Search />}
        <span className="rm-grow" aria-hidden="true" />{/* pushes the wallet right when there's no search (and on phones, where it hides) */}
        <Wallet />
        <button className="rm-btn quiet rm-burger" aria-expanded={menu} aria-label="Menu" onClick={() => setMenu((v) => !v)}>
          Menu
        </button>
      </div>
    </header>
  );
}

/** The footer: the name large, the whole site in four columns, and the desk's chains. */
const FOOT: [string, [string, string][]][] = [
  ["Trade", [["/otc", "The desk"], ["/otc/stocks", "Stocks desk"], ["/app", "Open requests"], ["/stocks", "Stocks"], ["/markets", "Markets"], ["/swap", "Veil swap"], ["/shielded", "Shielded pool"], ["/bridge", "Bridge"]]],
  ["Yours", [["/mine", "Portfolio"], ["/refer", "Refer and earn"], ["/makers", "Become a maker"], ["/slippage", "Slippage calculator"]]],
  ["Read", [["/how", "How it works"], ["/security", "Security"], ["/docs", "Docs"], ["/stats", "Stats"], ["/roadmap", "Roadmap"]]],
  ["Build", [["/developers", "MCP server and SDK"], ["/api/openapi.json", "API reference"]]],
];

export function RoomFoot() {
  return (
    <footer className="rm-foot">
      <div className="rm-wrap rm-foot-in">
        <div className="rm-foot-brand">
          <Link to="/" className="rm-brand" aria-label={`${BRAND.name}, home`}>
            <LogoMark size={26} />
            <span>{BRAND.name.toUpperCase()}</span>
          </Link>
          <p>The dark pool for Hyperliquid. Whale-size OTC that bots never see: quotes encrypted to your key, both legs swapped atomically.</p>
          <span className="rm-code rm-foot-chains">
            <i className="rm-live" /> Elysium 99901 · HyperEVM 999
          </span>
          {(BRAND.x || BRAND.github) && (
            <div className="rm-foot-social">
              {BRAND.x && (
                <a className="rm-foot-x" href={BRAND.x} target="_blank" rel="noreferrer" aria-label={`${BRAND.name} on X`}>
                  <XIcon size={15} />
                  <span>Follow {BRAND.xHandle}</span>
                </a>
              )}
              {BRAND.github && (
                <a className="rm-foot-x" href={BRAND.github} target="_blank" rel="noreferrer" aria-label={`${BRAND.name} source code on GitHub`}>
                  <GitHubIcon size={15} />
                  <span>Source on GitHub</span>
                </a>
              )}
            </div>
          )}
        </div>
        {FOOT.map(([h, links]) => (
          <nav key={h} className="rm-foot-col" aria-label={h}>
            <span className="rm-code">{h}</span>
            {[...links, ...(h === "Build" && BRAND.github ? ([[BRAND.github, "Source code"]] as [string, string][]) : [])].map(([to, label]) =>
              to.startsWith("/api/") || to.startsWith("https://") ? (
                <a key={to} href={to} target="_blank" rel="noreferrer">
                  {label}
                </a>
              ) : (
                <Link key={to} to={to}>
                  {label}
                </Link>
              ),
            )}
          </nav>
        ))}
      </div>
      <div className="rm-wrap rm-foot-base rm-code">
        <span>
          {BRAND.name} · {new Date().getFullYear()}
        </span>
        <span className="links">
          {BRAND.x && (
            <a href={BRAND.x} target="_blank" rel="noreferrer">
              {BRAND.xHandle || "X"}
            </a>
          )}
          {BRAND.github && (
            <a href={BRAND.github} target="_blank" rel="noreferrer">
              Source
            </a>
          )}
        </span>
      </div>
      <div className="rm-foot-name" aria-hidden="true">
        {BRAND.name.toUpperCase()}
      </div>
    </footer>
  );
}
