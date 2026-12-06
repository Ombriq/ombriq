// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {OtcEscrow} from "../src/OtcEscrow.sol";
import {LockedOtc, LockBox} from "../src/LockedOtc.sol";

interface IERC20Live {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

/// @notice LockedOtc on the live Elysium escrow and a real Montra token, on a fork of Elysium mainnet.
///         Skipped unless ELYSIUM_RPC is set:
///         ELYSIUM_RPC=https://rpc.elysium.kinetiq.xyz forge test --match-contract LockedOtcLive -vv
contract LockedOtcLiveTest is Test {
    OtcEscrow constant ESCROW = OtcEscrow(0xe9086b63D3580D2178332A35036C160c2395C107);
    address constant VAULT = 0x4D3c0b5F8E7DBbf8B6036e3826684fdd17B8ee60;
    address constant KNTQ = 0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0;
    /// a Montra launch (LiquidV), standing in for a team's token
    address constant TOKEN = 0xd12609Ddb1CD18280C7C14fB2CB5091CFEa37f2D;

    bool live;
    LockedOtc locked;
    address buyer = makeAddr("buyer");
    address seller = makeAddr("teamTreasury");
    address payout = makeAddr("teamPayout");

    function setUp() public {
        string memory rpc = vm.envOr("ELYSIUM_RPC", string(""));
        if (bytes(rpc).length == 0) return;
        vm.createSelectFork(rpc);
        live = true;
        assertEq(block.chainid, 99901);
        locked = new LockedOtc(ESCROW);
        deal(TOKEN, seller, 1_000_000e18);
        deal(KNTQ, buyer, 100_000e18);
        vm.deal(buyer, 100 ether);
        vm.prank(seller);
        IERC20Live(TOKEN).approve(address(ESCROW), type(uint256).max);
        vm.prank(buyer);
        IERC20Live(KNTQ).approve(address(locked), type(uint256).max);
    }

    function _terms(address payToken, uint256 price, LockedOtc.Lock memory l) internal view returns (OtcEscrow.Terms memory) {
        return OtcEscrow.Terms({
            buyer: locked.boxAddress(buyer, l, bytes32(uint256(1))),
            seller: seller,
            token: TOKEN,
            amount: 400_000e18,
            payToken: payToken,
            price: price,
            sellerPayout: payout,
            referrer: address(0),
            relayerFee: 0,
            deadline: uint64(block.timestamp + 1 days),
            salt: locked.lockSalt(buyer, l, bytes32(uint256(1)))
        });
    }

    function test_live_hypeDeal_feeToTheVault_tokensOnSchedule() public {
        if (!live) return;
        uint64 t0 = uint64(block.timestamp);
        LockedOtc.Lock memory l = LockedOtc.Lock({start: t0, cliff: t0 + 30 days, end: t0 + 120 days});
        OtcEscrow.Terms memory t = _terms(address(0), 10 ether, l);
        bytes32 id = ESCROW.dealId(t);
        uint256 vaultBefore = VAULT.balance;

        vm.prank(buyer);
        LockBox box = locked.pay{value: 10 ether}(t, l, bytes32(uint256(1)));
        vm.prank(seller);
        ESCROW.depositTokens(t);

        (OtcEscrow.Status s,,,) = ESCROW.deals(id);
        assertEq(uint8(s), uint8(OtcEscrow.Status.Settled));
        assertEq(IERC20Live(TOKEN).balanceOf(address(box)), 400_000e18);
        assertEq(VAULT.balance - vaultBefore, 0.2 ether, "the 2% fee reached the live fee vault");
        assertEq(payout.balance, 9.8 ether);

        vm.warp(t0 + 60 days);
        box.claim();
        assertEq(IERC20Live(TOKEN).balanceOf(buyer), 200_000e18, "half after half the schedule");
        vm.warp(t0 + 120 days);
        box.claim();
        assertEq(IERC20Live(TOKEN).balanceOf(buyer), 400_000e18);
    }

    function test_live_kntqDeal_refundedBackToTheBuyer() public {
        if (!live) return;
        uint64 t0 = uint64(block.timestamp);
        LockedOtc.Lock memory l = LockedOtc.Lock({start: t0, cliff: t0, end: t0 + 90 days});
        OtcEscrow.Terms memory t = _terms(KNTQ, 5_000e18, l);
        vm.prank(buyer);
        LockBox box = locked.pay(t, l, bytes32(uint256(1)));
        assertEq(IERC20Live(KNTQ).balanceOf(buyer), 95_000e18);
        vm.warp(t.deadline);
        box.reclaim(t);
        assertEq(IERC20Live(KNTQ).balanceOf(buyer), 100_000e18, "all of it back");
    }
}
