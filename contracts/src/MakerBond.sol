// SPDX-License-Identifier: MIT
pragma solidity 0.8.24;

import {OtcEscrow} from "./OtcEscrow.sol";

interface IERC20Bond {
    function balanceOf(address) external view returns (uint256);
}

interface IERC1271 {
    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4);
}

/// @title MakerBond
/// @notice Makers lock the platform token as a bond behind their quotes. A maker whose quote was taken, and
///         whose counterparty deposited in time, but who then never deposited their own side, loses the stake
///         they named: half is burned, half goes to the counterparty they left waiting.
///
///         How a bonded deal works, against the unchanged OtcEscrow:
///         1. The maker signs a Commitment with their quote (EIP-712): the deal's economics (token, amount,
///            pay token, price, payout, relayer fee), their role, the stake at risk, the least time they
///            need to deposit (minWindow) and until when the commitment can be used (expiry).
///         2. The requester accepts the quote, deposits their own side into the escrow, then registers the
///            deal here with the commitment. Registering checks, on the escrow itself, that the deal is
///            open, the requester's side is in and the maker's isn't, that the terms match the commitment,
///            and that the maker has at least minWindow left before the deadline.
///         3. If the deal still hasn't settled at its deadline, anyone can slash. If the maker deposited,
///            the deal settled in that same transaction and there is nothing to slash.
///
///         One commitment registers one deal only (per maker and quoteKey), so a commitment can't be turned
///         against the maker twice. Only the party left waiting registers, so a maker can't spend their own
///         commitment first on a cheaper one. The stake of every registered deal is held back from
///         withdrawals until that deal is slashed, or released once it settled; and a withdrawal also waits
///         WITHDRAW_DELAY, and never before the deadline of the latest deal registered against the maker.
/// @dev    No owner, no admin key, no pause, no upgrade. All configuration is immutable.
contract MakerBond {
    // ───────────────────────────── types ─────────────────────────────

    /// @notice What a maker signs with a bonded quote.
    struct Commitment {
        bytes32 quoteKey; // a fresh random value per quote; one deal per (maker, quoteKey)
        address maker; // the bonded wallet, and the party that must deposit
        uint8 role; // 0: the maker sells (deposits the tokens); 1: the maker buys (deposits the payment)
        address token;
        uint256 amount;
        address payToken;
        uint256 price;
        address sellerPayout; // role 0: where the maker is paid (checked); role 1: ignored
        uint256 relayerFee;
        uint256 stake; // platform tokens at risk on this deal
        uint64 minWindow; // seconds the maker needs between registration and the deadline
        uint64 expiry; // unix seconds; the commitment can't be registered after this
    }

    struct Claim {
        address maker;
        address counterparty; // receives the other half of a slash
        uint64 deadline;
        bool done;
        uint256 stake;
    }

    struct Pending {
        uint256 amount;
        uint64 unlockAt;
    }

    // ──────────────────────────── constants ──────────────────────────

    address public constant DEAD = 0x000000000000000000000000000000000000dEaD;
    /// @notice A withdrawal waits this long after it is asked for.
    uint64 public constant WITHDRAW_DELAY = 10 days;
    /// @notice The least minWindow a commitment may name: a maker always gets at least this long to deposit.
    uint64 public constant MIN_WINDOW_FLOOR = 15 minutes;
    /// @notice A registered deal's deadline can be at most this far away (the desk's own limit).
    uint64 public constant MAX_DEAL_WINDOW = 7 days;

    bytes32 public constant COMMITMENT_TYPEHASH = keccak256(
        "Commitment(bytes32 quoteKey,address maker,uint8 role,address token,uint256 amount,address payToken,uint256 price,address sellerPayout,uint256 relayerFee,uint256 stake,uint64 minWindow,uint64 expiry)"
    );
    bytes32 private constant DOMAIN_TYPEHASH =
        keccak256("EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)");
    uint256 private constant SECP256K1N_HALF = 0x7FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF5D576E7357A4501DDFE92F46681B20A0;

    // ──────────────────────────── immutables ─────────────────────────

    /// @notice The escrow whose deals this contract judges.
    OtcEscrow public immutable escrow;
    /// @notice The platform token makers bond.
    address public immutable bondToken;

    uint256 private immutable _initialChainId;
    bytes32 private immutable _initialDomainSeparator;

    // ───────────────────────────── storage ───────────────────────────

    /// @notice Platform tokens each maker has bonded (including any waiting to be withdrawn: still at stake).
    mapping(address => uint256) public bonded;
    mapping(address => Pending) public pending;
    /// @notice A withdrawal can't complete before this: the deadline of the latest deal registered against the maker.
    mapping(address => uint64) public lockedUntil;
    /// @notice Stake on each maker's registered deals not yet slashed or released: it can't be withdrawn.
    mapping(address => uint256) public atRisk;
    /// @notice keccak256(maker, quoteKey) => the deal it was registered for.
    mapping(bytes32 => bytes32) public dealOf;
    /// @notice deal id => what is at stake on it.
    mapping(bytes32 => Claim) public claims;

    uint256 private _lock = 1;

    // ───────────────────────────── events ────────────────────────────

    event Bonded(address indexed maker, uint256 amount);
    event WithdrawRequested(address indexed maker, uint256 amount, uint64 unlockAt);
    event Withdrawn(address indexed maker, uint256 amount);
    event Registered(bytes32 indexed dealId, address indexed maker, bytes32 quoteKey, address counterparty, uint256 stake, uint64 deadline);
    event Slashed(bytes32 indexed dealId, address indexed maker, uint256 burned, uint256 paid, address counterparty);
    event Released(bytes32 indexed dealId, address indexed maker, uint256 stake);

    // ───────────────────────────── errors ────────────────────────────

    error Reentrancy();
    error BadConfig();
    error BadAmount();
    error TransferFailed();
    error NotYet();
    error BadSignature();
    error BadCommitment();
    error TermsMismatch();
    error AlreadyRegistered();
    error NotFunded();
    error TooLate();
    error NotSlashable();
    error NotYourDeal();
    error Underbonded();

    modifier nonReentrant() {
        if (_lock != 1) revert Reentrancy();
        _lock = 2;
        _;
        _lock = 1;
    }

    constructor(OtcEscrow escrow_, address bondToken_) {
        if (address(escrow_).code.length == 0 || bondToken_.code.length == 0) revert BadConfig();
        escrow = escrow_;
        bondToken = bondToken_;
        _initialChainId = block.chainid;
        _initialDomainSeparator = _buildDomainSeparator();
    }

    // ───────────────────────────── views ─────────────────────────────

    function DOMAIN_SEPARATOR() public view returns (bytes32) {
        return block.chainid == _initialChainId ? _initialDomainSeparator : _buildDomainSeparator();
    }

    /// @notice The EIP-712 digest a maker signs for `c`.
    function commitmentDigest(Commitment calldata c) public view returns (bytes32) {
        bytes32 structHash = keccak256(
            abi.encode(
                COMMITMENT_TYPEHASH,
                c.quoteKey,
                c.maker,
                c.role,
                c.token,
                c.amount,
                c.payToken,
                c.price,
                c.sellerPayout,
                c.relayerFee,
                c.stake,
                c.minWindow,
                c.expiry
            )
        );
        return keccak256(abi.encodePacked("\x19\x01", DOMAIN_SEPARATOR(), structHash));
    }

    // ───────────────────────────── bonds ─────────────────────────────

    /// @notice Lock `amount` of the platform token as your bond (approve this contract first).
    function deposit(uint256 amount) external nonReentrant {
        if (amount == 0) revert BadAmount();
        uint256 before = IERC20Bond(bondToken).balanceOf(address(this));
        _call(abi.encodeWithSelector(0x23b872dd, msg.sender, address(this), amount)); // transferFrom
        // a fee-on-transfer token would bond less than it says
        if (IERC20Bond(bondToken).balanceOf(address(this)) - before != amount) revert BadAmount();
        bonded[msg.sender] += amount;
        emit Bonded(msg.sender, amount);
    }

    /// @notice Ask to withdraw `amount` (replacing any earlier request). It stays bonded, and at stake, until withdraw().
    function requestWithdraw(uint256 amount) external {
        if (amount == 0 || amount > bonded[msg.sender]) revert BadAmount();
        uint64 unlockAt = uint64(block.timestamp) + WITHDRAW_DELAY;
        pending[msg.sender] = Pending(amount, unlockAt);
        emit WithdrawRequested(msg.sender, amount, unlockAt);
    }

    /// @notice Complete a withdrawal once its delay is over and no registered deal of yours is still running.
    ///         Only the bond not at stake on a registered deal leaves; the rest of the request stays pending.
    function withdraw() external nonReentrant {
        Pending memory p = pending[msg.sender];
        if (p.amount == 0) revert BadAmount();
        if (block.timestamp < p.unlockAt || block.timestamp < lockedUntil[msg.sender]) revert NotYet();
        // what isn't at stake (a slash may also have taken part of the bond since the request)
        uint256 free = bonded[msg.sender] - atRisk[msg.sender];
        uint256 amt = p.amount < free ? p.amount : free;
        if (amt == 0) revert NotYet();
        if (amt == p.amount) delete pending[msg.sender];
        else pending[msg.sender].amount = p.amount - amt;
        bonded[msg.sender] -= amt;
        _call(abi.encodeWithSelector(0xa9059cbb, msg.sender, amt)); // transfer
        emit Withdrawn(msg.sender, amt);
    }

    // ─────────────────────────── bonded deals ────────────────────────

    /// @notice Register a deal against the maker's commitment, after depositing your own side into the escrow.
    ///         Sent by the party left waiting: the buyer when the maker sells (role 0), the seller or their
    ///         payout address when the maker buys (role 1). Everything else is checked against the escrow.
    function register(OtcEscrow.Terms calldata t, Commitment calldata c, bytes calldata sig)
        external
        nonReentrant
        returns (bytes32 id)
    {
        if (block.timestamp > c.expiry) revert TooLate();
        if (c.stake == 0 || c.minWindow < MIN_WINDOW_FLOOR || c.role > 1) revert BadCommitment();
        if (!_validSig(c.maker, commitmentDigest(c), sig)) revert BadSignature();

        // the deal must be exactly what the maker quoted, with the maker as the party it names
        if (t.token != c.token || t.amount != c.amount || t.payToken != c.payToken || t.price != c.price || t.relayerFee != c.relayerFee) {
            revert TermsMismatch();
        }
        if (c.role == 0 ? (t.seller != c.maker || t.sellerPayout != c.sellerPayout) : t.buyer != c.maker) revert TermsMismatch();
        // the maker gets at least minWindow from now, and the deal can't run on for longer than the desk allows
        if (t.deadline < block.timestamp + c.minWindow || t.deadline > block.timestamp + MAX_DEAL_WINDOW) revert TooLate();

        id = escrow.dealId(t);
        (OtcEscrow.Status status, bool buyerFunded, bool sellerFunded,) = escrow.deals(id);
        // the requester's side is in, the maker's isn't (had both been in, the deal would have settled)
        if (status != OtcEscrow.Status.Open) revert NotFunded();
        if (c.role == 0 ? (!buyerFunded || sellerFunded) : (!sellerFunded || buyerFunded)) revert NotFunded();

        bytes32 key = keccak256(abi.encode(c.maker, c.quoteKey));
        if (dealOf[key] != bytes32(0) || claims[id].maker != address(0)) revert AlreadyRegistered();
        // only the one left waiting: otherwise the maker could register the same deal first under a commitment
        // of their own with a token stake, and the real one could never be registered
        if (c.role == 0 ? msg.sender != t.buyer : (msg.sender != t.seller && msg.sender != t.sellerPayout)) revert NotYourDeal();
        // the stake must be there, on top of what other deals already hold
        if (bonded[c.maker] < atRisk[c.maker] + c.stake) revert Underbonded();
        atRisk[c.maker] += c.stake;
        dealOf[key] = id;
        // role 0: the buyer waited; role 1: the seller waited, and is paid where they asked
        address counterparty = c.role == 0 ? t.buyer : t.sellerPayout;
        claims[id] = Claim({maker: c.maker, counterparty: counterparty, deadline: t.deadline, done: false, stake: c.stake});
        if (t.deadline > lockedUntil[c.maker]) lockedUntil[c.maker] = t.deadline;
        emit Registered(id, c.maker, c.quoteKey, counterparty, c.stake, t.deadline);
    }

    /// @notice After the deadline of a registered deal that never settled: burn half the maker's stake and pay
    ///         the other half to the counterparty. Callable by anyone, once per deal.
    function slash(bytes32 id) external nonReentrant {
        Claim storage cl = claims[id];
        if (cl.maker == address(0) || cl.done) revert NotSlashable();
        if (block.timestamp < cl.deadline) revert NotYet();
        (OtcEscrow.Status status,,,) = escrow.deals(id);
        if (status == OtcEscrow.Status.Settled) revert NotSlashable();
        cl.done = true;
        atRisk[cl.maker] -= cl.stake;
        uint256 have = bonded[cl.maker];
        uint256 amt = cl.stake < have ? cl.stake : have;
        bonded[cl.maker] = have - amt;
        uint256 burned = amt / 2;
        uint256 paid = amt - burned;
        if (burned != 0) _call(abi.encodeWithSelector(0xa9059cbb, DEAD, burned));
        if (paid != 0) _call(abi.encodeWithSelector(0xa9059cbb, cl.counterparty, paid));
        emit Slashed(id, cl.maker, burned, paid, cl.counterparty);
    }

    /// @notice A registered deal that settled: its stake is no longer at risk. Callable by anyone, once per deal.
    function release(bytes32 id) external {
        Claim storage cl = claims[id];
        if (cl.maker == address(0) || cl.done) revert NotSlashable();
        (OtcEscrow.Status status,,,) = escrow.deals(id);
        if (status != OtcEscrow.Status.Settled) revert NotYet();
        cl.done = true;
        atRisk[cl.maker] -= cl.stake;
        emit Released(id, cl.maker, cl.stake);
    }

    // ───────────────────────────── internals ─────────────────────────

    function _validSig(address signer, bytes32 digest, bytes calldata sig) private view returns (bool) {
        if (signer.code.length != 0) {
            // a smart wallet (a Safe, for one) answers for itself
            try IERC1271(signer).isValidSignature(digest, sig) returns (bytes4 magic) {
                return magic == IERC1271.isValidSignature.selector;
            } catch {
                return false;
            }
        }
        if (sig.length != 65) return false;
        bytes32 r = bytes32(sig[0:32]);
        bytes32 s = bytes32(sig[32:64]);
        uint8 v = uint8(sig[64]);
        if (uint256(s) > SECP256K1N_HALF || (v != 27 && v != 28)) return false;
        address got = ecrecover(digest, v, r, s);
        return got != address(0) && got == signer;
    }

    function _call(bytes memory data) private {
        (bool ok, bytes memory ret) = bondToken.call(data);
        if (!ok || (ret.length != 0 && !abi.decode(ret, (bool)))) revert TransferFailed();
    }

    function _buildDomainSeparator() private view returns (bytes32) {
        return keccak256(abi.encode(DOMAIN_TYPEHASH, keccak256("Ombriq Maker Bond"), keccak256("1"), block.chainid, address(this)));
    }
}
