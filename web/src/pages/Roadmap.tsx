import { PLATFORM_TOKEN } from "../lib/brand.tsx";
import { Link } from "../lib/ui.tsx";

type Status = "live" | "next" | "planned" | "research";
type Item = { t: string; d: string; s: Status; size: "S" | "M" | "L" | "XL"; doc?: string; /** sub-group, for long phases */ g?: string };

const STATUS_LABEL: Record<Status, string> = {
  live: "LIVE",
  next: "NEXT",
  planned: "PLANNED",
  research: "RESEARCH",
};

const PHASES: { n: string; title: string; blurb: string; items: Item[] }[] = [
  {
    n: "00",
    title: "Live today",
    blurb: "Running today: the OTC desk with encrypted quotes and atomic settlement, privacy tools, agent access, public stats, referrals and $OMBR with buy-and-burn.",
    items: [
      { t: "Encrypted buy and sell requests", d: "Ask for a price to buy or to sell. Quotes are encrypted to your key in the maker's browser.", s: "live", size: "L", g: "Trading desk" },
      { t: "OTC desk", d: "Swap-style widget: size in USD or tokens, HYPE, KNTQ or the platform token, reply window.", s: "live", size: "M", g: "Trading desk" },
      { t: "Trade page per token", d: "Paste any contract: price, market cap, your balance, one-click sell, live requests for that token.", s: "live", size: "M", g: "Trading desk" },
      { t: "Token list with logos", d: "Listed Elysium markets in the picker, with logos and checked contract addresses.", s: "live", size: "S", g: "Trading desk" },
      { t: "Partial fills", d: "Several sellers fill one big buy request (or several buyers share a sell request), each part its own deal.", s: "live", size: "M", doc: "partial-fills", g: "Trading desk" },
      { t: "Payment locks first", d: "Sellers deposit only after the buyer has paid in.", s: "live", size: "S", g: "Trading desk" },
      { t: "Locked-token OTC for teams", d: "Sell with an unlock schedule: each deal gets its own lock contract that releases the tokens to the buyer as they unlock.", s: "live", size: "L", doc: "locked-otc", g: "Trading desk" },
      { t: "Reference price on quotes", d: "Each quote is shown against the token's on-chain DEX price: '4.2% under market'.", s: "live", size: "S", g: "Trading desk" },
      { t: "Price-impact estimate", d: "An estimate of what the same size would cost as a DEX market order, shown on the desk and the trade page.", s: "live", size: "S", doc: "price-impact", g: "Trading desk" },
      { t: "Deal receipts", d: "A public, shareable page per settled deal, rebuilt from the settlement transaction.", s: "live", size: "S", g: "Trading desk" },
      { t: "Export / import key links", d: "Back up the keys to your requests and quotes to a file and restore them on another device.", s: "live", size: "S", g: "Trading desk" },
      { t: "Signed quotes + funds check", d: "Every quote is signed by its wallet; fakes are flagged, empty wallets shown.", s: "live", size: "M", g: "Privacy" },
      { t: "Veil delivery relayer", d: "Deliver from a one-time wallet while the relayer pays the gas.", s: "live", size: "M", g: "Privacy" },
      { t: "Exposure check", d: "On a veil-delivery deal, see which public hops link the one-time wallet back to you.", s: "live", size: "M", doc: "exposure-check", g: "Privacy" },
      { t: "SDK, OpenAPI, local MCP server", d: "Agents and apps can do everything the site does.", s: "live", size: "M", g: "Agents and developers" },
      { t: "Autopilot", d: "An agent that trades by your rules 24/7: prices vs the DEX, hard caps, dry run by default.", s: "live", size: "M", doc: "autopilot", g: "Agents and developers" },
      { t: "Makers", d: "Anyone can make markets with the autopilot: two-sided quotes with a spread, a rules builder, an opt-in listing by signature and a track record checked on-chain.", s: "live", size: "M", g: "Agents and developers" },
      { t: "Market checks and quote reviews", d: "The MCP agent checks the market, reviews every encrypted quote against the DEX and picks the best one with a reason. Tokens by name.", s: "live", size: "M", doc: "smarter-agent", g: "Agents and developers" },
      { t: "elizaOS plugin", d: "plugin-ombriq: Eliza agents open requests, quote, take quotes and settle, with a hard USD cap per deal.", s: "live", size: "M", doc: "eliza-plugin", g: "Agents and developers" },
      { t: "Installable MCP package", d: "One command to give any agent the desk, no repository needed (npx, from the GitHub release).", s: "live", size: "M", doc: "mcp-package", g: "Agents and developers" },
      { t: "Stocks desk on HyperEVM", d: "Tokenized stocks in size, next to their own books on Hyperliquid: requests, encrypted quotes and atomic settlement through the HyperEVM escrow, paid in HYPE, USDC or KNTQ.", s: "live", size: "L", g: "Trust and transparency" },
      { t: "Contracts on Elysium", d: "Escrow, fee vault and Montra burn route, tested against Elysium mainnet's real pools and stock tokens.", s: "live", size: "S", g: "Trust and transparency" },
      { t: "Veil swap", d: "Swap any Montra launch from a one-time wallet made in your browser: the trade and the tokens stay off your main wallet.", s: "live", size: "M", g: "Trust and transparency" },
      { t: "Elysium RPC and Bridge", d: "The desk's RPC posts your signed transactions into Elysium's inbox on HyperEVM; the Bridge brings HYPE over in one signature.", s: "live", size: "M", g: "Trust and transparency" },
      { t: "Stats and burn tracker", d: "Settled volume, deals, fees and the $OMBR buy-and-burn, checked against the contracts.", s: "live", size: "S", doc: "stats", g: "Trust and transparency" },
      { t: "Montra burn route", d: "The vault buys the platform token through its Montra pool and burns it. Switched on after its public 2-day wait; fees now feed the burn.", s: "live", size: "S", doc: "token", g: "Trust and transparency" },
      { t: "Fee vault on a multisig", d: "The fee vault belongs to a timelock that a 2-of-3 Safe proposes to: every change needs two signatures, then waits 2 days in public.", s: "live", size: "S", doc: "multisig", g: "Trust and transparency" },
      { t: "Platform token on Montra", d: "The platform token launches on Montra, in its own Uniswap v4 pool, and is plugged into the fee vault.", s: "live", size: "L", doc: "token", g: "$OMBR and growth" },
      { t: "Buy-and-burn + holder discount", d: "Deal fees go to a vault that can only buy and burn $OMBR (half goes to the referrer when there is one); holders pay 0.5% less.", s: "live", size: "L", doc: "token", g: "$OMBR and growth" },
      { t: "Referral program", d: "Share a link, earn half the protocol fee on deals you bring, paid by the escrow at settlement.", s: "live", size: "S", doc: "referrals", g: "$OMBR and growth" },
      { t: "Pay with $OMBR", d: "Deals can be paid in $OMBR: a flat 1.5% fee, burned by the escrow in the settlement transaction.", s: "live", size: "M", doc: "pay-ombriq", g: "$OMBR and growth" },
    ],
  },
  {
    n: "01",
    title: "Small: polish the desk",
    blurb: "Quick wins that make deals faster and easier to trust.",
    items: [
      { t: "Community feed", d: "New requests and settled deals posted to Discord and Telegram channels: size, token and link, never a price.", s: "next", size: "S" },
      { t: "Notifications", d: "Telegram and email alerts when a quote lands or the other side deposits.", s: "next", size: "S" },
    ],
  },
  {
    n: "02",
    title: "Medium: more ways to trade",
    blurb: "Features that open the desk to bigger and more varied deals.",
    items: [
      { t: "Team access", d: "Big buyers send a direct, private request to a project's team.", s: "planned", size: "M", doc: "team-access" },
    ],
  },
  {
    n: "03",
    title: "Large: the network",
    blurb: "Privacy that reaches past the desk.",
    items: [
      { t: "Private RPC relay", d: "Hide which wallets you read and trade from, with decoy traffic.", s: "research", size: "L", doc: "private-relay" },
      { t: "Agent passports", d: "Agents prove things about their owner (size, history) without revealing who.", s: "research", size: "L", doc: "agent-passports" },
    ],
  },
  {
    n: "04",
    title: "XL: unlinkable settlement",
    blurb: "The long game: deals that can't be traced back, built carefully and tested first.",
    items: [
      { t: "Shielded pool for HYPE", d: "HYPE goes in from one wallet and out to another through a zero-knowledge pool, with no link between the two.", s: "live", size: "XL", doc: "shielded-pool" },
      { t: "Settlement through the pool", d: "Pay and get paid through the shielded pool, so a deal can't be linked to your wallet.", s: "research", size: "XL", doc: "shielded-pool" },
      { t: "Independent relayer network", d: "Anyone can run a relayer by bonding the token; misbehaviour is slashed.", s: "research", size: "XL", doc: "relayer-network" },
    ],
  },
];

