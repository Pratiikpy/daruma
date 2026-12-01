// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MandateVault} from "../MandateVault.sol";
import {IDecisionBookForVault} from "../interfaces/IHskSwap.sol";
import {IPoolOracle} from "../interfaces/IPoolOracle.sol";
import {Twap} from "./Twap.sol";
import {VaultPricing} from "./VaultPricing.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";

/// @title TradeGates
/// @notice Every check a trade must pass before the vault swaps, in order, each refusing with its own error, and the
///         plan the vault then executes. Runs on the vault's state through a storage pointer; linked into MandateVault.
library TradeGates {
    using Twap for IPoolOracle;

    uint256 private constant BPS = 10_000;
    uint32 internal constant MAX_DEADLINE_AHEAD = 120;

    /// @notice The hash a trade's decision must have committed to: this chain, this vault, the mandate version in
    ///         force and every field of the trade but the decision id.
    function executionHashOf(MandateVault.State storage s, MandateVault.Trade memory t) public view returns (bytes32) {
        return keccak256(
            abi.encode(block.chainid, address(this), s.mandate.version, t.pool, t.buy, t.amountIn, t.minOut, t.deadline)
        );
    }

    /// @notice Run every gate of `t` for `caller`. Reverts with the first gate that refuses it. `byRule` is a fill of
    ///         an owner's signed rule: it has no decision, and its caller (`VaultLedger.planRule`) checks the rule and
    ///         the owner's price limit in the decision's place.
    function check(
        MandateVault.State storage s,
        MandateVault.Links memory l,
        MandateVault.Trade memory t,
        address caller,
        bool byRule
    ) public view returns (MandateVault.Plan memory plan) {
        MandateVault.Mandate memory m = s.mandate;
        // 1. state, roles, time
        if (s.paused) revert MandateVault.VaultPaused();
        if (caller != s.agent || caller == address(0)) revert MandateVault.NotAgent();
        // SwapRouter02 reads an input of zero as "spend the router's own balance": never a trade of the vault's
        if (t.amountIn == 0) revert MandateVault.ZeroAmount();
        if (block.timestamp > m.expiry) revert MandateVault.MandateExpired();
        if (block.timestamp > s.agentExpiry) revert MandateVault.AgentExpired();
        if (t.deadline < block.timestamp || t.deadline > block.timestamp + MAX_DEADLINE_AHEAD) {
            revert MandateVault.DeadlineInvalid();
        }

        // 2. the decision: committed earlier, revealed, consistent, confident enough, unspent
        MandateVault.PoolCfg memory c = s.pools[t.pool];
        if (!byRule) {
            plan.executionHash = executionHashOf(s, t);
            _checkDecision(l.book, t, plan.executionHash, c.assetIsToken0, m.minTradeProbBps);
        }

        // 3. pool and position rules
        if (c.asset == address(0) || !c.enabled) revert MandateVault.PoolNotAllowed(t.pool);
        if (t.buy) {
            if (s.entriesPaused) revert MandateVault.EntriesArePaused(s.entriesPausedReason);
            if (s.lossDay == s.day) revert MandateVault.EntriesArePaused("DailyLoss");
            if (s.ladderStep == 3) revert MandateVault.EntriesArePaused("Drawdown");
            if (c.sellOnly) revert MandateVault.SellOnly(t.pool);
            uint64 readyAt = s.positions[c.asset].reentryAfter;
            if (block.timestamp < readyAt) revert MandateVault.ReentryBlocked(readyAt);
        } else {
            uint256 qty = s.positions[c.asset].qty;
            if (t.amountIn > qty) revert MandateVault.ExceedsPosition(t.amountIn, qty);
        }

        // 4. the router and the token are the ones listed
        checkCode(l, c);

        // 5. prices: TWAP, liquidity, lock, spot near TWAP, world reference
        plan.twapTick = _checkPrices(l, t, c.minLiquidity, m);

        // 6. size, day, budget, frequency
        plan.notional = t.buy ? t.amountIn : VaultPricing.valueAtTick(c.assetIsToken0, plan.twapTick, t.amountIn);
        // the agent may always reduce a position (PRD P19): the size, budget and frequency limits bind buys only
        if (t.buy) _checkSize(s, l.book, plan.notional, m);

        // 7. the floor: the strictest of the TWAP floor, the agent's floor and the world reference floor
        plan.fee = c.fee;
        plan.tokenIn = t.buy ? address(l.quote) : c.asset;
        plan.tokenOut = t.buy ? c.asset : address(l.quote);
        {
            (int24 refTick,, bool fresh) = l.referenceFeed.read(t.pool);
            plan.minOut = VaultPricing.tradeFloor(
                c.assetIsToken0,
                c.fee,
                t.buy,
                t.amountIn,
                t.minOut,
                plan.twapTick,
                m.maxSlippageBps,
                fresh,
                refTick,
                m.maxRefDevBps
            );
        }

        // 8. the impact cap, as a price limit
        plan.sqrtPriceLimitX96 = VaultPricing.priceLimit(c.assetIsToken0, t.buy, plan.twapTick, m.maxImpactBps);
    }

    /// @notice The router and the asset still run the code they had when they were listed.
    function checkCode(MandateVault.Links memory l, MandateVault.PoolCfg memory c) public view {
        if (address(l.router).codehash != l.routerCodeHash) revert MandateVault.RouterChanged();
        if (c.asset.codehash != c.assetCodeHash) revert MandateVault.TokenChanged(c.asset);
    }

    function _checkDecision(
        IDecisionBookForVault book,
        MandateVault.Trade memory t,
        bytes32 executionHash,
        bool assetIsToken0,
        uint16 minTradeProbBps
    ) private view {
        (bool revealed, IDecisionBookForVault.Note memory note, uint64 commitBlock, bytes32 committed, bool consumed) =
            book.tradeView(t.decisionId);
        if (block.number <= commitBlock) revert MandateVault.CommitSameBlock(t.decisionId);
        if (block.number > commitBlock + book.MAX_COMMIT_AGE_BLOCKS()) revert MandateVault.CommitTooOld(t.decisionId);
        if (committed != executionHash) revert MandateVault.ExecutionHashMismatch(t.decisionId);
        if (consumed) revert MandateVault.DecisionSpent(t.decisionId);
        if (!revealed) revert MandateVault.DecisionNotRevealed(t.decisionId);
        // a buy must be backed by a claim that the asset rises, a sell by a claim that it falls
        bool assetUp = assetIsToken0 ? note.above : !note.above;
        if (!note.trade || note.pool != t.pool || assetUp != t.buy) revert MandateVault.DecisionMismatch(t.decisionId);
        if (note.probBps < minTradeProbBps) revert MandateVault.ProbabilityTooLow(note.probBps, minTradeProbBps);
    }

    function _checkPrices(
        MandateVault.Links memory l,
        MandateVault.Trade memory t,
        uint128 minLiquidity,
        MandateVault.Mandate memory m
    ) private view returns (int24 twapTick) {
        bool ok;
        (ok, twapTick) = IPoolOracle(t.pool).tryMeanTick(m.twapWindow, 0);
        if (!ok) revert MandateVault.TwapUnavailable(t.pool);
        uint128 liq = IPoolOracle(t.pool).liquidity();
        if (liq < minLiquidity) revert MandateVault.LiquidityTooLow(liq);
        (, int24 spotTick,,,,, bool unlocked) = IPoolOracle(t.pool).slot0();
        if (!unlocked) revert MandateVault.PoolLocked();
        int256 dev = int256(spotTick) - int256(twapTick);
        if (_abs(dev) > m.maxSpotTwapBps) revert MandateVault.SpotOffTwap(dev);
        // every agent trade needs the world price: without it a pool held away from the world could be traded into,
        // and the owner is the one left to act (ownerExit, stopOut)
        (int24 refTick,, bool fresh) = l.referenceFeed.read(t.pool);
        if (!fresh) revert MandateVault.ReferenceStale(t.pool);
        if (t.buy) {
            int256 refDev = int256(spotTick) - int256(refTick);
            if (_abs(refDev) > m.maxRefDevBps) revert MandateVault.SpotOffReference(refDev);
        }
    }

    function _checkSize(
        MandateVault.State storage s,
        IDecisionBookForVault book,
        uint256 notional,
        MandateVault.Mandate memory m
    ) private view {
        uint256 cap = FullMath.mulDiv(m.maxTradeQuote, book.sizeTierBps(), BPS);
        if (s.ladderStep == 1) cap = cap * 7500 / BPS;
        if (s.ladderStep == 2) cap = cap * 5000 / BPS;
        if (notional > cap) revert MandateVault.TradeTooLarge(notional, cap);
        bool sameDay = block.timestamp / 1 days == s.day;
        uint256 today = sameDay ? s.dayNotional : 0;
        if (today + notional > m.dailyNotionalQuote) {
            revert MandateVault.DailyNotional(today + notional, m.dailyNotionalQuote);
        }
        if (uint256(s.agentSpentQuote) + notional > s.agentBudgetQuote) {
            revert MandateVault.AgentBudget(uint256(s.agentSpentQuote) + notional, s.agentBudgetQuote);
        }
        uint256 trades = sameDay ? s.dayTrades : 0;
        if (trades >= m.maxTradesPerDay) revert MandateVault.TooManyTrades();
        uint64 readyAt = s.lastTradeAt + m.cooldown;
        if (s.lastTradeAt != 0 && block.timestamp < readyAt) revert MandateVault.Cooldown(readyAt);
    }

    function _abs(int256 x) private pure returns (uint256) {
        return uint256(x >= 0 ? x : -x);
    }
}
