// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {OtcEscrow} from "../src/OtcEscrow.sol";
import {MakerDesk} from "../src/MakerDesk.sol";
import {MockToken, FeeOnTransferToken, EthRejecter} from "./mocks/Mocks.sol";

/// Stands in for the BuyBurnVault: names the holder-discount token.
contract DiscountVault {
    address token;
    uint256 min;

    function set(address t, uint256 m) external {
        (token, min) = (t, m);
    }

    function discountConfig() external view returns (address, uint256) {
        return (token, min);
    }

    receive() external payable {}
}

/// A token that, while a desk pulls it from the taker, fills a second quote itself. The desk measures what it
/// received by balance, so without a lock the second quote's tokens would also pay for the first.
contract ReentrantToken is MockToken {
    MakerDesk desk;
    MakerDesk.Quote next;
    bytes nextSig;
    bool armed;
    bool public reentered;

    constructor() MockToken("Reentrant", "RE", 18) {}

    receive() external payable {}

    function arm(MakerDesk d, MakerDesk.Quote calldata n, bytes calldata sig) external {
        (desk, next, nextSig, armed) = (d, n, sig, true);
        this.approve(address(d), type(uint256).max);
        allowance[address(this)][address(d)] = type(uint256).max;
    }

    function transferFrom(address from, address to, uint256 amt) public override returns (bool) {
        if (armed) {
            armed = false;
            try desk.fill(next, nextSig, MakerDesk.Take(address(this), address(0), "")) {
                reentered = true;
                return true; // the first quote's tokens are never sent
            } catch {}
        }
        return super.transferFrom(from, to, amt);
    }
}

