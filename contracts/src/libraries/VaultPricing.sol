// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MandateVault} from "../MandateVault.sol";
import {FullMath} from "@uniswap/v4-core/src/libraries/FullMath.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";

/// @title VaultPricing
/// @notice The vault's price arithmetic: conversions at a tick or a square-root price, the floors a trade and a stop
///         must clear, the impact price limit, and which exit rule a position has reached. Every function is pure, so
///         it can be checked on its own. Linked into MandateVault so the vault fits the chain's contract size limit.
library VaultPricing {
    uint256 private constant BPS = 10_000;
    uint256 private constant FEE_UNIT = 1_000_000;
    uint256 private constant UNIT = 1e18;

    /// @notice What `stopReason` needs from the vault's state besides the position and the prices.
    struct ExitState {
        uint8 ladderStep;
        address agent;
        uint64 lastHeartbeat;
    }

    /// @notice `amount` of one side of a pool converted to the other at `sqrtP` (token1 per token0, Q64.96).
    function convert(uint256 amount, uint160 sqrtP, bool fromToken0) public pure returns (uint256) {
        if (sqrtP <= type(uint128).max) {
            uint256 ratioX192 = uint256(sqrtP) * sqrtP;
            return
                fromToken0 ? FullMath.mulDiv(ratioX192, amount, 1 << 192) : FullMath.mulDiv(1 << 192, amount, ratioX192);
        }
        uint256 ratioX128 = FullMath.mulDiv(sqrtP, sqrtP, 1 << 64);
        return fromToken0 ? FullMath.mulDiv(ratioX128, amount, 1 << 128) : FullMath.mulDiv(1 << 128, amount, ratioX128);
    }

    /// @notice The quote-token value of `amount` of the asset at `tick`.
    function valueAtTick(bool assetIsToken0, int24 tick, uint256 amount) public pure returns (uint256) {
        return convert(amount, TickMath.getSqrtPriceAtTick(tick), assetIsToken0);
    }

    /// @notice The asset bought for `quoteAmount` at `tick`.
    function assetForQuote(bool assetIsToken0, int24 tick, uint256 quoteAmount) public pure returns (uint256) {
        return convert(quoteAmount, TickMath.getSqrtPriceAtTick(tick), !assetIsToken0);
    }

    /// @notice The least a trade may receive: the strictest of the TWAP floor, the agent's own floor and, when the
    ///         world reference is fresh, the reference floor. Each price floor allows the pool's fee and the mandate's
    ///         band below the expected output.
    function tradeFloor(
        bool assetIsToken0,
        uint24 fee,
        bool buy,
        uint256 amountIn,
        uint256 agentMinOut,
        int24 twapTick,
        uint16 maxSlippageBps,
        bool refFresh,
        int24 refTick,
        uint16 maxRefDevBps
    ) external pure returns (uint256 minOut) {
        uint256 twapOut = buy
            ? assetForQuote(assetIsToken0, twapTick, amountIn)
            : valueAtTick(assetIsToken0, twapTick, amountIn);
        minOut = FullMath.mulDiv(twapOut, (FEE_UNIT - fee) * (BPS - maxSlippageBps), FEE_UNIT * BPS);
        if (agentMinOut > minOut) minOut = agentMinOut;
        if (refFresh) {
            uint256 refOut =
                buy ? assetForQuote(assetIsToken0, refTick, amountIn) : valueAtTick(assetIsToken0, refTick, amountIn);
            uint256 refFloor = FullMath.mulDiv(refOut, (FEE_UNIT - fee) * (BPS - maxRefDevBps), FEE_UNIT * BPS);
            if (refFloor > minOut) minOut = refFloor;
        }
    }

    /// @notice The least a stop may receive for `sold` of the asset: its value at the TWAP less the pool's fee and
    ///         the mandate's exit slippage.
    function exitFloor(bool assetIsToken0, uint24 fee, int24 anchorTick, uint256 sold, uint16 exitSlipBps)
        external
        pure
        returns (uint256)
    {
        uint256 atAnchor = valueAtTick(assetIsToken0, anchorTick, sold);
        return FullMath.mulDiv(atAnchor, (FEE_UNIT - fee) * (BPS - exitSlipBps), FEE_UNIT * BPS);
    }

    /// @notice The price limit that caps how far one trade may move the pool from the TWAP.
    function priceLimit(bool assetIsToken0, bool buy, int24 twapTick, uint16 impactBps)
        external
        pure
        returns (uint160)
    {
        // selling token0 moves the price (token1 per token0) down; buying token0 moves it up
        bool zeroForOne = buy ? !assetIsToken0 : assetIsToken0;
        int256 limit =
            zeroForOne ? int256(twapTick) - int256(uint256(impactBps)) : int256(twapTick) + int256(uint256(impactBps));
        if (limit < TickMath.MIN_TICK + 1) limit = TickMath.MIN_TICK + 1;
        if (limit > TickMath.MAX_TICK - 1) limit = TickMath.MAX_TICK - 1;
        // bounded to the valid tick range on the two lines above
        // forge-lint: disable-next-line(unsafe-typecast)
        return TickMath.getSqrtPriceAtTick(int24(limit));
    }

    /// @notice Which exit rule, if any, a position has reached at time `nowTs`.
    function stopReason(
        MandateVault.Mandate memory m,
        MandateVault.Position memory p,
        bool assetIsToken0,
        int24 twapTick,
        uint160 spotSqrt,
        ExitState memory s,
        uint256 nowTs
    ) external pure returns (MandateVault.StopReason) {
        if (s.ladderStep == 3 && m.closeOnHalt) return MandateVault.StopReason.Halt;
        // the dead-man rule covers a running agent that went silent, never an owner who revoked it or never set one
        if (
            m.heartbeatTimeout != 0 && s.agent != address(0) && s.lastHeartbeat != 0
                && nowTs > uint256(s.lastHeartbeat) + m.heartbeatTimeout
        ) {
            return MandateVault.StopReason.DeadMan;
        }
        if (m.maxHolding != 0 && nowTs > uint256(p.openedAt) + m.maxHolding) return MandateVault.StopReason.Time;
        uint256 atTwap = valueAtTick(assetIsToken0, twapTick, p.qty);
        uint256 atSpot = convert(p.qty, spotSqrt, assetIsToken0);
        // both of the pool's prices must agree, so neither a pushed spot nor a lagging TWAP alone can trigger an
        // exit. The keeper's reference plays no part here: it may only ever make the vault safer, never keep a
        // stop from firing. Who may act on a fired stop is decided by the stop itself (VaultLedger.stopOut).
        uint256 low = atTwap < atSpot ? atTwap : atSpot;
        uint256 high = atTwap > atSpot ? atTwap : atSpot;
        if (m.stopLossBps != 0 && high <= FullMath.mulDiv(p.costQuote, BPS - m.stopLossBps, BPS)) {
            return MandateVault.StopReason.StopLoss;
        }
        if (m.trailingBps != 0 && p.peakPerUnit != 0) {
            uint256 peakValue = FullMath.mulDiv(p.peakPerUnit, p.qty, UNIT);
            if (high <= FullMath.mulDiv(peakValue, BPS - m.trailingBps, BPS)) return MandateVault.StopReason.Trailing;
        }
        if (m.takeProfitBps != 0 && low >= FullMath.mulDiv(p.costQuote, BPS + m.takeProfitBps, BPS)) {
            return MandateVault.StopReason.TakeProfit;
        }
        return MandateVault.StopReason.None;
    }
}
