// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {ISwapAdapter} from "./BuyBurnVault.sol";

/// @dev Uniswap v4 pool key, as Montra's LaunchRouter takes it.
struct PoolKey {
    address currency0;
    address currency1;
    uint24 fee;
    int24 tickSpacing;
    address hooks;
}

struct ExactInSingle {
    PoolKey key;
    bool zeroForOne;
    uint128 amountIn;
    uint128 minAmountOut;
    address recipient;
    uint256 deadline;
}

/// @dev Montra's LaunchRouter on Elysium (read from the Montra registry under "router").
interface ILaunchRouter {
    function swapExactIn(ExactInSingle calldata s) external payable returns (uint256 amountOut);
}

interface IERC20Lite {
    function approve(address, uint256) external returns (bool);
    function balanceOf(address) external view returns (uint256);
}

/// @title MontraBurnAdapter
/// @notice The fee vault's buy-and-burn route on Elysium: swaps HYPE or KNTQ into the platform token
///         through its Montra (Uniswap v4) pool, using Montra's LaunchRouter, and sends the tokens to the
///         recipient the vault names (the dead address).
///         Each fee asset has a route fixed at deploy: one hop (the token's own pool, when the asset is its
///         pair) or two (asset → pair asset → token). An asset with no route reverts `NoRoute`.
/// @dev    No owner, no settings, holds nothing between calls. Only the vault can call `swap`. The final
///         `minOut` is enforced by the router on the last hop and again by the vault on the burn address's
///         balance, so a sandwich can only make a burn revert, never overpay.
contract MontraBurnAdapter is ISwapAdapter {
    struct Hop {
        PoolKey key;
        bool zeroForOne;
    }

    ILaunchRouter public immutable router;
    address public immutable vault;
    address public immutable token;
    /// @notice The ERC-20 fee asset besides HYPE (KNTQ).
    address public immutable quoteToken;

    Hop[] private _hypeRoute;
    Hop[] private _quoteRoute;

    uint256 private _lock = 1;

    error NotVault();
    error BadInput();
    error BadRoute();
    error NoRoute();
    error Reentrancy();
    error ApproveFailed();

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    /// @param hypeRoute_ Route from native HYPE to `token_` (empty: HYPE fees can't be burned by this adapter).
    /// @param quoteRoute_ Route from `quoteToken_` to `token_` (empty: KNTQ fees can't be burned by this adapter).
    constructor(
        ILaunchRouter router_,
        address vault_,
        address token_,
        address quoteToken_,
        Hop[] memory hypeRoute_,
        Hop[] memory quoteRoute_
    ) {
        if (address(router_) == address(0) || vault_ == address(0) || token_ == address(0)) revert BadInput();
        router = router_;
        vault = vault_;
        token = token_;
        quoteToken = quoteToken_;
        _check(hypeRoute_, address(0));
        _check(quoteRoute_, quoteToken_);
        for (uint256 i; i < hypeRoute_.length; i++) _hypeRoute.push(hypeRoute_[i]);
        for (uint256 i; i < quoteRoute_.length; i++) _quoteRoute.push(quoteRoute_[i]);
    }

    receive() external payable {
        // only the router pays HYPE back mid-route (a two-hop route through HYPE)
        if (msg.sender != address(router)) revert BadInput();
    }

    function hypeRoute() external view returns (Hop[] memory) {
        return _hypeRoute;
    }

    function quoteRoute() external view returns (Hop[] memory) {
        return _quoteRoute;
    }

    /// @inheritdoc ISwapAdapter
    function swap(address tokenIn, uint256 amountIn, address tokenOut, uint256 minOut, address recipient)
        external
        payable
        nonReentrant
    {
        if (msg.sender != vault) revert NotVault();
        if (tokenOut != token || amountIn == 0 || amountIn > type(uint128).max || recipient == address(0)) {
            revert BadInput();
        }
        Hop[] storage route;
        if (tokenIn == address(0)) {
            if (msg.value != amountIn) revert BadInput();
            route = _hypeRoute;
        } else if (tokenIn == quoteToken && tokenIn != address(0)) {
            if (msg.value != 0) revert BadInput();
            route = _quoteRoute;
            _pull(tokenIn, amountIn);
        } else {
            revert BadInput();
        }
        uint256 n = route.length;
        if (n == 0) revert NoRoute();

        uint256 amount = amountIn;
        for (uint256 i; i < n; i++) {
            Hop memory h = route[i];
            address input = h.zeroForOne ? h.key.currency0 : h.key.currency1;
            bool last = i == n - 1;
            if (input != address(0)) _approve(input, address(router), amount);
            amount = router.swapExactIn{value: input == address(0) ? amount : 0}(
                ExactInSingle({
                    key: h.key,
                    zeroForOne: h.zeroForOne,
                    amountIn: uint128(amount),
                    // intermediate hops are covered by the final minimum
                    minAmountOut: last ? uint128(minOut) : 0,
                    recipient: last ? recipient : address(this),
                    deadline: block.timestamp
                })
            );
            if (input != address(0)) _approve(input, address(router), 0);
        }
    }

    // ───────────────────────── internals ─────────────────────────

    /// @dev A route must start at `from`, chain each hop's output into the next hop's input and end at `token`.
    function _check(Hop[] memory r, address from) private view {
        if (r.length == 0) return;
        if (r.length > 2) revert BadRoute();
        address cur = from;
        for (uint256 i; i < r.length; i++) {
            PoolKey memory k = r[i].key;
            // v4 keys are sorted; native HYPE (address(0)) is always currency0
            if (k.currency0 >= k.currency1) revert BadRoute();
            address input = r[i].zeroForOne ? k.currency0 : k.currency1;
            address output = r[i].zeroForOne ? k.currency1 : k.currency0;
            if (input != cur) revert BadRoute();
            cur = output;
        }
        if (cur != token) revert BadRoute();
    }

    function _pull(address t, uint256 amt) private {
        (bool ok, bytes memory ret) = t.call(abi.encodeWithSelector(0x23b872dd, msg.sender, address(this), amt));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert BadInput();
    }

    function _approve(address t, address spender, uint256 amt) private {
        (bool ok, bytes memory ret) = t.call(abi.encodeWithSelector(IERC20Lite.approve.selector, spender, amt));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert ApproveFailed();
    }
}
