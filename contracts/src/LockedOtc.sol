// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {OtcEscrow} from "./OtcEscrow.sol";

interface IERC20Min {
    function balanceOf(address) external view returns (uint256);
}

/// @dev Token calls that accept tokens returning nothing, like the escrow's.
library SafeCall {
    error TransferFailed();

    function call(address token, bytes memory data) internal {
        if (token.code.length == 0) revert TransferFailed();
        (bool ok, bytes memory ret) = token.call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }
}

/// @title LockBox
/// @notice One locked deal: the deal's buyer on the escrow. It pays in for its beneficiary, receives the tokens when
///         the deal settles and releases them as they unlock; if the deal never settles it sends the payment back.
///         Each deal has its own box, so one deal's tokens can never pay out another's.
/// @dev    Made by LockedOtc with CREATE2. Its address commits to the escrow, the beneficiary and the schedule, and
///         the deal's salt commits to the same schedule, so a deal whose buyer is this box can only be released
///         this way, to this beneficiary.
contract LockBox {
    OtcEscrow public immutable escrow;
    address public immutable factory;
    uint64 public immutable start;
    uint64 public immutable cliff;
    uint64 public immutable end;

    /// @notice Who the tokens and any refund go to. The beneficiary can hand the position to another address.
    address public beneficiary;
    bytes32 public dealId;
    address public token;
    uint256 public amount;
    address public payToken;
    uint256 public price;
    uint256 public claimed;
    bool public reclaimed;
    uint256 private _lock = 1;

    event Claimed(address indexed to, uint256 amount);
    event Reclaimed(address indexed to, uint256 price);
    event BeneficiaryChanged(address indexed from, address indexed to);

    error Reentrancy();
    error NotFactory();
    error NotBeneficiary();
    error AlreadyPaid();
    error NotPaid();
    error NotSettled();
    error NothingToClaim();
    error StillOpen();
    error WrongDeal();
    error BadValue();
    error TransferFailed();
    error BadAddress();

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    modifier onlyBeneficiary() {
        if (msg.sender != beneficiary) revert NotBeneficiary();
        _;
    }

    constructor(OtcEscrow escrow_, address beneficiary_, uint64 start_, uint64 cliff_, uint64 end_) {
        escrow = escrow_;
        factory = msg.sender;
        beneficiary = beneficiary_;
        start = start_;
        cliff = cliff_;
        end = end_;
    }

    /// @notice HYPE only from the escrow: a refunded payment.
    receive() external payable {
        if (msg.sender != address(escrow)) revert BadValue();
    }

    // ───────────────────────────── views ─────────────────────────────

    function settled() public view returns (bool) {
        if (dealId == bytes32(0)) return false;
        (OtcEscrow.Status s,,,) = escrow.deals(dealId);
        return s == OtcEscrow.Status.Settled;
    }

    /// @notice Tokens of the deal unlocked by `at` (claimed or not).
    function unlocked(uint256 at) public view returns (uint256) {
        if (at < cliff) return 0;
        if (at >= end) return amount;
        return (amount * (at - start)) / (end - start);
    }

    /// @notice What can be claimed now: what has unlocked and not been claimed, up to what the box holds.
    function claimable() public view returns (uint256) {
        if (!settled()) return 0;
        uint256 owed = unlocked(block.timestamp) - claimed;
        uint256 held = IERC20Min(token).balanceOf(address(this));
        return owed < held ? owed : held;
    }

    // ──────────────────────────── paying in ──────────────────────────

    /// @notice Called once by LockedOtc with the payment already here: deposit it into the escrow for this deal.
    function payIn(OtcEscrow.Terms calldata t) external payable nonReentrant {
        if (msg.sender != factory) revert NotFactory();
        if (dealId != bytes32(0)) revert AlreadyPaid();
        dealId = escrow.dealId(t);
        token = t.token;
        amount = t.amount;
        payToken = t.payToken;
        price = t.price;
        if (t.payToken == address(0)) {
            if (msg.value != t.price) revert BadValue();
            escrow.depositPayment{value: t.price}(t);
        } else {
            if (msg.value != 0) revert BadValue();
            SafeCall.call(t.payToken, abi.encodeWithSelector(0x095ea7b3, address(escrow), t.price)); // approve
            escrow.depositPayment(t);
        }
    }

    // ──────────────────────────── release ────────────────────────────

    /// @notice Send the beneficiary what has unlocked. Anyone can call it.
    function claim() external nonReentrant returns (uint256) {
        return _claim(beneficiary);
    }

    /// @notice The beneficiary takes what has unlocked to another address (e.g. a wallet that can't hold the token).
    function claimTo(address to) external nonReentrant onlyBeneficiary returns (uint256) {
        if (to == address(0)) revert BadAddress();
        return _claim(to);
    }

    /// @notice The deal expired without settling: send the payment back to the beneficiary. Anyone can call it;
    ///         it asks the escrow for the refund first if nobody has yet.
    function reclaim(OtcEscrow.Terms calldata t) external nonReentrant {
        _reclaim(t, beneficiary);
    }

    /// @notice As reclaim, to another address of the beneficiary's choice.
    function reclaimTo(OtcEscrow.Terms calldata t, address to) external nonReentrant onlyBeneficiary {
        if (to == address(0)) revert BadAddress();
        _reclaim(t, to);
    }

    /// @notice Hand the position (unclaimed tokens, or a pending refund) to another address.
    function setBeneficiary(address to) external onlyBeneficiary {
        if (to == address(0) || to == address(this)) revert BadAddress();
        emit BeneficiaryChanged(beneficiary, to);
        beneficiary = to;
    }

    /// @notice Anything else that ends up here (a token sent by mistake, the deal's token once all of it is claimed,
    ///         HYPE left after a refund) goes to the beneficiary's choice of address. Never the locked tokens.
    function sweep(address asset, address to) external nonReentrant onlyBeneficiary {
        if (to == address(0)) revert BadAddress();
        if (asset == address(0)) {
            // HYPE is only ever a refund: kept back until that refund has been paid out
            if (dealId != bytes32(0) && payToken == address(0) && !reclaimed && !settled()) revert StillOpen();
            (bool ok,) = to.call{value: address(this).balance}("");
            if (!ok) revert TransferFailed();
            return;
        }
        uint256 bal = IERC20Min(asset).balanceOf(address(this));
        if (asset == token && dealId != bytes32(0)) {
            // the deal's token: only once all of it has been claimed, or the deal was refunded instead
            if (!reclaimed && (!settled() || claimed < amount)) revert StillOpen();
        }
        if (asset == payToken && dealId != bytes32(0) && !reclaimed && !settled()) revert StillOpen();
        SafeCall.call(asset, abi.encodeWithSelector(0xa9059cbb, to, bal));
    }

    function _claim(address to) private returns (uint256 amt) {
        if (dealId == bytes32(0)) revert NotPaid();
        if (!settled()) revert NotSettled();
        amt = claimable();
        if (amt == 0) revert NothingToClaim();
        claimed += amt;
        emit Claimed(to, amt);
        SafeCall.call(token, abi.encodeWithSelector(0xa9059cbb, to, amt)); // transfer
    }

    function _reclaim(OtcEscrow.Terms calldata t, address to) private {
        if (dealId == bytes32(0) || reclaimed) revert NotPaid();
        if (escrow.dealId(t) != dealId) revert WrongDeal();
        (OtcEscrow.Status s, bool buyerFunded,,) = escrow.deals(dealId);
        if (s == OtcEscrow.Status.Settled) revert NotSettled();
        if (buyerFunded) {
            // reverts NotExpired before the deadline
            escrow.refund(t);
            (, buyerFunded,,) = escrow.deals(dealId);
            if (buyerFunded) revert StillOpen();
        }
        reclaimed = true;
        emit Reclaimed(to, price);
        if (payToken == address(0)) {
            // HYPE the escrow couldn't push is waiting there for this box
            if (address(this).balance < price && escrow.owedNative(address(this)) != 0) escrow.withdraw();
            (bool ok,) = to.call{value: price}("");
            if (!ok) revert TransferFailed();
        } else {
            SafeCall.call(payToken, abi.encodeWithSelector(0xa9059cbb, to, price));
        }
    }
}

