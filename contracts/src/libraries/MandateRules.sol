// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MandateVault} from "../MandateVault.sol";

/// @title MandateRules
/// @notice The rules for a mandate's fields: which values are valid, which change is a loosening, and the EIP-712
///         struct hash the owner signs. Linked into MandateVault so the vault fits the chain's contract size limit.
library MandateRules {
    uint256 private constant BPS = 10_000;
    uint32 internal constant MIN_TWAP_WINDOW = 300;
    /// @notice The longest averaging window: a longer one would outrun the pools' price history.
    uint32 internal constant MAX_TWAP_WINDOW = 1800;
    /// @notice The furthest one change may move the version, so no mandate can make every later one impossible.
    uint64 internal constant MAX_VERSION_STEP = 1000;
    uint16 internal constant MAX_EXIT_SLIP_BPS = 500;

    bytes32 internal constant MANDATE_TYPEHASH = keccak256(
        "Mandate(uint64 version,uint64 expiry,uint128 maxTradeQuote,uint128 dailyNotionalQuote,uint128 dailyCostQuote,"
        "uint16 maxTradesPerDay,uint32 cooldown,uint16 maxAssetBps,uint16 minCashBps,uint16 maxSlippageBps,"
        "uint16 maxSpotTwapBps,uint16 maxRefDevBps,uint16 maxImpactBps,uint16 dailyLossBps,uint16 minTradeProbBps,"
        "uint16 stopLossBps,uint16 trailingBps,uint32 maxHolding,uint16 takeProfitBps,uint16 exitSlipBps,"
        "uint32 twapWindow,uint32 heartbeatTimeout,bool closeOnHalt,uint256 nonce,uint256 deadline)"
    );

    bytes32 internal constant RULE_TYPEHASH = keccak256(
        "Rule(address pool,bool buy,int24 limitTick,uint256 total,uint256 maxPerFill,uint32 minInterval,uint64 expiry,"
        "uint256 salt,uint64 epoch)"
    );

    /// @notice The EIP-712 struct hash of an owner's rule signed under rule epoch `epoch`.
    function ruleHash(MandateVault.Rule calldata r, uint64 epoch) external pure returns (bytes32) {
        return keccak256(
            abi.encode(
                RULE_TYPEHASH, r.pool, r.buy, r.limitTick, r.total, r.maxPerFill, r.minInterval, r.expiry, r.salt, epoch
            )
        );
    }

    /// @notice Refuse a mandate whose fields are out of range.
    function validate(MandateVault.Mandate memory m) external pure {
        if (m.maxAssetBps > BPS || m.minCashBps > BPS || m.maxSlippageBps >= BPS || m.maxRefDevBps >= BPS) {
            revert MandateVault.InvalidMandate("bps");
        }
        if (m.dailyLossBps >= BPS || m.minTradeProbBps > BPS || m.stopLossBps >= BPS || m.trailingBps >= BPS) {
            revert MandateVault.InvalidMandate("bps");
        }
        if (m.twapWindow < MIN_TWAP_WINDOW || m.twapWindow > MAX_TWAP_WINDOW) {
            revert MandateVault.InvalidMandate("twapWindow");
        }
        if (m.exitSlipBps == 0 || m.exitSlipBps > MAX_EXIT_SLIP_BPS) revert MandateVault.InvalidMandate("exitSlip");
        if (m.maxImpactBps == 0 || m.maxSpotTwapBps == 0) revert MandateVault.InvalidMandate("bands");
    }

    /// @notice The first field (1-based) in which `m` is looser than `cur`, or 0 when `m` is at least as tight
    ///         everywhere. "Off" (zero) is the loosest setting of an optional exit rule.
    function looserField(MandateVault.Mandate memory m, MandateVault.Mandate memory cur) external pure returns (uint8) {
        if (m.expiry > cur.expiry) return 1;
        if (m.maxTradeQuote > cur.maxTradeQuote) return 2;
        if (m.dailyNotionalQuote > cur.dailyNotionalQuote) return 3;
        if (m.dailyCostQuote > cur.dailyCostQuote) return 4;
        if (m.maxTradesPerDay > cur.maxTradesPerDay) return 5;
        if (m.cooldown < cur.cooldown) return 6;
        if (m.maxAssetBps > cur.maxAssetBps) return 7;
        if (m.minCashBps < cur.minCashBps) return 8;
        if (m.maxSlippageBps > cur.maxSlippageBps) return 9;
        if (m.maxSpotTwapBps > cur.maxSpotTwapBps) return 10;
        if (m.maxRefDevBps > cur.maxRefDevBps) return 11;
        if (m.maxImpactBps > cur.maxImpactBps) return 12;
        if (m.dailyLossBps > cur.dailyLossBps) return 13;
        if (m.minTradeProbBps < cur.minTradeProbBps) return 14;
        if (_looserExit(m.stopLossBps, cur.stopLossBps)) return 15;
        if (_looserExit(m.trailingBps, cur.trailingBps)) return 16;
        if (_looserExit(m.maxHolding, cur.maxHolding)) return 17;
        if (_looserExit(m.takeProfitBps, cur.takeProfitBps)) return 18;
        if (m.exitSlipBps > cur.exitSlipBps) return 19;
        if (m.twapWindow < cur.twapWindow) return 20;
        if (_looserExit(m.heartbeatTimeout, cur.heartbeatTimeout)) return 21;
        if (cur.closeOnHalt && !m.closeOnHalt) return 22;
        return 0;
    }

    /// @notice Refuse a version that does not follow `current`, or jumps further than one step allows.
    function checkVersion(uint64 next, uint64 current) external pure {
        if (next <= current || next - current > MAX_VERSION_STEP) revert MandateVault.InvalidMandate("version");
    }

    /// @notice The first exit-rule field (numbered as in `looserField`) in which `m` differs from `cur`, or 0. The agent
    ///         may narrow trading limits but never touch the exit rules: turning one on or shortening it would let
    ///         anyone sell the positions at once, and a longer TWAP window would stop every price read.
    function exitRuleChanged(MandateVault.Mandate memory m, MandateVault.Mandate memory cur)
        external
        pure
        returns (uint8)
    {
        if (m.stopLossBps != cur.stopLossBps) return 15;
        if (m.trailingBps != cur.trailingBps) return 16;
        if (m.maxHolding != cur.maxHolding) return 17;
        if (m.takeProfitBps != cur.takeProfitBps) return 18;
        if (m.exitSlipBps != cur.exitSlipBps) return 19;
        if (m.twapWindow != cur.twapWindow) return 20;
        if (m.heartbeatTimeout != cur.heartbeatTimeout) return 21;
        if (m.closeOnHalt != cur.closeOnHalt) return 22;
        return 0;
    }

    /// @notice The EIP-712 struct hash of `m` at signature nonce `nonce`, valid until `deadline` (0 for a mandate's
    ///         identity hash in events, which is never signed).
    function structHash(MandateVault.Mandate memory m, uint256 nonce, uint256 deadline)
        external
        pure
        returns (bytes32)
    {
        bytes memory a = abi.encode(
            MANDATE_TYPEHASH,
            m.version,
            m.expiry,
            m.maxTradeQuote,
            m.dailyNotionalQuote,
            m.dailyCostQuote,
            m.maxTradesPerDay,
            m.cooldown,
            m.maxAssetBps,
            m.minCashBps,
            m.maxSlippageBps,
            m.maxSpotTwapBps
        );
        bytes memory b = abi.encode(
            m.maxRefDevBps,
            m.maxImpactBps,
            m.dailyLossBps,
            m.minTradeProbBps,
            m.stopLossBps,
            m.trailingBps,
            m.maxHolding,
            m.takeProfitBps,
            m.exitSlipBps,
            m.twapWindow,
            m.heartbeatTimeout,
            m.closeOnHalt,
            nonce,
            deadline
        );
        return keccak256(bytes.concat(a, b));
    }

    /// @dev For an exit rule where zero is off: turning it off, or widening it, is looser.
    function _looserExit(uint256 next, uint256 cur) private pure returns (bool) {
        if (cur == 0) return false;
        return next == 0 || next > cur;
    }
}
