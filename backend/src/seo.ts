import { trimEnd } from "./text.ts";
/**
 * Static content for crawlers, link previews and AI search, which often don't run JavaScript.
 * The server puts it inside <div id="root"> of index.html; React replaces it as soon as the app mounts,
 * so people see the real page and bots still get real text, a per-page title and description.
 * Keep the wording in step with the pages in web/src/pages.
 */

type Page = { title: string; description: string; body: string };

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Facts every page states in plain HTML, for crawlers and research bots that don't run JavaScript. */
export interface SiteFacts {
  tokenAddress?: string | null;
  escrow?: string | null;
  productName?: string;
  tokenSymbol?: string;
  explorerUrl?: string;
  /** the project's X handle, without @ */
  xHandle?: string | null;
  /** the public source repository, if any */
  repoUrl?: string | null;
  /** the site's host, shown on share cards */
  site?: string;
}

const EXPLORER = "https://elysium.kinetiq.xyz/explorer";

function pages(f: SiteFacts): Record<string, Page> {
  const N = f.productName ?? "Ombriq";
  const T = `$${f.tokenSymbol ?? "OMBR"}`;
  const FAQ: [string, string][] = [
    ["Is there a sign-up?", "No. Opening a request gives you a key link, and that link is the whole account. Guard it like a seed phrase."],
    [
      "What can I trade?",
      "Any ERC-20 on Elysium: crypto (KNTQ, MONTRA, Montra's launches and whatever is trending) and tokenized stocks (wNVDAx, EQTSLA, wSPYx, wQQQx and more), or any other token by address, paid in HYPE or KNTQ. Fee-on-transfer tokens are rejected by the contract.",
    ],
    ["What is Elysium?", "Hyperliquid's rollup, built on HyperEVM with HYPE for gas. HYPE crosses over from HyperEVM through Elysium's bridge in seconds; the desk's Bridge page does it in one signature."],
    ["Who can touch my deposit?", "Only the deal. The contract has no owner, admin key, pause or upgrade, so a deposit either settles the trade or comes back after the deadline."],
    ["What's the fee?", `Asking and quoting cost nothing. At settlement: 2% paid in HYPE or KNTQ, 1.5% paid in ${T} (burned), capped at 2.5% in the contract. Holding ${T} takes 0.5% off.`],
    [
      "Is it anonymous?",
      "Private, not anonymous. Prices stay encrypted while you negotiate. Once someone deposits, the deal terms are public on chain like any other transaction, and topping up a one-time wallet from your main one shows as a transfer too.",
    ],
  ];
  const faqHtml = `<h2>Before you ape in</h2>${FAQ.map(([q, a]) => `<h3>${esc(q)}</h3><p>${esc(a)}</p>`).join("")}`;

  const ROADMAP: [string, string, [string, string][]][] = [
    [
      "00 · Live on Elysium",
      "The desk runs on Elysium, Hyperliquid's rollup on HyperEVM.",
      [
        ["Encrypted buy and sell requests", "Ask for a price to buy or to sell. Quotes are encrypted to your key in the maker's browser."],
        ["Pay in HYPE or KNTQ", `Or in ${T}, whose fee is burned at settlement.`],
        ["Elysium RPC built in", "The desk's RPC posts your signed transactions into Elysium's inbox on HyperEVM and pays that gas."],
        ["Bridge", "HYPE from HyperEVM to Elysium in one signature, and the way back."],
        ["Veil swap", "Swap any Montra launch, or wNVDAx and EQTSLA, from a one-time wallet made in your browser, away from your main wallet."],
        ["Veil delivery", "Deliver from a one-time wallet while the relayer pays the gas."],
        ["Partial fills, exposure check, autopilot", "Several sellers can fill one request; see what links a one-time wallet to you; quote by rule around the clock."],
        ["SDK, OpenAPI, MCP server", "Agents and apps can do everything the site does."],
        [`${T} on Montra`, `The platform token launches on Montra; desk fees buy and burn it through its Uniswap v4 pool.`],
      ],
    ],
    ["01 · Next", "Wider reach.", [["Notifications", "A ping when a quote lands or the other side deposits."], ["More Elysium markets", "Every new crypto launch and tokenized stock worth listing, with its live price."]]],
    ["02 · Later", "New kinds of trade.", [["Locked-token OTC for teams (planned)", "Sell vesting tokens with the unlock schedule enforced in the contract."], ["Shielded settlement (research)", "Pay and get paid through a zero-knowledge pool."]]],
  ];
  const roadmapHtml = ROADMAP.map(
    ([title, blurb, items]) => `<h2>${esc(title)}</h2><p>${esc(blurb)}</p><ul>${items.map(([t, d]) => `<li><b>${esc(t)}</b>: ${esc(d)}</li>`).join("")}</ul>`,
  ).join("");

  return {
    "/": {
      title: `${N} · The dark pool for Hyperliquid`,
      description: `Whale-size OTC that bots never see. Ask for a price on any amount, read quotes encrypted to your key, and swap both legs atomically on Elysium. Zero slippage, no order book.`,
      body: `<h1>The dark pool for Hyperliquid.</h1>
<p>${esc(N)} is a dark pool for whale-size OTC trades on Elysium, Hyperliquid's rollup on HyperEVM. Ask for a price on any amount. Quotes come back encrypted to your key. Both legs swap atomically in one contract call, and the order book never moves.</p>
<h2>Markets</h2><p>Crypto, from KNTQ and MONTRA to Montra's busiest launches, and tokenized stocks such as NVIDIA, Tesla, the S&amp;P 500 and the Nasdaq 100, or any ERC-20 on Elysium by address. Pay in HYPE or KNTQ. Small trades can go straight to a pool; large ones come to the desk, encrypted and without slippage.</p>
<h2>Privacy</h2><p>Quotes are encrypted in the maker's browser to a key that lives only in your key link. The server keeps ciphertext it cannot decrypt, so nobody can trade ahead of you.</p>
<h2>How it works</h2><ol><li>Open a buy or sell request and keep the key link.</li><li>Makers reply with encrypted quotes.</li><li>Take one, and both sides deposit into the contract.</li><li>The contract swaps both legs atomically, or refunds after the deadline.</li></ol>
<h2>Agents</h2><p>An MCP server and a JavaScript SDK let AI agents open requests, quote and settle through the same API.</p>
<h2>${esc(T)}</h2><p>Settlement fees buy and burn ${esc(T)} through its Montra pool, and holders get 0.5% off fees.</p>
${faqHtml}`,
    },
    "/otc": {
      title: `OTC desk · ${N}`,
      description: "Open a private buy or sell request for any Elysium token. Size in USD or tokens, pay in HYPE or KNTQ, from $5.",
      body: `<h1>Name your size. Bots get nothing.</h1><p>Choose buy or sell, pick a token or paste any ERC-20 address on Elysium, set the amount in USD or tokens and how long makers have to reply. Opening a request is free and gives you a key link, the only way back into it.</p>`,
    },
    "/otc/stocks": {
      title: `Stocks desk · ${N}`,
      description: "Trade tokenized stocks in size, privately: NVIDIA, the S&P 500, the Nasdaq 100 and more on HyperEVM, next to their order books on Hyperliquid. Pay in HYPE, USDC or KNTQ.",
      body: `<h1>Stocks in size. Nothing hits the tape.</h1><p>Open a private buy or sell request for a tokenized stock on HyperEVM: wNVDAx, wSPYx, wQQQx, EQTSLA and more. Makers quote with prices only your key decrypts and can hedge on the stock's own spot book on Hyperliquid. Take a quote and both legs swap atomically through the HyperEVM escrow. Free to open; 2% at settlement, 1.5% paid in KNTQ.</p>`,
    },
    "/trade": {
      title: `Trade OTC · ${N}`,
      description: "Buy or sell any Elysium token in size, privately. Paste a contract address, set the amount, and read quotes encrypted to your key. Settles atomically.",
      body: `<h1>Buy or sell OTC, privately</h1><p>Paste any token's contract address on Elysium, check its price and market cap, set the amount and open a buy or sell request. Makers reply with quotes only your key decrypts. Take one, both sides deposit into the contract, and both legs swap atomically.</p>`,
    },
    "/markets": {
      title: `Markets · ${N}`,
      description: `Live prices and charts for the Elysium markets ${N} trades over the counter: crypto (KNTQ, Montra launches, what's trending) and tokenized stocks and ETFs.`,
      body: `<h1>Markets</h1><p>Crypto on Elysium, KNTQ, Montra's biggest launches and the ones trending right now, with live on-chain prices, plus tokenized stocks and ETFs with reference prices from their underlying listings. Any other ERC-20 on Elysium can be traded by pasting its address on the desk.</p>`,
    },
    "/swap": {
      title: `Veil swap · ${N}`,
      description: "Swap any Montra launch on Elysium from a one-time wallet made in your browser, so the trade and the tokens stay off your main wallet.",
      body: `<h1>Swap from a burner. Keep your main clean.</h1><p>Veil swap makes a one-time wallet in your browser. Your main wallet only sends it what it spends plus a little HYPE for gas; the one-time wallet trades on the token's own Montra pool, quoted first and sent with a minimum, and keeps what it buys. Export its key, swap again, or send the tokens anywhere. The top-up into it is public; the trade and the holdings stay off your main wallet.</p>`,
    },
    "/bridge": {
      title: `Bridge to Elysium · ${N}`,
      description: "Move HYPE from HyperEVM onto Elysium in one signature, through Elysium's own bridge, and back out (about a day).",
      body: `<h1>Cross to Elysium</h1><p>Elysium is a rollup on HyperEVM. A deposit into its inbox on HyperEVM arrives on Elysium at the same address within seconds. Leaving takes about a day: the rollup's challenge period, then a claim on HyperEVM. Plain wallets only: a smart wallet's deposit is credited to an address no key controls.</p>`,
    },
    "/how": {
      title: `How it works · ${N}`,
      description: "From request to settlement on Elysium in four steps. Each step is a public transaction you can verify; the prices stay encrypted until someone deposits.",
      body: `<h1>How it works</h1><p>From request to settlement on Elysium in four steps. Each step is a public transaction you can verify; the prices stay encrypted until someone deposits.</p>
<ol><li><b>Ask in private.</b> Say what you want to buy or sell and keep the key link.</li><li><b>Read encrypted quotes.</b> Prices are encrypted in the maker's browser; only your key link decrypts them.</li><li><b>Take one and fund it.</b> Both sides deposit into the contract.</li><li><b>Swapped atomically.</b> The contract moves both legs in the same call, or refunds after the deadline.</li></ol>
<h2>Deliver through a veil wallet.</h2><p>Sellers can deliver from a fresh wallet so the deal isn't tied to their main address.</p>
<h2>Nothing to ask. A fee only on settlement.</h2><p>2% in HYPE or KNTQ, 1.5% in ${esc(T)} (burned), capped at 2.5% in the contract. Holding ${esc(T)} takes 0.5% off.</p>`,
    },
    "/security": {
      title: `Security · ${N}`,
      description: `What the ${N} contract guarantees: no owner, no admin key, no pause, no upgrade. Deposits only move to settle a deal or refund it. Prices stay encrypted end to end.`,
      body: `<h1>Don't trust. Verify.</h1><p>Deposits sit in a contract nobody controls. Prices are encrypted so nobody can trade ahead of them.</p>
<h2>What the contract guarantees</h2><p>No owner, admin key, pause or upgrade. Funds only move to settle a deal or refund it after the deadline. The deal id is the hash of its terms, so terms can't be changed after the fact.</p>
<h2>Encrypted end to end</h2><p>Quotes are encrypted in the browser to a key that exists only in the key link's URL fragment, which browsers never send to a server.</p>
<h2>Open and tested</h2><p>The contracts' source is public and tested end to end, including against Elysium mainnet's real Montra pools and stock tokens. Once a side deposits, the deal terms are public on chain like any transaction.</p>`,
    },
    "/docs": {
      title: `Docs · ${N}`,
      description: `How ${N} works end to end: encrypted quotes, the settlement contract, Elysium's inbox, fees, the platform token, agents, the SDK and the MCP server.`,
      body: `<h1>Docs</h1><p>How ${esc(N)} works end to end: requests, encrypted quotes, the settlement contract on Elysium, fees and ${esc(T)}, plus the SDK and MCP server for agents.</p>`,
    },
    "/slippage": {
      title: `Slippage calculator · ${N}`,
      description: "What a large order costs as a market order on Elysium's pools: price impact and dollar cost for every listed market, from each token's deepest pool.",
      body: `<h1>The DEX tax on your size</h1><p>Pick an amount and see what the same order costs as a market order on Elysium's pools for every market the desk lists. Estimated from each token's deepest pool with a constant-product model; a reference, not a quote.</p>`,
    },
    "/makers": {
      title: `Become a maker · ${N}`,
      description: `Make markets on ${N}: quote OTC requests on Elysium by rule with the autopilot, from your own wallet. No sign-up; keys stay on your machine.`,
      body: `<h1>Be the liquidity. Keep the spread.</h1><p>A maker quotes requests by rule: which tokens, which side, a spread against the live price, caps per deal and in total. The autopilot runs on your own machine with your own wallet. Listed makers: <a href="/api/makers">/api/makers</a>.</p>`,
    },
    "/desk": {
      title: `Maker desk · ${N}`,
      description: `Your own desk contract on ${N}: fund it, set daily limits and withdraw from your wallet. It backs quotes that requesters fill in one transaction.`,
      body: `<h1>Your inventory. Your contract.</h1><p>A maker's desk holds what it trades with and backs quotes that settle in one transaction. The autopilot signs the prices; only the owner's wallet can take the funds out.</p>`,
    },
    "/stats": {
      title: `Stats · ${N}`,
      description: `Desk stats: settled OTC volume, deals, fees and the ${T} buy-and-burn on Elysium, checked against the escrow contract.`,
      body: `<h1>Stats</h1><p>Deals, settled volume, fees and the ${esc(T)} buy-and-burn. Every settled deal and every burn is a public transaction on Elysium. Live numbers: <a href="/api/stats">/api/stats</a>.</p>`,
    },
    "/refer": {
      title: `Refer & earn · ${N}`,
      description: `Share your ${N} link and earn half the protocol fee on deals you refer, paid by the escrow contract straight to your wallet at settlement.`,
      body: `<h1>Send flow our way. Keep half the fee.</h1><p>Share a link with ?ref=your-address. When someone you sent takes a quote and the deal settles, the escrow pays you half of the protocol fee in HYPE or KNTQ, in the same transaction. No sign-up, nothing to claim. A referrer can't be a party to the same deal.</p>`,
    },
    "/roadmap": {
      title: `Roadmap · ${N}`,
      description: `What's live on ${N} and what's next, on Elysium.`,
      body: `<h1>Roadmap</h1><p>No dates: each step ships when it's built and tested.</p>${roadmapHtml}`,
    },
    "/developers": {
      title: `Developers · ${N}`,
      description: "Give an AI agent the desk: an MCP server, a one-import JavaScript SDK and a plain HTTP API with no accounts.",
      body: `<h1>Developers</h1><h2>Give an AI agent the desk</h2><p>An MCP server to open requests, quote and settle.</p><h2>One import, both sides</h2><p>A JavaScript SDK served at /api/sdk/ombriq.mjs.</p><h2>Plain HTTP, no accounts</h2><p>An OpenAPI-described REST API, and an Elysium JSON-RPC at /api/rpc.</p><h2>Treat quotes as hostile input</h2><p>Agents should validate every encrypted quote before acting on it.</p>`,
    },
  };
}

