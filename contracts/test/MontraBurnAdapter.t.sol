// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {Test} from "forge-std/Test.sol";
import {BuyBurnVault, ISwapAdapter} from "../src/BuyBurnVault.sol";
import {MontraBurnAdapter, ILaunchRouter, PoolKey, ExactInSingle} from "../src/MontraBurnAdapter.sol";
import {MockToken} from "./mocks/Mocks.sol";

/// Stand-in for Montra's LaunchRouter: one pool per call, fixed rate (output per unit input, 1e18 = 1:1),
/// native input as value, ERC-20 input by transferFrom, `TooLittleReceived` under the minimum.
contract MockLaunchRouter {
    mapping(address => mapping(address => uint256)) public rate; // input => output => rate (1e18 scale)

    error TooLittleReceived();
    error IncorrectValue();

    function setRate(address input, address output, uint256 r) external {
        rate[input][output] = r;
    }

    function swapExactIn(ExactInSingle calldata s) external payable returns (uint256 out) {
        address input = s.zeroForOne ? s.key.currency0 : s.key.currency1;
        address output = s.zeroForOne ? s.key.currency1 : s.key.currency0;
        if (input == address(0)) {
            if (msg.value != s.amountIn) revert IncorrectValue();
        } else {
            if (msg.value != 0) revert IncorrectValue();
            MockToken(input).transferFrom(msg.sender, address(this), s.amountIn);
        }
        out = uint256(s.amountIn) * rate[input][output] / 1e18;
        if (out < s.minAmountOut) revert TooLittleReceived();
        if (output == address(0)) {
            (bool ok,) = s.recipient.call{value: out}("");
            require(ok, "pay");
        } else {
            MockToken(output).mint(s.recipient, out);
        }
    }

    receive() external payable {}
}

