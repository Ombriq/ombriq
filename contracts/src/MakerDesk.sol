// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {OtcEscrow, IERC20, IERC20Permit} from "./OtcEscrow.sol";
import {SafeCall} from "./LockedOtc.sol";

/// @title MakerDesk
/// @notice One maker's inventory, and the firm quotes it stands behind. The maker signs a quote off-chain; the taker
///         fills it with one transaction, which either settles the whole deal through the OtcEscrow or changes
///         nothing. There is no moment when one side has paid and the other hasn't.
///
///         The desk is both the buyer and the seller of the escrow deal: it takes the taker's side in with the same
///         call, deposits both sides, and sends the taker what they bought. The escrow's fees are unchanged, and a
///         desk that holds enough of the platform token gets the holder discount on every fill.
///
/// @dev    Two keys. The owner (cold) funds the desk, sets limits and is the only one who can withdraw. The signer
///         (hot, on the maker's server) can only sign quotes, and what those quotes can take out is capped per
///         asset and per day. An asset with no limit can't leave through a quote at all, so a stolen signer key
///         can lose at most the daily limits until the owner replaces it.
///
///         A taker gives a desk an allowance, so a client must check that a desk runs exactly this code (it is
///         compared with the published build, see backend/src/firm.ts): it only ever pulls tokens from its own
///         caller, for the quote being filled.
contract MakerDesk {
    struct Quote {
        address takerKey; // one-time key of the request it answers, which must sign the fill; address(0) = anyone
        bool deskSells; // true: the taker buys `token` from the desk. false: the taker sells it to the desk
        address token;
        uint256 amount;
        address payToken; // address(0) = native HYPE, or any other payment the escrow accepts
        uint256 price; // the whole payment, in payToken units. The escrow's fee comes out of it, on the seller's side
        uint64 deadline; // unix seconds; the quote can be filled before this
        bytes32 nonce; // only one quote per nonce is ever filled, so a newer price can be sent under the same one
    }

    /// @notice The taker's side of a fill.
    struct Take {
        address to; // gets the bought tokens, or the sale's proceeds
        address referrer; // earns half the escrow fee; address(0) = none
        bytes keySig; // the request's one-time key over takeDigest(); empty when the quote names no key
    }

    struct Limit {
        uint256 perDay; // most of the asset that quotes can take out in one UTC day; 0 = none
        uint256 day; // the day `spent` counts for
        uint256 spent;
    }

    bytes32 private constant QUOTE_TYPEHASH = keccak256(
        "Quote(address takerKey,bool deskSells,address token,uint256 amount,address payToken,uint256 price,uint64 deadline,bytes32 nonce)"
    );
    bytes32 private constant TAKE_TYPEHASH = keccak256("Take(bytes32 quote,address taker,address to,address referrer)");
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    uint256 private constant SECP256K1N_HALF = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    OtcEscrow public immutable escrow;
    address public immutable owner;

    /// @notice Signs quotes. address(0) = the desk is closed: no quote can be filled.
    address public signer;
    /// @notice Outflow limit per asset; address(0) is native HYPE.
    mapping(address => Limit) public limits;
    /// @notice Nonces whose quote was filled or cancelled.
    mapping(bytes32 => bool) public used;

    uint256 private _lock = 1;

    event Filled(
        bytes32 indexed nonce,
        bytes32 indexed dealId,
        address indexed taker,
        bool deskSells,
        address token,
        uint256 amount,
        address payToken,
        uint256 price
    );
    event Cancelled(bytes32 indexed nonce);
    event SignerSet(address signer);
    event LimitSet(address indexed asset, uint256 perDay);
    event Withdrawn(address indexed asset, uint256 amount, address to);

    error Reentrancy();
    error NotOwner();
    error NotSigner();
    error BadTakerSignature();
    error Expired();
    error QuoteUsed();
    error BadSignature();
    error BadValue();
    error BadRecipient();
    error BadReferrer();
    error NoInventory();
    error OverLimit();
    error FeeOnTransfer();
    error TransferFailed();

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(OtcEscrow escrow_, address owner_, address signer_) {
        if (address(escrow_).code.length == 0 || owner_ == address(0)) revert BadRecipient();
        escrow = escrow_;
        owner = owner_;
        signer = signer_;
        emit SignerSet(signer_);
    }

    /// @notice Fund the desk with HYPE. Tokens are funded with a plain transfer.
    receive() external payable {}

    // ───────────────────────────── filling ───────────────────────────

    /// @notice Fill a quote. When the desk sells, send the payment (HYPE with the call, or an allowance to this desk);
    ///         when the desk buys, give this desk an allowance for the tokens.
    function fill(Quote calldata q, bytes calldata sig, Take calldata t) external payable nonReentrant returns (bytes32) {
        return _fill(q, sig, t);
    }

    /// @notice fill(), with an EIP-2612 permit for what the taker pays in, so it needs no approval beforehand.
    function fillWithPermit(Quote calldata q, bytes calldata sig, Take calldata t, OtcEscrow.Permit calldata p)
        external
        payable
        nonReentrant
        returns (bytes32)
    {
        (address asset, uint256 amt) = q.deskSells ? (q.payToken, q.price) : (q.token, q.amount);
        // Someone can use the permit first to make this call fail; the allowance is what matters.
        try IERC20Permit(asset).permit(msg.sender, address(this), amt, p.deadline, p.v, p.r, p.s) {} catch {}
        return _fill(q, sig, t);
    }

    function _fill(Quote calldata q, bytes calldata sig, Take calldata t) private returns (bytes32 dealId) {
        if (t.to == address(0) || t.to == address(this)) revert BadRecipient();
        // the obvious self-referral, which would hand the taker half the fee back
        if (t.referrer != address(0) && (t.referrer == msg.sender || t.referrer == t.to || t.referrer == address(this))) {
            revert BadReferrer();
        }
        bytes32 digest = quoteDigest(q);
        bytes4 p = _problem(q, digest, sig);
        if (p != bytes4(0)) {
            assembly ("memory-safe") {
                mstore(0, p)
                revert(0, 4)
            }
        }
        // A pending fill is public for a few seconds. The request's key signs who fills and who is paid, so a copy
        // sent from another wallet is worth nothing.
        if (q.takerKey != address(0) && _recover(takeDigest(digest, msg.sender, t.to, t.referrer), t.keySig) != q.takerKey) {
            revert BadTakerSignature();
        }
        used[q.nonce] = true;

        if (q.deskSells) {
            _spend(q.token, q.amount);
            if (q.payToken == address(0)) {
                if (msg.value != q.price) revert BadValue();
            } else {
                if (msg.value != 0) revert BadValue();
                _pullExact(q.payToken, q.price);
            }
        } else {
            if (msg.value != 0) revert BadValue();
            _spend(q.payToken, q.price);
            _pullExact(q.token, q.amount);
        }

        dealId = _settle(terms(q, t.to, t.referrer));
        if (q.deskSells) _push(q.token, t.to, q.amount);
        emit Filled(q.nonce, dealId, msg.sender, q.deskSells, q.token, q.amount, q.payToken, q.price);
    }

    /// @notice Why this quote can't be filled right now: one of this contract's error selectors, or 0 when it can.
    ///         Covers the desk's side only (not the taker's balance, allowance or key).
    function problem(Quote calldata q, bytes calldata sig) external view returns (bytes4) {
        return _problem(q, quoteDigest(q), sig);
    }

    function _problem(Quote calldata q, bytes32 digest, bytes calldata sig) private view returns (bytes4) {
        if (block.timestamp >= q.deadline) return Expired.selector;
        if (used[q.nonce]) return QuoteUsed.selector;
        address s = signer;
        if (s == address(0) || _recover(digest, sig) != s) return BadSignature.selector;
        (address out, uint256 amt) = q.deskSells ? (q.token, q.amount) : (q.payToken, q.price);
        if (amt > leftToday(out)) return OverLimit.selector;
        // HYPE sent with the call is never what the desk pays out: it only comes with quotes where the desk sells
        uint256 have = out == address(0) ? address(this).balance : IERC20(out).balanceOf(address(this));
        if (have < amt) return NoInventory.selector;
        return bytes4(0);
    }

    /// @dev Both deposits of the deal, from this desk. The second one settles it, so if either can't go through
    ///      everything above reverts with it.
    function _settle(OtcEscrow.Terms memory t) private returns (bytes32) {
        SafeCall.call(t.token, abi.encodeWithSelector(0x095ea7b3, address(escrow), t.amount)); // approve
        escrow.depositTokens(t);
        if (t.payToken == address(0)) {
            escrow.depositPayment{value: t.price}(t);
        } else {
            SafeCall.call(t.payToken, abi.encodeWithSelector(0x095ea7b3, address(escrow), t.price));
            escrow.depositPayment(t);
        }
        return keccak256(abi.encode(t));
    }

    /// @notice The escrow deal that filling `q` makes, with the taker's side paid out to `to`.
    function terms(Quote calldata q, address to, address referrer) public view returns (OtcEscrow.Terms memory) {
        return OtcEscrow.Terms({
            buyer: address(this),
            seller: address(this),
            token: q.token,
            amount: q.amount,
            payToken: q.payToken,
            price: q.price,
            sellerPayout: q.deskSells ? address(this) : to,
            referrer: referrer,
            relayerFee: 0,
            deadline: q.deadline,
            salt: quoteDigest(q)
        });
    }

    /// @notice The EIP-712 digest the desk's signer signs.
    function quoteDigest(Quote calldata q) public view returns (bytes32) {
        return _typed(keccak256(abi.encode(QUOTE_TYPEHASH, q)));
    }

    /// @notice The EIP-712 digest the request's one-time key signs: this quote, filled by this wallet, paid out here.
    function takeDigest(bytes32 quote, address taker, address to, address referrer) public view returns (bytes32) {
        return _typed(keccak256(abi.encode(TAKE_TYPEHASH, quote, taker, to, referrer)));
    }

    function _typed(bytes32 structHash) private view returns (bytes32) {
        bytes32 domain = keccak256(
            abi.encode(DOMAIN_TYPEHASH, keccak256("MakerDesk"), keccak256("1"), block.chainid, address(this))
        );
        return keccak256(abi.encodePacked("\x19\x01", domain, structHash));
    }

    /// @notice How much of an asset quotes can still take out today.
    function leftToday(address asset) public view returns (uint256) {
        Limit storage l = limits[asset];
        uint256 spent = l.day == block.timestamp / 1 days ? l.spent : 0;
        return l.perDay > spent ? l.perDay - spent : 0;
    }

    // ───────────────────────────── the maker ─────────────────────────

    /// @notice Take back every quote signed under a nonce, before one is filled. The owner or the signer.
    function cancel(bytes32 nonce) external {
        if (msg.sender != owner && msg.sender != signer) revert NotSigner();
        if (used[nonce]) revert QuoteUsed();
        used[nonce] = true;
        emit Cancelled(nonce);
    }

    /// @notice Replace the signer, which voids every quote the old one signed. address(0) closes the desk.
    function setSigner(address signer_) external onlyOwner {
        signer = signer_;
        emit SignerSet(signer_);
    }

    /// @notice Cap what quotes can take out of an asset per UTC day (address(0) = HYPE). What already left today
    ///         keeps counting.
    function setLimit(address asset, uint256 perDay) external onlyOwner {
        limits[asset].perDay = perDay;
        emit LimitSet(asset, perDay);
    }

    /// @notice Withdraw HYPE (address(0)) or a token. Not subject to the limits.
    function withdraw(address asset, uint256 amount, address to) external onlyOwner nonReentrant {
        if (to == address(0)) revert BadRecipient();
        if (asset == address(0)) {
            (bool ok,) = to.call{value: amount}("");
            if (!ok) revert TransferFailed();
        } else {
            _push(asset, to, amount);
        }
        emit Withdrawn(asset, amount, to);
    }

    // ───────────────────────────── internals ─────────────────────────

    function _spend(address asset, uint256 amt) private {
        Limit storage l = limits[asset];
        uint256 today = block.timestamp / 1 days;
        if (l.day != today) (l.day, l.spent) = (today, 0);
        l.spent += amt;
    }

    /// @dev From the caller, and all of it: a token that takes a cut on the way in would otherwise have the
    ///      difference made up from the desk's own inventory.
    function _pullExact(address token, uint256 amt) private {
        uint256 before = IERC20(token).balanceOf(address(this));
        SafeCall.call(token, abi.encodeWithSelector(0x23b872dd, msg.sender, address(this), amt)); // transferFrom
        if (IERC20(token).balanceOf(address(this)) - before != amt) revert FeeOnTransfer();
    }

    function _push(address token, address to, uint256 amt) private {
        SafeCall.call(token, abi.encodeWithSelector(0xa9059cbb, to, amt)); // transfer
    }

    function _recover(bytes32 digest, bytes calldata sig) private pure returns (address who) {
        if (sig.length != 65) revert BadSignature();
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (uint256(s) > SECP256K1N_HALF || (v != 27 && v != 28)) revert BadSignature();
        who = ecrecover(digest, v, bytes32(sig[0:32]), s);
        if (who == address(0)) revert BadSignature();
    }
}
