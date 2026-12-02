// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {BuyBurnVault, ISwapAdapter} from "../src/BuyBurnVault.sol";
import {OtcEscrow} from "../src/OtcEscrow.sol";
import {MontraBurnAdapter, ILaunchRouter, PoolKey} from "../src/MontraBurnAdapter.sol";

interface IRegistry {
    function get(bytes32 key) external view returns (address);
    function isKnownHook(address hook) external view returns (bool);
}

interface ILens {
    function tokenView(address token) external view returns (PoolKey memory key);
}

interface IERC20View {
    function balanceOf(address) external view returns (uint256);
}

/// @notice The burn route against the real Montra contracts on a fork of Elysium mainnet: the registry, the lens,
///         the LaunchRouter and live launch pools (one HYPE-paired, one KNTQ-paired).
///         Skipped unless ELYSIUM_RPC is set:
///         ELYSIUM_RPC=https://rpc.elysium.kinetiq.xyz forge test --match-contract LiveFork -vv
contract LiveForkTest is Test {
    IRegistry constant REGISTRY = IRegistry(0xF1E2FA75422F889e565F3142bdbf60B28dce2aa7);
    address constant KNTQ = 0xe45a355d9e9cAd2aD85F2d03E3eE3102A036acF0;
    /// a HYPE-paired Montra launch (LiquidV) and a KNTQ-paired one (MONTRA), standing in for the platform token
    address constant HYPE_PAIRED = 0xd12609Ddb1CD18280C7C14fB2CB5091CFEa37f2D;
    address constant KNTQ_PAIRED = 0x063F7Cc5339f92a5FD7BaF3D22233044FdA1F327;
    address constant DEAD = 0x000000000000000000000000000000000000dEaD;

    bool live;
    address owner = makeAddr("safe");

    function setUp() public {
        string memory rpc = vm.envOr("ELYSIUM_RPC", string(""));
        if (bytes(rpc).length == 0) return;
        vm.createSelectFork(rpc);
        live = true;
        assertEq(block.chainid, 99901);
    }

    function _deploy(address token) internal returns (BuyBurnVault vault, MontraBurnAdapter adapter) {
        ILaunchRouter router = ILaunchRouter(REGISTRY.get("router"));
        PoolKey memory key = ILens(REGISTRY.get("lens")).tokenView(token);
        assertTrue(REGISTRY.isKnownHook(key.hooks), "a Montra pool");
        address pair = key.currency0 == token ? key.currency1 : key.currency0;

        MontraBurnAdapter.Hop[] memory one = new MontraBurnAdapter.Hop[](1);
        one[0] = MontraBurnAdapter.Hop({key: key, zeroForOne: key.currency0 == pair});
        MontraBurnAdapter.Hop[] memory none = new MontraBurnAdapter.Hop[](0);

        vault = new BuyBurnVault(KNTQ, owner, owner);
        (MontraBurnAdapter.Hop[] memory h, MontraBurnAdapter.Hop[] memory q) = pair == address(0) ? (one, none) : (none, one);
        adapter = new MontraBurnAdapter(router, address(vault), token, KNTQ, h, q);
        vm.startPrank(owner);
        vault.setPlatformToken(token, 0);
        vault.queueAdapter(ISwapAdapter(address(adapter)));
        vm.warp(block.timestamp + 2 days + 1);
        vault.applyAdapter();
        vm.stopPrank();
    }

    function test_burnHype_throughMontraPool() public {
        if (!live) return;
        (BuyBurnVault vault,) = _deploy(HYPE_PAIRED);
        vm.deal(address(vault), 1 ether);
        uint256 before = IERC20View(HYPE_PAIRED).balanceOf(DEAD);
        vm.prank(owner);
        vault.burnViaAdapter(address(0), 0.1 ether, 1);
        uint256 burned = IERC20View(HYPE_PAIRED).balanceOf(DEAD) - before;
        assertGt(burned, 0, "tokens reached the burn address");
        assertEq(vault.totalBurned(), burned);
        assertEq(address(vault).balance, 0.9 ether);
    }

    function test_burnKntq_throughMontraPool() public {
        if (!live) return;
        (BuyBurnVault vault, MontraBurnAdapter adapter) = _deploy(KNTQ_PAIRED);
        deal(KNTQ, address(vault), 100e18);
        uint256 before = IERC20View(KNTQ_PAIRED).balanceOf(DEAD);
        vm.prank(owner);
        vault.burnViaAdapter(KNTQ, 10e18, 1);
        assertGt(IERC20View(KNTQ_PAIRED).balanceOf(DEAD) - before, 0);
        assertEq(IERC20View(KNTQ).balanceOf(address(vault)), 90e18);
        assertEq(IERC20View(KNTQ).balanceOf(address(adapter)), 0, "adapter keeps nothing");
    }

    function test_minOut_protectsTheVault() public {
        if (!live) return;
        (BuyBurnVault vault,) = _deploy(HYPE_PAIRED);
        vm.deal(address(vault), 1 ether);
        vm.prank(owner);
        vm.expectRevert(); // the router's TooLittleReceived
        vault.burnViaAdapter(address(0), 0.1 ether, type(uint128).max);
    }

    /// A stock-token block paid in KNTQ, settled on the fork with the real wNVDAx and KNTQ contracts.
    function test_escrow_realTokens() public {
        if (!live) return;
        address wNVDAx = 0x11265018bF2d5a99fb71EFaE73aD670203C1dF44;
        BuyBurnVault vault = new BuyBurnVault(KNTQ, owner, owner);
        OtcEscrow esc = new OtcEscrow("Ombriq", KNTQ, address(vault), HYPE_PAIRED);
        address buyer = makeAddr("buyer");
        address seller = makeAddr("seller");
        deal(wNVDAx, seller, 10e18);
        deal(KNTQ, buyer, 5_000e18);
        vm.prank(seller);
        (bool ok,) = wNVDAx.call(abi.encodeWithSignature("approve(address,uint256)", address(esc), 10e18));
        assertTrue(ok);
        vm.prank(buyer);
        (ok,) = KNTQ.call(abi.encodeWithSignature("approve(address,uint256)", address(esc), 5_000e18));
        assertTrue(ok);

        OtcEscrow.Terms memory t = OtcEscrow.Terms({
            buyer: buyer,
            seller: seller,
            token: wNVDAx,
            amount: 10e18,
            payToken: KNTQ,
            price: 5_000e18,
            sellerPayout: seller,
            referrer: address(0),
            relayerFee: 0,
            deadline: uint64(block.timestamp + 1 hours),
            salt: 0
        });
        vm.prank(buyer);
        esc.depositPayment(t);
        vm.prank(seller);
        esc.depositTokens(t);
        assertEq(IERC20View(wNVDAx).balanceOf(buyer), 10e18);
        assertEq(IERC20View(KNTQ).balanceOf(seller), 4_900e18);
        assertEq(IERC20View(KNTQ).balanceOf(address(vault)), 100e18);
    }
}
