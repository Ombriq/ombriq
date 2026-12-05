// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {OtcEscrow} from "../src/OtcEscrow.sol";
import {MakerBond} from "../src/MakerBond.sol";
import {MockToken} from "./mocks/Mocks.sol";

contract MakerBondTest is Test {
    OtcEscrow esc;
    MakerBond bond;
    MockToken kntq;
    MockToken stock;
    MockToken ombr;

    address constant DEAD = 0x000000000000000000000000000000000000dEaD;
    address buyer = makeAddr("buyer");
    address sellerPayout = makeAddr("sellerPayout");
    address treasury = makeAddr("treasury");
    address keeper = makeAddr("keeper");
    uint256 makerPk = 0xB0B;
    address maker;
    uint256 sellerPk = 0x5E11;
    address seller;

    function setUp() public {
        vm.warp(1_800_000_000);
        vm.chainId(99901);
        maker = vm.addr(makerPk);
        seller = vm.addr(sellerPk);
        kntq = new MockToken("Kinetiq", "KNTQ", 18);
        stock = new MockToken("NVIDIA xStock", "wNVDAx", 18);
        ombr = new MockToken("Ombriq", "OMBR", 18);
        esc = new OtcEscrow("Ombriq", address(kntq), treasury, address(ombr));
        bond = new MakerBond(esc, address(ombr));

        // the maker sells stock and bonds OMBR; the buyer pays in KNTQ
        stock.mint(maker, 1_000e18);
        ombr.mint(maker, 10_000_000e18);
        kntq.mint(buyer, 1_000_000e18);
        kntq.mint(maker, 1_000_000e18);
        stock.mint(seller, 1_000e18);
        vm.startPrank(maker);
        stock.approve(address(esc), type(uint256).max);
        kntq.approve(address(esc), type(uint256).max);
        ombr.approve(address(bond), type(uint256).max);
        bond.deposit(5_000_000e18);
        vm.stopPrank();
        vm.prank(buyer);
        kntq.approve(address(esc), type(uint256).max);
        vm.prank(seller);
        stock.approve(address(esc), type(uint256).max);
    }

    // ───────────────────────── helpers ─────────────────────────

    /// the maker sells 10 wNVDAx to the buyer for 1,500 KNTQ
    function _sellTerms(bytes32 salt) internal view returns (OtcEscrow.Terms memory) {
        return OtcEscrow.Terms({
            buyer: buyer,
            seller: maker,
            token: address(stock),
            amount: 10e18,
            payToken: address(kntq),
            price: 1_500e18,
            sellerPayout: maker,
            referrer: address(0),
            relayerFee: 0,
            deadline: uint64(block.timestamp + 2 hours),
            salt: salt
        });
    }

    function _commit(OtcEscrow.Terms memory t, uint8 role, uint256 stake) internal view returns (MakerBond.Commitment memory) {
        return MakerBond.Commitment({
            quoteKey: keccak256("quote-1"),
            maker: maker,
            role: role,
            token: t.token,
            amount: t.amount,
            payToken: t.payToken,
            price: t.price,
            sellerPayout: role == 0 ? t.sellerPayout : address(0),
            relayerFee: t.relayerFee,
            stake: stake,
            minWindow: 1 hours,
            expiry: uint64(block.timestamp + 1 days)
        });
    }

    function _sign(MakerBond.Commitment memory c, uint256 pk) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, bond.commitmentDigest(c));
        return abi.encodePacked(r, s, v);
    }

    // ───────────────────────── the two outcomes ─────────────────────────

    function test_makerDelivers_noSlash() public {
        OtcEscrow.Terms memory t = _sellTerms(bytes32(uint256(1)));
        MakerBond.Commitment memory c = _commit(t, 0, 1_000_000e18);
        vm.prank(buyer);
        esc.depositPayment(t);
        bytes memory sg = _sign(c, makerPk);
        vm.prank(buyer);
        bytes32 id = bond.register(t, c, sg);
        vm.prank(maker);
        esc.depositTokens(t); // settles
        vm.warp(t.deadline + 1);
        vm.expectRevert(MakerBond.NotSlashable.selector);
        bond.slash(id);
        assertEq(bond.bonded(maker), 5_000_000e18);
    }

    function test_makerNoShow_halfBurnedHalfToBuyer() public {
        OtcEscrow.Terms memory t = _sellTerms(bytes32(uint256(2)));
        MakerBond.Commitment memory c = _commit(t, 0, 1_000_000e18);
        vm.prank(buyer);
        esc.depositPayment(t);
        bytes memory sg = _sign(c, makerPk);
        vm.prank(buyer);
        bytes32 id = bond.register(t, c, sg);

        vm.expectRevert(MakerBond.NotYet.selector);
        bond.slash(id);

        vm.warp(t.deadline);
        esc.refund(t); // the buyer gets the payment back first; the slash doesn't depend on it
        vm.prank(keeper);
        bond.slash(id);
        assertEq(ombr.balanceOf(DEAD), 500_000e18);
        assertEq(ombr.balanceOf(buyer), 500_000e18);
        assertEq(bond.bonded(maker), 4_000_000e18);
        vm.expectRevert(MakerBond.NotSlashable.selector);
        bond.slash(id); // once only
    }

    function test_makerBuys_noShow_paysTheSellersPayout() public {
        // the requester sells; the bonded maker was to pay and didn't
        OtcEscrow.Terms memory t = OtcEscrow.Terms({
            buyer: maker,
            seller: seller,
            token: address(stock),
            amount: 10e18,
            payToken: address(kntq),
            price: 1_500e18,
            sellerPayout: sellerPayout,
            referrer: address(0),
            relayerFee: 0,
            deadline: uint64(block.timestamp + 2 hours),
            salt: bytes32(uint256(3))
        });
        MakerBond.Commitment memory c = _commit(t, 1, 200_000e18);
        vm.prank(seller);
        esc.depositTokens(t);
        bytes memory sg = _sign(c, makerPk);
        vm.prank(seller);
        bytes32 id = bond.register(t, c, sg);
        vm.warp(t.deadline);
        bond.slash(id);
        assertEq(ombr.balanceOf(sellerPayout), 100_000e18);
        assertEq(ombr.balanceOf(DEAD), 100_000e18);
    }

    function test_register_refusesAStakeTheBondDoesntCover() public {
        OtcEscrow.Terms memory t = _sellTerms(bytes32(uint256(4)));
        MakerBond.Commitment memory c = _commit(t, 0, 9_000_000e18); // more than the 5M bonded
        vm.prank(buyer);
        esc.depositPayment(t);
        bytes memory sig = _sign(c, makerPk);
        vm.prank(buyer);
        vm.expectRevert(MakerBond.Underbonded.selector);
        bond.register(t, c, sig);

        // and stakes add up: two 3M deals don't both fit in a 5M bond
        OtcEscrow.Terms memory a = _sellTerms(bytes32(uint256(40)));
        OtcEscrow.Terms memory b = _sellTerms(bytes32(uint256(41)));
        MakerBond.Commitment memory ca = _commit(a, 0, 3_000_000e18);
        MakerBond.Commitment memory cb = _commit(b, 0, 3_000_000e18);
        cb.quoteKey = keccak256("quote-2");
        bytes memory sa = _sign(ca, makerPk);
        bytes memory sb = _sign(cb, makerPk);
        vm.startPrank(buyer);
        esc.depositPayment(a);
        esc.depositPayment(b);
        bond.register(a, ca, sa);
        vm.expectRevert(MakerBond.Underbonded.selector);
        bond.register(b, cb, sb);
        vm.stopPrank();
        assertEq(bond.atRisk(maker), 3_000_000e18);
    }

    // ───────────────────────── the two attacks the review found ─────────────────────────

    function test_makerCantWithdrawTheStakeAtTheDeadlineBeforeTheSlash() public {
        // the maker asks to withdraw everything long before, then never delivers
        vm.prank(maker);
        bond.requestWithdraw(5_000_000e18);
        vm.warp(block.timestamp + 10 days);
        OtcEscrow.Terms memory t = _sellTerms(bytes32(uint256(50)));
        MakerBond.Commitment memory c = _commit(t, 0, 2_000_000e18);
        vm.prank(buyer);
        esc.depositPayment(t);
        bytes memory sig = _sign(c, makerPk);
        vm.prank(buyer);
        bytes32 id = bond.register(t, c, sig);

        // first block at the deadline: the maker withdraws before anyone slashes, but only what isn't at stake
        vm.warp(t.deadline);
        uint256 before = ombr.balanceOf(maker);
        vm.prank(maker);
        bond.withdraw();
        assertEq(ombr.balanceOf(maker) - before, 3_000_000e18);
        assertEq(bond.bonded(maker), 2_000_000e18);
        (uint256 left,) = bond.pending(maker);
        assertEq(left, 2_000_000e18, "the rest of the request stays pending");

        // the slash still takes the full stake
        bond.slash(id);
        assertEq(ombr.balanceOf(DEAD), 1_000_000e18);
        assertEq(ombr.balanceOf(buyer), 1_000_000e18);
        assertEq(bond.bonded(maker), 0);
        assertEq(bond.atRisk(maker), 0);
    }

    function test_makerCantRegisterTheDealFirstWithACheapCommitment() public {
        OtcEscrow.Terms memory t = _sellTerms(bytes32(uint256(51)));
        MakerBond.Commitment memory real = _commit(t, 0, 2_000_000e18);
        bytes memory realSig = _sign(real, makerPk);
        vm.prank(buyer);
        esc.depositPayment(t);

        // the maker sees the deposit and registers the same deal with a 1-wei stake of their own
        MakerBond.Commitment memory cheap = _commit(t, 0, 1);
        cheap.quoteKey = keccak256("cheap");
        cheap.minWindow = 15 minutes;
        bytes memory cheapSig = _sign(cheap, makerPk);
        vm.prank(maker);
        vm.expectRevert(MakerBond.NotYourDeal.selector);
        bond.register(t, cheap, cheapSig);
        // nor can anyone else
        vm.prank(seller);
        vm.expectRevert(MakerBond.NotYourDeal.selector);
        bond.register(t, cheap, cheapSig);

        // the buyer's real commitment registers
        vm.prank(buyer);
        bond.register(t, real, realSig);
        assertEq(bond.atRisk(maker), 2_000_000e18);
    }

    function test_release_freesTheStakeOfASettledDeal() public {
        OtcEscrow.Terms memory t = _sellTerms(bytes32(uint256(52)));
        MakerBond.Commitment memory c = _commit(t, 0, 2_000_000e18);
        vm.prank(buyer);
        esc.depositPayment(t);
        bytes memory sig = _sign(c, makerPk);
        vm.prank(buyer);
        bytes32 id = bond.register(t, c, sig);

        vm.expectRevert(MakerBond.NotYet.selector);
        bond.release(id); // not settled yet

        vm.prank(maker);
        esc.depositTokens(t); // settles
        bond.release(id);
        assertEq(bond.atRisk(maker), 0);
        vm.expectRevert(MakerBond.NotSlashable.selector);
        bond.release(id); // once only
        vm.warp(t.deadline);
        vm.expectRevert(MakerBond.NotSlashable.selector);
        bond.slash(id);
    }

    // ───────────────────────── what registration refuses ─────────────────────────

    function test_register_needsTheRequestersDeposit() public {
        OtcEscrow.Terms memory t = _sellTerms(bytes32(uint256(5)));
        MakerBond.Commitment memory c = _commit(t, 0, 1e18);
        bytes memory sig = _sign(c, makerPk);
        vm.expectRevert(MakerBond.NotFunded.selector);
        bond.register(t, c, sig); // nothing deposited: no deal yet
    }

    function test_register_refusesAMakerWhoAlreadyDeposited() public {
        // the maker deposited first; registering would only set up a slash once the buyer never comes
        OtcEscrow.Terms memory t = _sellTerms(bytes32(uint256(6)));
        MakerBond.Commitment memory c = _commit(t, 0, 1e18);
        vm.prank(maker);
        esc.depositTokens(t);
        bytes memory sig = _sign(c, makerPk);
        vm.expectRevert(MakerBond.NotFunded.selector);
        bond.register(t, c, sig);
    }

    function test_register_refusesOtherTerms() public {
        OtcEscrow.Terms memory t = _sellTerms(bytes32(uint256(7)));
        MakerBond.Commitment memory c = _commit(t, 0, 1e18);
        bytes memory sig = _sign(c, makerPk);
        t.price = 1_400e18; // not what the maker quoted
        vm.prank(buyer);
        esc.depositPayment(t);
        vm.expectRevert(MakerBond.TermsMismatch.selector);
        bond.register(t, c, sig);

        OtcEscrow.Terms memory t2 = _sellTerms(bytes32(uint256(8)));
        t2.sellerPayout = buyer; // the maker's payout swapped out
        vm.prank(buyer);
        esc.depositPayment(t2);
        vm.expectRevert(MakerBond.TermsMismatch.selector);
        bond.register(t2, c, sig);
    }

    function test_register_refusesSomeoneElsesSignature() public {
        OtcEscrow.Terms memory t = _sellTerms(bytes32(uint256(9)));
        MakerBond.Commitment memory c = _commit(t, 0, 1e18);
        vm.prank(buyer);
        esc.depositPayment(t);
        bytes memory sig = _sign(c, 0xBAD);
        vm.expectRevert(MakerBond.BadSignature.selector);
        bond.register(t, c, sig);
    }

    function test_register_givesTheMakerTheirWindow() public {
        // the requester waits until 30 minutes before the deadline, then registers: too late for a 1-hour window
        OtcEscrow.Terms memory t = _sellTerms(bytes32(uint256(10)));
        MakerBond.Commitment memory c = _commit(t, 0, 1e18);
        bytes memory sig = _sign(c, makerPk);
        vm.prank(buyer);
        esc.depositPayment(t);
        vm.warp(t.deadline - 30 minutes);
        vm.expectRevert(MakerBond.TooLate.selector);
        bond.register(t, c, sig);
    }

    function test_register_refusesAnExpiredCommitment() public {
        OtcEscrow.Terms memory t = _sellTerms(bytes32(uint256(11)));
        MakerBond.Commitment memory c = _commit(t, 0, 1e18);
        c.expiry = uint64(block.timestamp + 10 minutes);
        bytes memory sig = _sign(c, makerPk);
        vm.warp(block.timestamp + 11 minutes);
        t.deadline = uint64(block.timestamp + 2 hours);
        vm.prank(buyer);
        esc.depositPayment(t);
        vm.expectRevert(MakerBond.TooLate.selector);
        bond.register(t, c, sig);
    }

    function test_register_oneDealPerCommitment() public {
        // two deals from one quote: only the first can be registered, so the maker funds that one
        OtcEscrow.Terms memory a = _sellTerms(bytes32(uint256(12)));
        OtcEscrow.Terms memory b = _sellTerms(bytes32(uint256(13)));
        MakerBond.Commitment memory c = _commit(a, 0, 1e18);
        bytes memory sig = _sign(c, makerPk);
        vm.startPrank(buyer);
        esc.depositPayment(a);
        esc.depositPayment(b);
        vm.stopPrank();
        vm.prank(buyer);
        bond.register(a, c, sig);
        vm.expectRevert(MakerBond.AlreadyRegistered.selector);
        bond.register(b, c, sig);
    }

    function test_register_refusesWeakCommitments() public {
        OtcEscrow.Terms memory t = _sellTerms(bytes32(uint256(14)));
        vm.prank(buyer);
        esc.depositPayment(t);
        MakerBond.Commitment memory c = _commit(t, 0, 0);
        bytes memory sig = _sign(c, makerPk);
        vm.expectRevert(MakerBond.BadCommitment.selector);
        bond.register(t, c, sig);
        c = _commit(t, 0, 1e18);
        c.minWindow = 1 minutes;
        sig = _sign(c, makerPk);
        vm.expectRevert(MakerBond.BadCommitment.selector);
        bond.register(t, c, sig);
    }

    // ───────────────────────── withdrawals ─────────────────────────

    function test_withdraw_waitsForTheDelayAndOpenDeals() public {
        vm.prank(maker);
        bond.requestWithdraw(5_000_000e18);

        // a deal registered later still holds the bond until its deadline
        vm.warp(block.timestamp + 10 days - 1 hours);
        OtcEscrow.Terms memory t = _sellTerms(bytes32(uint256(15)));
        t.deadline = uint64(block.timestamp + 3 days);
        MakerBond.Commitment memory c = _commit(t, 0, 2_000_000e18);
        vm.prank(buyer);
        esc.depositPayment(t);
        bytes memory sg = _sign(c, makerPk);
        vm.prank(buyer);
        bytes32 id = bond.register(t, c, sg);

        vm.warp(block.timestamp + 2 hours); // the 10-day delay is over, the deal isn't
        vm.prank(maker);
        vm.expectRevert(MakerBond.NotYet.selector);
        bond.withdraw();

        vm.warp(t.deadline);
        bond.slash(id);
        uint256 before = ombr.balanceOf(maker);
        vm.prank(maker);
        bond.withdraw(); // what is left after the slash
        assertEq(ombr.balanceOf(maker) - before, 3_000_000e18);
        assertEq(bond.bonded(maker), 0);
    }

    function test_withdraw_beforeTheDelayReverts() public {
        vm.startPrank(maker);
        bond.requestWithdraw(1e18);
        vm.expectRevert(MakerBond.NotYet.selector);
        bond.withdraw();
        vm.expectRevert(MakerBond.BadAmount.selector);
        bond.requestWithdraw(6_000_000e18); // more than bonded
        vm.stopPrank();
    }

    function test_constructor_needsContracts() public {
        vm.expectRevert(MakerBond.BadConfig.selector);
        new MakerBond(OtcEscrow(address(0x1234)), address(ombr));
        vm.expectRevert(MakerBond.BadConfig.selector);
        new MakerBond(esc, address(0x5678));
    }
}
