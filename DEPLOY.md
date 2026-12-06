# Deploying

One container on a VPS runs everything public: the API under `/api` (including the Elysium RPC at `/api/rpc`) and the web app at `/`. Contracts live on Elysium (chain id 99901); the MCP server runs on each agent's own machine.

## 1. Launch the platform token on Montra

On [montramarkets.xyz/launch](https://montramarkets.xyz/launch), launch the token paired with HYPE (or KNTQ). Note its address: everything else reads the pool from Montra's registry.

## 2. Deploy the contracts

Elysium takes transactions through its inbox on HyperEVM, which Foundry can't broadcast to. So plan with Foundry, then post with the script in `backend/scripts`:

```bash
cd contracts
# 1. dry run against Elysium mainnet: checks the token is a Montra launch and writes the plan
PLATFORM_TOKEN=0x<token> VAULT_OWNER=0x<safe> KEEPER=0x<relayer> DISCOUNT_MIN=<wei> PRODUCT_NAME=Ombriq \
  forge script script/Deploy.s.sol --fork-url elysium --sender 0x<deployer>

# 2. sign and post each planned transaction into the inbox, in nonce order (add --dry to only print them)
cd ../backend
DEPLOYER_PRIVATE_KEY=0x<deployer key> node scripts/deploy-via-inbox.mjs ../contracts/broadcast/Deploy.s.sol/99901/dry-run/run-latest.json
```

The deployer needs HYPE on Elysium (about 0.01 for the whole deploy; the simulation on 27 Nov 2026 estimated 0.006) and a little on HyperEVM for the posts. The script waits for each transaction to run on Elysium before sending the next. `PRODUCT_NAME` becomes the escrow's EIP-712 name; the backend's `PRODUCT_NAME` must match it.

Then, from the Safe (`VAULT_OWNER`): `acceptOwnership()` on the vault, `setKeeper(<relayer>)` if it wasn't the deploy's keeper, and `applyAdapter()` once the 2-day wait is over. Record every address in [DEPLOYMENTS.md](DEPLOYMENTS.md) and check them with `node contracts/scripts/verify-deployment.mjs`.

Deploy from the same build the code fingerprint was taken from: the web app, the SDK and the server refuse an escrow whose code doesn't match `backend/src/escrow-fingerprint.ts` (see SECURITY.md, "Escrow code check"). After any change to `OtcEscrow.sol`: `forge build`, then `node backend/scripts/escrow-fingerprint.mjs`, and commit the new fingerprint with the contract. Once the server runs with the new `ESCROW_ADDRESS`, `/api/health` → `escrowCheck.ok` must be `true`; until then the relayer and `/api/rpc` leave the escrow alone.

## 2b. The stocks desk on HyperEVM

Tokenized stocks trade on a second desk on HyperEVM (chain 999), next to Hyperliquid's order book. It runs the **same OtcEscrow build** (so the code check in SECURITY.md applies unchanged), deployed with USDC as its pay token and KNTQ in its discounted slot:

```bash
cd contracts
forge create src/OtcEscrow.sol:OtcEscrow --rpc-url https://rpc.hyperliquid.xyz/evm --private-key 0x<deployer key>   --constructor-args "<PRODUCT_NAME>" 0xb88339CB7199b77E23DB6E890353E22632Ba630f <fee wallet on HyperEVM> 0x000000000000780555bD0BCA3791f89f9542c2d6
```

- `PRODUCT_NAME` must be the same name as the Elysium escrow and the server's: every veil-delivery signature commits to it.
- The second address is Circle's USDC on HyperEVM (not the USDC link in HyperCore's spot metadata, which isn't an ERC-20); the last is KNTQ on HyperEVM. Both have EIP-2612 permit, as do the listed stocks there, so veil-delivery sellers work.
- The fee wallet is a key only the server holds (`FEE_FORWARDER_KEY`; make a new one, never the relayer's). The server moves its fees into the buy-and-burn on its own: USDC through Circle's CoreDepositWallet to HyperCore, sold for HYPE on the HYPE/USDC book, HYPE back to HyperEVM, bridged to Elysium through the inbox, then sent to the fee vault. Give it about 0.03 HYPE on HyperEVM to start; after that its fees pay its gas.
- The deploy needs about 2.2M gas, under HyperEVM's 3M small-block limit, and a little HYPE on HyperEVM.

Then set `HYPEREVM_ESCROW_ADDRESS` and `HYPEREVM_FEE_VAULT_ADDRESS` and deploy with `--env`. `/api/health` → `desks[1].escrowCheck.ok` must be `true`.

## 3. Run it on a server

Any Linux box with Docker works. Ours runs Coolify, whose Traefik proxy already listens on ports 80 and 443 and gets the HTTPS certificate; Ombriq runs next to it as one Docker container (`deploy/docker-compose.yml`), with its SQLite database and backups on a Docker volume at `/data`.

From the repo root, with an SSH key the server accepts:

```bash
export DEPLOY_HOST=root@<server> DEPLOY_KEY=~/.ssh/<key>
# first time: sends the code and backend/.env (with PUBLIC_URL=https://$SITE_HOST), builds and starts
SITE_HOST=<your-domain> deploy/deploy.sh
# later: code only; the settings on the server stay
deploy/deploy.sh
# after changing backend/.env (new addresses, a new key): resend the settings
SITE_HOST=<your-domain> deploy/deploy.sh --env
```

No domain yet? `<anything>.<ip-with-dashes>.sslip.io` resolves to the VPS's IP, and Traefik gets a real certificate for it, which is enough for testing. With a domain, point an A record at the server and deploy once with `SITE_HOST=<domain> ... --env`. `TEST_HOST` adds a second hostname (such as the sslip one) with its own certificate.

The settings live on the server in `/opt/blockroom/src/deploy/.env` (mode 600), never in the image. The container restarts by itself after a crash or a reboot. Run one container only: SQLite is single-writer, and the relayer keeps one nonce queue. Logs: `docker logs -f blockroom` on the server.

## 4. Settings

| Variable | Value |
|---|---|
| `PUBLIC_URL` | `https://<your-domain>` (share links, and the RPC URL wallets add) |
| `PRODUCT_NAME` | the name the escrow was deployed with (default `Ombriq`) |
| `ESCROW_ADDRESS`, `FEE_VAULT_ADDRESS`, `TIMELOCK_ADDRESS` | from the deploy |
| `PLATFORM_TOKEN_ADDRESS`, `PLATFORM_TOKEN_SYMBOL`, `PLATFORM_TOKEN_DISCOUNT_MIN` | the Montra launch; the discount threshold in whole tokens, as set on the vault |
| `RELAYER_PRIVATE_KEY` | a dedicated hot key with a little HYPE on HyperEVM and on Elysium. Enables `/api/rpc` sends, veil delivery and auto-burn. Only one line of it in the file: with two, the last one wins |
| `RELAYER_MIN_FEE_HYPE` / `RELAYER_MIN_FEE_KNTQ` | optional, base units |
| `TEAM_SAFE_ADDRESS` | optional, the Safe that proposes to the fee vault's timelock (`contracts/script/DeploySafeLocks.s.sol` makes both), shown on the Security page and /safe |
| `LOCKED_OTC_ADDRESS` | optional, the LockedOtc contract for locked sales on the primary desk; leave empty to keep locked sales off (the site also has to pin it in `web/src/lib/locked.ts`) |
| `TIMELOCK_SCAN_FROM` | optional, the block the timelock was deployed in, where the queue scan starts (found on its own when unset) |
| `WALLETCONNECT_PROJECT_ID` | optional, enables phone wallets |
| `ALERT_WEBHOOK_URL` | optional but recommended: a Discord or Slack webhook. A message arrives when the relayer runs low on HYPE (below `LOW_HYPEREVM_HYPE`, default 0.05, or `LOW_ELYSIUM_HYPE`, default 0.02) and when it's back |
| `BACKUP_EVERY_HOURS` / `BACKUP_KEEP` | database copies in `/data/backups` (default every 6 hours, newest 8 kept) |
| `FEED_DISCORD_WEBHOOK_URL`, `FEED_TELEGRAM_BOT_TOKEN` + `FEED_TELEGRAM_CHAT_ID` | optional: the community feed. Each new request and settled deal goes to a Discord channel (its webhook) and/or a Telegram channel (a bot that is an admin there, the channel as `@name` or its id): size, token, pay token and the link, never a price or an address |
| `BACKUP_S3_*`, `BACKUP_ENCRYPTION_KEY` | recommended: every copy also goes, gzipped and encrypted with AES-256-GCM, to S3-compatible storage off the VPS (Cloudflare R2, Backblaze B2, AWS S3). All of them or none; see `backend/.env.example`. `node scripts/new-backup-key.mjs` writes the key into `backend/.env` without printing it. `/api/health` shows `backups.lastOffsite` and why the last upload failed; a failure alerts `ALERT_WEBHOOK_URL` |
| `INBOX_BATCH_WINDOW_MS` | how long a send waits to share an inbox post with others (default 800) |
| `ELYSIUM_FALLBACK_RPCS` | other Elysium nodes for reads (default Montra's RPC) |
| `X_HANDLE`, `REPO_URL` | optional: the X handle (no @) and public source repository; the site shows those links only once set |

`CHAIN_ID`, `RPC_URL`, `KNTQ_ADDRESS`, `SEND_MODE` and the inbox settings default to Elysium mainnet. `PORT` and `DB_PATH` are set by the compose file.

Until `ESCROW_ADDRESS` is set the site runs and requests and quotes work, but deals can't settle.

## Restoring a backup

Download the newest `desk-<time>.db.gz.enc` from the bucket, then on the machine that has `backend/.env`:

```bash
cd backend && node scripts/restore-backup.mjs desk-<time>.db.gz.enc restored.db   # decrypts and checks the database
```

On the VPS: `docker stop blockroom`, copy `restored.db` over the volume's `blockroom.db` (`docker cp restored.db blockroom:/data/blockroom.db` while stopped works), `docker start blockroom`. A local copy from `/data/backups` needs no decrypting.

## Running costs

The relayer key pays HyperEVM gas for every inbox post (wallet sends through `/api/rpc`, veil-delivery deposits, burns) and Elysium gas for its own transactions. Measured on mainnet on 27 Nov 2026: one post costs 0.00001 to 0.00013 HYPE (93k to 116k gas at 0.1 to 1.1 gwei), and sends that arrive together share a post. 0.5 HYPE on HyperEVM and 0.2 HYPE on Elysium cover thousands of transactions; `/api/health` shows the balances under `ops`.

## 5. Check it

- `https://<domain>/api/health` returns `"ok": true` and `"chainId": 99901`
- `curl -X POST https://<domain>/api/rpc -d '{"jsonrpc":"2.0","id":1,"method":"eth_chainId"}' -H 'content-type: application/json'` returns `0x1863d`
- `https://<domain>/` loads the app, and `/bridge` shows balances once a wallet connects

## Agents and SDK against the deployed API

- MCP: `OMBRIQ_API=https://<domain>/api`
- SDK: `import { Ombriq } from "https://<domain>/api/sdk/ombriq.mjs"` and `new Ombriq({ apiUrl: "https://<domain>/api" })`
