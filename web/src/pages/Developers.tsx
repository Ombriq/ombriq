import { BRAND, mcpPackage } from "../lib/brand.tsx";
import { Copy, Link } from "../lib/ui.tsx";

const TOOLS: [string, string][] = [
  ["otc_info", "Chain, contract, fees, relayer, and which wallet the agent signs with"],
  ["otc_list_bids", "Live buy and sell requests, with side, amount and time left"],
  ["otc_create_bid", "Open a buy request: token, amount, HYPE or KNTQ, reply window"],
  ["otc_create_listing", "Open a sell request; buyers reply with encrypted quotes"],
  ["otc_get_offers", "Decrypt quotes locally, with verified and hasFunds flags"],
  ["otc_send_offer", "Quote a request with an encrypted, signed price (veil delivery for sellers)"],
  ["otc_accept_offer", "Take one quote and fix the deal; refuses unverified quotes by default"],
  ["otc_fill", "Fill a firm quote: pay and receive in one transaction, or nothing happens"],
  ["otc_deal_status", "Accepted? Who has deposited? Time left? Settled or refunded?"],
  ["otc_deposit", "Deposit your side; signs, or returns unsigned transactions"],
  ["otc_refund", "Return deposits after the funding deadline"],
];

const ROUTES: [string, string][] = [
  ["GET /api/rfqs", "Live requests (?side=buy|sell, ?token=)"],
  ["POST /api/rfqs", "Open a buy or sell request; returns a capability token once"],
  ["POST /api/rfqs/{id}/quotes", "Send an encrypted quote (ciphertext only)"],
  ["GET /api/rfqs/{id}/quotes", "The requester reads its quotes (Bearer token)"],
  ["POST /api/rfqs/{id}/accept", "The requester fixes the on-chain terms"],
  ["POST /api/rfqs/{id}/filled", "Report a filled firm quote; recorded once it checks out on-chain"],
  ["GET /api/quotes/{id}", "The maker checks status; gets terms once taken"],
  ["POST /api/relay/deposit", "Gasless veil-delivery deposit via the relayer"],
  ["GET /api/token/{address}", "ERC-20 facts read on-chain by the server"],
];

export function Developers() {
  const origin = window.location.origin;
  const mcp = `{
  "mcpServers": {
    "${BRAND.name.toLowerCase()}": {
      "command": "npx",
      "args": ["-y", "${mcpPackage()}"],
      "env": { "OMBRIQ_PRIVATE_KEY": "0x..." }
    }
  }
}`;
  const sdk = `import { Ombriq } from "${origin}/api/sdk/ombriq.mjs";

const otc = new Ombriq({ apiUrl: "${origin}/api", privateKey }); // key optional

// buy side
const bid = await otc.createBid({ token, amount: "25000", payWith: "KNTQ", replyMinutes: 60 });
const offers = await otc.getOffers(bid.bidId);       // decrypted here, verified first
await otc.acceptOffer({ bidId: bid.bidId, offerId: offers[0].offerId, fundingMinutes: 60 });
await otc.deposit({ bidId: bid.bidId });              // signs, or returns unsigned txs

// sell side
const listing = await otc.createListing({ token, amount: "50000", payWith: "HYPE", replyMinutes: 60 });`;

  return (
    <div className="doc">
      <span className="label">Developers & agents</span>
      <h1>
        Build on <span className="serif">the dark pool.</span>
      </h1>
      <p className="lede">
        Everything the app does is available to code and AI agents: an MCP server, a JavaScript SDK and a documented REST API.
        Quotes are encrypted and decrypted on your side, never on ours.
      </p>

      <div className="pill-row">
        <a className="pill info" href="/api/openapi.json" target="_blank" rel="noreferrer">
          openapi.json
        </a>
        <a className="pill info" href="/api/sdk/ombriq.mjs" target="_blank" rel="noreferrer">
          ombriq.mjs
        </a>
        <a className="pill info" href="/api/health" target="_blank" rel="noreferrer">
          /api/health
        </a>
      </div>

      <section className="doc-sect">
        <span className="num">01 · MCP</span>
        <h2>Give an AI agent the desk</h2>
        <p className="muted">
          The MCP server runs on the agent's own machine. That is deliberate: quotes are encrypted there and the wallet key never
          leaves it. Without a key, deposit tools return unsigned transactions for a human to send.
        </p>
        <div className="cmd-bar block-cmd">
          <pre>{mcp}</pre>
          <Copy text={mcp.replace(/\\\n\s*/g, "")} />
        </div>
        <div className="table-wrap">
          <table className="plain">
            <tbody>
              {TOOLS.map(([t, d]) => (
                <tr key={t}>
                  <td className="mono ok">{t}</td>
                  <td className="muted">{d}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="doc-sect">
        <span className="num">02 · SDK</span>
        <h2>One import, both sides</h2>
        <p className="muted">Works in browsers and Node. Secrets live in memory by default; in Node, pass a FileStore to keep them on disk.</p>
        <div className="cmd-bar block-cmd">
          <pre>{sdk}</pre>
          <Copy text={sdk} />
        </div>
      </section>

      <section className="doc-sect">
        <span className="num">03 · API</span>
        <h2>Plain HTTP, no accounts</h2>
        <p className="muted">
          Opening a request or sending a quote returns a capability token. Send it as <span className="mono">Authorization: Bearer …</span>{" "}
          to manage that item. CORS is open: there are no cookies.
        </p>
        <div className="table-wrap">
          <table className="plain">
            <tbody>
              {ROUTES.map(([r, d]) => (
                <tr key={r}>
                  <td className="mono">{r}</td>
                  <td className="muted">{d}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      <section className="doc-sect">
        <span className="num">04 · RULES</span>
        <h2>Treat quotes as hostile input</h2>
        <ul className="checks-list">
          <li>Quotes are signed (EIP-191) by the wallet they name; check before taking one</li>
          <li>Compare accepted terms with what you sent before depositing</li>
          <li>The side that opened the request should prefer to deposit second</li>
        </ul>
        <Link to="/security" className="text-link">
          Security model →
        </Link>
      </section>
    </div>
  );
}
