// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MandateVault} from "../src/MandateVault.sol";
import {VaultPricing} from "../src/libraries/VaultPricing.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";
import {Test} from "forge-std/Test.sol";

/// @notice The vault's price arithmetic on the vectors the core's Python port writes (core/scripts/pricing_vectors.py)
///         and checks itself against (core/tests/test_pricing.py): the kernel's floors and caps are the vault's own.
contract PricingVectorsTest is Test {
    string internal json;

    function setUp() public {
        json = vm.readFile("test/vectors/pricing.json");
    }

    function _u(string memory key) internal view returns (uint256[] memory) {
        string[] memory raw = vm.parseJsonStringArray(json, key);
        uint256[] memory out = new uint256[](raw.length);
        for (uint256 i; i < raw.length; ++i) {
            out[i] = vm.parseUint(raw[i]);
        }
        return out;
    }

    function _i(string memory key) internal view returns (int256[] memory) {
        string[] memory raw = vm.parseJsonStringArray(json, key);
        int256[] memory out = new int256[](raw.length);
        for (uint256 i; i < raw.length; ++i) {
            out[i] = vm.parseInt(raw[i]);
        }
        return out;
    }

    function _b(string memory key) internal view returns (bool[] memory) {
        return vm.parseJsonBoolArray(json, key);
    }

    function test_sqrtPriceAtTick() public view {
        int256[] memory tick = _i(".sqrt.tick");
        uint256[] memory out = _u(".sqrt.out");
        assertGt(tick.length, 50);
        for (uint256 k; k < tick.length; ++k) {
            // vectors hold valid ticks only
            // forge-lint: disable-next-line(unsafe-typecast)
            assertEq(uint256(TickMath.getSqrtPriceAtTick(int24(tick[k]))), out[k], "sqrt");
        }
    }

    function test_convert() public view {
        uint256[] memory amount = _u(".convert.amount");
        int256[] memory tick = _i(".convert.tick");
        bool[] memory from0 = _b(".convert.fromToken0");
        uint256[] memory out = _u(".convert.out");
        for (uint256 k; k < amount.length; ++k) {
            // forge-lint: disable-next-line(unsafe-typecast)
            uint160 sqrtP = TickMath.getSqrtPriceAtTick(int24(tick[k]));
            assertEq(VaultPricing.convert(amount[k], sqrtP, from0[k]), out[k], "convert");
        }
    }

    function test_tradeFloor() public view {
        bool[] memory a0 = _b(".tradeFloor.assetIsToken0");
        uint256[] memory fee = _u(".tradeFloor.fee");
        bool[] memory buy = _b(".tradeFloor.buy");
        uint256[] memory amountIn = _u(".tradeFloor.amountIn");
        uint256[] memory agentMin = _u(".tradeFloor.agentMinOut");
        int256[] memory twap = _i(".tradeFloor.twapTick");
        uint256[] memory slip = _u(".tradeFloor.maxSlippageBps");
        bool[] memory fresh = _b(".tradeFloor.refFresh");
        int256[] memory refTick = _i(".tradeFloor.refTick");
        uint256[] memory refDev = _u(".tradeFloor.maxRefDevBps");
        uint256[] memory out = _u(".tradeFloor.out");
        for (uint256 k; k < out.length; ++k) {
            // every vector value is within its Solidity type
            // forge-lint: disable-start(unsafe-typecast)
            uint256 got = VaultPricing.tradeFloor(
                a0[k],
                uint24(fee[k]),
                buy[k],
                amountIn[k],
                agentMin[k],
                int24(twap[k]),
                uint16(slip[k]),
                fresh[k],
                int24(refTick[k]),
                uint16(refDev[k])
            );
            // forge-lint: disable-end(unsafe-typecast)
            assertEq(got, out[k], "tradeFloor");
        }
    }

    function test_exitFloorAndPriceLimit() public view {
        bool[] memory a0 = _b(".exitFloor.assetIsToken0");
        uint256[] memory fee = _u(".exitFloor.fee");
        int256[] memory anchor = _i(".exitFloor.anchorTick");
        uint256[] memory sold = _u(".exitFloor.sold");
        uint256[] memory slip = _u(".exitFloor.exitSlipBps");
        uint256[] memory out = _u(".exitFloor.out");
        for (uint256 k; k < out.length; ++k) {
            // forge-lint: disable-next-line(unsafe-typecast)
            uint256 got = VaultPricing.exitFloor(a0[k], uint24(fee[k]), int24(anchor[k]), sold[k], uint16(slip[k]));
            assertEq(got, out[k], "exitFloor");
        }
        bool[] memory la0 = _b(".priceLimit.assetIsToken0");
        bool[] memory buy = _b(".priceLimit.buy");
        int256[] memory twap = _i(".priceLimit.twapTick");
        uint256[] memory impact = _u(".priceLimit.impactBps");
        uint256[] memory lout = _u(".priceLimit.out");
        for (uint256 k; k < lout.length; ++k) {
            // forge-lint: disable-next-line(unsafe-typecast)
            uint256 got = VaultPricing.priceLimit(la0[k], buy[k], int24(twap[k]), uint16(impact[k]));
            assertEq(got, lout[k], "priceLimit");
        }
    }

    struct StopVectors {
        uint256[] stopLoss;
        uint256[] trailing;
        uint256[] maxHolding;
        uint256[] takeProfit;
        uint256[] heartbeatTimeout;
        bool[] closeOnHalt;
        uint256[] qty;
        uint256[] costQuote;
        uint256[] peakPerUnit;
        uint256[] openedAt;
        bool[] assetIsToken0;
        int256[] twapTick;
        int256[] spotTick;
        uint256[] ladderStep;
        bool[] hasAgent;
        uint256[] lastHeartbeat;
        uint256[] now_;
        uint256[] out;
    }

    function test_stopReason() public view {
        StopVectors memory v;
        v.stopLoss = _u(".stopReason.stopLossBps");
        v.trailing = _u(".stopReason.trailingBps");
        v.maxHolding = _u(".stopReason.maxHolding");
        v.takeProfit = _u(".stopReason.takeProfitBps");
        v.heartbeatTimeout = _u(".stopReason.heartbeatTimeout");
        v.closeOnHalt = _b(".stopReason.closeOnHalt");
        v.qty = _u(".stopReason.qty");
        v.costQuote = _u(".stopReason.costQuote");
        v.peakPerUnit = _u(".stopReason.peakPerUnit");
        v.openedAt = _u(".stopReason.openedAt");
        v.assetIsToken0 = _b(".stopReason.assetIsToken0");
        v.twapTick = _i(".stopReason.twapTick");
        v.spotTick = _i(".stopReason.spotTick");
        v.ladderStep = _u(".stopReason.ladderStep");
        v.hasAgent = _b(".stopReason.hasAgent");
        v.lastHeartbeat = _u(".stopReason.lastHeartbeat");
        v.now_ = _u(".stopReason.now");
        v.out = _u(".stopReason.out");
        assertGt(v.out.length, 50);
        for (uint256 k; k < v.out.length; ++k) {
            assertEq(uint256(_stop(v, k)), v.out[k], "stopReason");
        }
    }

    function _stop(StopVectors memory v, uint256 k) internal pure returns (MandateVault.StopReason) {
        MandateVault.Mandate memory m;
        // every vector value is within its Solidity type
        // forge-lint: disable-start(unsafe-typecast)
        m.stopLossBps = uint16(v.stopLoss[k]);
        m.trailingBps = uint16(v.trailing[k]);
        m.maxHolding = uint32(v.maxHolding[k]);
        m.takeProfitBps = uint16(v.takeProfit[k]);
        m.heartbeatTimeout = uint32(v.heartbeatTimeout[k]);
        m.closeOnHalt = v.closeOnHalt[k];
        MandateVault.Position memory pos = MandateVault.Position({
            qty: v.qty[k],
            costQuote: v.costQuote[k],
            peakPerUnit: v.peakPerUnit[k],
            openedAt: uint64(v.openedAt[k]),
            reentryAfter: 0
        });
        VaultPricing.ExitState memory st = VaultPricing.ExitState({
            ladderStep: uint8(v.ladderStep[k]),
            agent: v.hasAgent[k] ? address(1) : address(0),
            lastHeartbeat: uint64(v.lastHeartbeat[k])
        });
        return VaultPricing.stopReason(
            m,
            pos,
            v.assetIsToken0[k],
            int24(v.twapTick[k]),
            TickMath.getSqrtPriceAtTick(int24(v.spotTick[k])),
            st,
            v.now_[k]
        );
        // forge-lint: disable-end(unsafe-typecast)
    }
}