const nav = `<nav><a href="/">Home</a> · <a href="/otc">OTC desk</a> · <a href="/markets">Markets</a> · <a href="/swap">Veil swap</a> · <a href="/bridge">Bridge</a> · <a href="/how">How it works</a> · <a href="/security">Security</a> · <a href="/docs">Docs</a> · <a href="/roadmap">Roadmap</a> · <a href="/stats">Stats</a> · <a href="/refer">Refer &amp; earn</a> · <a href="/developers">Developers</a></nav>`;

function factsHtml(f: SiteFacts): string {
  const ex = trimEnd(f.explorerUrl ?? EXPLORER, "/");
  const T = `$${f.tokenSymbol ?? "OMBR"}`;
  const token = f.tokenAddress
    ? `<p><b>${esc(T)} token contract (Elysium, chain id 99901):</b> <a href="${ex}/address/${esc(f.tokenAddress)}">${esc(f.tokenAddress)}</a> · <a href="https://montramarkets.xyz/token/${esc(f.tokenAddress.toLowerCase())}">on Montra</a></p>`
    : "";
  const escrow = f.escrow ? `<p><b>Settlement contract (OtcEscrow, Elysium):</b> <a href="${ex}/address/${esc(f.escrow)}">${esc(f.escrow)}</a></p>` : "";
  const x = f.xHandle && /^\w{1,30}$/.test(f.xHandle) ? `<p><b>X:</b> <a href="https://x.com/${f.xHandle}" rel="me">@${f.xHandle}</a></p>` : "";
  const R = f.repoUrl ? esc(f.repoUrl) : null;
  const src = R ? `<p><b>Source code:</b> <a href="${R}">${R}</a> · <a href="${R}/blob/main/CHANGELOG.md">Changelog</a> · <a href="${R}/blob/main/DEPLOYMENTS.md">Deployments</a></p>` : "";
  return `<footer>${token}${escrow}${src}${x}</footer>`;
}

