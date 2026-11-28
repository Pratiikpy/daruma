// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MandateVault} from "../src/MandateVault.sol";
import {VaultForkBase} from "./VaultFork.base.sol";

/// @notice Tightening the mandate can never let a trade through that the looser mandate refused (PRD P3).
contract MandateVaultMonotoneForkTest is VaultForkBase {
    /// @dev A tighter copy of `m`: each limit moved toward safety by an amount taken from `seed`.
    function _tighter(MandateVault.Mandate memory m, uint256 seed)
        internal
        pure
        returns (MandateVault.Mandate memory t)
    {
        t = m;
        t.version = m.version + 1;
        t.maxTradeQuote = uint128(m.maxTradeQuote - (seed % (m.maxTradeQuote + 1)));
        seed = uint256(keccak256(abi.encode(seed)));
        t.dailyNotionalQuote = uint128(m.dailyNotionalQuote - (seed % (m.dailyNotionalQuote + 1)));
        seed = uint256(keccak256(abi.encode(seed)));
        t.maxSlippageBps = uint16(m.maxSlippageBps - (seed % (m.maxSlippageBps + 1)));
        seed = uint256(keccak256(abi.encode(seed)));
        t.maxSpotTwapBps = uint16(1 + (seed % m.maxSpotTwapBps));
        seed = uint256(keccak256(abi.encode(seed)));
        t.maxImpactBps = uint16(1 + (seed % m.maxImpactBps));
        seed = uint256(keccak256(abi.encode(seed)));
        t.maxRefDevBps = uint16(m.maxRefDevBps - (seed % (m.maxRefDevBps + 1)));
        seed = uint256(keccak256(abi.encode(seed)));
        t.minTradeProbBps = uint16(m.minTradeProbBps + (seed % (10_001 - m.minTradeProbBps)));
        seed = uint256(keccak256(abi.encode(seed)));
        t.maxAssetBps = uint16(m.maxAssetBps - (seed % (m.maxAssetBps + 1)));
        seed = uint256(keccak256(abi.encode(seed)));
        t.minCashBps = uint16(m.minCashBps + (seed % (10_001 - m.minCashBps)));
    }

    /// forge-config: default.fuzz.runs = 96
    function testFuzz_TighteningNeverAdmitsARefusedTrade(uint256 amountSeed, uint256 tightSeed, uint16 prob) public {
        uint256 amount = 1e6 + (amountSeed % 30e6);
        prob = uint16(5000 + (prob % 5001));
        // under the current mandate
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, amount), prob);
        bool looseOk;
        vm.prank(agent);
        try vault.checkTrade(t) {
            looseOk = true;
        } catch {}

        // under a tighter one
        MandateVault.Mandate memory tight = _tighter(vault.currentMandate(), tightSeed);
        vm.prank(owner);
        vault.setMandate(tight);
        assertEq(vault.currentMandate().version, tight.version, "a tightening applies at once");
        MandateVault.Trade memory u = _decide(_trade(whskPool, true, amount), prob);
        bool tightOk;
        vm.prank(agent);
        try vault.checkTrade(u) {
            tightOk = true;
        } catch {}

        if (tightOk) assertTrue(looseOk, "the tighter mandate admitted a trade the looser one refused");
    }
}