/// @title LockedOtc
/// @notice Locked-token OTC on the desk's escrow: a team sells tokens to a buyer who takes them on an unlock
///         schedule. Each locked deal's buyer on the escrow is its own LockBox, made here: the buyer pays through
///         pay(), the box deposits the payment, receives the tokens when the deal settles and releases them to the
///         buyer as they unlock.
///
///         What binds the lock: the box's address is derived from the beneficiary, the schedule and a nonce, and
///         the deal's salt is lockSalt(beneficiary, lock, nonce). The seller's deposit into a deal whose buyer is
///         that box agrees to both; nobody can pay into it for another beneficiary or another schedule.
///
///         Release: nothing before `cliff`, then linear from `start` to `end` (what accrued since `start` comes free
///         at the cliff), everything at `end`. start == cliff == end is a plain lock until that date.
/// @dev    No owner, admin, pause or upgrade. The escrow's fee applies as usual, paid by the seller's side.
contract LockedOtc {
    struct Lock {
        uint64 start;
        uint64 cliff;
        uint64 end;
    }

    /// @notice Longest schedule accepted: ten years.
    uint256 public constant MAX_LOCK = 3650 days;

    OtcEscrow public immutable escrow;
    /// @notice The box of each paid deal.
    mapping(bytes32 => LockBox) public boxOf;

    event Paid(
        bytes32 indexed dealId,
        address indexed beneficiary,
        address indexed box,
        address token,
        uint256 amount,
        uint64 start,
        uint64 cliff,
        uint64 end
    );

    error BadTerms();
    error BadLock();
    error AlreadyPaid();
    error BadValue();
    error FeeOnTransfer();

    constructor(OtcEscrow escrow_) {
        if (address(escrow_).code.length == 0) revert BadTerms();
        escrow = escrow_;
    }

    // ───────────────────────────── views ─────────────────────────────

    /// @notice The salt a locked deal must carry.
    function lockSalt(address beneficiary, Lock calldata l, bytes32 nonce) public pure returns (bytes32) {
        return keccak256(abi.encode("ombriq.locked.v1", beneficiary, l.start, l.cliff, l.end, nonce));
    }

    /// @notice The box (the deal's buyer on the escrow) for this beneficiary, schedule and nonce.
    function boxAddress(address beneficiary, Lock calldata l, bytes32 nonce) public view returns (address) {
        bytes32 initHash = keccak256(abi.encodePacked(type(LockBox).creationCode, abi.encode(escrow, beneficiary, l.start, l.cliff, l.end)));
        return address(uint160(uint256(keccak256(abi.encodePacked(bytes1(0xff), address(this), nonce, initHash)))));
    }

    // ──────────────────────────── paying ─────────────────────────────

    /// @notice Pay for a locked deal. The caller is its beneficiary: `t.buyer` must be boxAddress(msg.sender, l, nonce)
    ///         and `t.salt` lockSalt(msg.sender, l, nonce). Send HYPE with the call for HYPE deals; approve this
    ///         contract for the payment otherwise.
    function pay(OtcEscrow.Terms calldata t, Lock calldata l, bytes32 nonce) external payable returns (LockBox box) {
        if (t.salt != lockSalt(msg.sender, l, nonce)) revert BadTerms();
        if (t.buyer != boxAddress(msg.sender, l, nonce)) revert BadTerms();
        if (l.start > l.cliff || l.cliff > l.end || l.end > block.timestamp + MAX_LOCK) revert BadLock();
        bytes32 id = escrow.dealId(t);
        if (address(boxOf[id]) != address(0) || t.buyer.code.length != 0) revert AlreadyPaid();

        box = new LockBox{salt: nonce}(escrow, msg.sender, l.start, l.cliff, l.end);
        boxOf[id] = box;
        emit Paid(id, msg.sender, address(box), t.token, t.amount, l.start, l.cliff, l.end);

        if (t.payToken == address(0)) {
            if (msg.value != t.price) revert BadValue();
            box.payIn{value: t.price}(t);
        } else {
            if (msg.value != 0) revert BadValue();
            // straight from the buyer to the box, exact
            uint256 before = IERC20Min(t.payToken).balanceOf(address(box));
            SafeCall.call(t.payToken, abi.encodeWithSelector(0x23b872dd, msg.sender, address(box), t.price)); // transferFrom
            if (IERC20Min(t.payToken).balanceOf(address(box)) - before != t.price) revert FeeOnTransfer();
            box.payIn(t);
        }
    }
}