contract MakerDeskTest is Test {
    OtcEscrow esc;
    MakerDesk desk;
    DiscountVault vault;
    MockToken kntq;
    MockToken token;
    MockToken platform;

    address owner = makeAddr("makerOwner");
    address taker;
    uint256 takerKey;
    address signer;
    uint256 signerKey;
    address takerKeyAddr;
    uint256 reqKey;
    address stranger = makeAddr("stranger");
    address fresh = makeAddr("freshWallet");

    function setUp() public {
        vm.warp(1_800_000_000);
        vm.chainId(99901);
        (signer, signerKey) = makeAddrAndKey("hotSigner");
        (taker, takerKey) = makeAddrAndKey("taker");
        kntq = new MockToken("Kinetiq", "KNTQ", 18);
        token = new MockToken("Project", "PRJ", 18);
        platform = new MockToken("Platform", "PLAT", 18);
        vault = new DiscountVault();
        esc = new OtcEscrow("Ombriq", address(kntq), address(vault), address(platform));

        (takerKeyAddr, reqKey) = makeAddrAndKey("requestKey");
        desk = new MakerDesk(esc, owner, signer);
        vm.startPrank(owner);
        desk.setLimit(address(token), 10_000e18);
        desk.setLimit(address(0), 100 ether);
        desk.setLimit(address(kntq), 100_000e18);
        vm.stopPrank();

        token.mint(address(desk), 50_000e18);
        kntq.mint(address(desk), 500_000e18);
        vm.deal(address(desk), 500 ether);
        token.mint(taker, 50_000e18);
        kntq.mint(taker, 500_000e18);
        vm.deal(taker, 500 ether);
    }

    function _q(bool deskSells, address payToken, uint256 price) internal view returns (MakerDesk.Quote memory) {
        return MakerDesk.Quote({
            takerKey: takerKeyAddr,
            deskSells: deskSells,
            token: address(token),
            amount: 1_000e18,
            payToken: payToken,
            price: price,
            deadline: uint64(block.timestamp + 60),
            nonce: bytes32(uint256(1))
        });
    }

    bytes32 constant QUOTE = keccak256(
        "Quote(address takerKey,bool deskSells,address token,uint256 amount,address payToken,uint256 price,uint64 deadline,bytes32 nonce)"
    );
    bytes32 constant TAKE = keccak256("Take(bytes32 quote,address taker,address to,address referrer)");

    /// The digests are computed here instead of asked from the desk, so a change to the signed format fails a test.
    function _typed(address d, bytes32 structHash) internal view returns (bytes32) {
        bytes32 dom = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("MakerDesk"),
                keccak256("1"),
                block.chainid,
                d
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", dom, structHash));
    }

    function _quoteDigest(address d, MakerDesk.Quote memory q) internal view returns (bytes32) {
        return _typed(d, keccak256(abi.encode(QUOTE, q)));
    }

    function _signAs(uint256 key, MakerDesk.Quote memory q) internal view returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, _quoteDigest(address(desk), q));
        return abi.encodePacked(r, s, v);
    }

    function _sign(MakerDesk.Quote memory q) internal view returns (bytes memory) {
        return _signAs(signerKey, q);
    }

    /// the request's key, signing that `who` fills `q` and is paid out at `to`
    function _take(MakerDesk.Quote memory q, address who, address to, address ref)
        internal
        view
        returns (MakerDesk.Take memory)
    {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(reqKey, _typed(address(desk), keccak256(abi.encode(TAKE, _quoteDigest(address(desk), q), who, to, ref))));
        return MakerDesk.Take(to, ref, abi.encodePacked(r, s, v));
    }

    function _t(MakerDesk.Quote memory q, address to) internal view returns (MakerDesk.Take memory) {
        return _take(q, taker, to, address(0));
    }

    function _escrowEmpty() internal view {
        assertEq(address(esc).balance, 0);
        assertEq(token.balanceOf(address(esc)), 0);
        assertEq(kntq.balanceOf(address(esc)), 0);
        assertEq(token.allowance(address(desk), address(esc)), 0);
        assertEq(kntq.allowance(address(desk), address(esc)), 0);
    }

    // ── both directions, HYPE and ERC-20 ──

    function test_takerBuys_withHype_inOneTransaction() public {
        MakerDesk.Quote memory q = _q(true, address(0), 10 ether);
        bytes memory sig = _sign(q);
        vm.prank(taker);
        bytes32 id = desk.fill{value: 10 ether}(q, sig, _t(q, fresh));

        assertEq(token.balanceOf(fresh), 1_000e18);
        assertEq(taker.balance, 490 ether);
        assertEq(address(desk).balance, 509.8 ether); // 2% to the vault
        assertEq(address(vault).balance, 0.2 ether);
        (OtcEscrow.Status st,,,) = esc.deals(id);
        assertEq(uint8(st), uint8(OtcEscrow.Status.Settled));
        assertEq(id, esc.dealId(desk.terms(q, fresh, address(0))));
        _escrowEmpty();
    }

    function test_takerSells_forHype_inOneTransaction() public {
        MakerDesk.Quote memory q = _q(false, address(0), 10 ether);
        bytes memory sig = _sign(q);
        vm.startPrank(taker);
        token.approve(address(desk), q.amount);
        desk.fill(q, sig, _t(q, fresh));
        vm.stopPrank();

        assertEq(fresh.balance, 9.8 ether);
        assertEq(address(vault).balance, 0.2 ether);
        assertEq(address(desk).balance, 490 ether);
        assertEq(token.balanceOf(address(desk)), 51_000e18);
        _escrowEmpty();
    }

    function test_bothDirections_inKntq() public {
        MakerDesk.Quote memory q = _q(true, address(kntq), 1_000e18);
        bytes memory sig = _sign(q);
        vm.startPrank(taker);
        kntq.approve(address(desk), type(uint256).max);
        token.approve(address(desk), type(uint256).max);
        desk.fill(q, sig, _t(q, taker));
        assertEq(kntq.balanceOf(address(desk)), 500_980e18);

        q = _q(false, address(kntq), 1_000e18);
        q.nonce = bytes32(uint256(2));
        desk.fill(q, _sign(q), _t(q, taker));
        vm.stopPrank();
        assertEq(token.balanceOf(taker), 50_000e18);
        assertEq(kntq.balanceOf(address(desk)), 499_980e18);
        assertEq(kntq.balanceOf(taker), 499_980e18);
        assertEq(kntq.balanceOf(address(vault)), 40e18);
        _escrowEmpty();
    }

    function test_permit_needsNoApproval_andSurvivesAFrontRun() public {
        MakerDesk.Quote memory q = _q(false, address(0), 10 ether);
        bytes memory sig = _sign(q);
        OtcEscrow.Permit memory p = _permit(q.amount);
        // someone else uses the permit first
        vm.prank(stranger);
        token.permit(taker, address(desk), q.amount, p.deadline, p.v, p.r, p.s);
        vm.prank(taker);
        desk.fillWithPermit(q, sig, _t(q, taker), p);
        assertEq(taker.balance, 509.8 ether);

        q.nonce = bytes32(uint256(2));
        sig = _sign(q);
        p = _permit(q.amount);
        vm.prank(taker);
        desk.fillWithPermit(q, sig, _t(q, taker), p);
        assertEq(taker.balance, 519.6 ether);
    }

    function _permit(uint256 amt) internal view returns (OtcEscrow.Permit memory p) {
        p.deadline = block.timestamp + 60;
        bytes32 h = keccak256(
            abi.encode(
                keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"),
                taker,
                address(desk),
                amt,
                token.nonces(taker),
                p.deadline
            )
        );
        (p.v, p.r, p.s) = vm.sign(takerKey, keccak256(abi.encodePacked("\x19\x01", token.DOMAIN_SEPARATOR(), h)));
    }

    function test_holderDiscount_whenTheDeskHoldsThePlatformToken() public {
        vault.set(address(platform), 1_000_000e18);
        platform.mint(address(desk), 1_000_000e18);
        MakerDesk.Quote memory q = _q(false, address(0), 10 ether);
        bytes memory sig = _sign(q);
        vm.startPrank(taker);
        token.approve(address(desk), q.amount);
        desk.fill(q, sig, _t(q, fresh));
        vm.stopPrank();
        assertEq(fresh.balance, 9.85 ether); // 1.5%
    }

    function test_referrerEarnsHalfTheFee_butNotTheTakerItself() public {
        MakerDesk.Quote memory q = _q(true, address(0), 10 ether);
        bytes memory sig = _sign(q);
        vm.startPrank(taker);
        vm.expectRevert(MakerDesk.BadReferrer.selector);
        desk.fill{value: 10 ether}(q, sig, _take(q, taker, fresh, taker));
        vm.expectRevert(MakerDesk.BadReferrer.selector);
        desk.fill{value: 10 ether}(q, sig, _take(q, taker, fresh, fresh));
        desk.fill{value: 10 ether}(q, sig, _take(q, taker, taker, stranger));
        vm.stopPrank();
        assertEq(stranger.balance, 0.1 ether);
    }

    // ── a quote is filled once, by its taker, unchanged, in time ──

    function test_quoteFillsOnce() public {
        MakerDesk.Quote memory q = _q(true, address(0), 10 ether);
        bytes memory sig = _sign(q);
        vm.startPrank(taker);
        desk.fill{value: 10 ether}(q, sig, _t(q, taker));
        // another recipient makes another escrow deal, but it is still the same quote
        vm.expectRevert(MakerDesk.QuoteUsed.selector);
        desk.fill{value: 10 ether}(q, sig, _t(q, fresh));
        vm.stopPrank();
    }

    /// Two prices for one request: whichever is filled first, the other is dead.
    function test_aNewerPriceUnderTheSameNonce_onlyOneFills() public {
        MakerDesk.Quote memory a = _q(true, address(0), 10 ether);
        MakerDesk.Quote memory q = _q(true, address(0), 11 ether);
        bytes memory sigA = _sign(a);
        bytes memory sig = _sign(q);
        vm.startPrank(taker);
        desk.fill{value: 10 ether}(a, sigA, _t(a, taker));
        vm.expectRevert(MakerDesk.QuoteUsed.selector);
        desk.fill{value: 11 ether}(q, sig, _t(q, taker));
        vm.stopPrank();
    }

    /// Someone who sees the pending fill copies all of it, or parts of it: nothing they can send is accepted.
    function test_aCopiedFillIsWorthNothing() public {
        MakerDesk.Quote memory q = _q(true, address(0), 10 ether);
        bytes memory sig = _sign(q);
        MakerDesk.Take memory seen = _t(q, taker);
        vm.deal(stranger, 40 ether);
        vm.startPrank(stranger);
        vm.expectRevert(MakerDesk.BadTakerSignature.selector);
        desk.fill{value: 10 ether}(q, sig, seen);
        seen.to = stranger;
        vm.expectRevert(MakerDesk.BadTakerSignature.selector);
        desk.fill{value: 10 ether}(q, sig, seen);
        vm.expectRevert(MakerDesk.BadSignature.selector);
        desk.fill{value: 10 ether}(q, sig, MakerDesk.Take(stranger, address(0), ""));
        vm.stopPrank();
        // and the taker's own fill still goes through
        vm.prank(taker);
        desk.fill{value: 10 ether}(q, sig, _t(q, taker));
    }

    function test_withoutARequestKey_anyoneCanFill() public {
        MakerDesk.Quote memory q = _q(true, address(0), 10 ether);
        q.takerKey = address(0);
        bytes memory sig = _sign(q);
        vm.deal(stranger, 20 ether);
        vm.prank(stranger);
        desk.fill{value: 10 ether}(q, sig, MakerDesk.Take(stranger, address(0), ""));
        assertEq(token.balanceOf(stranger), 1_000e18);
    }

    function test_problem_namesWhatIsWrong() public {
        MakerDesk.Quote memory q = _q(false, address(0), 60 ether);
        bytes memory sig = _sign(q);
        assertEq(desk.problem(q, sig), bytes4(0));
        assertEq(desk.problem(q, _signAs(reqKey, q)), MakerDesk.BadSignature.selector);
        vm.prank(owner);
        desk.withdraw(address(0), 450 ether, owner);
        assertEq(desk.problem(q, sig), MakerDesk.NoInventory.selector);
        vm.deal(address(desk), 500 ether);
        vm.prank(owner);
        desk.setLimit(address(0), 59 ether);
        assertEq(desk.problem(q, sig), MakerDesk.OverLimit.selector);
        vm.prank(signer);
        desk.cancel(q.nonce);
        assertEq(desk.problem(q, sig), MakerDesk.QuoteUsed.selector);
        vm.warp(q.deadline);
        assertEq(desk.problem(q, sig), MakerDesk.Expired.selector);
    }

    function test_anyChangeToTheQuoteBreaksTheSignature() public {
        MakerDesk.Quote memory q = _q(true, address(0), 10 ether);
        bytes memory sig = _sign(q);
        q.price = 1 ether;
        vm.prank(taker);
        vm.expectRevert(MakerDesk.BadSignature.selector);
        desk.fill{value: 1 ether}(q, sig, _t(q, taker));
        q = _q(true, address(0), 10 ether);
        q.amount = 2_000e18;
        vm.prank(taker);
        vm.expectRevert(MakerDesk.BadSignature.selector);
        desk.fill{value: 10 ether}(q, sig, _t(q, taker));
    }

    function test_quoteIsForOneDeskOnly() public {
        MakerDesk other = new MakerDesk(esc, stranger, signer);
        MakerDesk.Quote memory q = _q(true, address(0), 10 ether);
        bytes memory sig = _sign(q);
        vm.prank(taker);
        vm.expectRevert(MakerDesk.BadSignature.selector);
        other.fill{value: 10 ether}(q, sig, _t(q, taker));
    }

    function test_expiry() public {
        MakerDesk.Quote memory q = _q(true, address(0), 10 ether);
        bytes memory sig = _sign(q);
        vm.warp(q.deadline);
        vm.prank(taker);
        vm.expectRevert(MakerDesk.Expired.selector);
        desk.fill{value: 10 ether}(q, sig, _t(q, taker));
    }

    function test_wrongValue() public {
        MakerDesk.Quote memory q = _q(true, address(0), 10 ether);
        bytes memory sig = _sign(q);
        vm.prank(taker);
        vm.expectRevert(MakerDesk.BadValue.selector);
        desk.fill{value: 9 ether}(q, sig, _t(q, taker));
        // HYPE sent along with a deal that doesn't take it would be stuck in the desk
        q = _q(false, address(0), 10 ether);
        sig = _sign(q);
        vm.prank(taker);
        vm.expectRevert(MakerDesk.BadValue.selector);
        desk.fill{value: 1}(q, sig, _t(q, taker));
        q = _q(true, address(kntq), 10e18);
        sig = _sign(q);
        vm.prank(taker);
        vm.expectRevert(MakerDesk.BadValue.selector);
        desk.fill{value: 1}(q, sig, _t(q, taker));
    }

    // ── all or nothing ──

    function test_takerWithoutTokensOrAllowance_nothingMoves() public {
        MakerDesk.Quote memory q = _q(false, address(0), 10 ether);
        bytes memory sig = _sign(q);
        vm.prank(taker); // no approval
        vm.expectRevert();
        desk.fill(q, sig, _t(q, taker));
        assertFalse(desk.used(q.nonce));
        assertEq(desk.leftToday(address(0)), 100 ether);
        assertEq(address(desk).balance, 500 ether);
    }

    function test_deskWithoutInventory_takerKeepsTheMoney() public {
        vm.prank(owner);
        desk.withdraw(address(token), 50_000e18, owner);
        MakerDesk.Quote memory q = _q(true, address(0), 10 ether);
        bytes memory sig = _sign(q);
        vm.prank(taker);
        vm.expectRevert();
        desk.fill{value: 10 ether}(q, sig, _t(q, taker));
        assertEq(taker.balance, 500 ether);
    }

    function test_feeOnTransferToken_isNotToppedUpFromInventory() public {
        FeeOnTransferToken fot = new FeeOnTransferToken();
        fot.mint(address(desk), 10_000e18);
        fot.mint(taker, 10_000e18);
        MakerDesk.Quote memory q = _q(false, address(0), 10 ether);
        q.token = address(fot);
        bytes memory sig = _sign(q);
        vm.startPrank(taker);
        fot.approve(address(desk), type(uint256).max);
        vm.expectRevert(MakerDesk.FeeOnTransfer.selector);
        desk.fill(q, sig, _t(q, taker));
        vm.stopPrank();
    }

    function test_recipientThatRefusesHype_canClaimFromTheEscrow() public {
        EthRejecter r = new EthRejecter();
        MakerDesk.Quote memory q = _q(false, address(0), 10 ether);
        bytes memory sig = _sign(q);
        vm.startPrank(taker);
        token.approve(address(desk), q.amount);
        desk.fill(q, sig, _t(q, address(r)));
        vm.stopPrank();
        assertEq(esc.owedNative(address(r)), 9.8 ether);
    }

    function test_reentrantToken_cantPayTwoQuotesWithOneTransfer() public {
        ReentrantToken bad = new ReentrantToken();
        bad.mint(taker, 1_000e18);
        bad.mint(address(bad), 1_000e18);
        bad.mint(address(desk), 5_000e18);
        MakerDesk.Quote memory a = _q(false, address(0), 10 ether);
        a.token = address(bad);
        MakerDesk.Quote memory b = _q(false, address(0), 10 ether);
        b.token = address(bad);
        b.takerKey = address(0);
        b.nonce = bytes32(uint256(2));
        bad.arm(desk, b, _sign(b));
        bytes memory sig = _sign(a);
        vm.startPrank(taker);
        bad.approve(address(desk), type(uint256).max);
        desk.fill(a, sig, _t(a, taker));
        vm.stopPrank();
        assertFalse(bad.reentered());
        assertFalse(desk.used(b.nonce));
        assertEq(bad.balanceOf(address(desk)), 6_000e18);
    }

    // ── the signer's limits ──

    function test_dailyLimit_blocksThenResets() public {
        MakerDesk.Quote memory q = _q(false, address(0), 60 ether);
        bytes memory sig = _sign(q);
        vm.startPrank(taker);
        token.approve(address(desk), type(uint256).max);
        desk.fill(q, sig, _t(q, taker));
        assertEq(desk.leftToday(address(0)), 40 ether);

        q.nonce = bytes32(uint256(2));
        q.deadline = uint64(block.timestamp + 2 days);
        sig = _sign(q);
        vm.expectRevert(MakerDesk.OverLimit.selector);
        desk.fill(q, sig, _t(q, taker));
        vm.warp(block.timestamp + 1 days);
        assertEq(desk.leftToday(address(0)), 100 ether);
        desk.fill(q, sig, _t(q, taker));
        assertEq(desk.leftToday(address(0)), 40 ether);
        vm.stopPrank();
    }

    function test_assetWithoutALimit_cantLeave() public {
        platform.mint(address(desk), 1_000_000e18);
        MakerDesk.Quote memory q = _q(true, address(0), 1);
        q.token = address(platform);
        bytes memory sig = _sign(q);
        vm.prank(taker);
        vm.expectRevert(MakerDesk.OverLimit.selector);
        desk.fill{value: 1}(q, sig, _t(q, taker));
    }

    function test_changingALimitKeepsTodaysCount() public {
        MakerDesk.Quote memory q = _q(false, address(0), 60 ether);
        bytes memory sig = _sign(q);
        vm.startPrank(taker);
        token.approve(address(desk), type(uint256).max);
        desk.fill(q, sig, _t(q, taker));
        vm.stopPrank();
        vm.prank(owner);
        desk.setLimit(address(0), 50 ether);
        assertEq(desk.leftToday(address(0)), 0);
        vm.prank(owner);
        desk.setLimit(address(0), type(uint256).max);
        assertEq(desk.leftToday(address(0)), type(uint256).max - 60 ether);
    }

    // ── the maker's controls ──

    function test_cancel_byOwnerOrSignerOnly() public {
        MakerDesk.Quote memory q = _q(true, address(0), 10 ether);
        bytes memory sig = _sign(q);
        vm.prank(stranger);
        vm.expectRevert(MakerDesk.NotSigner.selector);
        desk.cancel(q.nonce);
        vm.prank(signer);
        desk.cancel(q.nonce);
        vm.prank(taker);
        vm.expectRevert(MakerDesk.QuoteUsed.selector);
        desk.fill{value: 10 ether}(q, sig, _t(q, taker));
    }

    function test_newSignerVoidsOldQuotes_andZeroClosesTheDesk() public {
        MakerDesk.Quote memory q = _q(true, address(0), 10 ether);
        bytes memory sig = _sign(q);
        (address next, uint256 nextKey) = makeAddrAndKey("nextSigner");
        vm.prank(owner);
        desk.setSigner(next);
        vm.prank(taker);
        vm.expectRevert(MakerDesk.BadSignature.selector);
        desk.fill{value: 10 ether}(q, sig, _t(q, taker));

        sig = _signAs(nextKey, q);
        vm.prank(owner);
        desk.setSigner(address(0));
        vm.prank(taker);
        vm.expectRevert(MakerDesk.BadSignature.selector);
        desk.fill{value: 10 ether}(q, sig, _t(q, taker));
        // a broken signature recovers to address(0), which must not pass for "no signer"
        sig = abi.encodePacked(bytes32(0), bytes32(0), uint8(27));
        vm.prank(taker);
        vm.expectRevert(MakerDesk.BadSignature.selector);
        desk.fill{value: 10 ether}(q, sig, _t(q, taker));
    }

    function test_onlyTheOwnerControlsTheDesk() public {
        address[3] memory others = [signer, taker, stranger];
        for (uint256 i; i < 3; i++) {
            vm.startPrank(others[i]);
            vm.expectRevert(MakerDesk.NotOwner.selector);
            desk.withdraw(address(0), 1, others[i]);
            vm.expectRevert(MakerDesk.NotOwner.selector);
            desk.setLimit(address(0), type(uint256).max);
            vm.expectRevert(MakerDesk.NotOwner.selector);
            desk.setSigner(others[i]);
            vm.stopPrank();
        }
        vm.startPrank(owner);
        desk.withdraw(address(0), 500 ether, owner);
        desk.withdraw(address(token), 50_000e18, owner);
        vm.stopPrank();
        assertEq(owner.balance, 500 ether);
        assertEq(token.balanceOf(owner), 50_000e18);
    }

    /// Whatever the amounts, value is only moved: the desk, the taker and the vault add up to what they had.
    function testFuzz_valueIsConserved(uint256 amount, uint256 price, bool deskSells) public {
        amount = bound(amount, 1, 10_000e18);
        price = bound(price, 1, 100 ether);
        MakerDesk.Quote memory q = _q(deskSells, address(0), price);
        q.amount = amount;
        bytes memory sig = _sign(q);
        uint256 hype = address(desk).balance + taker.balance + address(vault).balance;
        uint256 toks = token.balanceOf(address(desk)) + token.balanceOf(taker);
        vm.startPrank(taker);
        token.approve(address(desk), amount);
        desk.fill{value: deskSells ? price : 0}(q, sig, _t(q, taker));
        vm.stopPrank();
        assertEq(address(desk).balance + taker.balance + address(vault).balance, hype);
        assertEq(token.balanceOf(address(desk)) + token.balanceOf(taker), toks);
        assertEq(address(vault).balance, price * 200 / 10_000);
        _escrowEmpty();
    }
}

