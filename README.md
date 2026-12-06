# Ombriq

The dark pool for Hyperliquid. Live at [ombriq.com](https://ombriq.com) · [@ombriqtrade](https://x.com/ombriqtrade)

Ombriq is an OTC desk for large trades on Elysium (Hyperliquid's rollup on HyperEVM, chain id 99901). You open a request to buy or sell, makers send back quotes encrypted to your key, you take one, and an escrow contract with no admin swaps both legs in one transaction. Nothing touches an order book, so a big fill doesn't move the price.

[MIT](LICENSE) · [Security](SECURITY.md) · [Deployments](DEPLOYMENTS.md) · [Run your own](DEPLOY.md) · [Become a maker](MAKERS.md) · [Changelog](CHANGELOG.md)

## How a trade works

1. **Request.** Say what you want: token, amount, what you pay with (HYPE, KNTQ or $OMBR) and how long makers have to reply. You get a key link. There are no accounts; the link is the account.
2. **Quotes.** Makers encrypt their price in their own browser to your public key (NaCl box) and sign it with the wallet they'll pay from. Our server only ever stores ciphertext.
3. **Take one.** Taking a quote fixes the terms. The deal id is the hash of those terms, so nobody can redirect a deposit afterwards.
4. **Settle.** The payment goes in first, then the tokens. The second deposit swaps both legs atomically. If the deadline passes, each side takes back what it put in.

Sellers can deliver from a one-time wallet (veil delivery): the relayer deposits for it with a signed permit, so the deal never names their main address. The same idea powers Veil swap, which trades Montra launches from a throwaway wallet made in the browser.

It's private, not anonymous. Once someone deposits, the deal terms are on chain like any other transaction, and funding a one-time wallet is a visible transfer.

## What the contracts guarantee

- `OtcEscrow` has no owner, no pause and no upgrade. Funds leave it only to settle a deal or refund it.
- Fees are flat and capped at 2.5% in code: 2% when paid in HYPE or KNTQ (1.5% if you hold $OMBR), 1.5% when paid in $OMBR, which is burned at settlement. A referrer gets half the fee, paid by the escrow in the same transaction.
- `BuyBurnVault` can spend fees in exactly one way: buy $OMBR on its Montra pool through `MontraBurnAdapter` and send it to `0x…dEaD`. Its owner is a timelock with a 2-day wait, and only a 2-of-3 Safe multisig can propose to it. A new burn route always waits two days in public before it can be used.

Addresses are in [DEPLOYMENTS.md](DEPLOYMENTS.md). The threat model and what the server can and can't see are in [SECURITY.md](SECURITY.md).

## Repository

```text
contracts/   Foundry: OtcEscrow, BuyBurnVault, MontraBurnAdapter, FeeTimelock
backend/     Node 26 + Hono: request API, quote store, Elysium RPC (posts through the inbox on HyperEVM),
             relayer, auto-burn, market data, the SDK and the MCP server
web/         Vite + React: the site at ombriq.com
packages/    ombriq-mcp (installable MCP server), plugin-ombriq (elizaOS), a read-only Hugging Face space
deploy/      docker compose file and the deploy script
```

A few Elysium specifics that shape the backend:

- Elysium takes transactions through its inbox on HyperEVM (`0xce59f8B65ad41C9DAE4c07A0571a39824bD92cff`, `sendL2Message`). The desk's `/api/rpc` checks a wallet's signed transaction and posts it there, paying the HyperEVM gas. It only carries the desk's own kinds of transactions, one per sender at a time.
- Getting HYPE onto Elysium is `depositEth()` on the same inbox. The Bridge page wraps that in one signature.
- Markets are a fixed list (KNTQ, MONTRA, LiquidV, BLOB, NUM, the xStocks and EQX stocks) plus Montra's trending launches. Any ERC-20 works by address.

## Run it locally

You need [Foundry](https://book.getfoundry.sh/) and Node 22 or newer. Four terminals:

```bash
# 1. a local chain
anvil

# 2. demo contracts: mock KNTQ, a mock stock token, a mock platform token, the vault and the escrow
cd contracts
forge script script/DeployLocal.s.sol --rpc-url http://127.0.0.1:8545 --broadcast \
  --private-key 0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80
# prints KNTQ_ADDRESS, STOCK_TOKEN, PLATFORM_TOKEN_ADDRESS and ESCROW_ADDRESS

# 3. the backend, with the printed addresses (a local chain sends directly, no inbox)
cd backend && npm ci
CHAIN_ID=31337 RPC_URL=http://127.0.0.1:8545 \
ESCROW_ADDRESS=0x... KNTQ_ADDRESS=0x... PLATFORM_TOKEN_ADDRESS=0x... \
RELAYER_PRIVATE_KEY=0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a \
npm start

# 4. the site on http://localhost:5173
cd web && npm ci && npm run dev
```

The keys above are anvil's public test keys. Never use them anywhere real. In your wallet, add `http://127.0.0.1:8545` (chain id 31337) and import anvil #0 (`0xac09…ff80`, holds KNTQ and the platform token) as the buyer and anvil #1 (`0x59c6…690d`, holds the stock token) as the seller.

Then open a buy request for the stock token as the buyer. Open its `/rfq/…` link in a second browser profile as the seller and send a quote (try veil delivery). Back on the buyer's key link, take the quote and deposit, then deposit from the seller's side. It settles on the second deposit.

## SDK, API and agents

The API is described at `GET /api/openapi.json`, and a test keeps that list identical to the routes the server really has. The JavaScript SDK is served at `/api/sdk/ombriq.mjs` and works in browsers and Node:

```js
import { Ombriq } from "https://ombriq.com/api/sdk/ombriq.mjs";

const otc = new Ombriq({ apiUrl: "https://ombriq.com/api", privateKey: "0x…" }); // the key is optional
const req = await otc.createBid({ token: "wNVDAx", amount: "100", payWith: "KNTQ", replyMinutes: 60 });
const quotes = await otc.getOffers(req.bidId);      // decrypted locally, best first
await otc.acceptOffer({ bidId: req.bidId, offerId: quotes[0].offerId, fundingMinutes: 60 });
await otc.deposit({ bidId: req.bidId });             // signs, or returns unsigned transactions without a key
```

The MCP server gives any MCP-capable agent the whole desk. It runs on the agent's machine on purpose: quotes are encrypted and decrypted there and the wallet key never leaves that process.

```json
{
  "mcpServers": {
    "ombriq": {
      "command": "npx",
      "args": ["-y", "https://ombriq.com/downloads/ombriq-mcp-0.5.0.tgz"],
      "env": { "OMBRIQ_PRIVATE_KEY": "0x..." }
    }
  }
}
```

Without `OMBRIQ_PRIVATE_KEY` the deposit and refund tools return unsigned transactions. Secrets live in `~/.ombriq/state.json`. The same package runs the maker autopilot: `npx -y <tgz> autopilot rules.json` quotes matching requests by your rules and deposits when a quote is taken. It's a dry run until the rules say `"live": true`. See [MAKERS.md](MAKERS.md).

## Tests

CI runs on every push and pull request.

```bash
cd contracts && forge test                     # escrow, vault, burn route and timelock, with fuzzing
ELYSIUM_RPC=https://rpc.elysium.kinetiq.xyz forge test --match-contract LiveFork   # against Elysium mainnet
cd backend && npm test                         # API, RPC, relayer, autopilot, MCP end to end on anvil
cd web && npm run build                        # type check and production build
```

## Going live

1. Launch the platform token on [Montra](https://montramarkets.xyz/launch), paired with HYPE or KNTQ.
2. Run `contracts/script/Deploy.s.sol`. It checks the token's pool, deploys the vault, the escrow and the burn adapter, queues the adapter and offers the vault to your Safe.
3. From the Safe: `acceptOwnership()` on the vault, `setKeeper(<relayer>)` for automatic burns, and `applyAdapter()` after the two-day wait.
4. Fill in `backend/.env` from [`backend/.env.example`](backend/.env.example), fund the relayer with a little HYPE on HyperEVM and on Elysium, and deploy ([DEPLOY.md](DEPLOY.md)).

The escrow never changes after it's deployed. Contributions are welcome: [CONTRIBUTING.md](CONTRIBUTING.md).
