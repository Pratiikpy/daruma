// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPoolOracle} from "../../src/interfaces/IPoolOracle.sol";

/// @notice A test pool whose tick is set by the test and whose `observe` integrates that tick over time exactly as a
///         Uniswap V3 pool does, including reverting with "OLD" for a time before its first observation.
contract MockPool is IPoolOracle {
    struct Point {
        uint32 time;
        int24 tick;
        int56 cumulative;
    }

    Point[] private points;
    /// @notice Observations before this time are gone, as when a pool's ring of observations wraps.
    uint32 public forgottenBefore;
    address public override token0;
    address public override token1;
    uint24 public override fee = 3000;
    uint128 public override liquidity = 1e18;

    constructor(address token0_, address token1_, int24 tick_) {
        token0 = token0_;
        token1 = token1_;
        points.push(Point({time: uint32(block.timestamp), tick: tick_, cumulative: 0}));
    }

    /// @notice Drop the history before `time`.
    function forgetBefore(uint32 time) external {
        forgottenBefore = time;
    }

    /// @notice Change the tick from now on.
    function setTick(int24 tick_) external {
        Point memory last = points[points.length - 1];
        uint32 nowTs = uint32(block.timestamp);
        int56 cumulative = last.cumulative + int56(last.tick) * int56(uint56(nowTs - last.time));
        if (nowTs == last.time) points[points.length - 1].tick = tick_;
        else points.push(Point({time: nowTs, tick: tick_, cumulative: cumulative}));
    }

    function slot0() external view override returns (uint160, int24, uint16, uint16, uint16, uint8, bool) {
        return (0, points[points.length - 1].tick, 0, uint16(points.length), uint16(points.length), 0, true);
    }

    function observe(uint32[] calldata secondsAgos)
        external
        view
        override
        returns (int56[] memory tickCumulatives, uint160[] memory secondsPerLiquidity)
    {
        tickCumulatives = new int56[](secondsAgos.length);
        secondsPerLiquidity = new uint160[](secondsAgos.length);
        for (uint256 i; i < secondsAgos.length; ++i) {
            tickCumulatives[i] = _cumulativeAt(uint32(block.timestamp) - secondsAgos[i]);
        }
    }

    function _cumulativeAt(uint32 target) private view returns (int56) {
        require(target >= points[0].time && target >= forgottenBefore, "OLD");
        uint256 i = points.length - 1;
        while (points[i].time > target) i--;
        Point memory p = points[i];
        return p.cumulative + int56(p.tick) * int56(uint56(target - p.time));
    }
}
