// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

interface IERC20 {
    function balanceOf(address) external view returns (uint256);
}

interface IERC20Permit {
    function permit(address owner, address spender, uint256 value, uint256 deadline, uint8 v, bytes32 r, bytes32 s)
        external;
}

/// @title OtcEscrow (Elysium)
/// @notice Non-custodial escrow for private OTC block trades on Elysium (chain id 99901, gas in HYPE).
///         The buyer deposits the payment (native HYPE, KNTQ or the platform token), the seller deposits
///         the tokens. The second deposit settles both sides atomically. If the deadline passes first,
///         anyone can trigger refunds of whatever was deposited.
///
///         Fees: Elysium has no USD price feed, so there are no size tiers. A deal paid in HYPE or KNTQ
///         pays a flat FEE_BPS (less HOLDER_DISCOUNT_BPS when either party holds enough of the platform
///         token), sent to the fee recipient (the BuyBurnVault). A deal paid in the platform token pays
///         a flat BURN_TOKEN_FEE_BPS whose protocol share goes straight to the burn address in the
///         settlement transaction. A referrer, when set, takes half of the fee instead.
/// @dev    No owner, no admin key, no pause, no upgrade. All configuration is immutable.
///         Deal terms are not stored: every call passes the full terms and the deal id is their hash,
///         so a deal can't be changed once someone has deposited into it.
contract OtcEscrow {
    // ───────────────────────────── types ─────────────────────────────

    struct Terms {
        address buyer; // deposits payment, receives tokens
        address seller; // deposits tokens (may be a one-time "ghost" wallet)
        address token; // token being sold
        uint256 amount; // token amount
        address payToken; // address(0) = native HYPE, otherwise quoteToken (KNTQ) or burnToken
        uint256 price; // total payment in payToken units
        address sellerPayout; // where proceeds go (a fresh address in ghost mode)
        address referrer; // earns half the protocol fee; address(0) = none
        uint256 relayerFee; // paid out of seller proceeds to the relayer that deposited for the seller
        uint64 deadline; // unix seconds; deposits must land before this
        bytes32 salt; // makes otherwise identical deals distinct
    }

    struct Permit {
        uint256 deadline;
        uint8 v;
        bytes32 r;
        bytes32 s;
    }

    enum Status {
        None,
        Open,
        Settled,
        Refunded
    }

    struct Deal {
        Status status;
        bool buyerFunded;
        bool sellerFunded;
        address relayer; // set when the seller side was deposited by a relayer
    }

    // ──────────────────────────── constants ──────────────────────────

    /// @notice Hard cap on any fee this contract can take: 2.5%.
    uint256 public constant MAX_FEE_BPS = 250;
    /// @notice Flat fee on deals paid in HYPE or KNTQ: 2%.
    uint256 public constant FEE_BPS = 200;
    /// @notice Fee reduction when the buyer or the seller holds the platform token: 0.5%.
    uint256 public constant HOLDER_DISCOUNT_BPS = 50;
    /// @notice Flat fee for deals paid in the platform token (1.5%). Its protocol share is burned.
    uint256 public constant BURN_TOKEN_FEE_BPS = 150;
    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    uint256 private constant BPS = 10_000;
    uint256 private constant SECP256K1N_HALF = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    bytes32 private constant DEPOSIT_TYPEHASH = keccak256("Deposit(bytes32 dealId,address relayer)");
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");

    // ──────────────────────────── immutables ─────────────────────────

    /// @notice The ERC-20 accepted as payment besides native HYPE and the platform token (KNTQ on Elysium).
    address public immutable quoteToken;
    /// @notice Receives protocol fees, normally the BuyBurnVault. If it is a contract exposing
    ///         `discountConfig() returns (address token, uint256 minBalance)`, holders of that token
    ///         get the fee discount.
    address public immutable feeRecipient;
    /// @notice The platform token, accepted as payment. Fees on deals paid in it are burned.
    address public immutable burnToken;
    /// @notice keccak256 of the EIP-712 domain name (the product name), fixed at deploy.
    bytes32 public immutable nameHash;

    uint256 private immutable _initialChainId;
    bytes32 private immutable _initialDomainSeparator;

    // ───────────────────────────── storage ───────────────────────────

    mapping(bytes32 => Deal) public deals;
    /// @notice HYPE that couldn't be pushed (recipient reverted). Claim with withdraw().
    mapping(address => uint256) public owedNative;

    uint256 private _lock = 1;

    // ───────────────────────────── events ────────────────────────────

    event Deposited(bytes32 indexed dealId, address indexed from, bool indexed sellerSide);
    event Settled(
        bytes32 indexed dealId, uint256 protocolFee, uint256 referrerFee, uint256 relayerFee, uint256 sellerProceeds
    );
    event Refunded(bytes32 indexed dealId);
    event NativeOwed(address indexed to, uint256 amount);
    /// @notice The protocol's share of a fee paid in the platform token, sent to the burn address.
    event FeeBurned(bytes32 indexed dealId, uint256 amount);

    // ───────────────────────────── errors ────────────────────────────

    error Reentrancy();
    error BadTerms();
    error Expired();
    error NotExpired();
    error NotBuyer();
    error NotSeller();
    error AlreadyFunded();
    error NotOpen();
    error BadValue();
    error BadSignature();
    error FeeOnTransfer();
    error TransferFailed();
    error NothingOwed();

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    /// @param name_ EIP-712 domain name (the product name); ghost-mode signatures commit to it.
    /// @param quoteToken_ KNTQ on Elysium mainnet.
    /// @param feeRecipient_ The BuyBurnVault.
    /// @param burnToken_ The platform token (launched on Montra).
    constructor(string memory name_, address quoteToken_, address feeRecipient_, address burnToken_) {
        if (
            bytes(name_).length == 0 || quoteToken_ == address(0) || feeRecipient_ == address(0)
                || burnToken_ == address(0) || burnToken_ == quoteToken_
        ) revert BadTerms();
        if (burnToken_.code.length == 0 || quoteToken_.code.length == 0) revert BadTerms();
        nameHash = keccak256(bytes(name_));
        quoteToken = quoteToken_;
        burnToken = burnToken_;
        feeRecipient = feeRecipient_;
        _initialChainId = block.chainid;
        _initialDomainSeparator = _buildDomainSeparator();
    }

    // ───────────────────────────── views ─────────────────────────────

    function dealId(Terms calldata t) public pure returns (bytes32) {
        return keccak256(abi.encode(t));
    }

    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return block.chainid == _initialChainId ? _initialDomainSeparator : _buildDomainSeparator();
    }

    /// @notice Protocol fee in bps for a payment in `payToken`, before the holder discount.
    ///         `price` is unused (no size tiers on Elysium) and kept for interface stability.
    function feeBps(address payToken, uint256 price) public view returns (uint256) {
        price;
        return payToken == burnToken ? BURN_TOKEN_FEE_BPS : FEE_BPS;
    }

    /// @notice Breakdown of what settlement would pay out.
    function quoteSettlement(Terms calldata t)
        public
        view
        returns (uint256 protocolFee, uint256 referrerFee, uint256 sellerProceeds)
    {
        uint256 bps = feeBps(t.payToken, t.price);
        if (t.payToken != burnToken) {
            (address dToken, uint256 dMin) = discountConfig();
            if (dToken != address(0) && (_holds(dToken, t.buyer, dMin) || _holds(dToken, t.seller, dMin))) {
                bps -= HOLDER_DISCOUNT_BPS;
            }
        }
        uint256 fee = (t.price * bps) / BPS;
        referrerFee = t.referrer == address(0) ? 0 : fee / 2;
        protocolFee = fee - referrerFee;
        sellerProceeds = t.price - fee - t.relayerFee;
    }

    // ──────────────────────────── deposits ───────────────────────────

    /// @notice Buyer deposits the payment. Send HYPE with the call for HYPE deals.
    function depositPayment(Terms calldata t) external payable nonReentrant {
        if (msg.sender != t.buyer) revert NotBuyer();
        (bytes32 id, Deal storage d) = _open(t);
        if (d.buyerFunded) revert AlreadyFunded();
        d.buyerFunded = true;

        if (t.payToken == address(0)) {
            if (msg.value != t.price) revert BadValue();
        } else {
            if (msg.value != 0) revert BadValue();
            _pullExact(t.payToken, msg.sender, t.price);
        }
        emit Deposited(id, msg.sender, false);
        if (d.sellerFunded) _settle(id, d, t);
    }

    /// @notice Seller deposits the tokens directly (seller pays gas).
    function depositTokens(Terms calldata t) external nonReentrant {
        if (msg.sender != t.seller) revert NotSeller();
        (bytes32 id, Deal storage d) = _open(t);
        if (d.sellerFunded) revert AlreadyFunded();
        d.sellerFunded = true;

        _pullExact(t.token, t.seller, t.amount);
        emit Deposited(id, t.seller, true);
        if (d.buyerFunded) _settle(id, d, t);
    }

    /// @notice Gasless "ghost" deposit: a relayer submits the seller's signed authorization
    ///         (plus an optional EIP-2612 permit). The relayer earns `t.relayerFee` at settlement.
    /// @param permit Pass deadline = 0 to skip the permit (seller already approved this contract).
    function depositTokensFor(Terms calldata t, Permit calldata permit, bytes calldata sellerSig)
        external
        nonReentrant
    {
        (bytes32 id, Deal storage d) = _open(t);
        if (d.sellerFunded) revert AlreadyFunded();

        bytes32 digest =
            keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), keccak256(abi.encode(DEPOSIT_TYPEHASH, id, msg.sender))));
        if (_recover(digest, sellerSig) != t.seller) revert BadSignature();

        d.sellerFunded = true;
        d.relayer = msg.sender;

        if (permit.deadline != 0) {
            // A front-run permit would make this call revert; the allowance check in
            // transferFrom is what actually matters, so a failure here is ignored.
            try IERC20Permit(t.token).permit(
                t.seller, address(this), t.amount, permit.deadline, permit.v, permit.r, permit.s
            ) {} catch {}
        }
        _pullExact(t.token, t.seller, t.amount);
        emit Deposited(id, t.seller, true);
        if (d.buyerFunded) _settle(id, d, t);
    }

    // ───────────────────────────── refunds ───────────────────────────

    /// @notice After the deadline, return whatever was deposited. Callable by anyone.
    /// @dev    Each side is refunded independently: if one token transfer fails (e.g. a
    ///         frozen stock token), the other side still gets its money back and the
    ///         failed side can be retried later.
    function refund(Terms calldata t) external nonReentrant {
        if (block.timestamp < t.deadline) revert NotExpired();
        bytes32 id = dealId(t);
        Deal storage d = deals[id];
        if (d.status != Status.Open) revert NotOpen();

        if (d.buyerFunded) {
            d.buyerFunded = false;
            if (t.payToken == address(0)) _pay(address(0), t.buyer, t.price);
            else if (!_tryPush(t.payToken, t.buyer, t.price)) d.buyerFunded = true;
        }
        if (d.sellerFunded) {
            d.sellerFunded = false;
            if (!_tryPush(t.token, t.seller, t.amount)) d.sellerFunded = true;
        }
        // Partial refund: the deal stays Open (deposits are impossible past the deadline)
        // so the stuck side can call refund() again once its transfer works.
        if (d.buyerFunded || d.sellerFunded) return;
        d.status = Status.Refunded;
        emit Refunded(id);
    }

    /// @notice Claim HYPE that couldn't be pushed to you.
    function withdraw() external nonReentrant {
        uint256 amt = owedNative[msg.sender];
        if (amt == 0) revert NothingOwed();
        owedNative[msg.sender] = 0;
        (bool ok,) = msg.sender.call{value: amt}("");
        if (!ok) revert TransferFailed();
    }

    // ───────────────────────────── internals ─────────────────────────

    function _open(Terms calldata t) private returns (bytes32 id, Deal storage d) {
        if (block.timestamp >= t.deadline) revert Expired();
        id = dealId(t);
        d = deals[id];
        if (d.status == Status.None) {
            _validate(t);
            d.status = Status.Open;
        } else if (d.status != Status.Open) {
            revert NotOpen();
        }
    }

    function _validate(Terms calldata t) private view {
        if (
            t.buyer == address(0) || t.seller == address(0) || t.sellerPayout == address(0) || t.token == address(0)
                || t.amount == 0 || t.price == 0 || t.token == t.payToken
                || (t.payToken != address(0) && t.payToken != quoteToken && t.payToken != burnToken)
        ) revert BadTerms();
        // relayer fee must leave something for the seller even at the max protocol fee
        if (t.relayerFee + (t.price * MAX_FEE_BPS) / BPS >= t.price) revert BadTerms();
    }

    function _settle(bytes32 id, Deal storage d, Terms calldata t) private {
        d.status = Status.Settled;
        (uint256 protocolFee, uint256 referrerFee, uint256 sellerProceeds) = quoteSettlement(t);

        // relayer fee only applies when a relayer actually did the seller deposit
        uint256 relayerFee = d.relayer == address(0) ? 0 : t.relayerFee;
        sellerProceeds += t.relayerFee - relayerFee;

        emit Settled(id, protocolFee, referrerFee, relayerFee, sellerProceeds);

        _push(t.token, t.buyer, t.amount);
        _pay(t.payToken, t.sellerPayout, sellerProceeds);
        if (protocolFee != 0) {
            if (t.payToken == burnToken) {
                _push(burnToken, DEAD, protocolFee);
                emit FeeBurned(id, protocolFee);
            } else {
                _pay(t.payToken, feeRecipient, protocolFee);
            }
        }
        if (referrerFee != 0) _pay(t.payToken, t.referrer, referrerFee);
        if (relayerFee != 0) _pay(t.payToken, d.relayer, relayerFee);
    }

    /// @notice Holder-discount token and threshold, read from the fee recipient.
    ///         (address(0), 0) when the recipient is an EOA, doesn't implement it, or hasn't set a token.
    function discountConfig() public view returns (address token, uint256 minBalance) {
        if (feeRecipient.code.length == 0) return (address(0), 0);
        (bool ok, bytes memory ret) =
            feeRecipient.staticcall{gas: 30_000}(abi.encodeWithSignature("discountConfig()"));
        if (!ok || ret.length != 64) return (address(0), 0);
        (token, minBalance) = abi.decode(ret, (address, uint256));
        if (minBalance == 0 || token.code.length == 0) return (address(0), 0);
    }

    function _holds(address token, address who, uint256 minBalance) private view returns (bool) {
        (bool ok, bytes memory ret) =
            token.staticcall{gas: 50_000}(abi.encodeWithSelector(IERC20.balanceOf.selector, who));
        return ok && ret.length == 32 && abi.decode(ret, (uint256)) >= minBalance;
    }

    /// @dev Pay out in the payment currency. HYPE that can't be delivered is credited instead
    ///      of reverting, so one bad recipient can't block settlement for everyone else.
    function _pay(address payToken, address to, uint256 amt) private {
        if (payToken != address(0)) return _push(payToken, to, amt);
        (bool ok,) = to.call{value: amt, gas: 50_000}("");
        if (!ok) {
            owedNative[to] += amt;
            emit NativeOwed(to, amt);
        }
    }

    function _pullExact(address token, address from, uint256 amt) private {
        uint256 before = IERC20(token).balanceOf(address(this));
        _call(token, abi.encodeWithSelector(0x23b872dd, from, address(this), amt)); // transferFrom
        if (IERC20(token).balanceOf(address(this)) - before != amt) revert FeeOnTransfer();
    }

    function _push(address token, address to, uint256 amt) private {
        _call(token, abi.encodeWithSelector(0xa9059cbb, to, amt)); // transfer
    }

    function _tryPush(address token, address to, uint256 amt) private returns (bool) {
        if (token.code.length == 0) return false;
        (bool ok, bytes memory ret) = token.call(abi.encodeWithSelector(0xa9059cbb, to, amt));
        return ok && (ret.length == 0 || (ret.length == 32 && abi.decode(ret, (bool))));
    }

    function _call(address token, bytes memory data) private {
        if (token.code.length == 0) revert TransferFailed();
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }

    function _recover(bytes32 digest, bytes calldata sig) private pure returns (address signer) {
        if (sig.length != 65) revert BadSignature();
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (uint256(s) > SECP256K1N_HALF || (v != 27 && v != 28)) revert BadSignature();
        signer = ecrecover(digest, v, r, s);
        if (signer == address(0)) revert BadSignature();
    }

    function _buildDomainSeparator() private view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, nameHash, keccak256("1"), block.chainid, address(this)));
    }
}
