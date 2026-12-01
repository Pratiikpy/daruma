// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MandateVault} from "../src/MandateVault.sol";
import {IPoolOracle} from "../src/interfaces/IPoolOracle.sol";
import {VaultPricing} from "../src/libraries/VaultPricing.sol";
import {VaultForkBase} from "./VaultFork.base.sol";
import {Vm} from "forge-std/Vm.sol";

/// @notice The owner's signed rules (PRD T4 and T9, HUMAN 14 option 1): the owner signs once, the vault enforces the
///         rule's limits and the owner's price on chain, and the agent carries it out under every gate but the decision.
contract MandateVaultRulesForkTest is VaultForkBase {
    /// `makeAddr("owner")` is the address of this key, so the base's owner can sign
    uint256 internal ownerKey = uint256(keccak256(abi.encodePacked("owner")));
    uint256 internal ruleSalt;
    /// one whole quote token, read once: a call in an argument would take the prank meant for the call around it
    uint256 internal U;

    function setUp() public override {
        super.setUp();
        assertEq(vm.addr(ownerKey), owner, "the owner's key");
        U = _usd(1);
    }

    function _assetIsToken0() internal view returns (bool) {
        return IPoolOracle(whskPool).token1() == address(usdt);
    }

    /// @dev The tick `ticks` past the TWAP on the side that lets `buy` through (a higher price for a buy, a lower one
    ///      for a sell); a negative `ticks` is a limit tighter than the market.
    function _limit(bool buy, int24 ticks) internal view returns (int24) {
        // the asset's price in quote rises with the tick when the asset is token0, and falls when it is token1
        bool up = _assetIsToken0() == buy;
        return up ? _twap(whskPool) + ticks : _twap(whskPool) - ticks;
    }

    function _rule(bool buy, int24 limitTick, uint256 total, uint256 maxPerFill, uint32 minInterval)
        internal
        returns (MandateVault.Rule memory r)
    {
        r = MandateVault.Rule({
            pool: whskPool,
            buy: buy,
            limitTick: limitTick,
            total: total,
            maxPerFill: maxPerFill,
            minInterval: minInterval,
            expiry: uint64(vm.getBlockTimestamp() + 7 days),
            salt: ++ruleSalt
        });
    }

    function _sign(MandateVault.Rule memory r, uint256 key) internal view returns (bytes memory) {
        (uint8 v, bytes32 rr, bytes32 s) = vm.sign(key, vault.ruleDigest(r));
        return abi.encodePacked(rr, s, v);
    }

    function _fill(MandateVault.Rule memory r, bytes memory sig, uint256 amountIn) internal returns (uint256) {
        vm.prank(agent);
        return vault.swapByRule(r, sig, amountIn, 0, uint64(vm.getBlockTimestamp() + 60));
    }

    // ------------------------------------------------------------------------------------------------ the happy path

    function test_ABuyRuleFillsWithinItsLimitAndCountsIt() public {
        MandateVault.Rule memory r = _rule(true, _limit(true, 200), (30 * U), (10 * U), 0);
        bytes memory sig = _sign(r, ownerKey);
        bytes32 id = vault.ruleDigest(r);
        uint256 decisions = book.count();
        uint256 heldBefore = _held();

        vm.recordLogs();
        uint256 got = _fill(r, sig, (10 * U));
        Vm.Log[] memory logs = vm.getRecordedLogs();

        assertGt(got, 0);
        // never worse than the owner's price: what the limit gives for the amount paid, after the fee
        assertGe(got, VaultPricing.assetForQuote(_assetIsToken0(), r.limitTick, (10 * U)), "at or under the limit");
        assertEq(_held(), heldBefore + got);
        MandateVault.RuleState memory st = vault.ruleState(id);
        assertEq(st.filled, (10 * U));
        assertEq(st.lastFill, vm.getBlockTimestamp());
        assertEq(book.count(), decisions, "a rule is not a forecast: the decision book is untouched");

        bool filled;
        bool traded;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].emitter != address(vault)) continue;
            if (logs[i].topics[0] == MandateVault.RuleFilled.selector) {
                assertEq(logs[i].topics[1], id);
                (uint256 amountIn, uint256 amountOut, uint256 total) =
                    abi.decode(logs[i].data, (uint256, uint256, uint256));
                assertEq(amountIn, (10 * U));
                assertEq(amountOut, got);
                assertEq(total, (10 * U));
                filled = true;
            }
            if (logs[i].topics[0] == MandateVault.Traded.selector) {
                assertEq(uint256(logs[i].topics[1]), vault.NO_DECISION(), "a rule's trade names no decision");
                traded = true;
            }
        }
        assertTrue(filled && traded, "both events");
    }

    function test_ASellRuleSellsTheAssetNoCheaperThanItsLimit() public {
        _fill(_ruleSigned(true, 200, (20 * U), (20 * U), 0), _lastSig, (20 * U));
        uint256 held = _held();
        MandateVault.Rule memory r = _rule(false, _limit(false, 200), held, held, 0);
        uint256 quoteBefore = usdt.balanceOf(address(vault));
        uint256 got = _fill(r, _sign(r, ownerKey), held / 2);
        assertGe(got, VaultPricing.valueAtTick(_assetIsToken0(), r.limitTick, held / 2), "at or above the limit");
        assertEq(usdt.balanceOf(address(vault)), quoteBefore + got);
        assertEq(_held(), held - held / 2);
    }

    // ------------------------------------------------------------------------------------------------ the owner's price

    function test_AFillWorseThanTheOwnersPriceIsRefused() public {
        // a buy limit 200 ticks under the market: no fill can be that cheap
        MandateVault.Rule memory r = _rule(true, _limit(true, -200), (30 * U), (10 * U), 0);
        bytes memory sig = _sign(r, ownerKey);
        vm.prank(agent);
        vm.expectRevert();
        vault.swapByRule(r, sig, (10 * U), 0, uint64(vm.getBlockTimestamp() + 60));
        assertEq(vault.ruleState(vault.ruleDigest(r)).filled, 0);
        // the plan shows why before anything is sent: its floor is what the owner's price gives
        vm.prank(agent);
        MandateVault.Plan memory plan = vault.checkRuleFill(r, (10 * U), 0, uint64(vm.getBlockTimestamp() + 60));
        assertEq(plan.minOut, VaultPricing.assetForQuote(_assetIsToken0(), r.limitTick, (10 * U)));
    }

    // ------------------------------------------------------------------------------------------------ the rule's own limits

    function test_TheRulesOwnLimitsHold() public {
        MandateVault.Rule memory r = _rule(true, _limit(true, 200), (15 * U), (10 * U), 30 minutes);
        bytes memory sig = _sign(r, ownerKey);
        bytes32 id = vault.ruleDigest(r);
        uint64 deadline = uint64(vm.getBlockTimestamp() + 60);

        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.RuleFillTooLarge.selector, (11 * U), (10 * U)));
        vault.swapByRule(r, sig, (11 * U), 0, deadline);

        _fill(r, sig, (10 * U));
        // too soon after the last fill
        vm.prank(agent);
        vm.expectRevert(
            abi.encodeWithSelector(MandateVault.RuleTooSoon.selector, uint64(vm.getBlockTimestamp() + 30 minutes))
        );
        vault.swapByRule(r, sig, (5 * U), 0, deadline);

        // past the interval and the vault's own cooldown, but over the rule's total
        vm.warp(vm.getBlockTimestamp() + 31 minutes);
        vm.roll(vm.getBlockNumber() + 1000);
        _refreshReference(whskPool);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.RuleExhausted.selector, id, (10 * U), (15 * U)));
        vault.swapByRule(r, sig, (6 * U), 0, uint64(vm.getBlockTimestamp() + 60));
        _fill(r, sig, (5 * U));
        assertEq(vault.ruleState(id).filled, (15 * U), "filled to its total, and no further");

        // after its expiry
        MandateVault.Rule memory late = _rule(true, _limit(true, 200), (15 * U), (10 * U), 0);
        bytes memory lateSig = _sign(late, ownerKey);
        vm.warp(late.expiry + 1);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.RuleExpired.selector, vault.ruleDigest(late)));
        vault.swapByRule(late, lateSig, (5 * U), 0, uint64(vm.getBlockTimestamp() + 60));
    }

    function test_AMalformedRuleIsRefused() public {
        MandateVault.Rule memory r = _rule(true, _limit(true, 200), (5 * U), (10 * U), 0);
        bytes memory sig = _sign(r, ownerKey);
        vm.prank(agent);
        vm.expectRevert(MandateVault.RuleInvalid.selector);
        vault.swapByRule(r, sig, (5 * U), 0, uint64(vm.getBlockTimestamp() + 60));
    }

    // ------------------------------------------------------------------------------------------------ who may

    function test_OnlyTheOwnersSignatureAndOnlyTheAgent() public {
        MandateVault.Rule memory r = _rule(true, _limit(true, 200), (30 * U), (10 * U), 0);
        bytes memory sig = _sign(r, ownerKey);
        uint64 deadline = uint64(vm.getBlockTimestamp() + 60);

        // signed by anyone else
        (, uint256 strangerKey) = makeAddrAndKey("someone else");
        bytes memory forged = _sign(r, strangerKey);
        vm.prank(agent);
        vm.expectRevert(MandateVault.BadSignature.selector);
        vault.swapByRule(r, forged, (10 * U), 0, deadline);

        // the owner's signature over a different rule: a larger total, or a looser price
        MandateVault.Rule memory bigger = _copy(r); // a memory struct assigned is the same struct
        bigger.total = (3000 * U);
        vm.prank(agent);
        vm.expectRevert(MandateVault.BadSignature.selector);
        vault.swapByRule(bigger, sig, (10 * U), 0, deadline);
        MandateVault.Rule memory looser = _copy(r);
        looser.limitTick = _limit(true, 5000);
        vm.prank(agent);
        vm.expectRevert(MandateVault.BadSignature.selector);
        vault.swapByRule(looser, sig, (10 * U), 0, deadline);

        // anyone but the agent, even with the owner's signature
        vm.prank(stranger);
        vm.expectRevert(MandateVault.NotAgent.selector);
        vault.swapByRule(r, sig, (10 * U), 0, deadline);
    }

    function test_TheOwnerOrTheGuardianCancelsAndNobodyElse() public {
        MandateVault.Rule memory r = _rule(true, _limit(true, 200), (30 * U), (10 * U), 0);
        bytes memory sig = _sign(r, ownerKey);
        bytes32 id = vault.ruleDigest(r);
        vm.prank(stranger);
        vm.expectRevert(MandateVault.NotGuardian.selector);
        vault.cancelRule(id);
        vm.prank(agent);
        vm.expectRevert(MandateVault.NotGuardian.selector);
        vault.cancelRule(id);

        vm.expectEmit(address(vault));
        emit MandateVault.RuleCancelled(id, guardian);
        vm.prank(guardian);
        vault.cancelRule(id);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.RuleRevoked.selector, id));
        vault.swapByRule(r, sig, (10 * U), 0, uint64(vm.getBlockTimestamp() + 60));

        MandateVault.Rule memory r2 = _rule(true, _limit(true, 200), (30 * U), (10 * U), 0);
        bytes32 id2 = vault.ruleDigest(r2);
        vm.prank(owner);
        vault.cancelRule(id2);
        assertTrue(vault.ruleState(vault.ruleDigest(r2)).cancelled);
    }

    // ------------------------------------------------------------------------------------------------ every other gate

    function test_EveryOtherGateStillBinds() public {
        MandateVault.Rule memory r = _rule(true, _limit(true, 200), (500 * U), (500 * U), 0);
        bytes memory sig = _sign(r, ownerKey);
        uint64 deadline = uint64(vm.getBlockTimestamp() + 60);

        // the mandate's per-trade size (40 USDT in the base mandate), whatever the rule allows
        vm.prank(agent);
        vm.expectPartialRevert(MandateVault.TradeTooLarge.selector);
        vault.swapByRule(r, sig, (100 * U), 0, deadline);

        // a deadline too far ahead
        vm.prank(agent);
        vm.expectRevert(MandateVault.DeadlineInvalid.selector);
        vault.swapByRule(r, sig, (10 * U), 0, uint64(vm.getBlockTimestamp() + 1 days));

        // a stale reference: no world price, no trade
        vm.warp(vm.getBlockTimestamp() + 2 days);
        vm.prank(agent);
        vm.expectRevert();
        vault.swapByRule(r, sig, (10 * U), 0, uint64(vm.getBlockTimestamp() + 60));
        _refreshReference(whskPool);

        // the owner or the guardian pausing the vault stops rules too
        vm.prank(guardian);
        vault.pause();
        vm.prank(agent);
        vm.expectRevert(MandateVault.VaultPaused.selector);
        vault.swapByRule(r, sig, (10 * U), 0, uint64(vm.getBlockTimestamp() + 60));
    }

    // ------------------------------------------------------------------------------------------------ the review's cases

    function test_RevokeAllStopsEveryRuleSignedBefore() public {
        MandateVault.Rule memory a = _rule(true, _limit(true, 200), (30 * U), (10 * U), 0);
        MandateVault.Rule memory b = _rule(true, _limit(true, 200), (30 * U), (10 * U), 0);
        bytes memory sigA = _sign(a, ownerKey);
        bytes memory sigB = _sign(b, ownerKey);
        _fill(a, sigA, (5 * U));
        vm.expectEmit(address(vault));
        emit MandateVault.RulesRevoked(1, owner);
        vm.prank(owner);
        vault.revokeAllRules();
        assertEq(vault.ruleEpoch(), 1);
        // both were signed under epoch 0: their digests now differ, so neither signature is the owner's any more
        vm.warp(vm.getBlockTimestamp() + 11 minutes);
        _refreshReference(whskPool);
        uint64 deadline = uint64(vm.getBlockTimestamp() + 60);
        vm.prank(agent);
        vm.expectRevert(MandateVault.BadSignature.selector);
        vault.swapByRule(a, sigA, (5 * U), 0, deadline);
        vm.prank(agent);
        vm.expectRevert(MandateVault.BadSignature.selector);
        vault.swapByRule(b, sigB, (5 * U), 0, deadline);
        // a rule signed after the bump works
        MandateVault.Rule memory c = _rule(true, _limit(true, 200), (30 * U), (10 * U), 0);
        _fill(c, _sign(c, ownerKey), (5 * U));
        // and only the owner or the guardian may bump it
        vm.prank(agent);
        vm.expectRevert(MandateVault.NotGuardian.selector);
        vault.revokeAllRules();
    }

    function test_ACancelAfterAPartialFillStopsTheRest() public {
        MandateVault.Rule memory r = _rule(true, _limit(true, 200), (30 * U), (10 * U), 0);
        bytes memory sig = _sign(r, ownerKey);
        bytes32 id = vault.ruleDigest(r);
        _fill(r, sig, (10 * U));
        vm.prank(owner);
        vault.cancelRule(id);
        vm.warp(vm.getBlockTimestamp() + 11 minutes);
        _refreshReference(whskPool);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.RuleRevoked.selector, id));
        vault.swapByRule(r, sig, (10 * U), 0, uint64(vm.getBlockTimestamp() + 60));
        MandateVault.RuleState memory st = vault.ruleState(id);
        assertEq(st.filled, (10 * U), "what was filled stays counted");
        assertTrue(st.cancelled);
    }

    function test_TheIntervalBindsToTheSecond() public {
        MandateVault.Rule memory r = _rule(true, _limit(true, 200), (40 * U), (10 * U), 20 minutes);
        bytes memory sig = _sign(r, ownerKey);
        _fill(r, sig, (5 * U));
        uint64 ready = uint64(vm.getBlockTimestamp() + 20 minutes);
        vm.warp(ready - 1);
        _refreshReference(whskPool);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.RuleTooSoon.selector, ready));
        vault.swapByRule(r, sig, (5 * U), 0, uint64(vm.getBlockTimestamp() + 60));
        vm.warp(ready);
        _fill(r, sig, (5 * U));
        assertEq(vault.ruleState(vault.ruleDigest(r)).filled, (10 * U));
    }

    function test_ARuleFillCountsInTheVaultsDayAndBudgetLikeAnyBuy() public {
        MandateVault.Rule memory r = _rule(true, _limit(true, 200), (500 * U), (40 * U), 0);
        bytes memory sig = _sign(r, ownerKey);
        (, uint128 notional0,, uint16 trades0,,,,,,,) = vault.riskState();
        uint128 spent0 = vault.agentSpentQuote();
        _fill(r, sig, (20 * U));
        (, uint128 notional1,, uint16 trades1, uint64 lastTradeAt,,,,,, uint64 lastHeartbeat) = vault.riskState();
        assertEq(notional1, notional0 + uint128(20 * U), "the day's notional");
        assertEq(trades1, trades0 + 1, "the day's trades");
        assertEq(vault.agentSpentQuote(), spent0 + uint128(20 * U), "the agent's budget");
        assertEq(lastTradeAt, vm.getBlockTimestamp());
        assertEq(lastHeartbeat, vm.getBlockTimestamp(), "a fill is a sign of life, as a swap is");

        // the vault's cooldown between buys binds a rule's fills too
        vm.prank(agent);
        vm.expectPartialRevert(MandateVault.Cooldown.selector);
        vault.swapByRule(r, sig, (10 * U), 0, uint64(vm.getBlockTimestamp() + 60));

        // and so does the day's notional cap: the owner tightens it to 50 USDT, which applies at once
        MandateVault.Mandate memory m = _mandate(2);
        m.dailyNotionalQuote = uint128(50 * U);
        vm.prank(owner);
        vault.setMandate(m);
        vm.warp(vm.getBlockTimestamp() + 11 minutes);
        _refreshReference(whskPool);
        _fill(r, sig, (20 * U));
        vm.warp(vm.getBlockTimestamp() + 11 minutes);
        _refreshReference(whskPool);
        vm.prank(agent);
        vm.expectPartialRevert(MandateVault.DailyNotional.selector);
        vault.swapByRule(r, sig, (20 * U), 0, uint64(vm.getBlockTimestamp() + 60));
    }

    function test_EntriesPausedStopABuyRuleButNotASellRule() public {
        MandateVault.Rule memory buy = _rule(true, _limit(true, 200), (40 * U), (20 * U), 0);
        _fill(buy, _sign(buy, ownerKey), (20 * U));
        uint256 held = _held();
        vm.prank(agent);
        vault.pauseEntries("test");
        vm.warp(vm.getBlockTimestamp() + 11 minutes);
        _refreshReference(whskPool);
        MandateVault.Rule memory more = _rule(true, _limit(true, 200), (40 * U), (20 * U), 0);
        bytes memory moreSig = _sign(more, ownerKey);
        vm.prank(agent);
        vm.expectPartialRevert(MandateVault.EntriesArePaused.selector);
        vault.swapByRule(more, moreSig, (10 * U), 0, uint64(vm.getBlockTimestamp() + 60));
        // a sell may always reduce a position (PRD P19)
        MandateVault.Rule memory sell = _rule(false, _limit(false, 200), held, held, 0);
        _fill(sell, _sign(sell, ownerKey), held / 2);
        assertEq(_held(), held - held / 2);
        // and never more than the position
        MandateVault.Rule memory tooMuch = _rule(false, _limit(false, 200), held * 10, held * 10, 0);
        bytes memory tooMuchSig = _sign(tooMuch, ownerKey);
        uint256 rest = _held();
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.ExceedsPosition.selector, rest + 1, rest));
        vault.swapByRule(tooMuch, tooMuchSig, rest + 1, 0, uint64(vm.getBlockTimestamp() + 60));
    }

    // ------------------------------------------------------------------------------------------------ fuzzing

    /// forge-config: default.fuzz.runs = 48
    function testFuzz_ARuleNeverFillsPastItsTotalOrWorseThanItsLimit(uint256 totalSeed, uint256[4] memory fills)
        public
    {
        uint256 total = (5 * U) + (totalSeed % (30 * U));
        // a well-formed rule: its most per fill is never above its total
        MandateVault.Rule memory r = _rule(true, _limit(true, 150), total, total < 12 * U ? total : 12 * U, 0);
        bytes memory sig = _sign(r, ownerKey);
        bytes32 id = vault.ruleDigest(r);
        uint256 sum;
        // the first fill is at least one whole token and within the rule's caps and the mandate's, so it must go through
        uint256 cap = r.maxPerFill < total ? r.maxPerFill : total;
        for (uint256 i; i < fills.length; ++i) {
            uint256 amount = i == 0 ? U + (fills[0] % (cap - U)) : 1 + (fills[i] % (15 * U));
            vm.prank(agent);
            try vault.swapByRule(r, sig, amount, 0, uint64(vm.getBlockTimestamp() + 60)) returns (uint256 got) {
                assertLe(amount, r.maxPerFill, "never more than one fill's cap");
                assertGe(
                    got, VaultPricing.assetForQuote(_assetIsToken0(), r.limitTick, amount), "never worse than the limit"
                );
                sum += amount;
            } catch {}
            vm.warp(vm.getBlockTimestamp() + 11 minutes); // past the vault's cooldown
            vm.roll(vm.getBlockNumber() + 330);
            _refreshReference(whskPool);
        }
        assertEq(vault.ruleState(id).filled, sum, "the vault counts exactly what it filled");
        assertLe(sum, total, "never past the rule's total");
        // a first fill within both caps always goes through, so a run that filled nothing is a broken run
        assertGt(sum, 0, "at least one fill");
    }

    // ------------------------------------------------------------------------------------------------ helpers

    bytes internal _lastSig;

    function _copy(MandateVault.Rule memory r) internal pure returns (MandateVault.Rule memory) {
        return abi.decode(abi.encode(r), (MandateVault.Rule));
    }

    function _held() internal view returns (uint256 qty) {
        (qty,,,,) = vault.positions(address(whsk));
    }

    function _ruleSigned(bool buy, int24 ticks, uint256 total, uint256 maxPerFill, uint32 minInterval)
        internal
        returns (MandateVault.Rule memory r)
    {
        r = _rule(buy, _limit(buy, ticks), total, maxPerFill, minInterval);
        _lastSig = _sign(r, ownerKey);
    }
}
