// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {BuyBurnVault, ISwapAdapter} from "../src/BuyBurnVault.sol";
import {OtcEscrow} from "../src/OtcEscrow.sol";
import {MockToken} from "./mocks/Mocks.sol";

/// Fixed-rate adapter: mints `rate` platform tokens (wei) per unit of input (wei) to the recipient.
contract MockAdapter is ISwapAdapter {
    MockToken public immutable plat;
    uint256 public immutable rate;

    constructor(MockToken p, uint256 r) {
        plat = p;
        rate = r;
    }

    function swap(address tokenIn, uint256 amountIn, address, uint256, address recipient) external payable {
        if (tokenIn == address(0)) require(msg.value == amountIn, "value");
        else MockToken(tokenIn).transferFrom(msg.sender, address(this), amountIn);
        plat.mint(recipient, amountIn * rate);
    }
}

contract BuyBurnVaultTest is Test {
    BuyBurnVault vault;
    MockToken kntq;
    MockToken plat;
    address owner = makeAddr("multisig");
    address keeper = makeAddr("keeper");
    address constant DEAD = 0x000000000000000000000000000000000000dEaD;

    function setUp() public {
        kntq = new MockToken("Kinetiq", "KNTQ", 18);
        plat = new MockToken("Platform", "PLAT", 18);
        vault = new BuyBurnVault(address(kntq), owner, keeper);
        vm.deal(address(vault), 10 ether);
        kntq.mint(address(vault), 1_000e18);
    }

    function _withAdapter(uint256 rate) internal returns (MockAdapter a) {
        a = new MockAdapter(plat, rate);
        vm.startPrank(owner);
        vault.setPlatformToken(address(plat), 0);
        vault.queueAdapter(a);
        vm.warp(block.timestamp + 2 days);
        vault.applyAdapter();
        vm.stopPrank();
    }

    function test_constructor_rejectsZero() public {
        vm.expectRevert(BuyBurnVault.BadAsset.selector);
        new BuyBurnVault(address(0), owner, keeper);
        vm.expectRevert(BuyBurnVault.BadAsset.selector);
        new BuyBurnVault(address(kntq), address(0), keeper);
    }

    function test_beforeTokenSet_feesAccumulate_noBurns() public {
        (uint256 hype, uint256 quote) = vault.balances();
        assertEq(hype, 10 ether);
        assertEq(quote, 1_000e18);
        vm.prank(keeper);
        vm.expectRevert(BuyBurnVault.TokenNotSet.selector);
        vault.burnViaAdapter(address(0), 1 ether, 1);
        (address d, uint256 m) = vault.discountConfig();
        assertEq(d, address(0));
        assertEq(m, 0);
    }

    function test_twoStepOwnership() public {
        address next = makeAddr("next");
        vm.prank(owner);
        vault.transferOwnership(next);
        assertEq(vault.owner(), owner);
        vm.expectRevert(BuyBurnVault.NotOwner.selector);
        vault.acceptOwnership();
        vm.prank(next);
        vault.acceptOwnership();
        assertEq(vault.owner(), next);
        assertEq(vault.pendingOwner(), address(0));
    }

    function test_setPlatformToken_onlyOwner_once() public {
        vm.prank(keeper);
        vm.expectRevert(BuyBurnVault.NotOwner.selector);
        vault.setPlatformToken(address(plat), 1);

        vm.startPrank(owner);
        vm.expectRevert(BuyBurnVault.BadAsset.selector);
        vault.setPlatformToken(address(kntq), 1);
        vm.expectRevert(BuyBurnVault.BadAsset.selector);
        vault.setPlatformToken(makeAddr("eoa"), 1);
        vault.setPlatformToken(address(plat), 1_000_000e18);
        vm.expectRevert(BuyBurnVault.TokenAlreadySet.selector);
        vault.setPlatformToken(address(plat), 1);
        vm.stopPrank();

        (address d, uint256 m) = vault.discountConfig();
        assertEq(d, address(plat));
        assertEq(m, 1_000_000e18);
    }

    function test_onlyKeeper() public {
        _withAdapter(1);
        vm.prank(makeAddr("rando"));
        vm.expectRevert(BuyBurnVault.NotKeeper.selector);
        vault.burnViaAdapter(address(0), 1 ether, 1);
    }

    function test_adapter_timelock_and_burn_hype() public {
        MockAdapter a = new MockAdapter(plat, 1_000);
        vm.startPrank(owner);
        vault.setPlatformToken(address(plat), 0);
        vault.queueAdapter(a);
        vm.expectRevert(BuyBurnVault.TooEarly.selector);
        vault.applyAdapter();
        vm.warp(block.timestamp + 2 days);
        vault.applyAdapter();
        vm.stopPrank();

        vm.prank(keeper);
        vault.burnViaAdapter(address(0), 1 ether, 1_000 ether);
        assertEq(plat.balanceOf(DEAD), 1_000 ether);
        assertEq(address(vault).balance, 9 ether);
        assertEq(vault.totalBurned(), 1_000 ether);
    }

    function test_burn_kntq_resetsApproval() public {
        MockAdapter a = _withAdapter(2);
        vm.prank(keeper);
        vault.burnViaAdapter(address(kntq), 500e18, 1_000e18);
        assertEq(plat.balanceOf(DEAD), 1_000e18);
        assertEq(kntq.balanceOf(address(vault)), 500e18);
        assertEq(kntq.allowance(address(vault), address(a)), 0);
    }

    function test_rejectsOtherAssets() public {
        _withAdapter(1);
        vm.prank(keeper);
        vm.expectRevert(BuyBurnVault.BadAsset.selector);
        vault.burnViaAdapter(address(plat), 1, 1);
    }

    function test_adapter_shortchange_reverts() public {
        _withAdapter(1); // returns far less than promised
        vm.prank(keeper);
        vm.expectRevert(BuyBurnVault.InsufficientBurn.selector);
        vault.burnViaAdapter(address(0), 1 ether, 1_000 ether);
    }

    function test_noAdapter_reverts() public {
        vm.prank(owner);
        vault.setPlatformToken(address(plat), 0);
        vm.prank(keeper);
        vm.expectRevert(BuyBurnVault.NoAdapter.selector);
        vault.burnViaAdapter(address(kntq), 1e18, 1);
    }

    /// End to end: escrow fees (HYPE and KNTQ) land in the vault and get burned.
    function test_escrowFees_flowIntoVault() public {
        _withAdapter(1_000);
        OtcEscrow esc = new OtcEscrow("Ombriq", address(kntq), address(vault), address(plat));
        MockToken stock = new MockToken("NVIDIA xStock", "wNVDAx", 18);

        address buyer = makeAddr("buyer");
        address seller = makeAddr("seller");
        stock.mint(seller, 1e18);
        vm.deal(buyer, 1 ether);
        vm.prank(seller);
        stock.approve(address(esc), 1e18);

        OtcEscrow.Terms memory t = OtcEscrow.Terms({
            buyer: buyer,
            seller: seller,
            token: address(stock),
            amount: 1e18,
            payToken: address(0),
            price: 1 ether,
            sellerPayout: seller,
            referrer: address(0),
            relayerFee: 0,
            deadline: uint64(block.timestamp + 1 hours),
            salt: 0
        });
        vm.prank(seller);
        esc.depositTokens(t);
        vm.prank(buyer);
        esc.depositPayment{value: 1 ether}(t);

        assertEq(address(vault).balance, 10 ether + 0.02 ether);
        vm.prank(keeper);
        vault.burnViaAdapter(address(0), 0.02 ether, 20 ether);
        assertEq(plat.balanceOf(DEAD), 20 ether);
    }
}
