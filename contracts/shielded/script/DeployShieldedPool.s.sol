// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";
import {ERC1967Proxy} from "@oz/proxy/ERC1967/ERC1967Proxy.sol";
import {IERC20} from "@oz/interfaces/IERC20.sol";
import {Entrypoint} from "contracts/Entrypoint.sol";
import {PrivacyPoolSimple} from "contracts/implementations/PrivacyPoolSimple.sol";
import {WithdrawalVerifier} from "contracts/verifiers/WithdrawalVerifier.sol";
import {CommitmentVerifier} from "contracts/verifiers/CommitmentVerifier.sol";
import {Constants} from "contracts/lib/Constants.sol";

/// Deploys the shielded pool on Elysium (99901): Privacy Pools by 0xbow, unchanged, with the verifiers built
/// from their trusted-setup ceremony keys.
///   1. the two Groth16 verifiers (withdraw, ragequit)
///   2. the Entrypoint behind an ERC1967 proxy: the deployer is owner only for this run, POSTMAN posts the
///      association set roots
///   3. a HYPE pool (PrivacyPoolSimple), registered on the Entrypoint
///   4. the owner role moves to OWNER (the FeeTimelock, so every change waits 2 days behind the Safe) and the
///      deployer gives up its own
/// Plan with Foundry, post through the inbox (DEPLOY.md):
///   OWNER=0x<timelock> POSTMAN=0x... forge script script/DeployShieldedPool.s.sol --fork-url elysium --sender 0x<deployer>
contract DeployShieldedPool is Script {
    bytes32 constant OWNER_ROLE = keccak256("OWNER_ROLE");
    bytes32 constant ASP_POSTMAN = keccak256("ASP_POSTMAN");

    struct Deployed {
        Entrypoint entrypoint;
        PrivacyPoolSimple pool;
        address withdrawalVerifier;
        address ragequitVerifier;
        address implementation;
    }

    function run() external returns (Deployed memory d) {
        address owner = vm.envAddress("OWNER");
        address postman = vm.envAddress("POSTMAN");
        uint256 minDeposit = vm.envOr("MIN_DEPOSIT", uint256(0.1 ether));
        uint256 vettingFeeBps = vm.envOr("VETTING_FEE_BPS", uint256(0));
        uint256 maxRelayFeeBps = vm.envOr("MAX_RELAY_FEE_BPS", uint256(100));
        d = deploy(msg.sender, owner, postman, minDeposit, vettingFeeBps, maxRelayFeeBps);
        console.log("Entrypoint (proxy)", address(d.entrypoint));
        console.log("Entrypoint (implementation)", d.implementation);
        console.log("HYPE pool", address(d.pool));
        console.log("WithdrawalVerifier", d.withdrawalVerifier);
        console.log("CommitmentVerifier (ragequit)", d.ragequitVerifier);
        console.log("pool scope", d.pool.SCOPE());
    }

    function deploy(
        address deployer,
        address owner,
        address postman,
        uint256 minDeposit,
        uint256 vettingFeeBps,
        uint256 maxRelayFeeBps
    ) public returns (Deployed memory d) {
        require(owner.code.length > 0, "OWNER must be a contract (the timelock)");
        require(owner != deployer && postman != deployer, "the deployer keeps no role");
        require(postman != address(0) && postman != owner, "POSTMAN");

        vm.startBroadcast(deployer);
        d.withdrawalVerifier = address(new WithdrawalVerifier());
        d.ragequitVerifier = address(new CommitmentVerifier());
        d.implementation = address(new Entrypoint());
        d.entrypoint = Entrypoint(
            payable(address(new ERC1967Proxy(d.implementation, abi.encodeCall(Entrypoint.initialize, (deployer, postman)))))
        );
        d.pool = new PrivacyPoolSimple(address(d.entrypoint), d.withdrawalVerifier, d.ragequitVerifier);
        d.entrypoint.registerPool(IERC20(Constants.NATIVE_ASSET), d.pool, minDeposit, vettingFeeBps, maxRelayFeeBps);
        d.entrypoint.grantRole(OWNER_ROLE, owner);
        d.entrypoint.renounceRole(OWNER_ROLE, deployer);
        vm.stopBroadcast();

        require(d.entrypoint.hasRole(OWNER_ROLE, owner), "owner role");
        require(!d.entrypoint.hasRole(OWNER_ROLE, deployer), "deployer still owner");
        require(d.entrypoint.hasRole(ASP_POSTMAN, postman), "postman role");
        require(address(d.entrypoint.scopeToPool(d.pool.SCOPE())) == address(d.pool), "pool not registered");
    }
}
