// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IDecisionBookForVault, IReferenceForVault, ISwapRouter02, IV3Factory} from "./interfaces/IHskSwap.sol";
import {MandateRules} from "./libraries/MandateRules.sol";
import {TradeGates} from "./libraries/TradeGates.sol";
import {VaultAdmin} from "./libraries/VaultAdmin.sol";
import {VaultLedger} from "./libraries/VaultLedger.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

/// @title MandateVault
/// @notice One owner's funds, traded on HSKSwap by an agent key only inside limits the owner signed.
///
///         The agent can swap and nothing else. It cannot withdraw, name a router, a path, a recipient or calldata,
///         or loosen any limit. Every trade needs a decision the agent committed in an earlier block and revealed as a
///         claim consistent with the trade. Stops, a dead-man exit and reconciliation can be triggered by anyone.
///         The owner can always withdraw, to itself only, whatever else is broken.
///
///         The vault holds the state, the roles and the entry points. The logic lives in linked libraries that run
///         on this state through one storage pointer (the pattern Aave's pool uses), so the vault fits the chain's
///         24,576-byte contract size limit: TradeGates (every check before a swap), VaultLedger (swaps, stops,
///         funds, positions, value and risk), VaultAdmin (mandate, pool and agent changes), MandateRules (the
///         mandate's fields) and VaultPricing (the price arithmetic).
contract MandateVault is EIP712, ReentrancyGuardTransient {
    // ------------------------------------------------------------------------------------------------ types

    /// @notice The limits the owner signs. A field set to zero is off where noted.
    struct Mandate {
        uint64 version;
        uint64 expiry;
        /// largest trade, in the quote token's units, valued at the TWAP
        uint128 maxTradeQuote;
        uint128 dailyNotionalQuote;
        /// largest realised cost (value in minus value out, at the TWAP) per UTC day
        uint128 dailyCostQuote;
        uint16 maxTradesPerDay;
        uint32 cooldown;
        /// largest share of the vault's value one asset may hold after a buy
        uint16 maxAssetBps;
        /// least share of the vault's value held in the quote token after a buy
        uint16 minCashBps;
        /// worst fill allowed below the TWAP value, after the pool's fee
        uint16 maxSlippageBps;
        /// largest gap between spot and TWAP at which the vault will trade
        uint16 maxSpotTwapBps;
        /// largest gap between spot and the world reference at which the vault will buy
        uint16 maxRefDevBps;
        /// furthest the price may move during one trade, enforced as a price limit
        uint16 maxImpactBps;
        /// loss from the day's opening value that stops buying for the rest of the day
        uint16 dailyLossBps;
        /// least probability the agent must state before the vault lets it trade
        uint16 minTradeProbBps;
        /// stop-loss below cost (0 off), trailing stop below the peak (0 off), holding time (0 off), take profit (0 off)
        uint16 stopLossBps;
        uint16 trailingBps;
        uint32 maxHolding;
        uint16 takeProfitBps;
        /// how far below the lower of TWAP and spot a stop may sell
        uint16 exitSlipBps;
        uint32 twapWindow;
        /// a silent agent this long lets anyone close positions (0 off)
        uint32 heartbeatTimeout;
        /// whether reaching the ladder's top step lets anyone close positions, or only stops buying
        bool closeOnHalt;
    }

    /// @notice One trade the agent asks for.
    struct Trade {
        address pool;
        /// true: quote token in, asset out; false: asset in, quote token out
        bool buy;
        uint256 amountIn;
        uint256 minOut;
        uint64 deadline;
        uint256 decisionId;
    }

    /// @notice A rule the owner signs once (PRD T4 and T9, HUMAN 14): buy or sell in one listed pool, never past the
    ///         owner's price limit, up to `total` in all and `maxPerFill` at a time, at most once in `minInterval`,
    ///         until `expiry`. The agent carries it out under every gate but the decision (a rule is the owner's wish,
    ///         not the agent's forecast, so it is never graded as one); the owner or the guardian may cancel it.
    struct Rule {
        address pool;
        bool buy;
        /// the pool's tick at the owner's price limit: a buy never pays more per unit, a sell never takes less
        int24 limitTick;
        /// the most going in, over every fill: quote units for a buy, asset units for a sell
        uint256 total;
        uint256 maxPerFill;
        uint32 minInterval;
        uint64 expiry;
        /// makes two otherwise equal rules two rules
        uint256 salt;
    }

    /// @notice How much of a rule has been carried out, when last, and whether it was cancelled.
    struct RuleState {
        uint256 filled;
        uint64 lastFill;
        bool cancelled;
    }

    struct PoolCfg {
        address asset;
        bool assetIsToken0;
        uint24 fee;
        bool enabled;
        bool sellOnly;
        uint128 minLiquidity;
        bytes32 assetCodeHash;
    }

    struct Position {
        uint256 qty;
        uint256 costQuote;
        /// highest value of one whole unit of `qty` seen since entry, quote per 1e18 asset units
        uint256 peakPerUnit;
        uint64 openedAt;
        uint64 reentryAfter;
    }

    /// @notice What the gates computed for a trade.
    struct Plan {
        address tokenIn;
        address tokenOut;
        uint24 fee;
        int24 twapTick;
        uint160 sqrtPriceLimitX96;
        uint256 notional;
        uint256 minOut;
        bytes32 executionHash;
    }

    enum StopReason {
        None,
        StopLoss,
        Trailing,
        Time,
        TakeProfit,
        DeadMan,
        Halt
    }

    /// @notice Everything the vault stores. The libraries read and write it through one storage pointer.
    struct State {
        // the mandate
        Mandate mandate;
        Mandate pendingMandate;
        uint64 loosenAt;
        uint256 sigNonce;
        /// the agent's tightenings of the owner's current version: counted apart from the version, so a tightening
        /// never takes the version number an owner's signed change was made for (F7b, M3)
        uint64 tightenings;
        /// the mandate as the owner last set it, before any tightening by the agent: an owner's change is judged
        /// tighter or looser against this, so a tightening of one field cannot turn the owner's tightening of
        /// another into a loosening that waits (vault v2 review, M1)
        Mandate ownerMandate;
        /// bumped by `revokeAllRules`: every rule signed under an earlier epoch stops at once
        uint64 ruleEpoch;
        /// the owner's signed rules, by their EIP-712 digest
        mapping(bytes32 ruleId => RuleState) rules;
        // roles
        address agent;
        uint64 agentExpiry;
        uint128 agentBudgetQuote;
        uint128 agentSpentQuote;
        address pendingAgent;
        uint64 pendingAgentExpiry;
        uint128 pendingAgentBudget;
        uint64 agentChangeAt;
        address guardian;
        // pools
        address[] poolList;
        mapping(address pool => PoolCfg) pools;
        mapping(address asset => address) poolOfAsset;
        address pendingPool;
        uint128 pendingPoolMinLiquidity;
        uint64 poolAddAt;
        // books
        mapping(address asset => Position) positions;
        mapping(address token => uint256) bookBalance;
        // the day and the risk latches
        uint64 day;
        uint128 dayNotional;
        uint128 dayCost;
        uint16 dayTrades;
        uint64 lastTradeAt;
        uint256 dayStartNav;
        uint256 hwmNav;
        uint64 lossDay;
        uint8 ladderStep;
        uint64 ladderUntil;
        uint64 lastHeartbeat;
        // switches
        bool paused;
        bool entriesPaused;
        bytes32 entriesPausedReason;
    }

    /// @notice The vault's fixed wiring, handed to the libraries (immutables live in the vault's code, not storage).
    struct Links {
        address owner;
        ISwapRouter02 router;
        IV3Factory factory;
        IERC20 quote;
        IDecisionBookForVault book;
        IReferenceForVault referenceFeed;
        bytes32 routerCodeHash;
        uint32 loosenDelay;
    }

    // ------------------------------------------------------------------------------------------------ constants

    uint16 public constant MIN_CARDINALITY = VaultAdmin.MIN_CARDINALITY;
    uint32 public constant MIN_TWAP_WINDOW = MandateRules.MIN_TWAP_WINDOW;
    uint32 public constant MAX_DEADLINE_AHEAD = TradeGates.MAX_DEADLINE_AHEAD;
    uint32 public constant MIN_REENTRY_DELAY = VaultLedger.MIN_REENTRY_DELAY;
    uint16 public constant MAX_EXIT_SLIP_BPS = MandateRules.MAX_EXIT_SLIP_BPS;
    uint256 public constant MAX_POOLS = VaultAdmin.MAX_POOLS;
    /// @notice The drawdown ladder: from the high-water mark, step 1 at 4%, step 2 at 6%, step 3 (no buys) at 10%.
    uint16 public constant LADDER_1_BPS = VaultLedger.LADDER_1_BPS;
    uint16 public constant LADDER_2_BPS = VaultLedger.LADDER_2_BPS;
    uint16 public constant LADDER_3_BPS = VaultLedger.LADDER_3_BPS;
    uint32 public constant LADDER_1_COOLOFF = VaultLedger.LADDER_1_COOLOFF;
    uint32 public constant LADDER_2_COOLOFF = VaultLedger.LADDER_2_COOLOFF;
    /// @notice The shortest loosening delay a vault may be deployed with.
    uint32 public constant MIN_LOOSEN_DELAY = 1 hours;
    uint32 public constant MAX_TWAP_WINDOW = MandateRules.MAX_TWAP_WINDOW;

    // ------------------------------------------------------------------------------------------------ immutables

    address public immutable owner;
    ISwapRouter02 public immutable ROUTER;
    IV3Factory public immutable FACTORY;
    IERC20 public immutable QUOTE;
    IDecisionBookForVault public immutable BOOK;
    IReferenceForVault public immutable REFERENCE;
    bytes32 public immutable ROUTER_CODEHASH;
    uint32 public immutable LOOSEN_DELAY;

    // ------------------------------------------------------------------------------------------------ state

    State internal s;

    // ------------------------------------------------------------------------------------------------ events

    event Deposited(address indexed token, uint256 amount);
    event Withdrawn(address indexed token, uint256 amount);
    event MandateApplied(uint64 indexed version, bytes32 mandateHash);
    /// @notice The agent narrowed the mandate in force; `version` is the owner's version it narrowed, unchanged.
    event MandateTightened(uint64 indexed version, uint64 tightening, bytes32 mandateHash);
    /// @notice One fill of an owner's rule; `filled` is the rule's total so far. The same transaction's `Traded`
    ///         carries `NO_DECISION` as its decision id.
    event RuleFilled(bytes32 indexed ruleId, uint256 amountIn, uint256 amountOut, uint256 filled);
    event RuleCancelled(bytes32 indexed ruleId, address by);
    event RulesRevoked(uint64 epoch, address by);
    event LooseningQueued(uint64 indexed version, bytes32 mandateHash, uint64 at);
    event LooseningCancelled(address by);
    event PoolQueued(address indexed pool, uint64 at);
    event PoolAdded(address indexed pool, address indexed asset, uint24 fee);
    event PoolDisabled(address indexed pool, bool sellOnly);
    event AgentQueued(address indexed agent, uint64 expiry, uint128 budgetQuote, uint64 at);
    event AgentSet(address indexed agent, uint64 expiry, uint128 budgetQuote);
    event AgentRevoked(address by);
    event GuardianSet(address indexed guardian);
    event Paused(address by);
    event Unpaused();
    event EntriesPaused(bytes32 reason);
    event EntriesResumed();
    event Traded(
        uint256 indexed decisionId,
        address indexed pool,
        bool buy,
        uint256 amountIn,
        uint256 amountOut,
        int24 twapTick,
        uint256 notional,
        uint256 cost
    );
    event StopOut(address indexed asset, StopReason reason, address caller, uint256 amountIn, uint256 amountOut);
    event LadderStep(uint8 step, uint64 until);
    event BalanceDrift(address indexed token, uint256 booked, uint256 actual);
    event Heartbeat(uint64 at);
    event OwnerExit(address indexed asset, uint256 amountIn, uint256 amountOut);
    event PoolCancelled(address by);

    // ------------------------------------------------------------------------------------------------ errors

    error NotOwner();
    error NotAgent();
    error NotGuardian();
    error ZeroAddress();
    error RolesNotDistinct();
    error VaultPaused();
    error EntriesArePaused(bytes32 reason);
    error MandateExpired();
    error AgentExpired();
    error DeadlineInvalid();
    error DecisionNotRevealed(uint256 id);
    error DecisionMismatch(uint256 id);
    error CommitSameBlock(uint256 id);
    error CommitTooOld(uint256 id);
    error ExecutionHashMismatch(uint256 id);
    error DecisionSpent(uint256 id);
    error ProbabilityTooLow(uint16 probBps, uint16 minBps);
    error PoolNotAllowed(address pool);
    error SellOnly(address pool);
    error ReentryBlocked(uint64 readyAt);
    error RouterChanged();
    error TokenChanged(address token);
    error TwapUnavailable(address pool);
    error LiquidityTooLow(uint128 liquidity);
    error PoolLocked();
    error SpotOffTwap(int256 deviationTicks);
    error ReferenceStale(address pool);
    error SpotOffReference(int256 deviationTicks);
    error TradeTooLarge(uint256 notional, uint256 cap);
    error DailyNotional(uint256 wouldBe, uint256 cap);
    error AgentBudget(uint256 wouldBe, uint256 budget);
    error TooManyTrades();
    error Cooldown(uint64 readyAt);
    error NothingToSell();
    error ExceedsPosition(uint256 amountIn, uint256 qty);
    error PartialFill(uint256 spent, uint256 amountIn);
    error ReceivedMismatch(uint256 received, uint256 reported);
    error BelowMinimum(uint256 received, uint256 minOut);
    error AssetCap(uint256 weightBps, uint16 cap);
    error CashFloor(uint256 cashBps, uint16 floor);
    error DailyCost(uint256 wouldBe, uint256 cap);
    error NotTighter(uint8 field);
    error NothingQueued();
    error TooEarly(uint64 at);
    error StopNotTriggered();
    error BadSignature();
    error PoolInvalid(bytes32 why);
    error TooManyPools();
    error InvalidMandate(bytes32 why);
    error RuleInvalid();
    error RuleRevoked(bytes32 ruleId);
    error RuleExpired(bytes32 ruleId);
    error RuleExhausted(bytes32 ruleId, uint256 filled, uint256 total);
    error RuleFillTooLarge(uint256 amountIn, uint256 maxPerFill);
    error RuleTooSoon(uint64 readyAt);
    error UnsupportedToken(address token);
    error ExactAmountNotReceived(uint256 received, uint256 amount);
    error SignatureExpired(uint256 deadline);
    error ZeroAmount();
    error DelayTooShort(uint32 delay);
    error SpotOffAnchor(int256 deviationTicks);
    error PoolOffReference(int256 gapTicks);
    error ChangeExpired(uint64 readyAt);
    error LooseningPending();

    // ------------------------------------------------------------------------------------------------ setup

    constructor(
        address owner_,
        address guardian_,
        ISwapRouter02 router,
        IV3Factory factory,
        IERC20 quote,
        IDecisionBookForVault book,
        IReferenceForVault reference_,
        uint32 loosenDelay,
        Mandate memory initial
    ) EIP712("Daruma MandateVault", "1") {
        if (
            owner_ == address(0) || guardian_ == address(0) || address(router) == address(0)
                || address(factory) == address(0) || address(quote) == address(0) || address(book) == address(0)
                || address(reference_) == address(0)
        ) revert ZeroAddress();
        if (owner_ == guardian_) revert RolesNotDistinct();
        if (loosenDelay < MIN_LOOSEN_DELAY) revert DelayTooShort(loosenDelay);
        if (router.factory() != address(factory)) revert PoolInvalid("router factory");
        owner = owner_;
        ROUTER = router;
        FACTORY = factory;
        QUOTE = quote;
        BOOK = book;
        REFERENCE = reference_;
        ROUTER_CODEHASH = address(router).codehash;
        LOOSEN_DELAY = loosenDelay;
        MandateRules.validate(initial);
        s.mandate = initial;
        s.ownerMandate = initial;
        s.guardian = guardian_;
        s.day = uint64(block.timestamp / 1 days);
        emit GuardianSet(guardian_);
        emit MandateApplied(initial.version, MandateRules.structHash(initial, 0, 0));
    }

    // ------------------------------------------------------------------------------------------------ modifiers

    modifier onlyOwner() {
        if (msg.sender != owner) revert NotOwner();
        _;
    }

    modifier onlyOwnerOrGuardian() {
        if (msg.sender != owner && msg.sender != s.guardian) revert NotGuardian();
        _;
    }

    // ------------------------------------------------------------------------------------------------ owner: funds

    /// @notice The owner puts in a listed token; the vault must receive exactly the amount.
    function deposit(address token, uint256 amount) external onlyOwner nonReentrant {
        VaultLedger.deposit(s, _links(), token, amount);
    }

    /// @notice The owner takes funds out, to itself only. It needs no price and works in every state.
    function withdraw(address token, uint256 amount) external onlyOwner nonReentrant {
        VaultLedger.withdraw(s, _links(), token, amount);
    }

    // ------------------------------------------------------------------------------------------------ owner: mandate

    /// @notice Apply a mandate: at once if it is at least as tight in every field, otherwise after the delay.
    function setMandate(Mandate calldata m) external onlyOwner {
        VaultAdmin.proposeMandate(s, LOOSEN_DELAY, m);
    }

    /// @notice The same, from the owner's EIP-712 signature valid until `deadline`, submitted by anyone. The owner
    ///         may be an account or a contract wallet (ERC-1271). Any later change by the owner retires the signature.
    function setMandateWithSig(Mandate calldata m, uint256 deadline, bytes calldata signature) external {
        bytes32 digest = _hashTypedDataV4(MandateRules.structHash(m, s.sigNonce, deadline));
        VaultAdmin.proposeMandateWithSig(s, owner, LOOSEN_DELAY, m, deadline, digest, signature);
    }

    /// @notice The agent may narrow any limit, never widen one. It keeps the owner's version number: `m.version` is the
    ///         version in force, so an owner's change signed for the next version stays valid whatever the agent does.
    function tighten(Mandate calldata m) external {
        if (msg.sender != s.agent) revert NotAgent();
        VaultAdmin.tighten(s, m);
    }

    function applyLoosening() external nonReentrant {
        VaultAdmin.applyLoosening(s);
    }

    function cancelLoosening() external onlyOwnerOrGuardian {
        delete s.pendingMandate;
        s.loosenAt = 0;
        emit LooseningCancelled(msg.sender);
    }

    // ------------------------------------------------------------------------------------------------ owner: pools

    /// @notice Queue a pool of an asset against the quote token. Adding a market is a loosening: it waits.
    function queuePool(address pool, uint128 minLiquidity) external onlyOwner {
        VaultAdmin.queuePool(s, _links(), pool, minLiquidity);
    }

    function applyPool() external nonReentrant {
        VaultAdmin.applyPool(s, _links());
    }

    /// @notice Drop a queued pool before it is applied.
    function cancelPool() external onlyOwnerOrGuardian {
        s.pendingPool = address(0);
        s.pendingPoolMinLiquidity = 0;
        s.poolAddAt = 0;
        emit PoolCancelled(msg.sender);
    }

    /// @notice Stop buying through a pool (sells continue), or stop it entirely. A tightening: at once.
    function disablePool(address pool, bool sellOnlyMode) external onlyOwnerOrGuardian {
        PoolCfg storage c = s.pools[pool];
        if (c.asset == address(0)) revert PoolNotAllowed(pool);
        if (sellOnlyMode) c.sellOnly = true;
        else c.enabled = false;
        emit PoolDisabled(pool, sellOnlyMode);
    }

    // ------------------------------------------------------------------------------------------------ owner: roles

    /// @notice Queue a new agent key. Changing the agent is a loosening: it waits.
    function queueAgent(address agent_, uint64 expiry, uint128 budgetQuote) external onlyOwner {
        if (agent_ == address(0)) revert ZeroAddress();
        if (agent_ == owner || agent_ == s.guardian) revert RolesNotDistinct();
        s.pendingAgent = agent_;
        s.pendingAgentExpiry = expiry;
        s.pendingAgentBudget = budgetQuote;
        s.agentChangeAt = uint64(block.timestamp) + LOOSEN_DELAY;
        emit AgentQueued(agent_, expiry, budgetQuote, s.agentChangeAt);
    }

    function applyAgent() external nonReentrant {
        VaultAdmin.applyAgent(s, owner);
    }

    /// @notice Remove the agent key at once. The on-chain kill switch.
    function revokeAgent() external onlyOwnerOrGuardian {
        s.agent = address(0);
        s.pendingAgent = address(0);
        s.agentChangeAt = 0;
        emit AgentRevoked(msg.sender);
    }

    function setGuardian(address guardian_) external onlyOwner {
        if (guardian_ == address(0)) revert ZeroAddress();
        if (guardian_ == owner || guardian_ == s.agent || guardian_ == s.pendingAgent) revert RolesNotDistinct();
        s.guardian = guardian_;
        emit GuardianSet(guardian_);
    }

    function pause() external onlyOwnerOrGuardian {
        s.paused = true;
        emit Paused(msg.sender);
    }

    function unpause() external onlyOwner {
        s.paused = false;
        emit Unpaused();
    }

    /// @notice Stop buying. The guardian or the agent may do it; only the owner resumes.
    function pauseEntries(bytes32 reason) external {
        if (msg.sender != owner && msg.sender != s.guardian && msg.sender != s.agent) revert NotGuardian();
        VaultLedger.pauseEntries(s, reason);
    }

    function resumeEntries() external onlyOwner {
        VaultLedger.resumeEntries(s);
    }

    // ------------------------------------------------------------------------------------------------ agent

    function heartbeat() external {
        if (msg.sender != s.agent) revert NotAgent();
        s.lastHeartbeat = uint64(block.timestamp);
        emit Heartbeat(uint64(block.timestamp));
    }

    /// @notice The hash a trade's decision must have committed to.
    function executionHashOf(Trade calldata t) external view returns (bytes32) {
        return TradeGates.executionHashOf(s, t);
    }

    /// @notice Run every gate of a trade without trading. Reverts with the gate that would refuse it.
    function checkTrade(Trade calldata t) external view returns (Plan memory) {
        return TradeGates.check(s, _links(), t, msg.sender, false);
    }

    /// @notice The agent's power over its own decisions: one swap that passes every gate.
    function swap(Trade calldata t) external nonReentrant returns (uint256 amountOut) {
        return VaultLedger.swap(s, _links(), t);
    }

    // ------------------------------------------------------------------------------------------------ owner's rules

    /// @notice The decision id a rule's fill carries in its `Traded` event: no decision backs it.
    uint256 public constant NO_DECISION = type(uint256).max;

    /// @notice The EIP-712 digest the owner signs for a rule under the current rule epoch. It is also the rule's id.
    function ruleDigest(Rule calldata r) public view returns (bytes32) {
        return _hashTypedDataV4(MandateRules.ruleHash(r, s.ruleEpoch));
    }

    /// @notice Stop every rule signed so far, including any the app has lost track of. The guardian may too.
    function revokeAllRules() external onlyOwnerOrGuardian {
        s.ruleEpoch += 1;
        emit RulesRevoked(s.ruleEpoch, msg.sender);
    }

    function ruleEpoch() external view returns (uint64) {
        return s.ruleEpoch;
    }

    /// @notice The agent's power over the owner's rules: one fill of a rule the owner signed, under every gate but the
    ///         decision, at a price no worse than the owner's limit. The owner may be a contract wallet (ERC-1271).
    function swapByRule(Rule calldata r, bytes calldata signature, uint256 amountIn, uint256 minOut, uint64 deadline)
        external
        nonReentrant
        returns (uint256 amountOut)
    {
        bytes32 id = ruleDigest(r);
        if (!SignatureChecker.isValidSignatureNow(owner, id, signature)) revert BadSignature();
        return VaultLedger.swapByRule(s, _links(), r, id, amountIn, minOut, deadline);
    }

    /// @notice Run every gate of one fill of `r` without trading (the signature is checked by `swapByRule`).
    function checkRuleFill(Rule calldata r, uint256 amountIn, uint256 minOut, uint64 deadline)
        external
        view
        returns (Plan memory plan)
    {
        (, plan) = VaultLedger.planRule(s, _links(), r, ruleDigest(r), amountIn, minOut, deadline, msg.sender);
    }

    /// @notice Stop a rule for good. The guardian may too: it can only ever stop trading.
    function cancelRule(bytes32 ruleId) external onlyOwnerOrGuardian {
        s.rules[ruleId].cancelled = true;
        emit RuleCancelled(ruleId, msg.sender);
    }

    function ruleState(bytes32 ruleId) external view returns (RuleState memory) {
        return s.rules[ruleId];
    }

    // ------------------------------------------------------------------------------------------------ anyone

    /// @notice Close part of a position whose exit rule has fired. Anyone may call it, in any state.
    function stopOut(address asset, uint256 maxSliceIn) external nonReentrant returns (uint256 amountOut) {
        return VaultLedger.stopOut(s, _links(), asset, maxSliceIn);
    }

    /// @notice The owner sells `amountIn` of an asset's position for no less than `minOut`, in any state.
    function ownerExit(address asset, uint256 amountIn, uint256 minOut)
        external
        onlyOwner
        nonReentrant
        returns (uint256 amountOut)
    {
        return VaultLedger.ownerExit(s, _links(), asset, amountIn, minOut);
    }

    /// @notice Compare a token's balance with the book: a shortfall stops buying at once, a surplus is booked.
    function reconcile(address token) external nonReentrant returns (bool matches) {
        return VaultLedger.reconcile(s, token);
    }

    /// @notice Accept a token's current balance as the book, after the owner has looked at a drift.
    function acknowledge(address token) external onlyOwner {
        s.bookBalance[token] = IERC20(token).balanceOf(address(this));
    }

    /// @notice Roll the day and re-mark the ladder. It can only narrow.
    function checkpoint() external nonReentrant {
        VaultLedger.checkpoint(s, _links());
    }

    // ------------------------------------------------------------------------------------------------ views

    /// @notice The vault's value in the quote token at each pool's TWAP. Reverts if any TWAP is unavailable.
    function nav() external view returns (uint256) {
        return VaultLedger.nav(s, address(QUOTE));
    }

    /// @notice The mandate in force.
    function currentMandate() external view returns (Mandate memory) {
        return s.mandate;
    }

    /// @notice A loosening waiting for its delay, and when it may be applied (zero when none is waiting).
    function queuedMandate() external view returns (Mandate memory, uint64) {
        return (s.pendingMandate, s.loosenAt);
    }

    /// @notice Why a position may be stopped now, if at all.
    function stopStatus(address asset) external view returns (StopReason) {
        return VaultLedger.stopStatus(s, asset);
    }

    /// @notice The vault's value with each asset at the lower of TWAP and fresh reference, and at the TWAP, and
    ///         whether every held asset's TWAP agrees with a fresh reference within the mandate's band. `ok` is false
    ///         when any held asset's TWAP is unavailable.
    function valuation() external view returns (bool ok, uint256 low, uint256 atTwap, bool pricesAgree) {
        VaultLedger.Valuation memory v = VaultLedger.valuation(s, _links());
        return (v.ok, v.low, v.atTwap, v.pricesAgree);
    }

    function mandateHash() external view returns (bytes32) {
        return MandateRules.structHash(s.mandate, 0, 0);
    }

    /// @notice The EIP-712 digest the owner signs for a mandate at the current nonce, valid until `deadline`.
    function mandateDigest(Mandate calldata m, uint256 deadline) external view returns (bytes32) {
        return _hashTypedDataV4(MandateRules.structHash(m, s.sigNonce, deadline));
    }

    function poolCount() external view returns (uint256) {
        return s.poolList.length;
    }

    function poolList(uint256 i) external view returns (address) {
        return s.poolList[i];
    }

    function pools(address pool) external view returns (PoolCfg memory) {
        return s.pools[pool];
    }

    function poolOfAsset(address asset) external view returns (address) {
        return s.poolOfAsset[asset];
    }

    function positions(address asset)
        external
        view
        returns (uint256 qty, uint256 costQuote, uint256 peakPerUnit, uint64 openedAt, uint64 reentryAfter)
    {
        Position storage p = s.positions[asset];
        return (p.qty, p.costQuote, p.peakPerUnit, p.openedAt, p.reentryAfter);
    }

    function bookBalance(address token) external view returns (uint256) {
        return s.bookBalance[token];
    }

    /// @notice The agent key, its expiry, budget and spend, and any change waiting for its delay.
    function agentState()
        external
        view
        returns (
            address key,
            uint64 expiry,
            uint128 budgetQuote,
            uint128 spentQuote,
            address pendingKey,
            uint64 pendingExpiry,
            uint128 pendingBudget,
            uint64 changeAt
        )
    {
        return (
            s.agent,
            s.agentExpiry,
            s.agentBudgetQuote,
            s.agentSpentQuote,
            s.pendingAgent,
            s.pendingAgentExpiry,
            s.pendingAgentBudget,
            s.agentChangeAt
        );
    }

    function agent() external view returns (address) {
        return s.agent;
    }

    function agentBudgetQuote() external view returns (uint128) {
        return s.agentBudgetQuote;
    }

    function agentSpentQuote() external view returns (uint128) {
        return s.agentSpentQuote;
    }

    function guardian() external view returns (address) {
        return s.guardian;
    }

    function sigNonce() external view returns (uint256) {
        return s.sigNonce;
    }

    /// @notice How many times the agent has narrowed the owner's current version (zero once the owner sets another).
    function tightenings() external view returns (uint64) {
        return s.tightenings;
    }

    /// @notice A pool waiting for its delay, its liquidity floor, and when it may be added (zero when none is).
    function pendingPoolState() external view returns (address pool, uint128 minLiquidity, uint64 at) {
        return (s.pendingPool, s.pendingPoolMinLiquidity, s.poolAddAt);
    }

    function day() external view returns (uint64) {
        return s.day;
    }

    function dayNotional() external view returns (uint128) {
        return s.dayNotional;
    }

    function dayCost() external view returns (uint128) {
        return s.dayCost;
    }

    function dayTrades() external view returns (uint16) {
        return s.dayTrades;
    }

    function lossDay() external view returns (uint64) {
        return s.lossDay;
    }

    function ladderStep() external view returns (uint8) {
        return s.ladderStep;
    }

    /// @notice The day's figures and the risk latches in one read.
    function riskState()
        external
        view
        returns (
            uint64 today,
            uint128 notional,
            uint128 cost,
            uint16 trades,
            uint64 lastTradeAt,
            uint256 dayStartNav,
            uint256 hwmNav,
            uint64 lossDay_,
            uint8 step,
            uint64 stepUntil,
            uint64 lastHeartbeat
        )
    {
        return (
            s.day,
            s.dayNotional,
            s.dayCost,
            s.dayTrades,
            s.lastTradeAt,
            s.dayStartNav,
            s.hwmNav,
            s.lossDay,
            s.ladderStep,
            s.ladderUntil,
            s.lastHeartbeat
        );
    }

    function paused() external view returns (bool) {
        return s.paused;
    }

    function entriesPaused() external view returns (bool) {
        return s.entriesPaused;
    }

    function entriesPausedReason() external view returns (bytes32) {
        return s.entriesPausedReason;
    }

    // ------------------------------------------------------------------------------------------------ internal

    function _links() internal view returns (Links memory) {
        return Links({
            owner: owner,
            router: ROUTER,
            factory: FACTORY,
            quote: QUOTE,
            book: BOOK,
            referenceFeed: REFERENCE,
            routerCodeHash: ROUTER_CODEHASH,
            loosenDelay: LOOSEN_DELAY
        });
    }
}