interface IERC20Live {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

/// @notice A MakerDesk on the live Elysium escrow and a real Montra token, on a fork of Elysium mainnet.
///         Skipped unless ELYSIUM_RPC is set:
///         ELYSIUM_RPC=https://rpc.elysium.kinetiq.xyz forge test --match-contract MakerDeskLive -vv
contract MakerDeskLiveTest is Test {
    OtcEscrow constant ESCROW = OtcEscrow(0xe9086b63D3580D2178332A35036C160c2395C107);
    address constant VAULT = 0x4D3c0b5F8E7DBbf8B6036e3826684fdd17B8ee60;
    address constant OMBR = 0x6e50368e79439d13dEcc03206736FEB89f4436C9;
    /// a Montra launch (LiquidV)
    address constant TOKEN = 0xd12609Ddb1CD18280C7C14fB2CB5091CFEa37f2D;

    function test_live_bothDirections_andTheHolderDiscount() public {
        string memory rpc = vm.envOr("ELYSIUM_RPC", string(""));
        if (bytes(rpc).length == 0) return;
        vm.createSelectFork(rpc);
        assertEq(block.chainid, 99901);
        (address signer, uint256 key) = makeAddrAndKey("hotSigner");
        address taker = makeAddr("taker");
        MakerDesk desk = new MakerDesk(ESCROW, address(this), signer);
        desk.setLimit(TOKEN, 1_000_000e18);
        desk.setLimit(address(0), 100 ether);
        deal(TOKEN, address(desk), 1_000_000e18);
        vm.deal(address(desk), 100 ether);
        vm.deal(taker, 100 ether);
        uint256 vault0 = VAULT.balance;

        MakerDesk.Quote memory q = MakerDesk.Quote(
            address(0), true, TOKEN, 400_000e18, address(0), 10 ether, uint64(block.timestamp + 60), bytes32(0)
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(key, desk.quoteDigest(q));
        vm.prank(taker);
        uint256 gas0 = gasleft();
        desk.fill{value: 10 ether}(q, abi.encodePacked(r, s, v), MakerDesk.Take(taker, address(0), ""));
        emit log_named_uint("gas, taker buys", gas0 - gasleft());
        assertEq(IERC20Live(TOKEN).balanceOf(taker), 400_000e18);
        assertEq(VAULT.balance - vault0, 0.2 ether);

        // the desk now holds enough $OMBR: the taker who sells back pays 1.5%
        (address dToken, uint256 dMin) = ESCROW.discountConfig();
        assertEq(dToken, OMBR);
        deal(OMBR, address(desk), dMin);
        q.deskSells = false;
        q.nonce = bytes32(uint256(1));
        (v, r, s) = vm.sign(key, desk.quoteDigest(q));
        vm.startPrank(taker);
        IERC20Live(TOKEN).approve(address(desk), q.amount);
        desk.fill(q, abi.encodePacked(r, s, v), MakerDesk.Take(taker, address(0), ""));
        vm.stopPrank();
        assertEq(taker.balance, 99.85 ether);
        assertEq(IERC20Live(TOKEN).balanceOf(address(desk)), 1_000_000e18);
    }
}
