# Security notes

How the contracts and the server protect users, what each role can and can't do, and how to report a problem. Deployed addresses and how to check them against this source: [DEPLOYMENTS.md](DEPLOYMENTS.md).

## Reporting a vulnerability

Please report privately, not in a public issue: use **"Report a vulnerability"** under this repository's Security tab (GitHub private vulnerability reporting). Include the steps to reproduce. We'll confirm receipt and keep you updated until it's fixed.

## Who can do what

Enforced by the contracts unless marked *(app)*. "Anyone" means any address, including us.

| Action | Buyer | Seller | Relayer | Vault owner | Anyone else |
|---|---|---|---|---|---|
| Open a request, send an encrypted quote | yes | yes | — | — | yes *(app)* |
| Read the prices in quotes | the requester only *(app, encrypted)* | the requester only | no | no | no |
| Take a quote | whoever holds the key link *(app)* | same | no | no | no |
| Deposit the payment | **only the buyer named in the deal** | no | no | no | no |
| Deposit the tokens | no | **only the seller named in the deal** | only with the seller's signature for that deal and that relayer | no | no |
| Change price, amount, payout or deadline of a deal | no: any change is a different deal id | no | no | no | no |
| Refund after the deadline | yes | yes | yes | yes | **yes**: anyone can trigger it; funds only go back to the side that paid them |
| Pause, upgrade or change the escrow | nobody: no owner, no admin key | | | | |
| Raise the fee above 2.5% | nobody: capped in code (2% flat on HYPE and KNTQ, 1.5% on the platform token) | | | | |
| Take fees out of the vault | nobody can withdraw them; the keeper can only spend them on a buy that burns the platform token | | | | |
| Set the platform token in the vault | — | — | — | **once, then never again** | no |
| Change the swap route (adapter) used for buy-and-burn | — | — | — | yes, **after a public 2-day delay** | no |
| Change the keeper / hand over ownership | — | — | — | yes (ownership in two steps) | no |

The vault owner is `FeeTimelock` (OpenZeppelin TimelockController, no admin, 2-day wait), and its only proposer is a 2-of-3 Safe multisig, so every owner action needs two signatures and then waits 2 days in public. The handover ran on 2026-12-06. Its powers only touch fees that are already in the vault, never user deposits in the escrow. The live owner, keeper, signers and queue are on the site's Security page, read from the chain.

## Is "no admin key" really true? The one dependency

`OtcEscrow` itself has no owner, no admin function, no pause and no upgrade path. It has exactly one outside dependency, fixed at deploy: its fee recipient, the `BuyBurnVault`. Here is everything that dependency can do to the escrow:

1. **Fee discount lookup.** At settlement the escrow asks the vault `discountConfig()` through a `staticcall` capped at 30,000 gas. The answer only decides whether the 0.5% holder discount applies. If the call fails or misbehaves, the deal settles at the normal fee. It cannot block or redirect anything.
2. **Receiving the fee.** The protocol fee is sent to the vault. If a HYPE transfer to it ever failed, the amount is credited to `owedNative` and settlement continues. ERC-20 transfers don't call the recipient at all.

**Nothing the vault or its owner does can block a deposit, a settlement or a refund, or move a user's funds.** You can confirm this by reading `OtcEscrow.sol` (search for `feeRecipient`) and by running `contracts/scripts/verify-deployment.mjs` to check the live bytecode is this code.

## Worst cases, stated plainly

- **A bug in the escrow** could put funds that are deposited in open deals at risk. Deals settle in one transaction, so funds sit in the contract only between the two deposits.
- **Our server goes down:** you can't post or read answers, but deposits are never stuck. After the deadline, anyone can call `refund(terms)` on the escrow directly (any Elysium RPC, or the explorer). The deal panel has a "Copy for a manual refund" button with the terms, and the SDK/MCP `refund` does it for you.
- **Our server or website is compromised:** it could show a wrong page or wrong terms. It still can't read encrypted prices (they're encrypted to keys in your browser), and it can't move funds. Before depositing, the offer page checks the final terms against the answer saved in your own browser, and refuses on any mismatch.
- **The relayer key leaks:** it can only submit deposits that sellers have already signed for that relayer, post desk transactions into the inbox, and run burns with a minimum the vault enforces. Its HYPE balance is kept small.
- **The vault owner and keeper act badly:** they could buy the platform token at a poor price with the fees in the vault (a low minimum, or a bad adapter after the 2-day delay, which is public as an `AdapterQueued` event). User deposits are not affected.
- **You lose your key link:** nobody can recover it. Deposits are still safe: they refund after the deadline.

