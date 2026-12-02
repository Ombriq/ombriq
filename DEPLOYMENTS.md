# Deployments

## Elysium (chain id 99901)

Fill this in from the output of `contracts/script/Deploy.s.sol` (see [DEPLOY.md](DEPLOY.md)), then run `node contracts/scripts/verify-deployment.mjs` to check the live bytecode against this source.

| Contract | Address | Deploy tx | Notes |
|---|---|---|---|
| `OtcEscrow` | _pending_ | | no owner, admin, pause or upgrade; pays in HYPE, KNTQ or the platform token |
| `BuyBurnVault` | _pending_ | | owner: the team Safe (optionally behind `FeeTimelock`); keeper: the relayer key |
| `MontraBurnAdapter` | _pending_ | | queued on the vault, live 2 days later via `applyAdapter()` |
| `FeeTimelock` | _optional_ | | OpenZeppelin TimelockController, if the vault is handed to it |
| Platform token, **$OMBR** | [`0x6e50368e79439d13dEcc03206736FEB89f4436C9`](https://montramarkets.xyz/token/0x6e50368e79439d13decc03206736feb89f4436c9) | | Ombriq (OMBR), 18 decimals, about 1 billion supply. A Montra launch paired with HYPE |

Compiler: solc 0.8.24, optimizer on, 10,000 runs, EVM `cancun`.

### Constructor settings

- `OtcEscrow(name, quoteToken, feeRecipient, burnToken)`: `name` is the product name (the EIP-712 domain veil-delivery signatures commit to), `quoteToken` is KNTQ, `feeRecipient` the vault, `burnToken` the platform token.
- `BuyBurnVault(quoteToken, owner, keeper)`.
- `MontraBurnAdapter(router, vault, token, quoteToken, hypeRoute, quoteRoute)`: the router is Montra's LaunchRouter, read from Montra's registry; each route is the token's own pool, plus an optional first hop for the fee asset it isn't paired with.

### External addresses used

| What | Address | Where |
|---|---|---|
| KNTQ | `0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0` | Elysium |
| Montra registry | `0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7` | Elysium; names the LaunchRouter, LaunchLens and PoolManager |
| Elysium inbox | `0xce59f8B65ad41C9DAE4c07A0571a39824bD92cff` | HyperEVM (999); `sendL2Message` and `depositEth` |
| ArbSys | `0x0000000000000000000000000000000000000064` | Elysium; `withdrawEth` to HyperEVM |
