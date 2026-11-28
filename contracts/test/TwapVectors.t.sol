// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IPoolOracle} from "../src/interfaces/IPoolOracle.sol";
import {Twap} from "../src/libraries/Twap.sol";
import {Test} from "forge-std/Test.sol";

/// @notice A pool that answers `observe` with two given cumulatives.
contract CumulativePool {
    int56 public older;
    int56 public newer;

    function set(int56 older_, int56 newer_) external {
        older = older_;
        newer = newer_;
    }

    function observe(uint32[] calldata) external view returns (int56[] memory c, uint160[] memory s) {
        c = new int56[](2);
        c[0] = older;
        c[1] = newer;
        s = new uint160[](2);
    }
}

/// @notice The vault's TWAP rounding on the same vectors the gateway's rounding is tested with
///         (gateway/test/unit/maths.test.ts, TWAP_VECTORS), so the two can never disagree.
contract TwapVectorsTest is Test {
    using Twap for IPoolOracle;

    function test_TheGatewaysVectors() public {
        CumulativePool p = new CumulativePool();
        int56[2][9] memory c = [
            [int56(0), int56(600)],
            [int56(0), int56(-600)],
            [int56(0), int56(-601)],
            [int56(0), int56(-599)],
            [int56(0), int56(599)],
            [int56(1000), int56(1000)],
            [int56(-12_000_000), int56(-12_000_001)],
            [int56(5), int56(-7)],
            [int56(-887_272 * 300), int56(0)]
        ];
        uint32[9] memory windows = [uint32(300), 300, 300, 300, 300, 300, 300, 2, 300];
        int24[9] memory expected = [int24(2), -2, -3, -2, 1, 0, -1, -6, 887_272];
        for (uint256 i; i < 9; ++i) {
            p.set(c[i][0], c[i][1]);
            assertEq(IPoolOracle(address(p)).meanTick(windows[i], 0), expected[i]);
        }
    }
}
