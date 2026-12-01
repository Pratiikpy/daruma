// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MandateVault} from "../MandateVault.sol";
import {IReferenceForVault, ISwapRouter02} from "../interfaces/IHskSwap.sol";
import {IPoolOracle} from "../interfaces/IPoolOracle.sol";
import {TradeGates} from "./TradeGates.sol";
import {Twap} from "./Twap.sol";
import {VaultPricing} from "./VaultPricing.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";

/// @title VaultLedger
/// @notice What moves the vault's money and what it records about it: the swap, the stop, deposits and withdrawals,
///         the books and positions, the vault's value, the day's figures and the risk latches. Runs on the vault's
///         state through a storage pointer; linked into MandateVault. The vault holds the reentrancy guard and checks
///         who is calling.
///
///         The keeper's world reference only ever adds protection, so a compromised keeper can delay a stranger's
///         stop but never disable one or hide a loss: exits fire on the pool's own prices; losses are measured at
///         the TWAP; a peak or the high-water mark rises only to the lower of TWAP and fresh reference; a trade's
///         cost is measured at whichever makes it larger; and a stranger may run a stop only while the pool's TWAP
///         agrees with the fresh reference, so a pool pushed or held away from the world sells nothing.
library VaultLedger {
    using SafeERC20 for IERC20;
    using Twap for IPoolOracle;

    uint256 private constant BPS = 10_000;
    uint256 private constant UNIT = 1e18;
    uint32 internal constant MIN_REENTRY_DELAY = 1 hours;
    uint16 internal constant LADDER_1_BPS = 400;
    uint16 internal constant LADDER_2_BPS = 600;
    uint16 internal constant LADDER_3_BPS = 1000;
    uint32 internal constant LADDER_1_COOLOFF = 6 hours;
    uint32 internal constant LADDER_2_COOLOFF = 12 hours;

    /// @notice The vault's value at both prices.
    struct Valuation {
        /// false when any held asset's TWAP is unavailable; the other fields are then zero
        bool ok;
        /// every held asset at the lower of TWAP and fresh reference
        uint256 low;
        /// every held asset at its TWAP
        uint256 atTwap;
        /// whether every held asset had a fresh reference within the mandate's band of its TWAP
        bool pricesAgree;
    }

    // ------------------------------------------------------------------------------------------------ funds

    /// @notice Take in exactly `amount` of a listed token from the caller and book it. An asset is booked at its
    ///         value at the TWAP, so it cannot come in while that price is unavailable.
    function deposit(MandateVault.State storage s, MandateVault.Links memory l, address token, uint256 amount)
        external
    {
        uint256 cost;
        if (token != address(l.quote)) {
            address pool = s.poolOfAsset[token];
            if (pool == address(0)) revert MandateVault.UnsupportedToken(token);
            (bool ok, int24 tick) = IPoolOracle(pool).tryMeanTick(s.mandate.twapWindow, 0);
            if (!ok) revert MandateVault.TwapUnavailable(pool);
            cost = VaultPricing.valueAtTick(s.pools[pool].assetIsToken0, tick, amount);
        }
        Valuation memory before = valuation(s, l);
        uint256 balanceBefore = IERC20(token).balanceOf(address(this));
        IERC20(token).safeTransferFrom(msg.sender, address(this), amount);
        uint256 received = IERC20(token).balanceOf(address(this)) - balanceBefore;
        if (received != amount) revert MandateVault.ExactAmountNotReceived(received, amount);
        s.bookBalance[token] += amount;
        if (token != address(l.quote)) _addToPosition(s, token, amount, cost);
        _rescaleBaselines(s, before, valuation(s, l));
        emit MandateVault.Deposited(token, amount);
    }

    /// @notice Send `amount` of `token` to the owner. It needs no price and works in every state.
    function withdraw(MandateVault.State storage s, MandateVault.Links memory l, address token, uint256 amount)
        external
    {
        Valuation memory before = _tryValuation();
        if (token != address(l.quote)) {
            MandateVault.Position storage p = s.positions[token];
            if (p.qty != 0) {
                uint256 taken = amount > p.qty ? p.qty : amount;
                p.costQuote -= FullMath.mulDiv(p.costQuote, taken, p.qty);
                p.qty -= taken;
            }
        }
        uint256 booked = s.bookBalance[token];
        s.bookBalance[token] = amount > booked ? 0 : booked - amount;
        IERC20(token).safeTransfer(l.owner, amount);
        _rescaleBaselines(s, before, _tryValuation());
        emit MandateVault.Withdrawn(token, amount);
    }

    // ------------------------------------------------------------------------------------------------ the swap

    /// @notice The agent's swap: every gate, the decision spent, the router called, the fill checked, the cost
    ///         bounded, the books, the position and the day's figures updated, then the post-trade risk rules.
    function swap(MandateVault.State storage s, MandateVault.Links memory l, MandateVault.Trade calldata t)
        external
        returns (uint256 amountOut)
    {
        _rollDay(s, l);
        MandateVault.Plan memory plan = TradeGates.check(s, l, t, msg.sender, false);
        l.book.consume(t.decisionId, plan.executionHash);
        return _fill(s, l, t, plan);
    }

    /// @notice One fill of an owner's rule `id` (its signature already checked): the rule's own limits, then every
    ///         gate but the decision, with the floor raised to what the owner's price limit gives.
    function planRule(
        MandateVault.State storage s,
        MandateVault.Links memory l,
        MandateVault.Rule calldata r,
        bytes32 id,
        uint256 amountIn,
        uint256 minOut,
        uint64 deadline,
        address caller
    ) public view returns (MandateVault.Trade memory t, MandateVault.Plan memory plan) {
        if (r.pool == address(0) || r.total == 0 || r.maxPerFill == 0 || r.maxPerFill > r.total) {
            revert MandateVault.RuleInvalid();
        }
        MandateVault.RuleState memory rs = s.rules[id];
        if (rs.cancelled) revert MandateVault.RuleRevoked(id);
        if (block.timestamp > r.expiry) revert MandateVault.RuleExpired(id);
        if (amountIn > r.maxPerFill) revert MandateVault.RuleFillTooLarge(amountIn, r.maxPerFill);
        if (rs.filled + amountIn > r.total) revert MandateVault.RuleExhausted(id, rs.filled, r.total);
        if (rs.lastFill != 0 && block.timestamp < uint256(rs.lastFill) + r.minInterval) {
            revert MandateVault.RuleTooSoon(rs.lastFill + r.minInterval);
        }
        t = MandateVault.Trade({
            pool: r.pool,
            buy: r.buy,
            amountIn: amountIn,
            minOut: minOut,
            deadline: deadline,
            decisionId: type(uint256).max
        });
        plan = TradeGates.check(s, l, t, caller, true);
        // what the owner's limit gives for `amountIn`: the fill's average price, after the pool's fee, is no worse
        bool a0 = s.pools[r.pool].assetIsToken0;
        uint256 atLimit = r.buy
            ? VaultPricing.assetForQuote(a0, r.limitTick, amountIn)
            : VaultPricing.valueAtTick(a0, r.limitTick, amountIn);
        if (atLimit > plan.minOut) plan.minOut = atLimit;
    }

    /// @notice Carry out one fill of an owner's signed rule; the vault has checked the owner's signature over `id`.
    function swapByRule(
        MandateVault.State storage s,
        MandateVault.Links memory l,
        MandateVault.Rule calldata r,
        bytes32 id,
        uint256 amountIn,
        uint256 minOut,
        uint64 deadline
    ) external returns (uint256 amountOut) {
        _rollDay(s, l);
        (MandateVault.Trade memory t, MandateVault.Plan memory plan) =
            planRule(s, l, r, id, amountIn, minOut, deadline, msg.sender);
        amountOut = _fill(s, l, t, plan);
        MandateVault.RuleState storage rs = s.rules[id];
        rs.filled += amountIn;
        rs.lastFill = uint64(block.timestamp);
        emit MandateVault.RuleFilled(id, amountIn, amountOut, rs.filled);
    }

    /// @dev Execute a planned trade and book it: the cost bound, the day's counters, the position and the risk.
    function _fill(
        MandateVault.State storage s,
        MandateVault.Links memory l,
        MandateVault.Trade memory t,
        MandateVault.Plan memory plan
    ) private returns (uint256 amountOut) {
        amountOut = _execute(l.router, plan, t.amountIn);
        if (amountOut < plan.minOut) revert MandateVault.BelowMinimum(amountOut, plan.minOut);

        MandateVault.PoolCfg memory c = s.pools[t.pool];
        uint256 cost = _cost(l.referenceFeed, t, c.assetIsToken0, plan, amountOut);
        uint256 dayCostAfter = uint256(s.dayCost) + cost;
        // the bound refuses buys; a sell always goes through (PRD P19), and its cost still counts, so buying stops
        // for the day once sells have used the allowance
        if (t.buy && dayCostAfter > s.mandate.dailyCostQuote) {
            revert MandateVault.DailyCost(dayCostAfter, s.mandate.dailyCostQuote);
        }
        if (dayCostAfter > type(uint128).max) dayCostAfter = type(uint128).max;
        // capped to uint128 on the line above
        // forge-lint: disable-next-line(unsafe-typecast)
        s.dayCost = uint128(dayCostAfter);
        if (t.buy) {
            // a buy's notional passed the daily notional cap and the agent budget, both uint128, in the gates
            // forge-lint: disable-next-line(unsafe-typecast)
            s.dayNotional += uint128(plan.notional);
            s.dayTrades += 1;
            // forge-lint: disable-next-line(unsafe-typecast)
            s.agentSpentQuote += uint128(plan.notional);
            s.lastTradeAt = uint64(block.timestamp);
        }
        s.lastHeartbeat = uint64(block.timestamp);

        if (t.buy) {
            s.bookBalance[address(l.quote)] -= t.amountIn;
            s.bookBalance[c.asset] += amountOut;
            _addToPosition(s, c.asset, amountOut, t.amountIn);
            _markPeak(s, l, c.asset);
            _postBuy(s, l, c.asset);
        } else {
            s.bookBalance[c.asset] -= t.amountIn;
            s.bookBalance[address(l.quote)] += amountOut;
            _reducePosition(s, c.asset, t.amountIn);
        }
        _afterTradeRisk(s, l);
        emit MandateVault.Traded(t.decisionId, t.pool, t.buy, t.amountIn, amountOut, plan.twapTick, plan.notional, cost);
    }

    /// @dev A trade's realised cost: what went in less what came out, each side valued at whichever of the TWAP and
    ///      the fresh reference makes the cost larger, so moving the TWAP cannot hide a loss from the daily bound.
    function _cost(
        IReferenceForVault referenceFeed,
        MandateVault.Trade memory t,
        bool assetIsToken0,
        MandateVault.Plan memory plan,
        uint256 amountOut
    ) private view returns (uint256) {
        (int24 refTick,, bool fresh) = referenceFeed.read(t.pool);
        uint256 valueIn;
        uint256 valueOut;
        if (t.buy) {
            valueIn = t.amountIn;
            valueOut = VaultPricing.valueAtTick(assetIsToken0, plan.twapTick, amountOut);
            if (fresh) {
                uint256 atRef = VaultPricing.valueAtTick(assetIsToken0, refTick, amountOut);
                if (atRef < valueOut) valueOut = atRef;
            }
        } else {
            valueIn = plan.notional;
            if (fresh) {
                uint256 atRef = VaultPricing.valueAtTick(assetIsToken0, refTick, t.amountIn);
                if (atRef > valueIn) valueIn = atRef;
            }
            valueOut = amountOut;
        }
        return valueIn > valueOut ? valueIn - valueOut : 0;
    }

    // ------------------------------------------------------------------------------------------------ the stop

    /// @notice Sell up to `maxSliceIn` of a position whose exit rule has fired.
    ///
    ///         Anyone, the guardian included, may call it while the world reference is fresh and the pool's TWAP is
    ///         within the exit slippage of it; otherwise only the owner may, since a pool's prices alone can be pushed
    ///         or held where an attacker wants them, and the guardian is trusted to stop things, not to sell. The stop trades around the TWAP: it refuses a spot further than the exit
    ///         slippage from it, passes a price limit at that distance, sells as much of the slice as fills inside
    ///         it, and takes no less than the TWAP value of what it sold less the fee and the exit slippage. Every
    ///         field it uses is one the agent cannot change.
    function stopOut(MandateVault.State storage s, MandateVault.Links memory l, address asset, uint256 maxSliceIn)
        external
        returns (uint256 amountOut)
    {
        address pool = s.poolOfAsset[asset];
        if (pool == address(0)) revert MandateVault.PoolNotAllowed(pool);
        MandateVault.PoolCfg memory c = s.pools[pool];
        if (s.positions[asset].qty == 0) revert MandateVault.NothingToSell();
        _markPeak(s, l, asset);
        MandateVault.Position memory p = s.positions[asset];
        (int24 twapTick, uint160 spotSqrt) = _prices(s, pool);
        MandateVault.StopReason reason = _stopReason(s, c, p, twapTick, spotSqrt);
        if (reason == MandateVault.StopReason.None) revert MandateVault.StopNotTriggered();

        uint16 slip = s.mandate.exitSlipBps;
        if (msg.sender != l.owner) {
            (int24 refTick,, bool fresh) = l.referenceFeed.read(pool);
            if (!fresh) revert MandateVault.ReferenceStale(pool);
            int256 gap = int256(twapTick) - int256(refTick);
            // each branch converts a non-negative value
            // forge-lint: disable-next-line(unsafe-typecast)
            if ((gap >= 0 ? uint256(gap) : uint256(-gap)) > slip) revert MandateVault.PoolOffReference(gap);
        }
        int24 anchor = twapTick;
        {
            (, int24 spotTick,,,,,) = IPoolOracle(pool).slot0();
            int256 dev = int256(spotTick) - int256(anchor);
            // each branch converts a non-negative value
            // forge-lint: disable-next-line(unsafe-typecast)
            if ((dev >= 0 ? uint256(dev) : uint256(-dev)) > slip) revert MandateVault.SpotOffAnchor(dev);
        }

        uint256 slice = p.qty < maxSliceIn ? p.qty : maxSliceIn;
        if (slice == 0) revert MandateVault.NothingToSell();
        MandateVault.Plan memory plan;
        plan.tokenIn = asset;
        plan.tokenOut = address(l.quote);
        plan.fee = c.fee;
        plan.sqrtPriceLimitX96 = VaultPricing.priceLimit(c.assetIsToken0, false, anchor, slip);
        TradeGates.checkCode(l, c);
        uint256 sold;
        (sold, amountOut) = _executeUpTo(l.router, plan, slice);
        if (sold == 0) revert MandateVault.NothingToSell();
        uint256 floor = VaultPricing.exitFloor(c.assetIsToken0, c.fee, anchor, sold, slip);
        if (amountOut < floor) revert MandateVault.BelowMinimum(amountOut, floor);
        s.bookBalance[asset] -= sold;
        s.bookBalance[address(l.quote)] += amountOut;
        _reducePosition(s, asset, sold);
        uint32 cooldown = s.mandate.cooldown;
        s.positions[asset].reentryAfter =
            uint64(block.timestamp) + (cooldown > MIN_REENTRY_DELAY ? cooldown : MIN_REENTRY_DELAY);
        emit MandateVault.StopOut(asset, reason, msg.sender, sold, amountOut);
    }

    /// @notice The owner sells `amountIn` of an asset for no less than `minOut`, whatever the exit rules say: the way
    ///         out when the keeper is down or a crash runs faster than the stops' anchor follows.
    function ownerExit(
        MandateVault.State storage s,
        MandateVault.Links memory l,
        address asset,
        uint256 amountIn,
        uint256 minOut
    ) external returns (uint256 amountOut) {
        address pool = s.poolOfAsset[asset];
        if (pool == address(0)) revert MandateVault.PoolNotAllowed(pool);
        if (amountIn == 0) revert MandateVault.ZeroAmount();
        if (amountIn > s.positions[asset].qty) revert MandateVault.ExceedsPosition(amountIn, s.positions[asset].qty);
        MandateVault.PoolCfg memory c = s.pools[pool];
        TradeGates.checkCode(l, c);
        MandateVault.Plan memory plan;
        plan.tokenIn = asset;
        plan.tokenOut = address(l.quote);
        plan.fee = c.fee;
        plan.minOut = minOut;
        amountOut = _execute(l.router, plan, amountIn);
        if (amountOut < minOut) revert MandateVault.BelowMinimum(amountOut, minOut);
        s.bookBalance[asset] -= amountIn;
        s.bookBalance[address(l.quote)] += amountOut;
        _reducePosition(s, asset, amountIn);
        emit MandateVault.OwnerExit(asset, amountIn, amountOut);
    }

    /// @notice Why a position may be stopped now, if at all.
    function stopStatus(MandateVault.State storage s, address asset) external view returns (MandateVault.StopReason) {
        address pool = s.poolOfAsset[asset];
        if (pool == address(0) || s.positions[asset].qty == 0) return MandateVault.StopReason.None;
        (int24 twapTick, uint160 spotSqrt) = _prices(s, pool);
        return _stopReason(s, s.pools[pool], s.positions[asset], twapTick, spotSqrt);
    }

    // ------------------------------------------------------------------------------------------------ switches and checkpoints

    /// @notice Stop buying, with a reason.
    function pauseEntries(MandateVault.State storage s, bytes32 reason) public {
        s.entriesPaused = true;
        s.entriesPausedReason = reason;
        emit MandateVault.EntriesPaused(reason);
    }

    /// @notice Let buying resume. Clearing the ladder's top step accepts the loss: the high-water mark is measured
    ///         afresh from the next valuation.
    function resumeEntries(MandateVault.State storage s) external {
        s.entriesPaused = false;
        s.entriesPausedReason = bytes32(0);
        if (s.ladderStep == 3) {
            s.ladderStep = 0;
            s.ladderUntil = 0;
            s.hwmNav = 0;
        }
        emit MandateVault.EntriesResumed();
    }

    /// @notice Compare a token's balance with the book. A shortfall stops buying at once; a surplus (someone sent
    ///         tokens in) is taken into the book, since it can only add to the owner's funds.
    function reconcile(MandateVault.State storage s, address token) external returns (bool matches) {
        uint256 actual = IERC20(token).balanceOf(address(this));
        uint256 booked = s.bookBalance[token];
        matches = actual == booked;
        if (matches) return true;
        emit MandateVault.BalanceDrift(token, booked, actual);
        if (actual < booked) pauseEntries(s, "BalanceDrift");
        else s.bookBalance[token] = actual;
    }

    /// @notice Roll the day, mark every position's peak, and re-mark the ladder. It can only narrow.
    function checkpoint(MandateVault.State storage s, MandateVault.Links memory l) external {
        _rollDay(s, l);
        uint256 n = s.poolList.length;
        for (uint256 i; i < n; ++i) {
            _markPeak(s, l, s.pools[s.poolList[i]].asset);
        }
        _afterTradeRisk(s, l);
    }

    // ------------------------------------------------------------------------------------------------ value

    /// @notice The vault's value in the quote token at each pool's TWAP. Reverts if any TWAP is unavailable.
    function nav(MandateVault.State storage s, address quote) external view returns (uint256 total) {
        total = IERC20(quote).balanceOf(address(this));
        uint256 n = s.poolList.length;
        uint32 window = s.mandate.twapWindow;
        for (uint256 i; i < n; ++i) {
            address pool = s.poolList[i];
            MandateVault.PoolCfg storage c = s.pools[pool];
            uint256 bal = IERC20(c.asset).balanceOf(address(this));
            if (bal == 0) continue;
            (bool ok, int24 tick) = IPoolOracle(pool).tryMeanTick(window, 0);
            if (!ok) revert MandateVault.TwapUnavailable(pool);
            total += VaultPricing.valueAtTick(c.assetIsToken0, tick, bal);
        }
    }

    /// @notice The vault's value at both prices (see the library notice). `ok` is false, and nothing else is set,
    ///         when any held asset's TWAP is unavailable.
    function valuation(MandateVault.State storage s, MandateVault.Links memory l)
        public
        view
        returns (Valuation memory v)
    {
        uint256 cash = l.quote.balanceOf(address(this));
        v.low = cash;
        v.atTwap = cash;
        v.pricesAgree = true;
        uint16 band = s.mandate.maxRefDevBps;
        uint256 n = s.poolList.length;
        uint32 window = s.mandate.twapWindow;
        for (uint256 i; i < n; ++i) {
            address pool = s.poolList[i];
            MandateVault.PoolCfg storage c = s.pools[pool];
            uint256 bal = IERC20(c.asset).balanceOf(address(this));
            if (bal == 0) continue;
            (bool ok, int24 tick) = IPoolOracle(pool).tryMeanTick(window, 0);
            if (!ok) return Valuation(false, 0, 0, false);
            uint256 atTwap = VaultPricing.valueAtTick(c.assetIsToken0, tick, bal);
            (int24 refTick,, bool fresh) = l.referenceFeed.read(pool);
            uint256 atRef = fresh ? VaultPricing.valueAtTick(c.assetIsToken0, refTick, bal) : atTwap;
            if (!fresh || _gap(tick, refTick) > band) v.pricesAgree = false;
            v.low += atTwap < atRef ? atTwap : atRef;
            v.atTwap += atTwap;
        }
        v.ok = true;
    }

    // ------------------------------------------------------------------------------------------------ internals

    function _execute(ISwapRouter02 router, MandateVault.Plan memory plan, uint256 amountIn)
        private
        returns (uint256 amountOut)
    {
        IERC20 tokenIn = IERC20(plan.tokenIn);
        IERC20 tokenOut = IERC20(plan.tokenOut);
        uint256 inBefore = tokenIn.balanceOf(address(this));
        uint256 outBefore = tokenOut.balanceOf(address(this));
        tokenIn.forceApprove(address(router), amountIn);
        uint256 reported = router.exactInputSingle(
            ISwapRouter02.ExactInputSingleParams({
                tokenIn: plan.tokenIn,
                tokenOut: plan.tokenOut,
                fee: plan.fee,
                recipient: address(this),
                amountIn: amountIn,
                amountOutMinimum: plan.minOut,
                sqrtPriceLimitX96: plan.sqrtPriceLimitX96
            })
        );
        tokenIn.forceApprove(address(router), 0);
        uint256 spent = inBefore - tokenIn.balanceOf(address(this));
        if (spent != amountIn) revert MandateVault.PartialFill(spent, amountIn);
        amountOut = tokenOut.balanceOf(address(this)) - outBefore;
        if (amountOut != reported) revert MandateVault.ReceivedMismatch(amountOut, reported);
    }

    /// @dev Like `_execute`, but a fill cut short by the price limit is accepted: returns what was sold and received.
    function _executeUpTo(ISwapRouter02 router, MandateVault.Plan memory plan, uint256 amountIn)
        private
        returns (uint256 sold, uint256 amountOut)
    {
        IERC20 tokenIn = IERC20(plan.tokenIn);
        IERC20 tokenOut = IERC20(plan.tokenOut);
        uint256 inBefore = tokenIn.balanceOf(address(this));
        uint256 outBefore = tokenOut.balanceOf(address(this));
        tokenIn.forceApprove(address(router), amountIn);
        uint256 reported = router.exactInputSingle(
            ISwapRouter02.ExactInputSingleParams({
                tokenIn: plan.tokenIn,
                tokenOut: plan.tokenOut,
                fee: plan.fee,
                recipient: address(this),
                amountIn: amountIn,
                // the floor is checked below on what was actually sold, which the router cannot know in advance
                amountOutMinimum: 0,
                sqrtPriceLimitX96: plan.sqrtPriceLimitX96
            })
        );
        tokenIn.forceApprove(address(router), 0);
        sold = inBefore - tokenIn.balanceOf(address(this));
        if (sold > amountIn) revert MandateVault.PartialFill(sold, amountIn);
        amountOut = tokenOut.balanceOf(address(this)) - outBefore;
        if (amountOut != reported) revert MandateVault.ReceivedMismatch(amountOut, reported);
    }

    /// @dev After a buy, the asset's share of the vault must stay under the cap and the cash share above the floor.
    function _postBuy(MandateVault.State storage s, MandateVault.Links memory l, address asset) private view {
        uint256 total = MandateVault(address(this)).nav();
        if (total == 0) return;
        address pool = s.poolOfAsset[asset];
        (bool ok, int24 tick) = IPoolOracle(pool).tryMeanTick(s.mandate.twapWindow, 0);
        if (!ok) revert MandateVault.TwapUnavailable(pool);
        uint256 assetValue =
            VaultPricing.valueAtTick(s.pools[pool].assetIsToken0, tick, IERC20(asset).balanceOf(address(this)));
        uint256 weight = FullMath.mulDiv(assetValue, BPS, total);
        if (weight > s.mandate.maxAssetBps) revert MandateVault.AssetCap(weight, s.mandate.maxAssetBps);
        uint256 cash = FullMath.mulDiv(l.quote.balanceOf(address(this)), BPS, total);
        if (cash < s.mandate.minCashBps) revert MandateVault.CashFloor(cash, s.mandate.minCashBps);
    }

    /// @dev Daily loss and the drawdown ladder. Baselines start, and the high-water mark rises, at the low valuation;
    ///      a loss is measured at the TWAP, so no reference can hide one, and only while every held asset's TWAP
    ///      agrees with a fresh reference, so no push can trip one. With any TWAP unavailable nothing is changed.
    ///      Latches are set, never cleared here.
    function _afterTradeRisk(MandateVault.State storage s, MandateVault.Links memory l) private {
        Valuation memory v = valuation(s, l);
        if (!v.ok || v.atTwap == 0) return;
        if (s.dayStartNav == 0) s.dayStartNav = v.low;
        // the latches and the high-water mark move only on prices the world confirms: a pool pushed or held away from
        // a fresh reference, or one whose reference is stale, changes nothing here (buying is refused meanwhile by
        // the trade gates, which need a fresh reference near the spot price)
        if (!v.pricesAgree) return;
        if (v.low > s.hwmNav) s.hwmNav = v.low;
        uint256 hwm = s.hwmNav;
        uint256 total = v.atTwap;
        if (s.lossDay != s.day && total < FullMath.mulDiv(s.dayStartNav, BPS - s.mandate.dailyLossBps, BPS)) {
            s.lossDay = s.day;
            emit MandateVault.EntriesPaused("DailyLoss");
        }
        if (hwm == 0) return;
        uint256 drawdown = FullMath.mulDiv(hwm - (total < hwm ? total : hwm), BPS, hwm);
        uint8 step = drawdown >= LADDER_3_BPS ? 3 : drawdown >= LADDER_2_BPS ? 2 : drawdown >= LADDER_1_BPS ? 1 : 0;
        uint8 current = s.ladderStep;
        if (step > current) {
            s.ladderStep = step;
            s.ladderUntil = step == 3
                ? type(uint64).max
                : uint64(block.timestamp) + (step == 2 ? LADDER_2_COOLOFF : LADDER_1_COOLOFF);
            emit MandateVault.LadderStep(step, s.ladderUntil);
        } else if (step < current && current < 3 && block.timestamp >= s.ladderUntil) {
            s.ladderStep = step;
            emit MandateVault.LadderStep(step, 0);
        }
    }

    /// @dev A new day resets the day's figures. Its opening value is the low valuation, or, with a TWAP unavailable,
    ///      the previous opening value is kept rather than forgotten.
    function _rollDay(MandateVault.State storage s, MandateVault.Links memory l) private {
        uint64 today = uint64(block.timestamp / 1 days);
        if (today == s.day) return;
        s.day = today;
        s.dayNotional = 0;
        s.dayCost = 0;
        s.dayTrades = 0;
        Valuation memory v = valuation(s, l);
        if (v.ok) s.dayStartNav = v.low;
    }

    function _addToPosition(MandateVault.State storage s, address asset, uint256 qty, uint256 costQuote) private {
        MandateVault.Position storage p = s.positions[asset];
        if (p.qty == 0) {
            p.openedAt = uint64(block.timestamp);
            p.peakPerUnit = 0;
        }
        p.qty += qty;
        p.costQuote += costQuote;
        uint256 perUnit = p.qty == 0 ? 0 : FullMath.mulDiv(p.costQuote, UNIT, p.qty);
        if (perUnit > p.peakPerUnit) p.peakPerUnit = perUnit;
    }

    function _reducePosition(MandateVault.State storage s, address asset, uint256 sold) private {
        MandateVault.Position storage p = s.positions[asset];
        if (sold >= p.qty) {
            p.qty = 0;
            p.costQuote = 0;
            p.peakPerUnit = 0;
            return;
        }
        p.costQuote -= FullMath.mulDiv(p.costQuote, sold, p.qty);
        p.qty -= sold;
    }

    /// @dev Raise a position's peak value per unit to the lower of its TWAP and reference values, only while the
    ///      reference is fresh and within the mandate's band of the TWAP, so no push can arm the trailing stop.
    function _markPeak(MandateVault.State storage s, MandateVault.Links memory l, address asset) private {
        MandateVault.Position storage p = s.positions[asset];
        if (p.qty == 0) return;
        address pool = s.poolOfAsset[asset];
        (bool ok, int24 tick) = IPoolOracle(pool).tryMeanTick(s.mandate.twapWindow, 0);
        if (!ok) return;
        (int24 refTick,, bool fresh) = l.referenceFeed.read(pool);
        if (!fresh || _gap(tick, refTick) > s.mandate.maxRefDevBps) return;
        bool assetIsToken0 = s.pools[pool].assetIsToken0;
        uint256 atTwap = VaultPricing.valueAtTick(assetIsToken0, tick, p.qty);
        uint256 atRef = VaultPricing.valueAtTick(assetIsToken0, refTick, p.qty);
        uint256 perUnit = FullMath.mulDiv(atTwap < atRef ? atTwap : atRef, UNIT, p.qty);
        if (perUnit > p.peakPerUnit) p.peakPerUnit = perUnit;
    }

    function _stopReason(
        MandateVault.State storage s,
        MandateVault.PoolCfg memory c,
        MandateVault.Position memory p,
        int24 twapTick,
        uint160 spotSqrt
    ) private view returns (MandateVault.StopReason) {
        return VaultPricing.stopReason(
            s.mandate,
            p,
            c.assetIsToken0,
            twapTick,
            spotSqrt,
            VaultPricing.ExitState({ladderStep: s.ladderStep, agent: s.agent, lastHeartbeat: s.lastHeartbeat}),
            block.timestamp
        );
    }

    function _prices(MandateVault.State storage s, address pool)
        private
        view
        returns (int24 twapTick, uint160 spotSqrt)
    {
        bool ok;
        (ok, twapTick) = IPoolOracle(pool).tryMeanTick(s.mandate.twapWindow, 0);
        if (!ok) revert MandateVault.TwapUnavailable(pool);
        (spotSqrt,,,,,,) = IPoolOracle(pool).slot0();
    }

    /// @dev The distance in ticks between two ticks.
    function _gap(int24 a, int24 b) private pure returns (uint256) {
        int256 d = int256(a) - int256(b);
        // each branch converts a non-negative value
        // forge-lint: disable-next-line(unsafe-typecast)
        return d >= 0 ? uint256(d) : uint256(-d);
    }

    /// @dev The valuation, or a not-ok one if reading it fails for any reason, so withdrawal never depends on a price.
    function _tryValuation() private view returns (Valuation memory v) {
        try MandateVault(address(this)).valuation() returns (bool ok, uint256 low, uint256 atTwap, bool agree) {
            v = Valuation(ok, low, atTwap, agree);
        } catch {}
    }

    /// @dev Keep the day's opening value and the high-water mark in proportion when the owner moves funds. When
    ///      either side is unknown or zero, both are cleared and start again from the next valuation, so no funds
    ///      move can make a later reading look like a loss.
    function _rescaleBaselines(MandateVault.State storage s, Valuation memory before, Valuation memory afterMove)
        private
    {
        if (!before.ok || !afterMove.ok || before.low == 0 || afterMove.low == 0) {
            s.dayStartNav = 0;
            s.hwmNav = 0;
            return;
        }
        s.dayStartNav = FullMath.mulDiv(s.dayStartNav, afterMove.low, before.low);
        s.hwmNav = FullMath.mulDiv(s.hwmNav, afterMove.low, before.low);
    }
}