contract MontraBurnAdapterTest is Test {
    address constant DEAD = 0x000000000000000000000000000000000000dEaD;
    address owner = makeAddr("multisig");

    MockLaunchRouter router;
    MockToken kntq;
    MockToken plat;
    BuyBurnVault vault;

    function setUp() public {
        router = new MockLaunchRouter();
        vm.deal(address(router), 1_000 ether);
        kntq = new MockToken("Kinetiq", "KNTQ", 18);
        plat = new MockToken("Platform", "PLAT", 18);
        vault = new BuyBurnVault(address(kntq), owner, owner);
        vm.deal(address(vault), 10 ether);
        kntq.mint(address(vault), 1_000e18);
        router.setRate(address(0), address(plat), 1_000e18); // 1 HYPE = 1,000 PLAT
        router.setRate(address(kntq), address(0), 0.1e18); // 1 KNTQ = 0.1 HYPE
        router.setRate(address(kntq), address(plat), 50e18); // direct KNTQ pool: 1 KNTQ = 50 PLAT
    }

    function _key(address a, address b) internal pure returns (PoolKey memory k) {
        (address c0, address c1) = a < b ? (a, b) : (b, a);
        k = PoolKey({currency0: c0, currency1: c1, fee: 0x800000, tickSpacing: 200, hooks: address(0x4444)});
    }

    function _hop(address from, address to) internal pure returns (MontraBurnAdapter.Hop memory h) {
        h.key = _key(from, to);
        h.zeroForOne = h.key.currency0 == from;
    }

    /// HYPE-paired token: HYPE burns in one hop, KNTQ in two (KNTQ → HYPE → token).
    function _hypePaired() internal returns (MontraBurnAdapter a) {
        MontraBurnAdapter.Hop[] memory hype = new MontraBurnAdapter.Hop[](1);
        hype[0] = _hop(address(0), address(plat));
        MontraBurnAdapter.Hop[] memory quote = new MontraBurnAdapter.Hop[](2);
        quote[0] = _hop(address(kntq), address(0));
        quote[1] = _hop(address(0), address(plat));
        a = new MontraBurnAdapter(ILaunchRouter(address(router)), address(vault), address(plat), address(kntq), hype, quote);
        _install(a);
    }

    function _install(MontraBurnAdapter a) internal {
        vm.startPrank(owner);
        vault.setPlatformToken(address(plat), 0);
        vault.queueAdapter(ISwapAdapter(address(a)));
        vm.warp(block.timestamp + 2 days);
        vault.applyAdapter();
        vm.stopPrank();
    }

    function test_burnHype_oneHop() public {
        _hypePaired();
        vm.prank(owner);
        vault.burnViaAdapter(address(0), 1 ether, 1_000e18);
        assertEq(plat.balanceOf(DEAD), 1_000e18);
        assertEq(address(vault).balance, 9 ether);
    }

    function test_burnKntq_twoHops() public {
        MontraBurnAdapter a = _hypePaired();
        vm.prank(owner);
        vault.burnViaAdapter(address(kntq), 100e18, 10_000e18); // 100 KNTQ → 10 HYPE → 10,000 PLAT
        assertEq(plat.balanceOf(DEAD), 10_000e18);
        assertEq(kntq.balanceOf(address(vault)), 900e18);
        assertEq(address(a).balance, 0, "adapter keeps nothing");
        assertEq(kntq.balanceOf(address(a)), 0);
        assertEq(kntq.allowance(address(a), address(router)), 0);
    }

    function test_minOut_enforcedOnLastHop() public {
        _hypePaired();
        vm.prank(owner);
        vm.expectRevert(MockLaunchRouter.TooLittleReceived.selector);
        vault.burnViaAdapter(address(0), 1 ether, 1_001e18);
    }

    function test_kntqPaired_directRoute_noHypeRoute() public {
        MontraBurnAdapter.Hop[] memory hype = new MontraBurnAdapter.Hop[](0);
        MontraBurnAdapter.Hop[] memory quote = new MontraBurnAdapter.Hop[](1);
        quote[0] = _hop(address(kntq), address(plat));
        MontraBurnAdapter a =
            new MontraBurnAdapter(ILaunchRouter(address(router)), address(vault), address(plat), address(kntq), hype, quote);
        _install(a);
        vm.prank(owner);
        vault.burnViaAdapter(address(kntq), 10e18, 500e18);
        assertEq(plat.balanceOf(DEAD), 500e18);

        vm.prank(owner);
        vm.expectRevert(MontraBurnAdapter.NoRoute.selector);
        vault.burnViaAdapter(address(0), 1 ether, 1);
    }

    function test_onlyVault() public {
        MontraBurnAdapter a = _hypePaired();
        vm.deal(address(this), 1 ether);
        vm.expectRevert(MontraBurnAdapter.NotVault.selector);
        a.swap{value: 1 ether}(address(0), 1 ether, address(plat), 0, DEAD);
    }

    function test_rejectsWrongOutputOrValue() public {
        MontraBurnAdapter a = _hypePaired();
        vm.deal(address(vault), 1 ether);
        vm.startPrank(address(vault));
        vm.expectRevert(MontraBurnAdapter.BadInput.selector);
        a.swap{value: 1 ether}(address(0), 1 ether, address(kntq), 0, DEAD);
        vm.expectRevert(MontraBurnAdapter.BadInput.selector);
        a.swap{value: 0.5 ether}(address(0), 1 ether, address(plat), 0, DEAD);
        vm.expectRevert(MontraBurnAdapter.BadInput.selector);
        a.swap(address(plat), 1, address(plat), 0, DEAD);
        vm.stopPrank();
    }

    function test_badRoutes_rejectedAtDeploy() public {
        MontraBurnAdapter.Hop[] memory none = new MontraBurnAdapter.Hop[](0);
        MontraBurnAdapter.Hop[] memory r = new MontraBurnAdapter.Hop[](1);

        // does not start at HYPE
        r[0] = _hop(address(kntq), address(plat));
        vm.expectRevert(MontraBurnAdapter.BadRoute.selector);
        new MontraBurnAdapter(ILaunchRouter(address(router)), address(vault), address(plat), address(kntq), r, none);

        // does not end at the token
        r[0] = _hop(address(0), address(kntq));
        vm.expectRevert(MontraBurnAdapter.BadRoute.selector);
        new MontraBurnAdapter(ILaunchRouter(address(router)), address(vault), address(plat), address(kntq), r, none);

        // unsorted key
        r[0] = _hop(address(0), address(plat));
        (r[0].key.currency0, r[0].key.currency1) = (r[0].key.currency1, r[0].key.currency0);
        vm.expectRevert(MontraBurnAdapter.BadRoute.selector);
        new MontraBurnAdapter(ILaunchRouter(address(router)), address(vault), address(plat), address(kntq), r, none);

        // too long
        MontraBurnAdapter.Hop[] memory long = new MontraBurnAdapter.Hop[](3);
        vm.expectRevert(MontraBurnAdapter.BadRoute.selector);
        new MontraBurnAdapter(ILaunchRouter(address(router)), address(vault), address(plat), address(kntq), long, none);
    }

    function test_strayHype_refused() public {
        MontraBurnAdapter a = _hypePaired();
        vm.deal(address(this), 1 ether);
        (bool ok,) = address(a).call{value: 1 ether}("");
        assertFalse(ok);
    }
}
