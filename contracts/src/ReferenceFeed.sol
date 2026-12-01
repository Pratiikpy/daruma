// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Ownable, Ownable2Step} from "@openzeppelin/contracts/access/Ownable2Step.sol";

/// @title ReferenceFeed
/// @notice The world price of each traded pool's asset, written by Daruma's keeper and bounded so that a wrong or
///         compromised keeper can move it only slowly.
/// @dev A reference is stored as a tick in the pool's own price domain: the price of token1 in token0 in raw units,
///      so it compares directly with the pool's `slot0` and TWAP ticks, and one tick is about one basis point.
///
///      Movement is rate-limited by a budget of ticks that refills at `maxHourTicks` per hour up to `maxHourTicks`:
///      over any period of T seconds the reference can move at most `maxHourTicks * (1 + T / 3600)` ticks, and never
///      more than `maxStepTicks` in one update.
///
///      Trust stated plainly: the keeper is operated by Daruma. The bounds limit how far and how fast it can move a
///      reference; staleness makes a silent keeper visible. Contracts that read this feed use it only to tighten
///      their own checks, never to loosen them, and nothing that moves funds out depends on it.
contract ReferenceFeed is Ownable2Step {
    /// @notice Limits on one pool's reference.
    struct Config {
        bool enabled;
        /// largest change allowed in one update, in ticks
        uint24 maxStepTicks;
        /// movement budget per hour, and its cap, in ticks
        uint24 maxHourTicks;
        /// least time between two updates, seconds
        uint32 minInterval;
        /// a reference older than this is stale, seconds
        uint32 maxAge;
    }

    /// @notice One pool's current reference and its remaining movement budget.
    struct Ref {
        int24 tick;
        uint64 updatedAt;
        uint24 budget;
    }

    uint32 public constant HOUR = 3600;
    /// @notice The widest bounds the owner may set; anything wider is refused.
    uint24 public constant MAX_STEP_LIMIT = 500;
    uint24 public constant MAX_HOUR_LIMIT = 2000;
    uint32 public constant MAX_AGE_LIMIT = 1 days;

    address public keeper;
    mapping(address pool => Config) public configOf;
    mapping(address pool => Ref) public refOf;

    event KeeperSet(address indexed keeper);
    event Configured(address indexed pool, Config config, int24 initialTick);
    event Updated(address indexed pool, int24 tick, int24 previousTick, uint24 budgetLeft, uint64 at);

    error NotKeeper();
    error ZeroAddress();
    error PoolNotConfigured(address pool);
    error BoundsInvalid();
    error TooSoon(uint64 readyAt);
    error StepTooLarge(uint256 step, uint24 maxStep);
    error BudgetExceeded(uint256 step, uint24 budget);
    error Stale(address pool, uint64 updatedAt);
    error LengthMismatch();
    error RenounceDisabled();
    /// @notice A reset reference reads as stale until the keeper writes a step from it: this time marks one.
    uint64 internal constant RESET_AT = 1;
    event ReferenceReset(address indexed pool, int24 tick, int24 previousTick);

    modifier onlyKeeper() {
        if (msg.sender != keeper) revert NotKeeper();
        _;
    }

    constructor(address owner_, address keeper_) Ownable(owner_) {
        if (keeper_ == address(0)) revert ZeroAddress();
        keeper = keeper_;
        emit KeeperSet(keeper_);
    }

    /// @notice Ownership cannot be given up: a feed with no owner could never be corrected.
    function renounceOwnership() public view override onlyOwner {
        revert RenounceDisabled();
    }

    function setKeeper(address keeper_) external onlyOwner {
        if (keeper_ == address(0)) revert ZeroAddress();
        keeper = keeper_;
        emit KeeperSet(keeper_);
    }

    /// @notice Set a pool's bounds and, the first time, its starting reference. A disabled pool always reads as stale.
    ///         Once a pool has a reference, the owner may change its bounds, keeping the tick (the budget left is
    ///         capped at the new bounds, the time of the last write stays the keeper's); or reset the tick to correct
    ///         a wrong one, which then reads as stale until the keeper writes a step from it. The owner alone can
    ///         never make a moved reference fresh (F7b, M4), and can still undo a wrong one (vault v2 review, M2).
    function configure(address pool, Config calldata config, int24 initialTick) external onlyOwner {
        if (pool == address(0)) revert ZeroAddress();
        if (
            config.maxStepTicks == 0 || config.maxStepTicks > MAX_STEP_LIMIT || config.maxHourTicks > MAX_HOUR_LIMIT
                || config.maxStepTicks > config.maxHourTicks || config.maxAge == 0 || config.maxAge > MAX_AGE_LIMIT
        ) revert BoundsInvalid();
        Ref memory r = refOf[pool];
        if (r.updatedAt != 0) {
            if (r.budget > config.maxHourTicks) r.budget = config.maxHourTicks;
            if (initialTick != r.tick) {
                emit ReferenceReset(pool, initialTick, r.tick);
                r.tick = initialTick;
                r.updatedAt = RESET_AT;
            }
            configOf[pool] = config;
            refOf[pool] = r;
        } else {
            configOf[pool] = config;
            refOf[pool] = Ref({tick: initialTick, updatedAt: uint64(block.timestamp), budget: config.maxHourTicks});
        }
        emit Configured(pool, config, initialTick);
    }

    /// @notice Write one pool's reference, within its bounds.
    function update(address pool, int24 tick) public onlyKeeper {
        Config memory c = configOf[pool];
        if (!c.enabled) revert PoolNotConfigured(pool);
        Ref memory r = refOf[pool];
        uint64 nowTs = uint64(block.timestamp);
        uint64 readyAt = r.updatedAt + c.minInterval;
        if (nowTs < readyAt) revert TooSoon(readyAt);

        uint256 step = _abs(int256(tick) - int256(r.tick));
        if (step > c.maxStepTicks) revert StepTooLarge(step, c.maxStepTicks);

        uint256 budget = uint256(r.budget) + (uint256(nowTs - r.updatedAt) * c.maxHourTicks) / HOUR;
        if (budget > c.maxHourTicks) budget = c.maxHourTicks;
        // budget is capped at maxHourTicks, a uint24, two lines above
        // forge-lint: disable-next-line(unsafe-typecast)
        if (step > budget) revert BudgetExceeded(step, uint24(budget));
        // budget - step is at most budget, which is capped at maxHourTicks, a uint24
        // forge-lint: disable-next-line(unsafe-typecast)
        uint24 left = uint24(budget - step);

        refOf[pool] = Ref({tick: tick, updatedAt: nowTs, budget: left});
        emit Updated(pool, tick, r.tick, left, nowTs);
    }

    /// @notice Write several pools' references in one transaction; each is bounded on its own.
    function updateMany(address[] calldata pools, int24[] calldata ticks) external onlyKeeper {
        if (pools.length != ticks.length) revert LengthMismatch();
        for (uint256 i; i < pools.length; ++i) {
            update(pools[i], ticks[i]);
        }
    }

    /// @notice A pool's reference, its time, and whether it is fresh.
    function read(address pool) public view returns (int24 tick, uint64 updatedAt, bool fresh) {
        Config memory c = configOf[pool];
        Ref memory r = refOf[pool];
        // staleness is measured in minutes; a sequencer's few seconds of skew do not matter
        // forge-lint: disable-next-line(block-timestamp)
        fresh = c.enabled && r.updatedAt != 0 && block.timestamp <= uint256(r.updatedAt) + c.maxAge;
        return (r.tick, r.updatedAt, fresh);
    }

    /// @notice A pool's reference, reverting when it is stale or the pool is not configured.
    function readFresh(address pool) external view returns (int24 tick) {
        (int24 t, uint64 at, bool fresh) = read(pool);
        if (!fresh) revert Stale(pool, at);
        return t;
    }

    function _abs(int256 x) private pure returns (uint256) {
        return uint256(x >= 0 ? x : -x);
    }
}
