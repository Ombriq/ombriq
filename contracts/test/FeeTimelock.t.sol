// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {BuyBurnVault, ISwapAdapter} from "../src/BuyBurnVault.sol";
import {FeeTimelock} from "../src/FeeTimelock.sol";
import {MockToken} from "./mocks/Mocks.sol";

/// Mints the platform token to the recipient at 1:1, for burn plumbing tests.
contract BurnAdapterStub is ISwapAdapter {
    MockToken public immutable token;

    constructor(MockToken t) {
        token = t;
    }

    function swap(address, uint256 amountIn, address, uint256, address recipient) external payable {
        token.mint(recipient, amountIn);
    }
}

/// @notice Moving the fee vault's ownership from the team Safe to a timelock: every owner action then waits in
///         public, while burns stay instant for the keeper.
contract FeeTimelockTest is Test {
    BuyBurnVault VAULT;
    address SAFE = makeAddr("teamSafe");
    uint256 constant DELAY = 3 days;

    FeeTimelock tl;
    MockToken kntq;
    MockToken plat;
    BurnAdapterStub stub;

    function setUp() public {
        kntq = new MockToken("Kinetiq", "KNTQ", 18);
        plat = new MockToken("Platform", "PLAT", 18);
        VAULT = new BuyBurnVault(address(kntq), SAFE, SAFE);
        stub = new BurnAdapterStub(plat);
        vm.startPrank(SAFE);
        VAULT.setPlatformToken(address(plat), 0);
        VAULT.queueAdapter(ISwapAdapter(address(stub)));
        vm.warp(block.timestamp + 2 days);
        VAULT.applyAdapter();
        vm.stopPrank();

        address[] memory proposers = new address[](1);
        proposers[0] = SAFE;
        address[] memory executors = new address[](1);
        executors[0] = address(0); // anyone may execute an operation once its delay has passed
        tl = new FeeTimelock(0, proposers, executors);
    }

    /// The Safe's one batch: hand over the vault, accept it through the timelock, raise the delay.
    function migrate() internal {
        vm.startPrank(SAFE);
        VAULT.transferOwnership(address(tl));
        (address[] memory t, uint256[] memory v, bytes[] memory d) = acceptBatch();
        tl.scheduleBatch(t, v, d, bytes32(0), bytes32(0), 0);
        tl.executeBatch(t, v, d, bytes32(0), bytes32(0));
        vm.stopPrank();
    }

    function acceptBatch() internal view returns (address[] memory t, uint256[] memory v, bytes[] memory d) {
        t = new address[](2);
        v = new uint256[](2);
        d = new bytes[](2);
        t[0] = address(VAULT);
        d[0] = abi.encodeCall(BuyBurnVault.acceptOwnership, ());
        t[1] = address(tl);
        d[1] = abi.encodeCall(tl.updateDelay, (DELAY));
    }

    function test_migrationInOneBatch() public {
        migrate();
        assertEq(VAULT.owner(), address(tl), "the timelock owns the vault");
        assertEq(VAULT.pendingOwner(), address(0));
        assertEq(VAULT.keeper(), SAFE, "burns stay with the Safe");
        assertEq(tl.getMinDelay(), DELAY, "the delay is in force right after the batch");
    }

    function test_theSafeCanNoLongerActDirectly() public {
        migrate();
        vm.startPrank(SAFE);
        vm.expectRevert();
        VAULT.setKeeper(address(0xBEEF));
        vm.expectRevert();
        VAULT.queueAdapter(ISwapAdapter(address(0xBEEF)));
        vm.expectRevert();
        VAULT.transferOwnership(SAFE);
        vm.stopPrank();
    }

    function test_everyChangeWaitsInPublic() public {
        migrate();
        bytes memory call = abi.encodeCall(BuyBurnVault.setKeeper, (address(0xBEEF)));
        vm.startPrank(SAFE);
        vm.expectRevert(); // shorter than the delay
        tl.schedule(address(VAULT), 0, call, bytes32(0), bytes32("k"), DELAY - 1);
        tl.schedule(address(VAULT), 0, call, bytes32(0), bytes32("k"), DELAY);
        vm.stopPrank();

        vm.expectRevert(); // not ready yet
        tl.execute(address(VAULT), 0, call, bytes32(0), bytes32("k"));
        vm.warp(block.timestamp + DELAY);
        vm.prank(address(0xCAFE)); // anyone can execute once ready
        tl.execute(address(VAULT), 0, call, bytes32(0), bytes32("k"));
        assertEq(VAULT.keeper(), address(0xBEEF));
    }

    function test_aRouteChangeTakesTheTimelockPlusTheVaultsOwnWait() public {
        migrate();
        address next = address(0xADA);
        bytes memory q = abi.encodeCall(BuyBurnVault.queueAdapter, (ISwapAdapter(next)));
        bytes memory a = abi.encodeCall(BuyBurnVault.applyAdapter, ());
        vm.prank(SAFE);
        tl.schedule(address(VAULT), 0, q, bytes32(0), bytes32("q"), DELAY);
        vm.warp(block.timestamp + DELAY);
        tl.execute(address(VAULT), 0, q, bytes32(0), bytes32("q"));
        assertEq(address(VAULT.pendingAdapter()), next);

        vm.prank(SAFE);
        tl.schedule(address(VAULT), 0, a, bytes32(0), bytes32("a"), DELAY);
        vm.warp(block.timestamp + DELAY);
        tl.execute(address(VAULT), 0, a, bytes32(0), bytes32("a"));
        assertEq(address(VAULT.adapter()), next, "3 days in the timelock, then the vault's own 2-day wait already passed");
    }

    function test_burnsStayInstant() public {
        migrate();
        vm.deal(address(VAULT), 0.02 ether);
        uint256 before = VAULT.totalBurned();
        vm.prank(SAFE);
        VAULT.burnViaAdapter(address(0), 0.02 ether, 1);
        assertGt(VAULT.totalBurned(), before, "the Safe still burns without waiting");
    }

    function test_onlyTheSafeProposesAndItCanCancel() public {
        migrate();
        bytes memory call = abi.encodeCall(BuyBurnVault.setKeeper, (address(0xBEEF)));
        vm.prank(address(0xBAD));
        vm.expectRevert();
        tl.schedule(address(VAULT), 0, call, bytes32(0), bytes32("x"), DELAY);

        vm.prank(SAFE);
        tl.schedule(address(VAULT), 0, call, bytes32(0), bytes32("x"), DELAY);
        bytes32 id = tl.hashOperation(address(VAULT), 0, call, bytes32(0), bytes32("x"));
        vm.prank(address(0xBAD));
        vm.expectRevert();
        tl.cancel(id);
        vm.prank(SAFE);
        tl.cancel(id);
        vm.warp(block.timestamp + DELAY);
        vm.expectRevert();
        tl.execute(address(VAULT), 0, call, bytes32(0), bytes32("x"));
        assertEq(VAULT.keeper(), SAFE);
    }

    function test_noAdminAndTheDelayItselfIsTimelocked() public {
        migrate();
        assertFalse(tl.hasRole(tl.DEFAULT_ADMIN_ROLE(), SAFE), "the Safe is not an admin");
        assertTrue(tl.hasRole(tl.DEFAULT_ADMIN_ROLE(), address(tl)), "only the timelock administers itself");
        vm.prank(SAFE);
        vm.expectRevert();
        tl.updateDelay(0); // only through a delayed operation
        bytes32 proposer = tl.PROPOSER_ROLE(); // read before prank/expectRevert, which apply to the next call
        vm.prank(SAFE);
        vm.expectRevert();
        tl.grantRole(proposer, address(0xBAD));
    }
}
