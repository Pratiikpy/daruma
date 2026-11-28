// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ReferenceFeed} from "./ReferenceFeed.sol";
import {IPoolOracle} from "./interfaces/IPoolOracle.sol";
import {Twap} from "./libraries/Twap.sol";
import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

/// @notice The account a book takes its agent from: the vault it serves.
interface IAgentSource {
    function agent() external view returns (address);
}

/// @title DecisionBook
/// @notice Every decision Daruma's agent makes, traded or refused, in three moments anyone can check.
///
///         1. Committed (one eye): a hash of the decision, and of the exact trade if there is one, is written before
///            anything happens. The vault refuses a trade whose commitment is not from an earlier block.
///         2. Revealed: the decision is published in full, as a claim about the pool's price at a stated time with a
///            stated probability, and a sentence a person can read. It must match the commitment byte for byte.
///         3. Settled (two eyes): after the stated time anyone may settle it against the pool's own average price,
///            and the world reference is recorded beside it. The squared error of the stated probability enters the
///            agent's calibration, which sets how large a trade the vault allows.
///
///         A decision that is never revealed is settled as the worst possible forecast, so bad decisions cannot be
///         hidden by keeping them secret.
contract DecisionBook is Ownable2Step {
    using Twap for IPoolOracle;

    // ---------------------------------------------------------------------------------------------------- types

    enum Status {
        None,
        Committed,
        Revealed,
        Settled,
        Unrevealed
    }

    /// @notice A decision as it is revealed: a claim about one pool's average tick at the end of a horizon.
    struct Note {
        /// the pool whose price the claim is about
        address pool;
        /// true: the claim is that the average tick ends above `levelTick`; false: below it (a tie is false)
        bool above;
        int24 levelTick;
        /// the stated probability that the claim comes true, in basis points, 0 to 10,000
        uint16 probBps;
        /// seconds from the commitment to the moment the claim is measured
        uint32 horizon;
        /// whether the decision was to trade (true) or to refuse (false)
        bool trade;
    }

    struct Decision {
        bytes32 commitHash;
        bytes32 executionHash;
        uint64 commitBlock;
        uint64 committedAt;
        Status status;
        bool consumed;
        bool late;
        bool refFresh;
        bool poolOutcome;
        bool refOutcome;
        Note note;
        int24 commitTick;
        int24 poolTick;
        int24 refTick;
        uint32 squaredErrorBps2;
    }

    // ---------------------------------------------------------------------------------------------------- constants

    uint16 public constant BPS = 10_000;
    /// @notice The window of the average price a claim is measured on, seconds.
    uint32 public constant SETTLE_WINDOW = 600;
    uint32 public constant MIN_HORIZON = 600;
    uint32 public constant MAX_HORIZON = 7 days;
    /// @notice A decision must be revealed within this long after its horizon ends, or it settles as unrevealed.
    uint32 public constant REVEAL_GRACE = 1 days;
    /// @notice A trade must use its commitment within this many blocks (about ten minutes at two-second blocks).
    uint64 public constant MAX_COMMIT_AGE_BLOCKS = 300;
    /// @notice How many recent settled decisions the calibration score covers.
    uint256 public constant CALIBRATION_WINDOW = 64;
    /// @notice The worst possible squared error, in basis points squared.
    uint32 public constant WORST_SQUARED_ERROR = uint32(BPS) * uint32(BPS);
    /// @notice The window of the average price a claim's level is checked against, ending at the commitment.
    uint32 public constant COMMIT_WINDOW = 300;
    /// @notice How far a claim's level may sit from that average, in ticks (about half a percent).
    uint24 public constant LEVEL_BAND_TICKS = 50;
    /// @notice The least distance, on the claim's hard side, between a claim's level and the price when it was made.
    uint24 public constant MIN_LEVEL_DISTANCE_TICKS = 10;

    // ---------------------------------------------------------------------------------------------------- state

    ReferenceFeed public immutable referenceFeed;
    /// @notice Settled decisions needed before calibration, rather than the cold-start tier, sets the size tier.
    uint32 public immutable coldStartCount;
    uint16 public immutable coldStartTierBps;
    /// @notice Brier score thresholds (basis points of 1) and the tier each earns, best first.
    uint16[3] public tierBrierBps;
    uint16[3] public tierSizeBps;

    address public vault;
    Decision[] private decisions;

    /// @notice The squared errors of the most recent settled decisions, oldest overwritten first.
    uint32[CALIBRATION_WINDOW] private ring;
    uint256 public settledCount;
    uint256 private ringSum;
    /// @notice The lowest id that may still be open; every id below it is settled or expired.
    uint256 public firstOpen;

    bytes32 public lastRoot;
    uint64 public lastAnchoredRecord;
    uint256 public anchorCount;

    // ---------------------------------------------------------------------------------------------------- events

    event VaultBound(address indexed vault);
    event Committed(uint256 indexed id, bytes32 commitHash, bytes32 executionHash, uint64 commitBlock);
    event Consumed(uint256 indexed id, bytes32 executionHash);
    event Revealed(uint256 indexed id, Note note, string text);
    event Settled(
        uint256 indexed id,
        bool poolOutcome,
        int24 poolTick,
        bool refOutcome,
        int24 refTick,
        bool refFresh,
        bool late,
        uint32 squaredErrorBps2,
        address settler
    );
    event SettledUnrevealed(uint256 indexed id, address settler);
    event Anchored(uint256 indexed index, bytes32 root, uint64 fromRecord, uint64 toRecord, bytes32 prevRoot);

    // ---------------------------------------------------------------------------------------------------- errors

    error ZeroAddress();
    error VaultAlreadyBound();
    error VaultNotBound();
    error NotAgent();
    error NotVault();
    error UnknownDecision(uint256 id);
    error WrongStatus(uint256 id, Status status);
    error CommitSameBlock(uint256 id);
    error CommitTooOld(uint256 id);
    error ExecutionHashMismatch(uint256 id);
    error NoTradeCommitted(uint256 id);
    error AlreadyConsumed(uint256 id);
    error RevealMismatch(uint256 id);
    error InvalidNote();
    error TradeFlagMismatch(uint256 id);
    error HorizonNotReached(uint256 id, uint64 at);
    error RevealWindowOpen(uint256 id, uint64 until);
    error TwapUnavailable(address pool);
    error LevelOutOfBand(int24 levelTick, int24 commitTick);
    error AnchorNotContiguous(uint64 expectedFrom);
    error AnchorEmpty();
    error InvalidTiers();
    error RenounceDisabled();

    // ---------------------------------------------------------------------------------------------------- setup

    constructor(
        address owner_,
        ReferenceFeed reference_,
        uint32 coldStartCount_,
        uint16 coldStartTierBps_,
        uint16[3] memory tierBrierBps_,
        uint16[3] memory tierSizeBps_
    ) Ownable(owner_) {
        if (address(reference_) == address(0)) revert ZeroAddress();
        if (coldStartTierBps_ > BPS) revert InvalidTiers();
        for (uint256 i; i < 3; ++i) {
            if (tierSizeBps_[i] > BPS) revert InvalidTiers();
            // a better (lower) Brier score must earn at least as large a tier
            if (i > 0 && (tierBrierBps_[i] < tierBrierBps_[i - 1] || tierSizeBps_[i] > tierSizeBps_[i - 1])) {
                revert InvalidTiers();
            }
        }
        referenceFeed = reference_;
        coldStartCount = coldStartCount_;
        coldStartTierBps = coldStartTierBps_;
        tierBrierBps = tierBrierBps_;
        tierSizeBps = tierSizeBps_;
    }

    /// @notice Ownership cannot be given up. The owner's only power is binding the vault, once.
    function renounceOwnership() public view override onlyOwner {
        revert RenounceDisabled();
    }

    /// @notice Bind the vault this book serves. Once bound it can never change.
    function bindVault(address vault_) external onlyOwner {
        if (vault != address(0)) revert VaultAlreadyBound();
        if (vault_ == address(0)) revert ZeroAddress();
        vault = vault_;
        emit VaultBound(vault_);
    }

    modifier onlyAgent() {
        address v = vault;
        if (v == address(0)) revert VaultNotBound();
        if (msg.sender != IAgentSource(v).agent()) revert NotAgent();
        _;
    }

    // ---------------------------------------------------------------------------------------------------- 1. commit

    /// @notice Commit a decision. `executionHash` binds the exact trade, or is zero for a decision not to trade.
    /// @return id the decision's number
    function commit(bytes32 commitHash, bytes32 executionHash) external onlyAgent returns (uint256 id) {
        id = decisions.length;
        Decision storage d = decisions.push();
        d.commitHash = commitHash;
        d.executionHash = executionHash;
        d.commitBlock = uint64(block.number);
        d.committedAt = uint64(block.timestamp);
        d.status = Status.Committed;
        emit Committed(id, commitHash, executionHash, uint64(block.number));
    }

    /// @notice The vault spends a commitment on the trade it binds. Only from a later block, only once, only soon.
    function consume(uint256 id, bytes32 executionHash) external {
        if (msg.sender != vault) revert NotVault();
        Decision storage d = _get(id);
        if (d.status != Status.Committed && d.status != Status.Revealed) revert WrongStatus(id, d.status);
        if (block.number <= d.commitBlock) revert CommitSameBlock(id);
        if (block.number > d.commitBlock + MAX_COMMIT_AGE_BLOCKS) revert CommitTooOld(id);
        if (d.executionHash == bytes32(0)) revert NoTradeCommitted(id);
        if (d.executionHash != executionHash) revert ExecutionHashMismatch(id);
        if (d.consumed) revert AlreadyConsumed(id);
        d.consumed = true;
        emit Consumed(id, executionHash);
    }

    // ---------------------------------------------------------------------------------------------------- 2. reveal

    /// @notice The hash a commitment must equal for a note, a salt and its sentence.
    function commitmentOf(Note calldata note, bytes32 salt, string calldata text) public view returns (bytes32) {
        return keccak256(abi.encode(block.chainid, address(this), note, salt, keccak256(bytes(text))));
    }

    /// @notice Publish a committed decision. Anyone holding the preimage may reveal it; the hash proves authorship.
    function reveal(uint256 id, Note calldata note, bytes32 salt, string calldata text) external {
        Decision storage d = _get(id);
        if (d.status != Status.Committed) revert WrongStatus(id, d.status);
        if (commitmentOf(note, salt, text) != d.commitHash) revert RevealMismatch(id);
        if (note.pool == address(0) || note.probBps > BPS || note.horizon < MIN_HORIZON || note.horizon > MAX_HORIZON) {
            revert InvalidNote();
        }
        if (note.trade != (d.executionHash != bytes32(0))) revert TradeFlagMismatch(id);

        // a claim must be about the price where it stood when the decision was made, so a record cannot be built
        // from claims that were safe from the start (a level far below the price, stated at 99%)
        uint256 ago = block.timestamp - d.committedAt;
        (
            bool ok,
            int24 commitTick
            // the cast is guarded by the comparison with type(uint32).max on the same line
            // forge-lint: disable-next-line(unsafe-typecast)
        ) = ago <= type(uint32).max ? IPoolOracle(note.pool).tryMeanTick(COMMIT_WINDOW, uint32(ago)) : (false, int24(0));
        if (!ok) revert TwapUnavailable(note.pool);
        // and the level sits on the claim's hard side, at least MIN_LEVEL_DISTANCE_TICKS away: "ends above" a level
        // over that price, "ends below" a level under it, and settlement counts a tie as false, so no claim is true
        // because the price stood still or was nudged a tick
        int256 distance = int256(note.levelTick) - int256(commitTick);
        int256 onHardSide = note.above ? distance : -distance;
        if (onHardSide < int256(uint256(MIN_LEVEL_DISTANCE_TICKS)) || onHardSide > int256(uint256(LEVEL_BAND_TICKS))) {
            revert LevelOutOfBand(note.levelTick, commitTick);
        }

        d.note = note;
        d.commitTick = commitTick;
        d.status = Status.Revealed;
        emit Revealed(id, note, text);
    }

    // ---------------------------------------------------------------------------------------------------- 3. settle

    /// @notice Settle a revealed decision once its horizon has passed. Anyone may call it.
    /// @dev The claim is measured on the pool's average tick over the `SETTLE_WINDOW` ending at the horizon. When the
    ///      pool's history no longer reaches back that far, the latest window is used and the decision is marked late.
    function settle(uint256 id) external {
        Decision storage d = _get(id);
        if (d.status != Status.Revealed) revert WrongStatus(id, d.status);
        uint64 end = d.committedAt + d.note.horizon;
        // horizons are at least ten minutes; a sequencer's few seconds of skew do not matter
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp < end) revert HorizonNotReached(id, end);

        _measurePool(d, end);
        _measureReference(d, end);
        uint32 se = _squaredError(d.note.probBps, d.poolOutcome);
        // a late settlement is measured at a moment someone chose, so it scores the worse of the two outcomes: the
        // agent gains nothing by letting a decision go unsettled until the horizon falls out of the pool's history.
        // The same holds when the world reference does not confirm the pool's outcome, because it disagrees or was
        // not fresh at the horizon: a record cannot be built by nudging a thin pool across a level the world did not
        // cross, nor by settling while the keeper is silent
        if (d.late || !d.refFresh || d.refOutcome != d.poolOutcome) {
            uint32 other = _squaredError(d.note.probBps, !d.poolOutcome);
            if (other > se) se = other;
        }
        d.squaredErrorBps2 = se;
        d.status = Status.Settled;
        _record(se);
        _advance();
        emit Settled(id, d.poolOutcome, d.poolTick, d.refOutcome, d.refTick, d.refFresh, d.late, se, msg.sender);
    }

    /// @dev The pool's average tick over the window ending at the horizon, or the latest window marked late.
    function _measurePool(Decision storage d, uint64 end) private {
        IPoolOracle pool = IPoolOracle(d.note.pool);
        uint256 ago = block.timestamp - end;
        bool ok;
        int24 tick;
        // guarded by the comparison with type(uint32).max on the same line
        // forge-lint: disable-next-line(unsafe-typecast)
        if (ago <= type(uint32).max) (ok, tick) = pool.tryMeanTick(SETTLE_WINDOW, uint32(ago));
        if (!ok) {
            (ok, tick) = pool.tryMeanTick(SETTLE_WINDOW, 0);
            if (!ok) revert TwapUnavailable(address(pool));
            d.late = true;
        }
        d.poolTick = tick;
        d.poolOutcome = d.note.above ? tick > d.note.levelTick : tick < d.note.levelTick;
    }

    /// @dev The world reference beside the pool's outcome. It counts as measured at the horizon only when the feed's
    ///      latest value was written within one settle window of it; otherwise the outcome is kept but marked.
    function _measureReference(Decision storage d, uint64 end) private {
        (int24 refTick, uint64 refAt,) = referenceFeed.read(d.note.pool);
        d.refTick = refTick;
        d.refFresh = refAt != 0 && uint256(refAt) + SETTLE_WINDOW >= end && refAt <= uint256(end) + SETTLE_WINDOW;
        d.refOutcome = d.note.above ? refTick > d.note.levelTick : refTick < d.note.levelTick;
    }

    /// @notice Settle a decision that was never revealed as the worst possible forecast. Anyone may call it.
    function settleUnrevealed(uint256 id) external {
        Decision storage d = _get(id);
        if (d.status != Status.Committed) revert WrongStatus(id, d.status);
        uint64 until = d.committedAt + MAX_HORIZON + REVEAL_GRACE;
        // the reveal window is more than a day; seconds of skew do not matter
        // forge-lint: disable-next-line(block-timestamp)
        if (block.timestamp <= until) revert RevealWindowOpen(id, until);
        d.status = Status.Unrevealed;
        d.squaredErrorBps2 = WORST_SQUARED_ERROR;
        _record(WORST_SQUARED_ERROR);
        _advance();
        emit SettledUnrevealed(id, msg.sender);
    }

    // ---------------------------------------------------------------------------------------------------- anchors

    /// @notice Anchor the root of the next contiguous range of the off-chain record. Only the agent may anchor.
    function anchor(bytes32 root, uint64 fromRecord, uint64 toRecord) external onlyAgent {
        if (toRecord < fromRecord) revert AnchorEmpty();
        uint64 expected = anchorCount == 0 ? 0 : lastAnchoredRecord + 1;
        if (fromRecord != expected) revert AnchorNotContiguous(expected);
        bytes32 prev = lastRoot;
        emit Anchored(anchorCount, root, fromRecord, toRecord, prev);
        lastRoot = root;
        lastAnchoredRecord = toRecord;
        anchorCount++;
    }

    // ---------------------------------------------------------------------------------------------------- views

    function count() external view returns (uint256) {
        return decisions.length;
    }

    function decision(uint256 id) external view returns (Decision memory) {
        return _get(id);
    }

    /// @notice What the vault needs to check a trade against its decision, in one call.
    function tradeView(uint256 id)
        external
        view
        returns (bool revealed, Note memory note, uint64 commitBlock, bytes32 executionHash, bool consumed)
    {
        Decision storage d = _get(id);
        return (d.status == Status.Revealed, d.note, d.commitBlock, d.executionHash, d.consumed);
    }

    /// @notice The Brier score of the recent settled decisions, in basis points of 1 (a perfect record is 0, always
    ///         saying 50% scores 2,500), with how many decisions it covers and how many have been settled in all.
    function calibration() public view returns (uint256 brierBps, uint256 covered, uint256 settledTotal) {
        covered = settledCount < CALIBRATION_WINDOW ? settledCount : CALIBRATION_WINDOW;
        if (covered == 0) return (0, 0, 0);
        brierBps = ringSum / covered / BPS;
        return (brierBps, covered, settledCount);
    }

    /// @notice The share of the mandate's per-trade cap the agent may use, from its calibration, in basis points.
    function sizeTierBps() external view returns (uint16) {
        (uint256 brier,, uint256 total) = calibration();
        if (total < coldStartCount) return coldStartTierBps;
        for (uint256 i; i < 3; ++i) {
            if (brier <= tierBrierBps[i]) return tierSizeBps[i];
        }
        return 0;
    }

    /// @notice The oldest decision not yet settled, or `count()` when every decision is settled.
    function oldestOpen() external view returns (uint256 id, uint64 committedAt) {
        uint256 n = decisions.length;
        for (id = firstOpen; id < n; ++id) {
            Status s = decisions[id].status;
            if (s == Status.Committed || s == Status.Revealed) return (id, decisions[id].committedAt);
        }
        return (n, 0);
    }

    // ---------------------------------------------------------------------------------------------------- internals

    function _get(uint256 id) private view returns (Decision storage) {
        if (id >= decisions.length) revert UnknownDecision(id);
        return decisions[id];
    }

    function _squaredError(uint16 probBps, bool outcome) private pure returns (uint32) {
        uint256 target = outcome ? BPS : 0;
        uint256 diff = probBps > target ? probBps - target : target - probBps;
        // diff is at most 10,000, so diff * diff is at most 1e8, below 2**32
        // forge-lint: disable-next-line(unsafe-typecast)
        return uint32(diff * diff);
    }

    function _record(uint32 se) private {
        uint256 slot = settledCount % CALIBRATION_WINDOW;
        if (settledCount >= CALIBRATION_WINDOW) ringSum -= ring[slot];
        ring[slot] = se;
        ringSum += se;
        settledCount++;
    }

    /// @dev Moves `firstOpen` past settled decisions, a bounded number of steps per call.
    function _advance() private {
        uint256 n = decisions.length;
        uint256 i = firstOpen;
        uint256 stop = i + 32;
        while (i < n && i < stop) {
            Status s = decisions[i].status;
            if (s == Status.Committed || s == Status.Revealed) break;
            ++i;
        }
        firstOpen = i;
    }
}
