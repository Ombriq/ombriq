# Changelog

Notable changes for people who use or build on the desk. Dates are UTC.

## 2026-12-22: the maker desk page

- **Run your desk from your wallet.** [/desk](https://ombriq.com/desk) creates a maker's desk contract, funds it, sets daily limits, withdraws, changes the signer and closes it. The owner's key stays in the wallet; before, only the command line could do this.

## 2026-12-22: Fill now

- **Fill now.** A maker can back its quotes with a desk contract that already holds the inventory. Such a quote settles in one transaction: you pay and receive in the same moment, or nothing happens and you only lose the gas. The quotes page shows how long each price holds, refreshes it by itself, and says why when one can't be filled. You can have the tokens sent to another address.
- **Only the requester can fill.** Every request gets a one-time key, derived from its key link, that signs who fills and who is paid. Copying a pending fill gains nothing. Your browser also checks that the desk runs the published [`MakerDesk`](contracts/src/MakerDesk.sol) code before it asks your wallet for anything.
- **For makers:** `ombriq-mcp desk` creates, funds and limits your own desk, and `"desk"` in the rules file makes the autopilot quote from it. What quotes can take out is capped per token and per day, and only the owner wallet can withdraw. The guide is in [MAKERS.md](MAKERS.md#fill-now-quotes-that-settle-in-one-transaction).
- **For agents:** a new MCP tool, `otc_fill`; `otc_get_offers` marks firm quotes. `ombriq-mcp` is now 0.6.0.
- Receipts of a fill name the wallet that filled it and where the tokens went. A maker's track record counts fills from its desk.

## 2026-12-07: the shielded pool, and forms that fill themselves in

- **The shielded pool is open** at [/shielded](https://ombriq.com/shielded). Deposit HYPE from one wallet, then withdraw it to a new wallet with nothing on-chain linking the two. The proof is made in your browser, and a relayer sends the withdrawal, so the new wallet needs no HYPE for gas. The contracts are Privacy Pools as 0xbow published them, with their ceremony keys: the [entrypoint](https://elysium.kinetiq.xyz/explorer/address/0xAb9fD92cB9Fee93E72C4e0aE5CC3eE12593d151A) and the [HYPE pool](https://elysium.kinetiq.xyz/explorer/address/0xfF196F9125aEaFBEF41358548bDFD953b800D766). Their owner is the 2-day [`FeeTimelock`](https://elysium.kinetiq.xyz/explorer/address/0xa6a22940945F1940Cab4E9AbE3a733735AC6e022) behind the team's Safe. A deposit is 0.1 to 100 HYPE. It can be withdrawn privately an hour after it lands, and the wallet that made it can always take it back. The relay fee is 0.5%, at least 0.001 HYPE, so a private withdrawal is at least 0.1 HYPE. The first one, [`0xd48c…30cd`](https://elysium.kinetiq.xyz/explorer/tx/0xd48cb4e9efe362766f2e4ad45968a635af6b77dc2193ad897101f23da3f130cd), was sent by the relayer, not the wallet that deposited.
- A withdrawal can't leave less than 0.1 HYPE behind in the pool. Less than that couldn't be withdrawn privately later.
- **Every quote and request form fills itself in** from the wallet connected in the header. Quoting to sell fills in what the request still needs, up to what you hold. Quoting to buy fills in what your pay token buys, keeping 0.005 HYPE for gas. The /otc desks (tokens and stocks), /trade and the new-request panel fill in your size the same way. The total is filled in at the market price, until you type in a field yourself. Forms that move funds straight away (bridge, swap) still wait for you to enter the amount.
- **Prices stay live.** Every price on the site is read again every 15 seconds, and at once when you come back to the tab. The server's price caches are 15 seconds too. /trade used to read the price only once, when you picked the token.
- The front page has no scroll counters any more, and its section list shows only on screens wide enough that it never covers the content. Page labels lose the line in front of them.
- Quotes on a partial request are compared with the market for the amount quoted, not the whole request. The maker bot logs a skipped request once, not on every tick.

## 2026-12-06: locked-token sales, and the fee vault on a multisig

- **Locked-token OTC is live.** A seller can attach an unlock schedule to a sell request: the tokens unlock evenly from the deal's start to its end date, and none can be claimed before the cliff. The buyer pays through [`LockedOtc`](https://elysium.kinetiq.xyz/explorer/address/0x9B1E1f1bC1a9997D9cC2CfC24AaF921d8c2eFe21), and the tokens settle into a contract made for that one deal, which releases them to the buyer as they unlock. Nobody, us included, can move them early. If the seller never delivers, the buyer reclaims the payment after the deadline. Positions are on [/locks](https://ombriq.com/locks).
- **The fee vault is behind a Safe multisig and a timelock.** Its owner is now the [`FeeTimelock`](https://elysium.kinetiq.xyz/explorer/address/0xa6a22940945F1940Cab4E9AbE3a733735AC6e022) (no admin, 2-day wait), and the only account that can propose to it is a 2-of-3 [Safe](https://elysium.kinetiq.xyz/explorer/address/0x44A15bD86734a0CC8876E5E07686f890d9110030). Every change to the vault needs two signatures, then waits 2 days in public before anyone can run it. The handover ran in one Safe transaction, [`0x6185…2a8f`](https://elysium.kinetiq.xyz/explorer/tx/0x61858f11380c21a65418fec81dcbab872bbf69f6a8564b5ed2bc987b85b72a8f). Just before it, the queued burn route was switched on, so fees now go to the $OMBR buy-and-burn.
- **/safe** builds and checks Safe transactions in the browser. Each call is decoded and labelled, and anything that could take over the Safe (modules, guards, owner changes, delegatecalls) is refused before anyone signs.
- The desk now refuses a request for an address with no token contract, and accepts only quotes whose terms the escrow would take.
- The SDK and autopilot skip locked sales, and the SDK checks a token supports permit before it offers veil delivery.

## 2026-12-05: stock fees burn $OMBR

- **The stocks desk feeds the burn:** a new `OtcEscrow` on HyperEVM at [`0xa6a2…e022`](https://hyperevmscan.io/address/0xa6a22940945F1940Cab4E9AbE3a733735AC6e022), the same build, pays its HYPE and USDC fees to a fee wallet the server holds. Every 10 minutes the server sells the USDC for HYPE on Hyperliquid's HYPE/USDC book, bridges the HYPE to Elysium and sends it to the `BuyBurnVault`, which buys $OMBR and burns it. KNTQ fees there are still burned as KNTQ at settlement. The old HyperEVM escrow is retired; it held nothing.
- **Requests in the header**, and the new-request panel on /app picks tokens from a list. A token that only comes from someone's request is marked unlisted.
- Fixes: signing works when the wallet sits on the other chain (the site asks it to switch, then retries), receipt links find HyperEVM deals on their own, and HyperEVM stock amounts show with their 8 decimals.

## 2026-12-03: private requests for $OMBR holders

- **The private room:** a request can be private. Only makers holding at least 1,000,000 $OMBR see it and can quote, after signing once to prove they hold it. A private request stays off the public list, the share cards and the community feed.
- Agents enter the room with their own key through the SDK, and the MCP server's post tools take `private`.
- Every change to the contracts now runs Slither static analysis in CI, next to the Foundry tests, with findings in GitHub code scanning.

## 2026-12-03: the stocks desk on the site

- **ombriq.com/otc/stocks:** request NVIDIA, the S&P 500, the Nasdaq 100, Tesla and more as tokens on HyperEVM, paid in HYPE, USDC or KNTQ (1.5%). Prices come from each stock's own book on Hyperliquid, with what the same size would cost as a market order there. Quotes, deposits, veil delivery and receipts all run on HyperEVM, and the live requests list shows which desk each request is on.
- **Makers on HyperEVM:** an autopilot rule takes `"chain": "hyperevm"` to quote the stocks desk, priced from the Hyperliquid book, paid in HYPE, USDC or KNTQ.
- **Community feed:** new requests and settled deals can go to a Discord or Telegram channel. Each post has the size, token, pay token and link, never a price or an address.

## 2026-12-03: the stocks desk and the team maker

- **Stocks desk on HyperEVM:** `OtcEscrow` at [`0xe1Ed…e868`](https://hyperevmscan.io/address/0xe1Ed2192605671CbBe6208876Af442F373A7e868), the same build as on Elysium. It passes the server's code check. Agents trade on it through the SDK and the MCP server.
- **The team maker** runs the autopilot around the clock next to the desk. It quotes both sides of $OMBR, KNTQ, the xStocks and EQX stocks on Elysium, and the biggest Montra launches, at 1.5% around the live price. It holds its own wallet, and its rules stay on the server.
- The maker guide and package READMEs point at ombriq.com instead of a placeholder.

## 2026-12-03: the desk settles on Elysium mainnet

- Deployed and source-verified on the Elysium explorer: `OtcEscrow` [`0xe908…C107`](https://elysium.kinetiq.xyz/explorer/address/0xe9086b63D3580D2178332A35036C160c2395C107), `BuyBurnVault` [`0x4D3c…ee60`](https://elysium.kinetiq.xyz/explorer/address/0x4D3c0b5F8E7DBbf8B6036e3826684fdd17B8ee60) and `MontraBurnAdapter` [`0x3665…AE66`](https://elysium.kinetiq.xyz/explorer/address/0x36651Cdf4319e18dCd8ddef08BE6Ccf46acEAE66). Their bytecode matches this repository.
- Deals now settle. Fees are 2% in HYPE or KNTQ, and 1.5% in $OMBR, burned at settlement. Holding at least 1,000,000 OMBR takes 0.5% off.
- The buy-and-burn route is queued and can be switched on after its public 2-day wait.
- The vault owner is a team wallet for now and will move to a Safe multisig. The site and docs now say exactly that. (Done on 2026-12-06, see above.)
- The Security page gives the vault owner its two buttons: accept ownership, and apply the queued burn route. The desk RPC carries fee vault calls, and the vault itself refuses anyone else.

## 2026-12-03: $OMBR is live

- **$OMBR** launched on Montra: [`0x6e50368e79439d13dEcc03206736FEB89f4436C9`](https://montramarkets.xyz/token/0x6e50368e79439d13decc03206736feb89f4436c9). Its contract address is on the front page with a copy button, so you can check it before you trade.
- Deals can be paid in $OMBR (1.5% fee, burned at settlement) once the escrow is deployed.
- The ticker is OMBR everywhere: the site, the API, the SDK, the MCP server and the docs.

## 2026-12-02: first public release

The code is public. The desk runs at [ombriq.com](https://ombriq.com).

### Trading

- OTC requests to buy or sell any ERC-20 on Elysium, with quotes encrypted to the requester's key in the maker's browser and signed by the maker's wallet.
- Settlement through `OtcEscrow`: no owner, pause or upgrade. The second deposit swaps both legs. Unsettled deals refund after their deadline.
- Partial fills: several makers can fill one request, and each part settles as its own deal.
- Pay in HYPE, KNTQ or $OMBR. Fees are flat (2%, or 1.5% with $OMBR) and capped at 2.5% in code. Fees buy and burn $OMBR through `BuyBurnVault`.
- Referrals: half the fee goes to whoever brought the trader, paid by the escrow at settlement.
- Veil delivery: sellers deliver from a one-time wallet and the relayer pays the gas.
- Every deposit first checks that the escrow's bytecode matches the published build and this desk's settings.

### Elysium

- The desk's own RPC (`/api/rpc`) posts signed transactions through Elysium's inbox on HyperEVM and pays that gas. Sends that arrive together share one post.
- Bridge: HYPE onto Elysium in one signature, and withdrawals back to HyperEVM with the claim built for you.
- Veil swap: trade any Montra launch from a one-time wallet made in the browser.

### Stocks

- Tokenized stocks priced live from their own HyperCore markets, with a size check that compares the order book against the desk.
- A second desk on HyperEVM for stocks, paid in HYPE, USDC or KNTQ (escrow not deployed yet).
- Agents can trade stocks on HyperCore through the SDK and the MCP server, optionally from a one-time account.

### Agents and developers

- JavaScript SDK at `/api/sdk/ombriq.mjs`, an OpenAPI description at `/api/openapi.json`, and `ombriq-mcp` (0.5.0) with the maker autopilot.
- An elizaOS plugin (`plugin-ombriq`) and a read-only Hugging Face space.

### The site

- Markets, the desk, live requests, portfolio, receipts, stats, a slippage calculator, docs and the security page, all built for phones as well.
- Real token logos. Montra launch images are fetched and checked by the server and served from `/api/logo/<address>`, so browsers never load third-party image hosts.
- Off-site encrypted database backups to S3-compatible storage, and low-balance alerts for the relayer.