/** Items that go live with $OMBR: flipped at render, once the server provides the token address. */
const TOKEN_ITEMS = new Set(["Platform token on Montra"]);
const withLaunch = (it: Item): Item => {
  const a = PLATFORM_TOKEN.address;
  if (TOKEN_ITEMS.has(it.t) && a)
    return { ...it, s: "live", d: `$${PLATFORM_TOKEN.symbol} is live on Montra (${a.slice(0, 6)}…${a.slice(-4)}) and plugged into the fee vault.` };
  // the vault was pointed at $OMBR on-chain; the threshold shown comes from the server
  if (it.t === "Buy-and-burn + holder discount" && a && PLATFORM_TOKEN.discountMin)
    return { ...it, s: "live", d: `Holders of ${PLATFORM_TOKEN.discountMin}+ $OMBR pay 0.5% less. Deal fees go to a vault that can only buy and burn $OMBR; when a deal has a referrer, half the fee goes to them instead.` };
  return it;
};

/** Items in their sub-groups, in first-seen order; one unnamed group when a phase has none. */
function groupsOf(items: Item[]): [string | undefined, Item[]][] {
  const out = new Map<string | undefined, Item[]>();
  for (const it of items) out.set(it.g, [...(out.get(it.g) ?? []), it]);
  return [...out];
}

