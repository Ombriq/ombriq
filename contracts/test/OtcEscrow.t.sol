// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {OtcEscrow} from "../src/OtcEscrow.sol";
import {BuyBurnVault} from "../src/BuyBurnVault.sol";
import {MockToken, FeeOnTransferToken, EthRejecter, ReturnBomb} from "./mocks/Mocks.sol";

contract OtcEscrowTest is Test {
    OtcEscrow esc;
    MockToken kntq;
    MockToken stock;
    MockToken platform;

    address constant DEAD = 0x000000000000000000000000000000000000dEaD;
    address buyer = makeAddr("buyer");
    address treasury = makeAddr("treasury");
    address payout = makeAddr("freshPayout");
    address ref = makeAddr("referrer");
    address relayer = makeAddr("relayer");
    uint256 sellerPk = 0xA11CE;
    address seller;

    event FeeBurned(bytes32 indexed dealId, uint256 amount);

    function setUp() public {
        vm.warp(1_800_000_000);
        vm.chainId(99901);
        seller = vm.addr(sellerPk);
        kntq = new MockToken("Kinetiq", "KNTQ", 18);
        stock = new MockToken("NVIDIA xStock", "wNVDAx", 18);
        platform = new MockToken("Platform", "PLAT", 18);
        esc = new OtcEscrow("Ombriq", address(kntq), treasury, address(platform));

        stock.mint(seller, 1_000_000e18);
        kntq.mint(buyer, 10_000_000e18);
        platform.mint(buyer, 100_000_000e18);
        vm.deal(buyer, 1_000 ether);
        vm.prank(seller);
        stock.approve(address(esc), type(uint256).max);
        vm.startPrank(buyer);
        kntq.approve(address(esc), type(uint256).max);
        platform.approve(address(esc), type(uint256).max);
        vm.stopPrank();
    }

    function _terms(address payToken, uint256 price) internal view returns (OtcEscrow.Terms memory t) {
        t = OtcEscrow.Terms({
            buyer: buyer,
            seller: seller,
            token: address(stock),
            amount: 100e18,
            payToken: payToken,
            price: price,
            sellerPayout: payout,
            referrer: address(0),
            relayerFee: 0,
            deadline: uint64(block.timestamp + 1 hours),
            salt: bytes32(0)
        });
    }

    function _noPermit() internal pure returns (OtcEscrow.Permit memory p) {}

    function _depositSig(OtcEscrow.Terms memory t, address relayer_) internal view returns (bytes memory) {
        bytes32 structHash = keccak256(abi.encode(keccak256("Deposit(bytes32 dealId,address relayer)"), esc.dealId(t), relayer_));
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", esc.DOMAIN_SEPARATOR(), structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(sellerPk, digest);
        return abi.encodePacked(r, s, v);
    }

    // ───────────────────────── deploy checks ─────────────────────────

    function test_constructor_rejectsBadConfig() public {
        vm.expectRevert(OtcEscrow.BadTerms.selector);
        new OtcEscrow("", address(kntq), treasury, address(platform));
        vm.expectRevert(OtcEscrow.BadTerms.selector);
        new OtcEscrow("Ombriq", address(0), treasury, address(platform));
        vm.expectRevert(OtcEscrow.BadTerms.selector);
        new OtcEscrow("Ombriq", address(kntq), address(0), address(platform));
        vm.expectRevert(OtcEscrow.BadTerms.selector);
        new OtcEscrow("Ombriq", address(kntq), treasury, address(kntq));
        vm.expectRevert(OtcEscrow.BadTerms.selector);
        new OtcEscrow("Ombriq", address(kntq), treasury, makeAddr("eoa"));
    }

    function test_domain_usesNameAndChain() public view {
        bytes32 expected = keccak256(
            abi.encode(
                keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"),
                keccak256("Ombriq"),
                keccak256("1"),
                uint256(99901),
                address(esc)
            )
        );
        assertEq(esc.DOMAIN_SEPARATOR(), expected);
        assertEq(esc.nameHash(), keccak256("Ombriq"));
    }

    // ───────────────────────── happy paths ─────────────────────────

    function test_kntq_buyerFirst_settles() public {
        OtcEscrow.Terms memory t = _terms(address(kntq), 5_000e18); // flat 2%
        vm.prank(buyer);
        esc.depositPayment(t);
        vm.prank(seller);
        esc.depositTokens(t);

        assertEq(stock.balanceOf(buyer), 100e18);
        assertEq(kntq.balanceOf(treasury), 100e18);
        assertEq(kntq.balanceOf(payout), 4_900e18);
        (OtcEscrow.Status s,,,) = esc.deals(esc.dealId(t));
        assertEq(uint8(s), uint8(OtcEscrow.Status.Settled));
    }

    function test_flatFees() public view {
        assertEq(esc.feeBps(address(kntq), 1), 200);
        assertEq(esc.feeBps(address(kntq), 10_000_000e18), 200);
        assertEq(esc.feeBps(address(0), 1 ether), 200);
        assertEq(esc.feeBps(address(0), 100_000 ether), 200);
        assertEq(esc.feeBps(address(platform), 1e18), 150);
    }

    function test_hype_sellerFirst_withReferrer() public {
        OtcEscrow.Terms memory t = _terms(address(0), 40 ether);
        t.referrer = ref;
        vm.prank(seller);
        esc.depositTokens(t);
        vm.prank(buyer);
        esc.depositPayment{value: 40 ether}(t);

        uint256 fee = 0.8 ether; // 2%
        assertEq(ref.balance, fee / 2);
        assertEq(treasury.balance, fee / 2);
        assertEq(payout.balance, 40 ether - fee);
        assertEq(stock.balanceOf(buyer), 100e18);
    }

    function test_platformToken_feeBurned() public {
        OtcEscrow.Terms memory t = _terms(address(platform), 1_000_000e18); // 1.5% = 15,000
        bytes32 id = esc.dealId(t);
        vm.prank(buyer);
        esc.depositPayment(t);
        vm.expectEmit(true, false, false, true, address(esc));
        emit FeeBurned(id, 15_000e18);
        vm.prank(seller);
        esc.depositTokens(t);
        assertEq(platform.balanceOf(DEAD), 15_000e18);
        assertEq(platform.balanceOf(treasury), 0);
        assertEq(platform.balanceOf(payout), 985_000e18);
    }

    function test_platformToken_withReferrer_halfBurned() public {
        OtcEscrow.Terms memory t = _terms(address(platform), 1_000_000e18);
        t.referrer = ref;
        vm.prank(buyer);
        esc.depositPayment(t);
        vm.prank(seller);
        esc.depositTokens(t);
        assertEq(platform.balanceOf(DEAD), 7_500e18);
        assertEq(platform.balanceOf(ref), 7_500e18);
    }

    function test_eoaFeeRecipient_noDiscount() public {
        (address d,) = esc.discountConfig();
        assertEq(d, address(0));
        (uint256 p,,) = esc.quoteSettlement(_terms(address(kntq), 5_000e18));
        assertEq(p, 100e18);
    }

    /// Vault deployed before the token is wired in; the discount switches on once the vault learns the token.
    function test_holderDiscount_pluggedInLater() public {
        address owner = makeAddr("multisig");
        BuyBurnVault vault = new BuyBurnVault(address(kntq), owner, owner);
        OtcEscrow e = new OtcEscrow("Ombriq", address(kntq), address(vault), address(platform));
        vm.prank(seller);
        stock.approve(address(e), type(uint256).max);
        vm.prank(buyer);
        kntq.approve(address(e), type(uint256).max);

        address holder = makeAddr("holder");
        kntq.mint(holder, 10_000e18);
        vm.prank(holder);
        kntq.approve(address(e), type(uint256).max);

        OtcEscrow.Terms memory t = _terms(address(kntq), 5_000e18); // 2%
        t.buyer = holder;
        platform.mint(holder, 10_000e18);
        (uint256 p,,) = e.quoteSettlement(t);
        assertEq(p, 100e18, "no token set yet: no discount");

        vm.prank(owner);
        vault.setPlatformToken(address(platform), 10_001e18);
        (p,,) = e.quoteSettlement(t);
        assertEq(p, 100e18, "below threshold: no discount");

        platform.mint(holder, 1e18);
        vm.prank(holder);
        e.depositPayment(t);
        vm.prank(seller);
        e.depositTokens(t);
        assertEq(kntq.balanceOf(address(vault)), 75e18); // 1.5%
        assertEq(kntq.balanceOf(payout), 4_925e18);

        vm.prank(owner);
        vm.expectRevert(BuyBurnVault.TokenAlreadySet.selector);
        vault.setPlatformToken(address(stock), 1);
    }

    /// Deals paid in the platform token never get the holder discount (their fee is already lower and burned).
    function test_platformToken_noHolderDiscount() public {
        address owner = makeAddr("multisig");
        BuyBurnVault vault = new BuyBurnVault(address(kntq), owner, owner);
        OtcEscrow e = new OtcEscrow("Ombriq", address(kntq), address(vault), address(platform));
        vm.prank(owner);
        vault.setPlatformToken(address(platform), 1e18);
        (uint256 p,,) = e.quoteSettlement(_terms(address(platform), 1_000e18));
        assertEq(p, 15e18);
    }

    function test_ghostDeposit_viaRelayer_withPermit() public {
        // fresh ghost wallet holds the tokens, has zero HYPE and no approval
        uint256 ghostPk = 0xB0B;
        address ghost = vm.addr(ghostPk);
        stock.mint(ghost, 100e18);

        OtcEscrow.Terms memory t = _terms(address(kntq), 20_000e18); // 2%
        t.seller = ghost;
        t.relayerFee = 5e18;

        uint256 dl = block.timestamp + 1 hours;
        bytes32 permitHash = keccak256(
            abi.encodePacked(
                "\x19\x01",
                stock.DOMAIN_SEPARATOR(),
                keccak256(
                    abi.encode(
                        keccak256("Permit(address owner,address spender,uint256 value,uint256 nonce,uint256 deadline)"),
                        ghost,
                        address(esc),
                        t.amount,
                        0,
                        dl
                    )
                )
            )
        );
        (uint8 pv, bytes32 pr, bytes32 ps) = vm.sign(ghostPk, permitHash);

        bytes32 depHash = keccak256(
            abi.encodePacked(
                "\x19\x01",
                esc.DOMAIN_SEPARATOR(),
                keccak256(abi.encode(keccak256("Deposit(bytes32 dealId,address relayer)"), esc.dealId(t), relayer))
            )
        );
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(ghostPk, depHash);

        vm.prank(buyer);
        esc.depositPayment(t);
        vm.prank(relayer);
        esc.depositTokensFor(t, OtcEscrow.Permit(dl, pv, pr, ps), abi.encodePacked(r, s, v));

        assertEq(ghost.balance, 0);
        assertEq(stock.balanceOf(buyer), 100e18);
        assertEq(kntq.balanceOf(relayer), 5e18);
        assertEq(kntq.balanceOf(treasury), 400e18);
        assertEq(kntq.balanceOf(payout), 20_000e18 - 400e18 - 5e18);
    }

    function test_relayerFee_returnedToSeller_whenNoRelayer() public {
        OtcEscrow.Terms memory t = _terms(address(kntq), 5_000e18);
        t.relayerFee = 5e18;
        vm.prank(buyer);
        esc.depositPayment(t);
        vm.prank(seller);
        esc.depositTokens(t);
        assertEq(kntq.balanceOf(payout), 4_900e18);
    }

    // ───────────────────────── refunds ─────────────────────────

    function test_refund_afterDeadline() public {
        OtcEscrow.Terms memory t = _terms(address(0), 1 ether);
        vm.prank(buyer);
        esc.depositPayment{value: 1 ether}(t);
        uint256 bal = buyer.balance;

        vm.expectRevert(OtcEscrow.NotExpired.selector);
        esc.refund(t);

        vm.warp(t.deadline);
        esc.refund(t); // anyone can call
        assertEq(buyer.balance, bal + 1 ether);

        vm.prank(seller);
        vm.expectRevert(OtcEscrow.Expired.selector);
        esc.depositTokens(t);
    }

    function test_refund_frozenSeller_doesNotBlockBuyer() public {
        OtcEscrow.Terms memory t = _terms(address(kntq), 5_000e18);
        vm.prank(seller);
        esc.depositTokens(t);
        stock.setFrozen(seller, true);

        vm.warp(t.deadline);
        esc.refund(t); // seller refund fails, deal stays Open
        (OtcEscrow.Status s,, bool sellerFunded,) = esc.deals(esc.dealId(t));
        assertEq(uint8(s), uint8(OtcEscrow.Status.Open));
        assertTrue(sellerFunded);

        stock.setFrozen(seller, false);
        esc.refund(t);
        assertEq(stock.balanceOf(seller), 1_000_000e18);
    }

    function test_hypeRejectingPayout_isCredited() public {
        EthRejecter rej = new EthRejecter();
        OtcEscrow.Terms memory t = _terms(address(0), 1 ether);
        t.sellerPayout = address(rej);
        vm.prank(seller);
        esc.depositTokens(t);
        vm.prank(buyer);
        esc.depositPayment{value: 1 ether}(t);

        assertEq(stock.balanceOf(buyer), 100e18); // settlement still went through
        assertEq(esc.owedNative(address(rej)), 0.98 ether);

        vm.prank(address(rej));
        vm.expectRevert(OtcEscrow.TransferFailed.selector);
        esc.withdraw();
        vm.expectRevert(OtcEscrow.NothingOwed.selector);
        esc.withdraw();
    }

    // ───────────────────────── griefing and economics ─────────────────────────

    function test_returnBombRecipients_cantBlockSettlement() public {
        ReturnBomb bomb = new ReturnBomb();
        OtcEscrow.Terms memory t = _terms(address(0), 1 ether);
        t.referrer = address(bomb);
        t.sellerPayout = address(bomb);
        vm.prank(seller);
        esc.depositTokens(t);
        vm.prank(buyer);
        esc.depositPayment{value: 1 ether, gas: 400_000}(t);
        assertEq(stock.balanceOf(buyer), 100e18);
        (OtcEscrow.Status s,,,) = esc.deals(esc.dealId(t));
        assertEq(uint8(s), uint8(OtcEscrow.Status.Settled));
    }

    /// Documented economic limit: the referrer is part of the terms, so a party can name its own
    /// second wallet and take back half the fee. The protocol share halves; nobody else loses.
    function test_selfReferral_halvesProtocolFee_only() public {
        OtcEscrow.Terms memory t = _terms(address(kntq), 5_000e18); // 2% = 100 KNTQ
        t.referrer = buyer;
        uint256 before = kntq.balanceOf(buyer);
        vm.prank(buyer);
        esc.depositPayment(t);
        vm.prank(seller);
        esc.depositTokens(t);
        assertEq(kntq.balanceOf(treasury), 50e18, "protocol keeps half");
        assertEq(before - kntq.balanceOf(buyer), 5_000e18 - 50e18, "buyer got half the fee back");
        assertEq(kntq.balanceOf(payout), 4_900e18, "seller unaffected");
    }

    function test_refund_ignoresBombReferrer() public {
        ReturnBomb bomb = new ReturnBomb();
        OtcEscrow.Terms memory t = _terms(address(0), 1 ether);
        t.referrer = address(bomb);
        vm.prank(buyer);
        esc.depositPayment{value: 1 ether}(t);
        vm.warp(t.deadline);
        esc.refund(t);
        assertEq(buyer.balance, 1_000 ether);
    }

    // ───────────────────────── rejections ─────────────────────────

    function test_onlyBuyer_onlySeller() public {
        OtcEscrow.Terms memory t = _terms(address(kntq), 5_000e18);
        vm.expectRevert(OtcEscrow.NotBuyer.selector);
        esc.depositPayment(t);
        vm.expectRevert(OtcEscrow.NotSeller.selector);
        esc.depositTokens(t);
    }

    function test_doubleDeposit_reverts() public {
        OtcEscrow.Terms memory t = _terms(address(kntq), 5_000e18);
        vm.startPrank(buyer);
        esc.depositPayment(t);
        vm.expectRevert(OtcEscrow.AlreadyFunded.selector);
        esc.depositPayment(t);
        vm.stopPrank();
    }

    function test_wrongHypeValue_reverts() public {
        OtcEscrow.Terms memory t = _terms(address(0), 1 ether);
        vm.prank(buyer);
        vm.expectRevert(OtcEscrow.BadValue.selector);
        esc.depositPayment{value: 0.5 ether}(t);

        t = _terms(address(kntq), 5_000e18);
        vm.prank(buyer);
        vm.expectRevert(OtcEscrow.BadValue.selector);
        esc.depositPayment{value: 1}(t);
    }

    function test_feeOnTransfer_reverts() public {
        FeeOnTransferToken tax = new FeeOnTransferToken();
        tax.mint(seller, 100e18);
        OtcEscrow.Terms memory t = _terms(address(kntq), 5_000e18);
        t.token = address(tax);
        vm.startPrank(seller);
        tax.approve(address(esc), type(uint256).max);
        vm.expectRevert(OtcEscrow.FeeOnTransfer.selector);
        esc.depositTokens(t);
        vm.stopPrank();
    }

    function test_badTerms_revert() public {
        OtcEscrow.Terms memory t = _terms(address(stock), 5_000e18); // payToken not HYPE/KNTQ/platform
        vm.prank(buyer);
        vm.expectRevert(OtcEscrow.BadTerms.selector);
        esc.depositPayment(t);

        t = _terms(address(kntq), 5_000e18);
        t.relayerFee = 4_900e18; // would eat all proceeds
        vm.prank(buyer);
        vm.expectRevert(OtcEscrow.BadTerms.selector);
        esc.depositPayment(t);

        t = _terms(address(kntq), 5_000e18);
        t.token = address(kntq); // selling the pay token for itself
        vm.prank(buyer);
        vm.expectRevert(OtcEscrow.BadTerms.selector);
        esc.depositPayment(t);
    }

    /// KNTQ itself can be sold OTC, paid in HYPE.
    function test_kntqBlock_paidInHype() public {
        kntq.mint(seller, 1_000e18);
        vm.prank(seller);
        kntq.approve(address(esc), type(uint256).max);
        OtcEscrow.Terms memory t = _terms(address(0), 10 ether);
        t.token = address(kntq);
        t.amount = 1_000e18;
        vm.prank(seller);
        esc.depositTokens(t);
        vm.prank(buyer);
        esc.depositPayment{value: 10 ether}(t);
        assertEq(kntq.balanceOf(buyer), 10_000_000e18 + 1_000e18);
    }

    function test_relayerSig_boundToRelayer() public {
        OtcEscrow.Terms memory t = _terms(address(kntq), 5_000e18);
        bytes memory sig = _depositSig(t, relayer);
        vm.prank(makeAddr("thief"));
        vm.expectRevert(OtcEscrow.BadSignature.selector);
        esc.depositTokensFor(t, _noPermit(), sig);
    }

    function test_changedTerms_isDifferentDeal() public {
        OtcEscrow.Terms memory t = _terms(address(kntq), 5_000e18);
        vm.prank(buyer);
        esc.depositPayment(t);
        t.price = 1e18; // seller can't settle at a different price
        vm.prank(seller);
        esc.depositTokens(t);
        assertEq(stock.balanceOf(buyer), 0);
    }

    // ───────────────────────── fuzz ─────────────────────────

    function testFuzz_conservation(uint256 price, bool withRef, uint8 payKind) public {
        price = bound(price, 1e6, 5_000_000e18);
        address pay = payKind % 2 == 0 ? address(kntq) : address(platform);
        MockToken p = MockToken(pay);
        OtcEscrow.Terms memory t = _terms(pay, price);
        if (withRef) t.referrer = ref;
        uint256 before = p.balanceOf(buyer);
        vm.prank(buyer);
        esc.depositPayment(t);
        vm.prank(seller);
        esc.depositTokens(t);

        uint256 paidOut = p.balanceOf(payout) + p.balanceOf(treasury) + p.balanceOf(ref) + p.balanceOf(DEAD);
        assertEq(paidOut, price);
        assertEq(before - p.balanceOf(buyer), price);
        assertEq(p.balanceOf(address(esc)), 0);
        assertLe(p.balanceOf(treasury) + p.balanceOf(ref) + p.balanceOf(DEAD), price * 250 / 10_000);
    }
}
