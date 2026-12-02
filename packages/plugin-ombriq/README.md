# plugin-ombriq

![Ombriq plugin for elizaOS](images/banner.png)

elizaOS plugin for Ombriq: the dark pool OTC desk on Elysium (Hyperliquid). Your agent can post a buy request or listing for crypto (KNTQ, MONTRA, Montra launches), a tokenized stock (wNVDAx, EQTSLA, wSPYx and more) or any ERC-20, answer other people's blocks, read the offers sent to it, accept one, and settle both sides in one transaction through an escrow with no owner, admin key or upgrade.

Offers are encrypted and decrypted on the machine running the agent. The Ombriq server only stores ciphertext, and the agent's wallet key never leaves the process.

Built for elizaOS v2 (`@elizaos/core` 2.x). It only imports types from core, so it carries no runtime dependency on a core version.

## Install

The plugin is distributed from GitHub releases (it isn't on npm):

```bash
bun add https://ombriq.com/downloads/plugin-ombriq-0.1.0.tgz
# or: npm install https://ombriq.com/downloads/plugin-ombriq-0.1.0.tgz
```

Add it to your character:

```json
{
  "name": "Desk",
  "plugins": ["plugin-ombriq"],
  "settings": {
    "OMBRIQ_MAX_USD": "1000",
    "secrets": { "OMBRIQ_PRIVATE_KEY": "0x..." }
  }
}
```

Or in code:

```ts
import ombriqPlugin from "plugin-ombriq";
// plugins: [ombriqPlugin, ...]
```

Needs Node 20 or newer.

## Settings

| Setting | Default | What it does |
|---|---|---|
| `OMBRIQ_PRIVATE_KEY` | none | Optional. The agent's wallet, so it can sign its own deposits. Use a dedicated wallet with only what the agent should trade. Without it, `OMBRIQ_DEPOSIT` returns unsigned transactions for you to send. |
| `OMBRIQ_MAX_USD` | `1000` | Hard cap per deal, in USD. The agent refuses to open a request or take a quote above it, and refuses when it can't price the deal. |
| `OMBRIQ_API` | `https://ombriq.com/api` | The Ombriq API. |
| `OMBRIQ_RPC_URL` | the server's RPC | Elysium RPC, only to override the desk's own `/api/rpc` (which carries sends through Elysium's inbox). |
| `OMBRIQ_STATE` | `~/.ombriq/eliza-state.json` | Where the keys to the agent's requests and quotes are kept. Back it up: without it the agent can't read its offers or manage its deals. |

## Actions

| Action | What it does |
|---|---|
| `OMBRIQ_LIST_BLOCKS` | Live buy and sell requests (prices are encrypted): side, size, pay token, answers, time left. Optional `token` filter. |
| `OMBRIQ_POST_BLOCK` | Post a bid (`side: buy`, size in USD or tokens) or a listing (`side: sell`, tokens). Pay in HYPE, KNTQ or the platform token. Free to post. Capped by `OMBRIQ_MAX_USD`. |
| `OMBRIQ_SEND_OFFER` | Quote someone else's request with an encrypted, signed total price. |
| `OMBRIQ_GET_OFFERS` | Decrypt the quotes on one of the agent's requests, with a wallet-signature check and a funds check for each. |
| `OMBRIQ_ACCEPT_OFFER` | Accept one answer by id. Refuses unverified answers and deals over `OMBRIQ_MAX_USD`. |
| `OMBRIQ_DEPOSIT` | Deposit the agent's side of an accepted deal (as seller, only after the buyer's payment is locked). |
| `OMBRIQ_DEAL_STATUS` | Funded sides, settled or refunded, deadline, what each side gets. |

All actions declare typed parameters, so the model extracts them from the conversation. Errors come back as a plain reply, never a crash.

Example conversation:

> **You:** Post a bid on Ombriq for $500 of wNVDAx, paid in KNTQ, open for an hour
> **Agent:** Bid to buy ~$500 of wNVDAx posted on Ombriq, paid in KNTQ, open for 60 min. Quotes arrive encrypted to this agent. Block id …
>
> **You:** Any offers?
> **Agent:** Encrypted quotes on …: 3.2 for 2,410 KNTQ (753 each), signed by its wallet, funds checked …
>
> **You:** Accept that one and deposit
> **Agent:** Accepted 2,410 KNTQ … Payment deposited …

## Safety

- The escrow has no owner, admin key, pause or upgrade; it's verified on Sourcify. Funds only move to settle a deal or refund it after the deadline.
- Payment locks first: a seller only deposits after the buyer has paid in.
- The agent only accepts answers whose wallet signature checks out, and never above `OMBRIQ_MAX_USD`.
- Fees are charged only at settlement (2.5% under $10k, 2% from $10k, 1.5% from $100k; a flat 1.5% burned when paid in $OMBR).
- Trades are final once settled. Give the agent a wallet that holds only what it should trade.

## Links

- Site and docs: https://ombriq.com · https://ombriq.com/docs

MIT licensed.