/** index.html with the page's title, description, canonical URL and readable content for bots. */
export function renderIndex(html: string, path: string, origin: string, facts: SiteFacts = {}): string {
  const key = path.length > 1 ? trimEnd(path, "/") : path;
  const page = pages(facts)[key];
  if (!page) return html;
  const url = origin + (key === "/" ? "" : key);
  let out = html
    .replace(/<title>[^<]*<\/title>/, `<title>${esc(page.title)}</title>`)
    .replace(/(<meta name="description" content=")[^"]*/, `$1${esc(page.description)}`)
    .replace(/(<meta property="og:title" content=")[^"]*/, `$1${esc(page.title)}`)
    .replace(/(<meta name="twitter:title" content=")[^"]*/, `$1${esc(page.title)}`)
    .replace(/(<meta property="og:description" content=")[^"]*/, `$1${esc(page.description)}`)
    .replace(/(<meta name="twitter:description" content=")[^"]*/, `$1${esc(page.description)}`)
    .replace(/(<meta property="og:url" content=")[^"]*/, `$1${esc(url)}`)
    // site images are written as /brand/... in index.html; link previews need the full URL
    .replace(/(<meta (?:property|name)="(?:og|twitter):image" content=")\//g, `$1${esc(origin)}/`)
    .replace(/(<meta name="twitter:site" content=")[^"]*(" \/>)/, facts.xHandle ? `$1@${esc(facts.xHandle)}$2` : "")
    .replace("</head>", `<link rel="canonical" href="${esc(url)}" />\n</head>`);
  out = out.replace('<div id="root"></div>', `<div id="root"><div class="ssr">${nav}${page.body}${factsHtml(facts)}</div></div>`);
  return out;
}
