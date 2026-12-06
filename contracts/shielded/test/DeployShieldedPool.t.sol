// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Test} from "forge-std/Test.sol";
import {TimelockController} from "@oz/governance/TimelockController.sol";
import {IERC20} from "@oz/interfaces/IERC20.sol";
import {IAccessControl} from "@oz/access/IAccessControl.sol";
import {Entrypoint} from "contracts/Entrypoint.sol";
import {Constants} from "contracts/lib/Constants.sol";
import {DeployShieldedPool} from "../script/DeployShieldedPool.s.sol";

contract DeployShieldedPoolTest is Test {
    bytes32 constant OWNER_ROLE = keccak256("OWNER_ROLE");
    bytes32 constant ASP_POSTMAN = keccak256("ASP_POSTMAN");
    string constant CID = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";

    address deployer = makeAddr("deployer");
    address postman = makeAddr("postman");
    address safe = makeAddr("safe");
    address alice = makeAddr("alice");
    TimelockController timelock;
    DeployShieldedPool.Deployed d;

    function setUp() public {
        address[] memory proposers = new address[](1);
        proposers[0] = safe;
        address[] memory executors = new address[](1);
        timelock = new TimelockController(2 days, proposers, executors, address(0));
        d = new DeployShieldedPool().deploy(deployer, address(timelock), postman, 0.1 ether, 0, 100);
        vm.deal(alice, 10 ether);
    }

    function test_roles() public view {
        assertTrue(d.entrypoint.hasRole(OWNER_ROLE, address(timelock)));
        assertFalse(d.entrypoint.hasRole(OWNER_ROLE, deployer));
        assertFalse(d.entrypoint.hasRole(ASP_POSTMAN, deployer));
        assertTrue(d.entrypoint.hasRole(ASP_POSTMAN, postman));
        assertEq(address(d.pool.ENTRYPOINT()), address(d.entrypoint));
        assertEq(d.pool.ASSET(), Constants.NATIVE_ASSET);
        (, uint256 minDeposit, uint256 vettingFeeBps, uint256 maxRelayFeeBps) =
            d.entrypoint.assetConfig(IERC20(Constants.NATIVE_ASSET));
        assertEq(minDeposit, 0.1 ether);
        assertEq(vettingFeeBps, 0);
        assertEq(maxRelayFeeBps, 100);
    }

    function test_deployerHasNoPower() public {
        vm.startPrank(deployer);
        vm.expectRevert();
        d.entrypoint.updateRoot(1, CID);
        vm.expectRevert();
        d.entrypoint.upgradeToAndCall(address(1), "");
        vm.expectRevert();
        d.entrypoint.windDownPool(d.pool);
        vm.stopPrank();
    }

    function test_depositAndRoot() public {
        vm.prank(alice);
        d.entrypoint.deposit{value: 1 ether}(123);
        assertEq(address(d.pool).balance, 1 ether);

        vm.prank(alice);
        vm.expectRevert();
        d.entrypoint.deposit{value: 0.05 ether}(456); // under the minimum

        vm.prank(postman);
        d.entrypoint.updateRoot(42, CID);
        assertEq(d.entrypoint.latestRoot(), 42);
    }

    function test_upgradeWaitsForTheTimelock() public {
        address newImpl = address(new Entrypoint());
        bytes memory call = abi.encodeCall(d.entrypoint.upgradeToAndCall, (newImpl, ""));

        vm.prank(safe);
        timelock.schedule(address(d.entrypoint), 0, call, bytes32(0), bytes32(0), 2 days);
        vm.expectRevert();
        timelock.execute(address(d.entrypoint), 0, call, bytes32(0), bytes32(0)); // too early

        vm.warp(block.timestamp + 2 days);
        timelock.execute(address(d.entrypoint), 0, call, bytes32(0), bytes32(0));
        bytes32 slot = vm.load(address(d.entrypoint), 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc);
        assertEq(address(uint160(uint256(slot))), newImpl);
    }

    function test_postmanCanBeReplacedOnlyThroughTheTimelock() public {
        address next = makeAddr("next postman");
        vm.prank(postman);
        vm.expectRevert(); // the postman can't hand its role on
        d.entrypoint.grantRole(ASP_POSTMAN, next);

        bytes memory call = abi.encodeCall(IAccessControl.grantRole, (ASP_POSTMAN, next));
        vm.prank(safe);
        timelock.schedule(address(d.entrypoint), 0, call, bytes32(0), bytes32(0), 2 days);
        vm.warp(block.timestamp + 2 days);
        timelock.execute(address(d.entrypoint), 0, call, bytes32(0), bytes32(0));
        assertTrue(d.entrypoint.hasRole(ASP_POSTMAN, next));
    }
}

/// Against Elysium itself: the owner is the live FeeTimelock, 2 days behind the 2-of-3 Safe.
contract DeployShieldedPoolForkTest is Test {
    address constant FEE_TIMELOCK = 0xa6a22940945F1940Cab4E9AbE3a733735AC6e022;
    address constant SAFE = 0x44A15bD86734a0CC8876E5E07686f890d9110030;

    function test_ownerIsTheLiveTimelock() public {
        vm.createSelectFork("elysium");
        TimelockController t = TimelockController(payable(FEE_TIMELOCK));
        assertEq(t.getMinDelay(), 2 days);
        assertTrue(t.hasRole(t.PROPOSER_ROLE(), SAFE));

        DeployShieldedPool.Deployed memory d =
            new DeployShieldedPool().deploy(makeAddr("deployer"), FEE_TIMELOCK, makeAddr("postman"), 0.1 ether, 0, 100);
        assertTrue(d.entrypoint.hasRole(keccak256("OWNER_ROLE"), FEE_TIMELOCK));
        assertEq(address(d.pool.ENTRYPOINT()), address(d.entrypoint));
    }
}