## What the escrow guarantees

`OtcEscrow` has no owner, admin key, pause or upgrade. Its settings (its EIP-712 name, KNTQ, the fee recipient, the platform token) are fixed at deploy.

- Funds move in only three ways: settlement (both sides deposited before the deadline), refund (deadline passed), or `withdraw()` of HYPE that couldn't be pushed.
- Only the named buyer can deposit payment. Only the named seller can deposit tokens, either directly or through a relayer holding the seller's EIP-712 `Deposit(dealId, relayer)` signature. That signature is bound to one relayer and one deal.
- The deal id is the hash of the full terms. Changing any field (price, payout, deadline…) produces a different deal, so a deposit can never be redirected to other terms.
- Fees are flat and capped at 2.5% in code; there is no price feed to fail or manipulate. The relayer fee must leave the seller something even at the cap.
- Each refund side is independent. A frozen token on one side can't block the other side's refund.
- If a HYPE payout reverts, the amount is credited to `owedNative` instead of reverting, so a hostile recipient can't block settlement.
- Tokens that deliver less than the stated amount on deposit (fee-on-transfer) are rejected.
- Reentrancy is blocked on every state-changing entry point.

## Reviewed and not exploitable

| Scenario | Why it fails |
|---|---|
| Front-running a deposit | Deposits are tied to `msg.sender` (buyer/seller) or to a signature bound to the relayer |
| Replaying a veil-delivery signature | Bound to dealId, relayer, chain id and the escrow; a deal funds once; settled or refunded deals reject deposits |
| Front-running the permit | The permit call is wrapped in try/catch; only the allowance matters |
| Gas-starving the discount lookup to change the fee | A starved fixed-gas staticcall leaves under 1/64 of the gas, so the rest of settlement runs out and the whole tx reverts |
| Depositing after the deadline | Every deposit checks `block.timestamp < deadline` |
| Seller accepting terms other than their offer | The deal id commits to the terms; the web app and SDK compare accepted terms to the seller's own offer and refuse to deposit on mismatch |
| Sandwiching a burn while it waits in the inbox | Every burn carries a minimum from the pool's own quote; the router enforces it and the vault checks the burn address received it, so a sandwich can only make the burn revert |

## Elysium specifics

