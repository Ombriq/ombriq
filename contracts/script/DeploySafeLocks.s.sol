// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Script, console} from "forge-std/Script.sol";
import {OtcEscrow} from "../src/OtcEscrow.sol";
import {LockedOtc} from "../src/LockedOtc.sol";
import {FeeTimelock} from "../src/FeeTimelock.sol";

interface ISafeProxyFactory {
    function createProxyWithNonce(address singleton, bytes memory initializer, uint256 saltNonce) external returns (address);
}

interface ISafe {
    function setup(
        address[] calldata owners,
        uint256 threshold,
        address to,
        bytes calldata data,
        address fallbackHandler,
        address paymentToken,
        uint256 payment,
        address payable paymentReceiver
    ) external;
    function getOwners() external view returns (address[] memory);
    function getThreshold() external view returns (uint256);
}

/// Deploys, on Elysium (99901), next to the live escrow:
///   1. LockedOtc, the buyer side of locked-token deals
///   2. a Safe v1.4.1 (SafeL2) with SIGNERS and THRESHOLD, through the canonical proxy factory
///   3. FeeTimelock: delay 0, the Safe as its only proposer (and canceller), anyone as executor, no admin
/// The Safe then takes over the fee vault in one batch built on /safe (accept through the timelock, raise the
/// delay to 2 days). Plan with Foundry, post through the inbox (DEPLOY.md):
///   ESCROW=0x... SIGNERS=0xa,0xb,0xc THRESHOLD=2 forge script script/DeploySafeLocks.s.sol --fork-url elysium --sender 0x<deployer>
contract DeploySafeLocks is Script {
    address constant FACTORY = 0x4e1DCf7AD4e460CfD30791CCC4F9c8a4f820ec67;
    address constant SAFE_L2 = 0x29fcB43b46531BcA003ddC8FCB67FFE91900C762;
    address constant FALLBACK_HANDLER = 0xfd0732Dc9E303f09fCEf3a7388Ad10A83459Ec99;

    function run() external {
        OtcEscrow escrow = OtcEscrow(payable(vm.envAddress("ESCROW")));
        address[] memory signers = vm.envAddress("SIGNERS", ",");
        uint256 threshold = vm.envUint("THRESHOLD");
        uint256 saltNonce = vm.envOr("SAFE_SALT", uint256(0));
        require(address(escrow).code.length > 0, "no escrow at ESCROW");
        require(threshold > 1 && threshold <= signers.length, "threshold");
        require(FACTORY.code.length > 0 && SAFE_L2.code.length > 0 && FALLBACK_HANDLER.code.length > 0, "Safe contracts missing");

        bytes memory init = abi.encodeCall(
            ISafe.setup, (signers, threshold, address(0), "", FALLBACK_HANDLER, address(0), 0, payable(address(0)))
        );

        vm.startBroadcast();
        LockedOtc locked = new LockedOtc(escrow);
        address safe = ISafeProxyFactory(FACTORY).createProxyWithNonce(SAFE_L2, init, saltNonce);
        address[] memory proposers = new address[](1);
        proposers[0] = safe;
        address[] memory executors = new address[](1); // address(0): anyone executes once the delay has passed
        FeeTimelock timelock = new FeeTimelock(0, proposers, executors);
        vm.stopBroadcast();

        require(ISafe(safe).getThreshold() == threshold, "safe threshold");
        require(ISafe(safe).getOwners().length == signers.length, "safe owners");
        require(address(locked.escrow()) == address(escrow), "locked escrow");

        console.log("LockedOtc   ", address(locked));
        console.log("Safe        ", safe);
        console.log("FeeTimelock ", address(timelock));
    }
}
