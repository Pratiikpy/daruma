// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPoolOracle} from "../interfaces/IPoolOracle.sol";

/// @notice Time-weighted average ticks read from a pool's own observations.
/// @dev A mean tick is rounded toward negative infinity, as Uniswap's OracleLibrary does, so a negative average is
///      never rounded toward zero in anyone's favour.
library Twap {
    error TwapWindowZero();

    /// @notice The mean tick over `[endSecondsAgo + window, endSecondsAgo]` seconds ago.
    /// @dev Reverts, through the pool, when the pool's history does not reach back that far.
    function meanTick(IPoolOracle pool, uint32 window, uint32 endSecondsAgo) internal view returns (int24) {
        if (window == 0) revert TwapWindowZero();
        uint32[] memory ago = new uint32[](2);
        ago[0] = endSecondsAgo + window;
        ago[1] = endSecondsAgo;
        (int56[] memory cumulatives,) = pool.observe(ago);
        int56 delta = cumulatives[1] - cumulatives[0];
        int56 span = int56(uint56(window));
        // the mean of int24 ticks lies between their minimum and maximum, so it fits in int24
        // forge-lint: disable-next-line(unsafe-typecast)
        int24 tick = int24(delta / span);
        if (delta < 0 && (delta % span != 0)) tick--;
        return tick;
    }

    /// @notice `meanTick` that reports failure instead of reverting.
    function tryMeanTick(IPoolOracle pool, uint32 window, uint32 endSecondsAgo)
        internal
        view
        returns (bool ok, int24 tick)
    {
        if (window == 0 || endSecondsAgo > type(uint32).max - window) return (false, 0);
        uint32[] memory ago = new uint32[](2);
        ago[0] = endSecondsAgo + window;
        ago[1] = endSecondsAgo;
        try pool.observe(ago) returns (int56[] memory cumulatives, uint160[] memory) {
            int56 delta = cumulatives[1] - cumulatives[0];
            int56 span = int56(uint56(window));
            // the mean of int24 ticks lies between their minimum and maximum, so it fits in int24
            // forge-lint: disable-next-line(unsafe-typecast)
            tick = int24(delta / span);
            if (delta < 0 && (delta % span != 0)) tick--;
            return (true, tick);
        } catch {
            return (false, 0);
        }
    }
}