- **Sends go through the inbox.** Elysium reads transactions from its inbox on HyperEVM. The desk's RPC (`/api/rpc`) posts a wallet's signed transaction there and answers with the same hash Elysium gives it. A posted transaction is public for a few seconds before it runs, like a public mempool: the minimum you sign for is what protects you.
- **The RPC only carries the desk's transactions:** any call to the escrow, `swapExactIn` on Montra's LaunchRouter (read from Montra's registry), `approve` of a token for the escrow or the router, `transfer` of a token (no HYPE attached, at most 200,000 gas), `withdrawEth` on ArbSys, and plain HYPE transfers up to 100,000 gas. Before posting it checks the chain id, the sender (no code, so a delegated or smart account is refused), the nonce (next in turn, one in flight per sender), the fee cap (at least 1.1x the base fee), the balance, and a dry run. Everything else is refused, so the server's HyperEVM gas can't be spent on anything else.
- **Bridge deposits** must come from a plain wallet: the rollup's bridge credits a deposit from an account with code to an address no key controls. The Bridge page checks this before sending.

## Ghost swap

- The one-time wallet's key is made and kept in the browser (localStorage); the server never sees it. Losing the browser's storage loses the key, so the page offers to export it.
- What it hides: the trade and the tokens it buys never touch the main wallet. What it doesn't: the funding transfer from the main wallet to the one-time wallet is public, so anyone looking at the one-time wallet can see where its money came from.
- Every swap is quoted first and sent with a 1% minimum; the router refuses less.

## Known risks (accepted or for the operator to manage)

1. **Rebasing or upgradeable tokens.** All deals in the same token share one balance. A token that later shrinks balances (negative rebase, fee added on transfer-out, admin seizure) could leave the escrow short for other deals in that token. Mitigation: only list plain ERC-20s in the UI, and check how each tokenized stock handles splits and corporate actions before listing it.
2. **Holder discount can be borrowed.** The discount checks balances at settlement, so a contract buyer could flash-borrow the platform token for one transaction to save 0.5%. The loss is bounded at 0.5% of that deal's fee.
3. **Fee recipient trust.** The escrow reads the discount token from the vault. The vault owner sets it once and can't change it. It can't affect deposits, only whether the 0.5% discount applies.
4. **Funds sitting in the escrow are public.** Anyone can see what is deposited and when; veil delivery only hides the seller's main wallet from the counterparty. The transfer into the one-time wallet is on-chain.

## BuyBurnVault and MontraBurnAdapter

- No function sends HYPE or KNTQ anywhere except a buy that must deliver at least `minOut` platform tokens to the dead address.
- The owner can rotate the keeper, set the platform token once, and change the swap adapter behind a 2-day delay. Ownership transfer is two-step.
- `MontraBurnAdapter` has no owner and no settings: its routes (the token's own Montra pool, plus an optional first hop) are fixed and checked at deploy, only the vault can call it, and it holds nothing between calls.
- **Trust:** a colluding owner and keeper could swap fees at a bad price. Fee funds are at risk from them; user deposits are not. Watch `AdapterQueued` events.

## Backend and relayer

- No accounts. Bids and offers are controlled by random 256-bit capability tokens; only their SHA-256 hashes are stored, and checks are constant-time.
- Quotes are encrypted client-side (NaCl box with a one-off key per quote). The server stores ciphertext and can't read prices.
- The relayer only submits when the buyer has already funded, so the relayed deposit settles and pays the relayer at once. It simulates before sending, and its sends are serialized so nonces never race. Keep the relayer key's HYPE balance small on both HyperEVM and Elysium.
- Rate limiting is per client IP, taken from the address our proxy appends (`x-real-ip`, or the last `x-forwarded-for` entry), so a client can't spoof it. Request bodies are capped at 64 KB.
- CORS is open (`*`). That's safe because no request relies on cookies or ambient credentials.

## Answers are hostile input

Anyone can post an answer to a bid or listing, so the poster treats every decrypted answer as untrusted:

- Malformed answers (bad numbers, bad addresses, wrong shape) are dropped one by one; they can't break reading the rest.
- Every answer is signed (EIP-191) by the wallet it names, over the posting id, role, address, amount and price. Unsigned or mis-signed answers show as **unverified**, rank below verified ones, and need an explicit override to accept (`allowUnverified` in the SDK/MCP, a confirm dialog in the web app).
- The poster also sees whether the named wallet currently holds enough to pay or deliver. Payment locks first: the web app and the SDK/MCP only let the seller deposit after the buyer has paid in.

## Client side

- Key links put secrets in the URL `#fragment`, which browsers never send to servers. They **do** end up in browser history, and possibly in history sync. Treat a key link like a password.
- A veil-delivery link also contains the one-time wallet key. Anyone with the link controls that wallet until the deal settles.
- The SDK and MCP server keep bid and offer secrets in `~/.ombriq/state.json` (mode 600) or in memory. The agent's wallet key stays in its own process.

## Escrow code check

Before anything is approved, signed or deposited, the web app and the SDK/MCP check that the escrow address really is Ombriq's escrow (`backend/src/escrow-check.ts`):

1. Its runtime bytecode, with the 16 immutable slots (values fixed at deploy) zeroed, must hash to the fingerprint of the published build (`backend/src/escrow-fingerprint.ts`, generated from `contracts/out` by `backend/scripts/escrow-fingerprint.mjs`; a test fails if it no longer matches the build). So the contract runs exactly the public source: no owner, no admin, funds move only by the deal's terms.
2. Its deploy-time values must be this desk's: the EIP-712 name (and the signing domain for this chain and address), KNTQ, the platform token and the fee vault.

On mainnet the code is read from Elysium's public nodes (Kinetiq's and Montra's), never through the desk's own server or RPC, so a compromised server can't answer "it matches" for a contract that doesn't. A failure stops the deposit with the reason; nothing is signed. The server runs the same check at start: until `ESCROW_ADDRESS` passes, the relayer deposits nothing and `/api/rpc` carries nothing to it, and `/api/health` shows the result under `escrowCheck`.

What it doesn't cover: a server that serves altered JavaScript can skip any check in the page it serves. The SDK/MCP, which runs on the user's machine, isn't exposed to that.

## Operator checklist

- [x] Vault owner = `FeeTimelock` (2-day wait), proposed to by a 2-of-3 Safe multisig
- [x] Flat fees, no price feed
- [x] RPC scope limited to the desk's own transactions
- [ ] Token allowlist in the UI (plain ERC-20s only)
- [ ] Reverse proxy that sets `x-forwarded-for`; backups of the SQLite file
- [ ] Monitoring on the relayer's HYPE balance (HyperEVM and Elysium) and on vault `AdapterQueued` events
