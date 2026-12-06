# Shielded pool

The contracts behind the shielded pool are [Privacy Pools](https://github.com/0xbow-io/privacy-pools-core) by 0xbow, taken unchanged from commit `df4bf73` and kept in their own Foundry project. They are not part of the escrow, and the escrow does not depend on them.

- `src/`: upstream `packages/contracts/src`, unchanged. Licensed Apache-2.0, see [LICENSE](LICENSE).
- `lib/`: only the Solidity files the build uses, unchanged:
  - OpenZeppelin Contracts 5.1.0 and Contracts Upgradeable 5.0.2 (MIT)
  - poseidon-solidity 0.0.5 (MIT)
  - @zk-kit/lean-imt.sol 2.0.0 (MIT, see `lib/lean-imt/LICENSE`)
- `script/DeployShieldedPool.s.sol` and `test/` are ours.

## The same build as upstream

`foundry.toml` uses upstream's default profile: solc 0.8.28, optimizer at 10,000 runs, no metadata hash. With those settings, every contract here compiles to the same bytecode as upstream's own build. The pool contracts link the Poseidon libraries, so compare them with the library addresses blanked.

The two Groth16 verifiers carry the keys from 0xbow's trusted-setup ceremony (`packages/circuits/trusted-setup/final-keys` upstream), which hash to:

| File | SHA-256 |
|---|---|
| `commitment.zkey` | `494ae92d64098fda2a5649690ddc5821fcd7449ca5fe8ef99ee7447544d7e1f3` |
| `withdraw.zkey` | `2a893b42174c813566e5c40c715a8b90cd49fc4ecf384e3a6024158c3d6de677` |

So no ceremony of our own is needed: proofs made with those keys verify here.

## What gets deployed

`DeployShieldedPool.s.sol` deploys, on Elysium:

1. `WithdrawalVerifier` and `CommitmentVerifier` (used for ragequit)
2. `Entrypoint` behind an ERC1967 proxy
3. a HYPE pool, `PrivacyPoolSimple`, registered on the Entrypoint with a minimum deposit, a vetting fee and a maximum relay fee

The deployer owns the Entrypoint only for the length of the script. It then grants the owner role to `OWNER` (the `FeeTimelock`, 2 days behind the 2-of-3 Safe) and renounces its own, so the deployer keeps no role.

| Role | Holder | Can |
|---|---|---|
| Owner | `FeeTimelock` | register pools, set fees, wind a pool down, upgrade the Entrypoint, replace the postman. Each change waits 2 days in public. |
| Postman | a server key used for nothing else | post the association set root |

Neither role can move deposits. A withdrawal needs a proof made from the depositor's own note. A depositor left out of the association set can always take their deposit back publicly through `ragequit`.

## Run

```sh
cd contracts/shielded
forge test
# plan on Elysium, then post through the inbox as in DEPLOY.md
OWNER=0xa6a22940945F1940Cab4E9AbE3a733735AC6e022 POSTMAN=0x... \
  forge script script/DeployShieldedPool.s.sol --fork-url elysium --sender 0x<deployer>
```

Optional: `MIN_DEPOSIT` (default 0.1 HYPE), `VETTING_FEE_BPS` (default 0), `MAX_RELAY_FEE_BPS` (default 100).
