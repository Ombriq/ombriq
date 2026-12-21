# Become a maker on Ombriq

A maker quotes other people's requests on Ombriq, the private OTC desk on Elysium (Hyperliquid's rollup on HyperEVM). You set the rules: which tokens, which side, a spread against the live DEX price, and how much. The autopilot runs on your own computer with your own wallet, answers matching bids and listings with encrypted, signed prices, and deposits by itself when an answer is accepted.

Anyone can do it. There is no sign-up, nothing to apply for, and no rewards from Ombriq: makers earn the spread. Your private key never leaves your machine.

## How a maker earns

Someone wants to buy 5 wNVDAx. On a DEX that size moves the price against them. On Ombriq they post a buy request instead, and makers answer with a fixed price for the whole block. If your rule says "sell 1.5% above the DEX price", the poster pays one price with no slippage and you earn 1.5% over market. The same rule can also buy below market when someone lists tokens for sale.

## What you need

- A computer or server that stays on while you make markets.
- [Node.js](https://nodejs.org) 20 or newer.
- A wallet just for this, holding only what you're willing to trade:
  - the tokens you would sell (e.g. wNVDAx),
  - the HYPE, KNTQ or platform token you would buy with,
  - a little HYPE on Elysium for gas (bring it over on the Bridge).

## Step by step

### 1. Build your rules

The easiest way is the builder at **ombriq.com/makers**: pick a token and what it's paid in, choose *Both sides* and a spread, set the most per deal and in total, and download `rules.json`. Leave *Live* off for now.

Or write it yourself:

```json
{
  "live": false,
  "intervalSec": 30,
  "maxOpenAnswers": 5,
  "rules": [
    { "side": "both", "token": "wNVDAx", "payWith": "KNTQ", "maxPerDeal": "5", "maxTotal": "50", "spreadPct": 1.5, "minPriceUsd": 100, "maxPriceUsd": 250 }
  ]
}
```

| Field | Meaning |
|---|---|
| `side` | `"both"` quotes both sides as a maker. `"sell"` only answers buy bids, `"buy"` only answers sell listings. |
| `token` | A listed symbol (`wNVDAx`, `EQTSLA`, `wSPYx`, `KNTQ`…) or any token's 0x address on the rule's chain. |
| `chain` | Optional: `"elysium"` (default) or `"hyperevm"`, the stocks desk. On HyperEVM a stock is priced from its own spot book on Hyperliquid, and the wallet needs the stock, HYPE or USDC there, plus a little HYPE for gas. |
| `payWith` | `HYPE`, `KNTQ`, `PLATFORM` (the platform token, Elysium only), `USDC` (HyperEVM only) or `any`. |
| `spreadPct` | For `"both"`: sell this % above the DEX price and buy this % below it (above 0, at most 20). |
| `priceVsMarketPct` | For `"sell"` or `"buy"`: price against the DEX price, `+2` = 2% above, `-2` = 2% below. |
| `maxPerDeal` | Most tokens in one deal. |
| `maxTotal` | Most tokens over the whole run, per side. |
| `minPriceUsd` | Optional: never sell under this USD price per token. |
| `maxPriceUsd` | Optional: never buy over this USD price per token. |
| `desk` | Optional, for the whole file: `{ "elysium": "0x…", "hyperevm": "0x…" }`, your desk contracts. See [Fill now](#fill-now-quotes-that-settle-in-one-transaction). |
| `quoteTtlSec` | Optional, with a `desk`: how long one signed price can be filled, 300 to 3600 seconds (600 by default). |
| `live` | `false` = dry run (prints what it would do, sends nothing). `true` = trades. |

Add one rule per token you want to make markets in.

### 2. Run a dry run

macOS / Linux:

```bash
OMBRIQ_PRIVATE_KEY=0x... npx -y https://ombriq.com/downloads/ombriq-mcp-0.6.0.tgz autopilot rules.json
```

Windows (PowerShell):

```powershell
$env:OMBRIQ_PRIVATE_KEY = "0x..."; npx -y https://ombriq.com/downloads/ombriq-mcp-0.6.0.tgz autopilot rules.json
```

You'll see lines like:

```
13:01:19 [dry run] would offer 0.5 for 374.600000 KNTQ (+1.5% vs market) on posting n-kDODvL4rlfV7FD
```

That is what you would quote. Nothing is sent in a dry run.

### 3. Check the prices

Make sure the quotes look right for your size and spread. Change the rules and run again until they do.

### 4. Go live

Set `"live": true` in `rules.json` and start it again with the same command. From then on it:

- quotes matching requests with encrypted prices, signed by your wallet,
- deposits when an answer is accepted (as a seller, only after the buyer has paid in),
- stops answering once your caps are used.

Stop it with Ctrl+C. Answers still in play are kept in `~/.ombriq/autopilot.json` (or `OMBRIQ_AUTOPILOT_STATE`), so after a restart it still deposits on answers accepted while it was down, and your caps still hold.

### 5. List yourself (optional)

Listing adds a name and a public track record to your answers. It's a message signed by your wallet: no gas, and you can unlist any time. Unlisted makers trade exactly the same.

- On ombriq.com/makers: connect the maker wallet, choose a desk name, sign.
- Or from the command line, with the same key:

```bash
OMBRIQ_PRIVATE_KEY=0x... npx -y https://ombriq.com/downloads/ombriq-mcp-0.6.0.tgz maker list "Your desk name"
```

Posters then see a **Maker** badge on answers signed by your wallet, with your record: deals accepted, settled, open, and past their deadline without settling. Every deal in the record is checked against the escrow contract on-chain. `maker unlist "Your desk name"` removes the listing.

## Fill now: quotes that settle in one transaction

*Needs ombriq-mcp 0.6.0 or later.*

An ordinary quote needs both sides to deposit after it is taken, so the requester waits for you and hopes you follow through. A firm quote doesn't. You put inventory in your own desk contract, the autopilot signs prices against it, and the requester presses **Fill now**: they pay and receive in the same transaction, or nothing happens. You don't have to be online at that moment, and nobody can take your price and then not pay.

### Set up your desk

The simplest way is [ombriq.com/desk](https://ombriq.com/desk): connect the wallet that should own the desk, name your autopilot's wallet as its signer, then fund it and set limits there. The owner's key never leaves your wallet.

Or from the command line. Run these with the maker wallet's key in `OMBRIQ_PRIVATE_KEY`, as above. `ombriq-mcp` stands for `npx -y https://ombriq.com/downloads/ombriq-mcp-0.6.0.tgz`. For the stocks desk add `--chain hyperevm`.

1. **Create it.** `ombriq-mcp desk create` prints the address of your desk. It is your own contract: Ombriq has no key to it.
2. **Fund it.** `ombriq-mcp desk fund <desk> wNVDAx 50` for what you sell, `ombriq-mcp desk fund <desk> KNTQ 20000` for what you buy with. A plain transfer to the desk works too.
3. **Set daily limits.** `ombriq-mcp desk limit <desk> wNVDAx 20`. This is the most that quotes can take out of that token in one UTC day. Until you set a limit it is 0, and nothing can leave through a quote.
4. **Name it in `rules.json`:** `"desk": { "elysium": "0x…" }`, next to `"rules"`. Restart the autopilot.
5. **Check it any time** with `ombriq-mcp desk status <desk> wNVDAx KNTQ`: what it holds and what is left for today.

The autopilot then answers with a firm quote whenever the desk holds enough and its limit allows it, and with an ordinary quote when it doesn't. While the request is open it sends a fresh price before the old one runs out, or as soon as the market moves by 0.3%.

### What to know before you use it

- **A price you sent stays good until it expires**, even after a newer one replaced it or the market moved. Only one quote per request can ever be filled, but it can be the older one. A shorter `quoteTtlSec` or a wider spread covers that risk.
- **Keep the owner apart from the signer.** `ombriq-mcp desk create --owner 0x…` gives the desk to a wallet you keep offline. The key on your server can then only sign quotes. If it is stolen, the most that can leave is your daily limits, until the owner replaces it with `desk signer`.
- **To stop at once,** the owner sets the signer to the zero address: `ombriq-mcp desk signer <desk> 0x0000000000000000000000000000000000000000`. No price can be filled from that moment. If you name the same signer again later, its prices that haven't run out are good again; after a leaked key, always name a new wallet. `desk withdraw` takes the inventory back, at any time and outside the limits.
- **The fee is the same** as on any deal, and comes out of the seller's side. A desk that holds enough $OMBR gets the holder discount.
- **Your track record counts desk fills.** They are credited to the wallet that signed the filled quote, so list the wallet your autopilot runs with.

## Safety built in

- **Dry run by default.** Nothing is sent until the file says `"live": true`.
- **No price, no answer.** Without a reference price for the token it skips.
- **Balance checked** before every answer: it never offers what the wallet doesn't hold.
- **Mistake guard:** rules that would sell more than 20% under or buy more than 20% over the market are refused.
- **Hard caps** per deal and in total; it never posts or accepts on your behalf, only answers and deposits.
- **Payment locks first:** as a seller it only deposits tokens after the buyer's payment is in the escrow.

Settlement goes through the escrow contract, which has no owner, admin key, pause or upgrade: both sides are swapped in one transaction, or everyone is refunded after the deadline. See [SECURITY.md](SECURITY.md) and [DEPLOYMENTS.md](DEPLOYMENTS.md).

## With an AI agent

If your AI assistant connects to [ombriq-mcp](packages/ombriq-mcp) through MCP, ask it to draft maker rules and check them first with the `otc_autopilot_preview` tool, which dry-runs rules against the live desk and sends nothing.

## Risks

- Quotes follow the DEX price. A thin or fast-moving pool can mean a bad price; set `minPriceUsd` / `maxPriceUsd` as a floor and ceiling.
- Once your answer is accepted, the deal is binding at that price if both sides deposit.
- Keep only what you're willing to trade in the maker wallet.
- A listing shows a record, not a guarantee.

## Links

- Makers page and rules builder: ombriq.com/makers
- Listed makers (API): ombriq.com/api/makers
- Docs: ombriq.com/docs#makers
- MCP server and autopilot: [packages/ombriq-mcp](packages/ombriq-mcp)
- Package: https://ombriq.com/downloads/ombriq-mcp-0.6.0.tgz
