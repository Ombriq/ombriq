// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {OtcEscrow} from "../src/OtcEscrow.sol";
import {LockedOtc, LockBox} from "../src/LockedOtc.sol";
import {MockToken, EthRejecter} from "./mocks/Mocks.sol";

/// A token whose transfers out of one address can be taxed (the owner of some launch tokens can switch this on).
contract TaxOutToken is MockToken {
    address public taxed;

    constructor() MockToken("Taxed", "TAX", 18) {}

    function setTaxed(address a) external {
        taxed = a;
    }

    function _move(address from, address to, uint256 amt) internal override {
        if (from == taxed && taxed != address(0)) {
            uint256 cut = amt / 10;
            super._move(from, address(0xdead), cut);
            super._move(from, to, amt - cut);
        } else {
            super._move(from, to, amt);
        }
    }
}

contract LockedOtcTest is Test {
    OtcEscrow esc;
    LockedOtc locked;
    MockToken kntq;
    MockToken token;
    MockToken platform;

    address buyer = makeAddr("buyer");
    address seller = makeAddr("teamTreasury");
    address payout = makeAddr("teamPayout");
    address treasury = makeAddr("feeVault");
    address stranger = makeAddr("stranger");

    uint64 T0;
    bytes32 constant NONCE = bytes32(uint256(7));

    function setUp() public {
        vm.warp(1_800_000_000);
        vm.chainId(99901);
        T0 = uint64(block.timestamp);
        kntq = new MockToken("Kinetiq", "KNTQ", 18);
        token = new MockToken("Project", "PRJ", 18);
        platform = new MockToken("Platform", "PLAT", 18);
        esc = new OtcEscrow("Ombriq", address(kntq), treasury, address(platform));
        locked = new LockedOtc(esc);

        token.mint(seller, 10_000_000e18);
        kntq.mint(buyer, 10_000_000e18);
        vm.deal(buyer, 1_000 ether);
        vm.deal(stranger, 1_000 ether);
        vm.prank(seller);
        token.approve(address(esc), type(uint256).max);
        vm.prank(buyer);
        kntq.approve(address(locked), type(uint256).max);
    }

    /// 3-month cliff, linear to 12 months
    function _lock() internal view returns (LockedOtc.Lock memory) {
        return LockedOtc.Lock({start: T0, cliff: T0 + 90 days, end: T0 + 360 days});
    }

    function _terms(address payToken, uint256 price, LockedOtc.Lock memory l, address beneficiary, bytes32 nonce)
        internal
        view
        returns (OtcEscrow.Terms memory t)
    {
        t = OtcEscrow.Terms({
            buyer: locked.boxAddress(beneficiary, l, nonce),
            seller: seller,
            token: address(token),
            amount: 1_000_000e18,
            payToken: payToken,
            price: price,
            sellerPayout: payout,
            referrer: address(0),
            relayerFee: 0,
            deadline: uint64(block.timestamp + 1 days),
            salt: locked.lockSalt(beneficiary, l, nonce)
        });
    }

    function _terms(address payToken, uint256 price, LockedOtc.Lock memory l) internal view returns (OtcEscrow.Terms memory) {
        return _terms(payToken, price, l, buyer, NONCE);
    }

    function _payHype(OtcEscrow.Terms memory t, LockedOtc.Lock memory l) internal returns (LockBox) {
        vm.prank(buyer);
        return locked.pay{value: t.price}(t, l, NONCE);
    }

    // ───────────────────────── settle and release ─────────────────────────

    function test_hypeDeal_settlesIntoItsBoxAndReleasesOnSchedule() public {
        LockedOtc.Lock memory l = _lock();
        OtcEscrow.Terms memory t = _terms(address(0), 100 ether, l);
        bytes32 id = esc.dealId(t);
        LockBox box = _payHype(t, l);
        assertEq(address(box), t.buyer, "the box sits where the deal says");
        assertEq(address(locked.boxOf(id)), address(box));
        vm.prank(seller);
        esc.depositTokens(t);

        assertEq(token.balanceOf(address(box)), 1_000_000e18);
        assertEq(payout.balance, 98 ether);
        assertEq(treasury.balance, 2 ether);

        vm.warp(T0 + 90 days - 1);
        assertEq(box.claimable(), 0);
        vm.expectRevert(LockBox.NothingToClaim.selector);
        box.claim();

        vm.warp(T0 + 90 days);
        assertEq(box.claimable(), 250_000e18);
        vm.prank(stranger); // anyone can trigger it; the tokens go to the beneficiary
        box.claim();
        assertEq(token.balanceOf(buyer), 250_000e18);
        assertEq(token.balanceOf(stranger), 0);

        vm.warp(T0 + 180 days);
        box.claim();
        assertEq(token.balanceOf(buyer), 500_000e18);

        vm.warp(T0 + 400 days);
        box.claim();
        assertEq(token.balanceOf(buyer), 1_000_000e18);
        vm.expectRevert(LockBox.NothingToClaim.selector);
        box.claim();
    }

    function test_kntqDeal_paysStraightIntoTheBox() public {
        LockedOtc.Lock memory l = _lock();
        OtcEscrow.Terms memory t = _terms(address(kntq), 50_000e18, l);
        vm.prank(buyer);
        LockBox box = locked.pay(t, l, NONCE);
        assertEq(kntq.balanceOf(address(box)), 0, "the payment went on to the escrow");
        assertEq(kntq.balanceOf(address(locked)), 0, "the factory never holds anything");
        vm.prank(seller);
        esc.depositTokens(t);
        assertEq(kntq.balanceOf(payout), 49_000e18);
        vm.warp(T0 + 360 days);
        box.claim();
        assertEq(token.balanceOf(buyer), 1_000_000e18);
    }

    function test_plainLock_releasesEverythingOnOneDate() public {
        LockedOtc.Lock memory l = LockedOtc.Lock({start: T0 + 30 days, cliff: T0 + 30 days, end: T0 + 30 days});
        OtcEscrow.Terms memory t = _terms(address(0), 1 ether, l);
        LockBox box = _payHype(t, l);
        vm.prank(seller);
        esc.depositTokens(t);
        vm.warp(T0 + 30 days - 1);
        assertEq(box.claimable(), 0);
        vm.warp(T0 + 30 days);
        box.claim();
        assertEq(token.balanceOf(buyer), 1_000_000e18);
    }

    function test_claimBeforeSettlement_isRefused() public {
        LockedOtc.Lock memory l = _lock();
        OtcEscrow.Terms memory t = _terms(address(0), 1 ether, l);
        LockBox box = _payHype(t, l);
        vm.warp(T0 + 400 days);
        assertEq(box.claimable(), 0);
        vm.expectRevert(LockBox.NotSettled.selector);
        box.claim();
    }

    // ───────────────────────── who can pay, and for what ─────────────────────────

    function test_pay_refusesAnotherBeneficiary() public {
        LockedOtc.Lock memory l = _lock();
        OtcEscrow.Terms memory t = _terms(address(0), 1 ether, l);
        vm.prank(stranger);
        vm.expectRevert(LockedOtc.BadTerms.selector);
        locked.pay{value: 1 ether}(t, l, NONCE);
    }

    function test_pay_refusesAnotherSchedule() public {
        LockedOtc.Lock memory l = _lock();
        OtcEscrow.Terms memory t = _terms(address(0), 1 ether, l);
        LockedOtc.Lock memory shorter = LockedOtc.Lock({start: T0, cliff: T0, end: T0 + 1 days});
        vm.prank(buyer);
        vm.expectRevert(LockedOtc.BadTerms.selector);
        locked.pay{value: 1 ether}(t, shorter, NONCE);
    }

    function test_pay_refusesADealWhoseBuyerIsntTheBox() public {
        LockedOtc.Lock memory l = _lock();
        OtcEscrow.Terms memory t = _terms(address(0), 1 ether, l);
        t.buyer = buyer; // the tokens would skip the lock
        vm.prank(buyer);
        vm.expectRevert(LockedOtc.BadTerms.selector);
        locked.pay{value: 1 ether}(t, l, NONCE);
    }

    function test_pay_refusesBadSchedules() public {
        LockedOtc.Lock memory l = LockedOtc.Lock({start: T0 + 10, cliff: T0, end: T0 + 100});
        OtcEscrow.Terms memory t = _terms(address(0), 1 ether, l);
        vm.prank(buyer);
        vm.expectRevert(LockedOtc.BadLock.selector);
        locked.pay{value: 1 ether}(t, l, NONCE);

        l = LockedOtc.Lock({start: T0, cliff: T0, end: T0 + 3651 days});
        t = _terms(address(0), 1 ether, l);
        vm.prank(buyer);
        vm.expectRevert(LockedOtc.BadLock.selector);
        locked.pay{value: 1 ether}(t, l, NONCE);
    }

    function test_pay_onlyOnce_andOnlyTheBoxCanPayTheEscrow() public {
        LockedOtc.Lock memory l = _lock();
        OtcEscrow.Terms memory t = _terms(address(0), 1 ether, l);
        LockBox box = _payHype(t, l);
        vm.prank(buyer);
        vm.expectRevert(LockedOtc.AlreadyPaid.selector);
        locked.pay{value: 1 ether}(t, l, NONCE);
        vm.prank(buyer);
        vm.expectRevert(OtcEscrow.NotBuyer.selector);
        esc.depositPayment{value: 1 ether}(t);
        vm.prank(buyer);
        vm.expectRevert(LockBox.NotFactory.selector);
        box.payIn{value: 1 ether}(t);
    }

    function test_pay_refusesTheWrongValue() public {
        LockedOtc.Lock memory l = _lock();
        OtcEscrow.Terms memory t = _terms(address(0), 1 ether, l);
        vm.prank(buyer);
        vm.expectRevert(LockBox.BadValue.selector);
        locked.pay{value: 0.5 ether}(t, l, NONCE);
        t = _terms(address(kntq), 1e18, l);
        vm.prank(buyer);
        vm.expectRevert(LockedOtc.BadValue.selector);
        locked.pay{value: 1}(t, l, NONCE);
    }

    function test_box_onlyTakesHypeFromTheEscrow() public {
        LockedOtc.Lock memory l = _lock();
        LockBox box = _payHype(_terms(address(0), 1 ether, l), l);
        vm.prank(stranger);
        (bool ok,) = address(box).call{value: 1 ether}("");
        assertFalse(ok);
    }

    // ───────────────────────── the seller never comes ─────────────────────────

    function test_reclaim_returnsHypeAfterTheDeadline() public {
        LockedOtc.Lock memory l = _lock();
        OtcEscrow.Terms memory t = _terms(address(0), 10 ether, l);
        LockBox box = _payHype(t, l);
        uint256 before = buyer.balance;

        vm.expectRevert(OtcEscrow.NotExpired.selector);
        box.reclaim(t);

        vm.warp(t.deadline);
        vm.prank(stranger);
        box.reclaim(t);
        assertEq(buyer.balance, before + 10 ether);
        assertEq(address(box).balance, 0);

        vm.expectRevert(LockBox.NotPaid.selector);
        box.reclaim(t);
    }

    function test_reclaim_afterSomeoneElseRefundedOnTheEscrow() public {
        LockedOtc.Lock memory l = _lock();
        OtcEscrow.Terms memory t = _terms(address(kntq), 5_000e18, l);
        vm.prank(buyer);
        LockBox box = locked.pay(t, l, NONCE);
        uint256 before = kntq.balanceOf(buyer);
        vm.warp(t.deadline);
        esc.refund(t);
        assertEq(kntq.balanceOf(address(box)), 5_000e18);
        box.reclaim(t);
        assertEq(kntq.balanceOf(buyer), before + 5_000e18);
    }

    function test_reclaim_refusesOtherTermsAndSettledDeals() public {
        LockedOtc.Lock memory l = _lock();
        OtcEscrow.Terms memory t = _terms(address(0), 1 ether, l);
        LockBox box = _payHype(t, l);
        // a real copy: assigning a memory struct only copies the reference
        OtcEscrow.Terms memory other = abi.decode(abi.encode(t), (OtcEscrow.Terms));
        other.price = 2 ether;
        vm.expectRevert(LockBox.WrongDeal.selector);
        box.reclaim(other);

        vm.prank(seller);
        esc.depositTokens(t);
        vm.warp(t.deadline + 1);
        vm.expectRevert(LockBox.NotSettled.selector);
        box.reclaim(t);
    }

    // ───────────────────────── a beneficiary that can't receive ─────────────────────────

    function test_aContractThatCantTakeHype_getsItsRefundElsewhere() public {
        EthRejecter rejecter = new EthRejecter();
        vm.deal(address(rejecter), 10 ether);
        LockedOtc.Lock memory l = _lock();
        OtcEscrow.Terms memory t = _terms(address(0), 1 ether, l, address(rejecter), NONCE);
        vm.prank(address(rejecter));
        LockBox box = locked.pay{value: 1 ether}(t, l, NONCE);
        vm.warp(t.deadline);
        vm.expectRevert(LockBox.TransferFailed.selector);
        box.reclaim(t);
        address safe = makeAddr("rejecterOwnersWallet");
        vm.prank(address(rejecter));
        box.reclaimTo(t, safe);
        assertEq(safe.balance, 1 ether);
    }

    function test_beneficiaryMovesThePositionAndClaimsElsewhere() public {
        LockedOtc.Lock memory l = _lock();
        OtcEscrow.Terms memory t = _terms(address(0), 1 ether, l);
        LockBox box = _payHype(t, l);
        vm.prank(seller);
        esc.depositTokens(t);
        vm.warp(T0 + 180 days);

        address cold = makeAddr("coldWallet");
        vm.prank(stranger);
        vm.expectRevert(LockBox.NotBeneficiary.selector);
        box.claimTo(stranger);
        vm.prank(stranger);
        vm.expectRevert(LockBox.NotBeneficiary.selector);
        box.setBeneficiary(stranger);

        vm.prank(buyer);
        box.claimTo(cold);
        assertEq(token.balanceOf(cold), 500_000e18);
        vm.prank(buyer);
        box.setBeneficiary(cold);
        vm.warp(T0 + 360 days);
        box.claim();
        assertEq(token.balanceOf(cold), 1_000_000e18);
        assertEq(token.balanceOf(buyer), 0);
    }

    // ───────────────────────── deals stay apart ─────────────────────────

    function test_aTaxedDeliveryOnlyShortsItsOwnDeal() public {
        TaxOutToken tax = new TaxOutToken();
        tax.mint(seller, 10_000e18);
        vm.prank(seller);
        tax.approve(address(esc), type(uint256).max);
        address other = makeAddr("otherBuyer");
        vm.deal(other, 10 ether);
        LockedOtc.Lock memory l = LockedOtc.Lock({start: T0, cliff: T0, end: T0 + 10 days});

        // Alice's deal settles while transfers out of the escrow are taxed; Bob's after the tax is off
        OtcEscrow.Terms memory a = _terms(address(0), 1 ether, l, buyer, NONCE);
        a.token = address(tax);
        a.amount = 1_000e18;
        a.buyer = locked.boxAddress(buyer, l, NONCE);
        OtcEscrow.Terms memory b = _terms(address(0), 1 ether, l, other, NONCE);
        b.token = address(tax);
        b.amount = 1_000e18;
        b.buyer = locked.boxAddress(other, l, NONCE);
        vm.prank(buyer);
        LockBox boxA = locked.pay{value: 1 ether}(a, l, NONCE);
        vm.prank(other);
        LockBox boxB = locked.pay{value: 1 ether}(b, l, NONCE);

        tax.setTaxed(address(esc));
        vm.prank(seller);
        esc.depositTokens(a);
        tax.setTaxed(address(0));
        vm.prank(seller);
        esc.depositTokens(b);

        vm.warp(T0 + 10 days);
        boxA.claim();
        boxB.claim();
        assertEq(tax.balanceOf(buyer), 900e18, "Alice gets what arrived for her deal");
        assertEq(tax.balanceOf(other), 1_000e18, "Bob gets all of his");
    }

    function test_twoDeals_eachInItsOwnBox() public {
        address other = makeAddr("otherBuyer");
        vm.deal(other, 100 ether);
        LockedOtc.Lock memory l1 = _lock();
        LockedOtc.Lock memory l2 = LockedOtc.Lock({start: T0, cliff: T0, end: T0 + 10 days});
        OtcEscrow.Terms memory t1 = _terms(address(0), 1 ether, l1);
        OtcEscrow.Terms memory t2 = _terms(address(0), 2 ether, l2, other, NONCE);
        t2.amount = 300_000e18;
        LockBox b1 = _payHype(t1, l1);
        vm.prank(other);
        LockBox b2 = locked.pay{value: 2 ether}(t2, l2, NONCE);
        assertTrue(address(b1) != address(b2));
        vm.startPrank(seller);
        esc.depositTokens(t1);
        esc.depositTokens(t2);
        vm.stopPrank();

        vm.warp(T0 + 10 days);
        b2.claim();
        assertEq(token.balanceOf(other), 300_000e18);
        assertEq(b1.claimable(), 0, "the first deal is still before its cliff");
        assertEq(token.balanceOf(address(b1)), 1_000_000e18);
    }

    function test_settlementPaysTheFullFee_evenWhenSomeoneHoldsTheDiscountToken() public {
        // the box holds nothing when the deal settles, so the discount can't leak through it
        LockedOtc.Lock memory l = _lock();
        OtcEscrow.Terms memory t = _terms(address(0), 100 ether, l);
        _payHype(t, l);
        vm.prank(seller);
        esc.depositTokens(t);
        assertEq(treasury.balance, 2 ether);
    }

    // ───────────────────────── stray funds ─────────────────────────

    function test_sweep_neverTakesTheLockedTokens() public {
        LockedOtc.Lock memory l = _lock();
        OtcEscrow.Terms memory t = _terms(address(0), 1 ether, l);
        LockBox box = _payHype(t, l);
        vm.prank(seller);
        esc.depositTokens(t);
        kntq.mint(address(box), 5e18); // sent by mistake

        vm.prank(buyer);
        vm.expectRevert(LockBox.StillOpen.selector);
        box.sweep(address(token), buyer);
        vm.prank(stranger);
        vm.expectRevert(LockBox.NotBeneficiary.selector);
        box.sweep(address(kntq), stranger);

        vm.prank(buyer);
        box.sweep(address(kntq), buyer);
        assertEq(kntq.balanceOf(buyer), 10_000_000e18 + 5e18);

        token.mint(address(box), 7e18); // extra on top of the deal
        vm.warp(T0 + 400 days);
        box.claim();
        vm.prank(buyer);
        box.sweep(address(token), buyer);
        assertEq(token.balanceOf(buyer), 1_000_007e18);
    }

    // ───────────────────────── fuzz ─────────────────────────

    function testFuzz_releaseNeverExceedsTheAmountAndEndsComplete(uint64 cliffAfter, uint64 len, uint64[4] memory steps) public {
        len = uint64(bound(len, 1, 3000 days));
        cliffAfter = uint64(bound(cliffAfter, 0, len));
        LockedOtc.Lock memory l = LockedOtc.Lock({start: T0, cliff: T0 + cliffAfter, end: T0 + len});
        OtcEscrow.Terms memory t = _terms(address(0), 1 ether, l);
        LockBox box = _payHype(t, l);
        vm.prank(seller);
        esc.depositTokens(t);

        uint256 last;
        uint64 at = T0;
        for (uint256 i; i < steps.length; i++) {
            at += uint64(bound(steps[i], 0, len));
            vm.warp(at);
            uint256 u = box.unlocked(at);
            assertGe(u, last, "release never goes back");
            assertLe(u, t.amount);
            if (box.claimable() > 0) box.claim();
            last = u;
        }
        vm.warp(T0 + len);
        if (box.claimable() > 0) box.claim();
        assertEq(token.balanceOf(buyer), t.amount, "all of it by the end");
        assertEq(token.balanceOf(address(box)), 0);
    }
}
