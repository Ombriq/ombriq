# Deployments

## Elysium (chain id 99901)

Fill this in from the output of `contracts/script/Deploy.s.sol` (see [DEPLOY.md](DEPLOY.md)), then run `node contracts/scripts/verify-deployment.mjs` to check the live bytecode against this source.

| Contract | Address | Deploy tx | Notes |
|---|---|---|---|
| `OtcEscrow` | [`0xe9086b63D3580D2178332A35036C160c2395C107`](https://elysium.kinetiq.xyz/explorer/address/0xe9086b63D3580D2178332A35036C160c2395C107) | | no owner, admin, pause or upgrade; pays in HYPE, KNTQ or $OMBR. Source verified on the explorer |
| `BuyBurnVault` | [`0x4D3c0b5F8E7DBbf8B6036e3826684fdd17B8ee60`](https://elysium.kinetiq.xyz/explorer/address/0x4D3c0b5F8E7DBbf8B6036e3826684fdd17B8ee60) | | owner: the `FeeTimelock` below since 2026-12-06 (before that the wallet `0x3f09…4beF`); keeper: the relayer (`0xdA38…8bD1`); holder discount from 1,000,000 OMBR. Source verified |
| `MontraBurnAdapter` | [`0x36651Cdf4319e18dCd8ddef08BE6Ccf46acEAE66`](https://elysium.kinetiq.xyz/explorer/address/0x36651Cdf4319e18dCd8ddef08BE6Ccf46acEAE66) | | queued on the vault on 2026-12-03, live 2 days later via `applyAdapter()`. Source verified |
| `FeeTimelock` | [`0xa6a22940945F1940Cab4E9AbE3a733735AC6e022`](https://elysium.kinetiq.xyz/explorer/address/0xa6a22940945F1940Cab4E9AbE3a733735AC6e022) | [`0x8203…1334`](https://elysium.kinetiq.xyz/explorer/tx/0x8203b2d85f7d0fa169502496879b2a775b3a37f7fdfd19ce4babf8831fb31334) | OpenZeppelin TimelockController, no admin. Deployed on 2026-12-06 (block 18247822) with a 0 wait, the Safe below as its only proposer and canceller, and anyone as executor. Owns the `BuyBurnVault` since the handover on 2026-12-06 ([`0x6185…2a8f`](https://elysium.kinetiq.xyz/explorer/tx/0x61858f11380c21a65418fec81dcbab872bbf69f6a8564b5ed2bc987b85b72a8f)), which also raised its wait to 2 days (172800 s). Same address as the HyperEVM stocks escrow: the same deployer at the same nonce, on another chain. Source verified |
| Safe multisig | [`0x44A15bD86734a0CC8876E5E07686f890d9110030`](https://elysium.kinetiq.xyz/explorer/address/0x44A15bD86734a0CC8876E5E07686f890d9110030) | [`0x5a56…84cc`](https://elysium.kinetiq.xyz/explorer/tx/0x5a5624b7e8e497c461e4c04bdb6bfc2477392e1c506ccd94389ffb23cb7c84cc) | Safe v1.4.1 (SafeL2 `0x29fc…C762` through the canonical factory `0x4e1D…ec67`), 2 of 3 signatures, no modules, no guard. Signers: `0x5914829C7eA294282E54C324cA55ad833530Ac8F`, `0xCD65E0c5c3Ac4D9dB54E9E8F47E28f843B3129cE`, `0x4e10fAa71917D397f2aa96A04a05F67189907c09`. The only proposer to the `FeeTimelock`; it holds no funds |
| `LockedOtc` | [`0x9B1E1f1bC1a9997D9cC2CfC24AaF921d8c2eFe21`](https://elysium.kinetiq.xyz/explorer/address/0x9B1E1f1bC1a9997D9cC2CfC24AaF921d8c2eFe21) | [`0x1978…9a76`](https://elysium.kinetiq.xyz/explorer/tx/0x197827f01e105643b1d650c61ae981c36dac351316b6c6a7065709f1142a9a76) | the buyer side of locked-token deals on the `OtcEscrow` above: each deal gets its own `LockBox` (CREATE2), which holds the tokens and releases them on the deal's schedule. No owner, admin, pause or upgrade. Source verified |
| Platform token, **$OMBR** | [`0x6e50368e79439d13dEcc03206736FEB89f4436C9`](https://montramarkets.xyz/token/0x6e50368e79439d13decc03206736feb89f4436c9) | | Ombriq (OMBR), 18 decimals, about 1 billion supply. A Montra launch paired with HYPE |

Compiler: solc 0.8.24, optimizer on, 10,000 runs, EVM `cancun`.

### Constructor settings

- `OtcEscrow(name, quoteToken, feeRecipient, burnToken)`: `name` is the product name (the EIP-712 domain veil-delivery signatures commit to), `quoteToken` is KNTQ, `feeRecipient` the vault, `burnToken` the platform token.
- `BuyBurnVault(quoteToken, owner, keeper)`.
- `FeeTimelock(0, [Safe], [0x0])`, deployed with `contracts/script/DeploySafeLocks.s.sol`, which also makes the Safe and `LockedOtc(escrow)`.
- `MontraBurnAdapter(router, vault, token, quoteToken, hypeRoute, quoteRoute)`: the router is Montra's LaunchRouter, read from Montra's registry; each route is the token's own pool, plus an optional first hop for the fee asset it isn't paired with.

### External addresses used

| What | Address | Where |
|---|---|---|
| KNTQ | `0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0` | Elysium |
| Montra registry | `0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7` | Elysium; names the LaunchRouter, LaunchLens and PoolManager |
| Elysium inbox | `0xce59f8B65ad41C9DAE4c07A0571a39824bD92cff` | HyperEVM (999); `sendL2Message` and `depositEth` |
| ArbSys | `0x0000000000000000000000000000000000000064` | Elysium; `withdrawEth` to HyperEVM |

## HyperEVM (chain id 999): the stocks desk

| Contract | Address | Deploy tx | Notes |
|---|---|---|---|
| `OtcEscrow` | [`0xa6a22940945F1940Cab4E9AbE3a733735AC6e022`](https://hyperevmscan.io/address/0xa6a22940945F1940Cab4E9AbE3a733735AC6e022) | [`0x1051…e7bd`](https://hyperevmscan.io/tx/0x1051441ff1081133da13f276700303ee8b16b71a4ca71eec62a93870b116e7bd) | The same build as on Elysium. Pays in HYPE or USDC (2%) or KNTQ (1.5%, burned at settlement). HYPE and USDC fees go to the fee wallet `0x2A39…4a6b`, and the server forwards them into the $OMBR buy-and-burn on Elysium |
| Fee wallet | [`0x2A3992884afea437F3160858C3B67faAad104a6b`](https://hyperevmscan.io/address/0x2A3992884afea437F3160858C3B67faAad104a6b) | | Held by the server. USDC goes to HyperCore and is sold for HYPE; HYPE is bridged to Elysium and sent to the `BuyBurnVault` |
| Old `OtcEscrow` | [`0xe1Ed…e868`](https://hyperevmscan.io/address/0xe1Ed2192605671CbBe6208876Af442F373A7e868) | | Retired 5 Dec 2026, empty. Its fees went to the team wallet `0x3f09…4beF` |

Constructor: `OtcEscrow("Ombriq", USDC 0xb88339CB7199b77E23DB6E890353E22632Ba630f, fee wallet 0x2A3992884afea437F3160858C3B67faAad104a6b, KNTQ 0x000000000000780555bD0BCA3791f89f9542c2d6)`.
