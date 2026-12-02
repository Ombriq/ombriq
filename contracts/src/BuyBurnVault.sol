// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IERC20Min {
    function balanceOf(address) external view returns (uint256);
    function approve(address, uint256) external returns (bool);
}

/// @notice Swaps `amountIn` of `tokenIn` (address(0) = native HYPE) into the platform token and
///         sends it to `recipient`.
interface ISwapAdapter {
    function swap(address tokenIn, uint256 amountIn, address tokenOut, uint256 minOut, address recipient)
        external
        payable;
}

/// @title BuyBurnVault (Elysium)
/// @notice Receives OTC fees (native HYPE and KNTQ) and can only spend them one way: buying the
///         platform token (through its Montra / Uniswap v4 pool, via the swap adapter) and sending it
///         to the dead address.
/// @dev    Nobody can withdraw HYPE or KNTQ. Every spend path checks that the dead address received at
///         least `minOut` tokens. The owner (a timelock behind a multisig) can only rotate the keeper
///         and, behind a 2-day delay, the swap adapter. The OTC escrow itself stays adminless; this vault
///         only ever holds protocol fees, never user deposits.
contract BuyBurnVault {
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 public constant ADAPTER_DELAY = 2 days;

    /// @notice The ERC-20 fee asset besides HYPE (KNTQ on Elysium).
    address public immutable quoteToken;

    /// @notice Platform token. Unset (address(0)) until launch; set once via setPlatformToken.
    address public token;
    /// @notice Holding at least this much of `token` lowers OTC fees (read by the escrow).
    uint256 public discountMinBalance;

    address public owner;
    address public pendingOwner;
    address public keeper;
    ISwapAdapter public adapter;
    ISwapAdapter public pendingAdapter;
    uint256 public pendingAdapterEta;

    uint256 public totalBurned;
    uint256 private _lock = 1;

    event Burned(address indexed via, address indexed spent, uint256 amountIn, uint256 tokensBurned);
    event KeeperSet(address keeper);
    event OwnerSet(address owner);
    event AdapterQueued(address adapter, uint256 eta);
    event AdapterSet(address adapter);
    event PlatformTokenSet(address token, uint256 discountMinBalance);

    error NotOwner();
    error NotKeeper();
    error Reentrancy();
    error BadAsset();
    error NoAdapter();
    error TooEarly();
    error InsufficientBurn();
    error ApproveFailed();
    error TokenNotSet();
    error TokenAlreadySet();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyKeeper() {
        if (msg.sender != keeper && msg.sender != owner) revert NotKeeper();
        _;
    }

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    /// @dev Can be deployed before the platform token exists. Fees accumulate here (and can't be
    ///      withdrawn) until the owner calls setPlatformToken once.
    constructor(address quoteToken_, address owner_, address keeper_) {
        if (quoteToken_ == address(0) || owner_ == address(0)) revert BadAsset();
        quoteToken = quoteToken_;
        owner = owner_;
        keeper = keeper_;
    }

    receive() external payable {}

    /// @notice One-time hookup after the token launches. Irreversible.
    /// @param discountMinBalance_ Holding this much gives the OTC fee discount; 0 disables it.
    function setPlatformToken(address token_, uint256 discountMinBalance_) external onlyOwner {
        if (token != address(0)) revert TokenAlreadySet();
        if (token_ == address(0) || token_ == quoteToken || token_.code.length == 0) revert BadAsset();
        token = token_;
        discountMinBalance = discountMinBalance_;
        emit PlatformTokenSet(token_, discountMinBalance_);
    }

    // ─────────────────────────── views ───────────────────────────

    /// @notice What the escrow reads to apply the holder discount. (address(0), 0) until the token is set.
    function discountConfig() external view returns (address, uint256) {
        return (discountMinBalance == 0 ? address(0) : token, discountMinBalance);
    }

    function balances() external view returns (uint256 hype, uint256 quote) {
        return (address(this).balance, IERC20Min(quoteToken).balanceOf(address(this)));
    }

    // ─────────────────────────── burns ───────────────────────────

    /// @notice Swap HYPE or KNTQ through the adapter into the platform token; tokens go straight to DEAD.
    /// @param minOut Computed off-chain from the pool's quote; protects against sandwiching.
    function burnViaAdapter(address asset, uint256 amountIn, uint256 minOut) external onlyKeeper nonReentrant {
        if (token == address(0)) revert TokenNotSet();
        if (asset != address(0) && asset != quoteToken) revert BadAsset();
        ISwapAdapter a = adapter;
        if (address(a) == address(0)) revert NoAdapter();

        uint256 before = IERC20Min(token).balanceOf(DEAD);
        if (asset == address(0)) {
            a.swap{value: amountIn}(address(0), amountIn, token, minOut, DEAD);
        } else {
            _approve(asset, address(a), amountIn);
            a.swap(asset, amountIn, token, minOut, DEAD);
            _approve(asset, address(a), 0);
        }
        uint256 burned = IERC20Min(token).balanceOf(DEAD) - before;
        if (burned < minOut || burned == 0) revert InsufficientBurn();
        totalBurned += burned;
        emit Burned(address(a), asset, amountIn, burned);
    }

    // ─────────────────────────── admin ───────────────────────────

    function setKeeper(address k) external onlyOwner {
        keeper = k;
        emit KeeperSet(k);
    }

    /// @notice Two-step handover: a typo'd address can never take ownership.
    function transferOwnership(address o) external onlyOwner {
        pendingOwner = o;
    }

    function acceptOwnership() external {
        if (msg.sender != pendingOwner) revert NotOwner();
        owner = msg.sender;
        pendingOwner = address(0);
        emit OwnerSet(msg.sender);
    }

    function queueAdapter(ISwapAdapter a) external onlyOwner {
        pendingAdapter = a;
        pendingAdapterEta = block.timestamp + ADAPTER_DELAY;
        emit AdapterQueued(address(a), pendingAdapterEta);
    }

    function applyAdapter() external onlyOwner {
        if (pendingAdapterEta == 0 || block.timestamp < pendingAdapterEta) revert TooEarly();
        adapter = pendingAdapter;
        pendingAdapterEta = 0;
        emit AdapterSet(address(adapter));
    }

    // ───────────────────────── internals ─────────────────────────

    function _approve(address t, address spender, uint256 amt) private {
        (bool ok, bytes memory ret) = t.call(abi.encodeWithSelector(IERC20Min.approve.selector, spender, amt));
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert ApproveFailed();
    }
}