export function Roadmap() {
  return (
    <div className="doc rm">
      <span className="label">Roadmap</span>
      <h1>
        Dark today. <span className="copper">Shielded next.</span>
      </h1>
      <p className="lede">
        What's live, what's next, and the bigger pieces after that, from small to large. No dates: each step ships when it's built
        and checked. Big items link to the docs that explain what they are and what they change.
      </p>
      <div className="rm-legend mono">
        {(Object.keys(STATUS_LABEL) as Status[]).map((s) => (
          <span key={s} className={`rm-status st-${s}`}>
            {STATUS_LABEL[s]}
          </span>
        ))}
      </div>

      <div className="rm-phases">
        {PHASES.map((p) => (
          <section key={p.n} className="rm-phase">
            <div className="rm-phase-head">
              <span className="mono rm-n">{p.n}</span>
              <div>
                <h2>{p.title}</h2>
                <p className="muted">{p.blurb}</p>
              </div>
            </div>
            <div className="rm-groups">
            {groupsOf(p.items).map(([g, items]) => (
              <div key={g ?? "all"} className="rm-group">
                {g && (
                  <h3 className="rm-group-h mono">
                    {g} <span className="dim">· {items.length}</span>
                  </h3>
                )}
                <div className="rm-items">
                  {items.map(withLaunch).map((it) => (
                    <div key={it.t} className={`rm-item st-${it.s}`}>
                      <div className="rm-item-top">
                        <span className={`rm-status st-${it.s}`}>{STATUS_LABEL[it.s]}</span>
                        <span className="mono dim small">SIZE {it.size}</span>
                      </div>
                      <b>{it.t}</b>
                      <p>{it.d}</p>
                      {it.doc && (
                        <Link to={`/docs#${it.doc}`} className="text-link">
                          Read the doc →
                        </Link>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            ))}
            </div>
          </section>
        ))}
      </div>

      <p className="fine">Plans change as we learn. Anything involving funds ships only after testing and review.</p>
    </div>
  );
}
