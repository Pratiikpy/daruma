// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {DecisionBook} from "../src/DecisionBook.sol";
import {MandateVault} from "../src/MandateVault.sol";
import {IDecisionBookForVault, IReferenceForVault, ISwapRouter02} from "../src/interfaces/IHskSwap.sol";
import {IPoolOracle} from "../src/interfaces/IPoolOracle.sol";
import {VaultForkBase} from "./VaultFork.base.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Test} from "forge-std/Test.sol";

/// @notice A router that misbehaves on purpose: it spends less than asked, or reports more than it sent.
contract FaultyRouter is Test {
    enum Mode {
        PartialSpend,
        OverReport
    }

    Mode public mode;
    address public factory;

    constructor(address factory_, Mode mode_) {
        factory = factory_;
        mode = mode_;
    }

    function exactInputSingle(ISwapRouter02.ExactInputSingleParams calldata p) external returns (uint256) {
        uint256 take = mode == Mode.PartialSpend ? p.amountIn / 2 : p.amountIn;
        require(IERC20(p.tokenIn).transferFrom(msg.sender, address(this), take), "pull");
        uint256 out = p.amountOutMinimum + 1;
        deal(p.tokenOut, address(this), out);
        require(IERC20(p.tokenOut).transfer(p.recipient, out), "push");
        return mode == Mode.OverReport ? out + 1 : out;
    }
}

contract MandateVaultGatesForkTest is VaultForkBase {
    // ------------------------------------------------------------------------------------------------ helpers

    function _setMandate(MandateVault.Mandate memory m) internal {
        vm.prank(owner);
        vault.setMandate(m);
        assertEq(vault.currentMandate().version, m.version, "the change applied at once");
    }

    function _buy(uint256 amount) internal returns (uint256) {
        return _swap(_decide(_trade(whskPool, true, amount), 6000));
    }

    /// @notice A vault like the main one but routed through `router`, with WHSK listed and the agent set.
    function _vaultWith(address router) internal returns (MandateVault v) {
        DecisionBook b =
            new DecisionBook(owner, feed, 20, 5000, [uint16(2000), 2500, 3000], [uint16(10_000), 7500, 2500]);
        v = new MandateVault(
            owner,
            guardian,
            ISwapRouter02(router),
            factory,
            usdt,
            IDecisionBookForVault(address(b)),
            IReferenceForVault(address(feed)),
            LOOSEN_DELAY,
            _mandate(1)
        );
        vm.startPrank(owner);
        b.bindVault(address(v));
        v.queuePool(whskPool, 0);
        v.queueAgent(agent, uint64(vm.getBlockTimestamp() + 30 days), 1000e6);
        vm.stopPrank();
        vm.warp(vm.getBlockTimestamp() + LOOSEN_DELAY);
        v.applyPool();
        v.applyAgent();
        vm.startPrank(owner);
        usdt.approve(address(v), type(uint256).max);
        v.deposit(address(usdt), 100e6);
        vm.stopPrank();
        _refreshReference(whskPool);
        book = b;
        vault = v;
    }

    // ------------------------------------------------------------------------------------------------ time and roles

    function test_DeadlineTooFarRefused() public {
        MandateVault.Trade memory t = _trade(whskPool, true, 10e6);
        t.deadline = uint64(vm.getBlockTimestamp() + 121);
        vm.prank(agent);
        vm.expectRevert(MandateVault.DeadlineInvalid.selector);
        vault.swap(t);
    }

    function test_MandateExpiredRefused() public {
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 10e6), 6000);
        vm.warp(baseExpiry + 1);
        t.deadline = uint64(vm.getBlockTimestamp() + 60);
        vm.prank(agent);
        vm.expectRevert(MandateVault.MandateExpired.selector);
        vault.swap(t);
    }

    function test_AgentExpiredRefused() public {
        vm.prank(owner);
        vault.queueAgent(agent, uint64(vm.getBlockTimestamp() + LOOSEN_DELAY + 10), 100e6);
        vm.warp(vm.getBlockTimestamp() + LOOSEN_DELAY);
        vault.applyAgent();
        vm.warp(vm.getBlockTimestamp() + 20);
        MandateVault.Trade memory t = _trade(whskPool, true, 10e6);
        vm.prank(agent);
        vm.expectRevert(MandateVault.AgentExpired.selector);
        vault.swap(t);
    }

    function test_PausedRefusesTradesNotStops() public {
        uint256 got = _buy(20e6);
        vm.prank(guardian);
        vault.pause();
        MandateVault.Trade memory t = _trade(whskPool, false, got);
        vm.prank(agent);
        vm.expectRevert(MandateVault.VaultPaused.selector);
        vault.swap(t);
        _push(whskPool, true, 2_000_000e18);
        vm.warp(vm.getBlockTimestamp() + 20 minutes);
        // the world falls with the pool: the keeper follows, so the stop's prices agree
        _followReference(whskPool);
        vm.prank(stranger);
        vault.stopOut(address(whsk), got);
        vm.prank(guardian);
        vm.expectRevert(MandateVault.NotOwner.selector);
        vault.unpause();
    }

    // ------------------------------------------------------------------------------------------------ pool rules

    function test_SellOnlyPoolRefusesBuys() public {
        uint256 got = _buy(10e6);
        vm.prank(guardian);
        vault.disablePool(whskPool, true);
        vm.warp(vm.getBlockTimestamp() + 11 minutes);
        MandateVault.Trade memory b = _decide(_trade(whskPool, true, 5e6), 6000);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.SellOnly.selector, whskPool));
        vault.swap(b);
        _swap(_decide(_trade(whskPool, false, got), 6000));
    }

    function test_ReentryBlockedAfterAStop() public {
        uint256 got = _buy(20e6);
        _push(whskPool, true, 2_000_000e18);
        vm.warp(vm.getBlockTimestamp() + 20 minutes);
        // the world falls with the pool: the keeper follows, so the stop's prices agree
        _followReference(whskPool);
        vm.prank(stranger);
        vault.stopOut(address(whsk), got);
        (,,,, uint64 readyAt) = vault.positions(address(whsk));
        // the re-entry block is checked before any price: the agent may not buy back yet, whatever the market does
        vm.warp(vm.getBlockTimestamp() + 20 minutes);
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 5e6), 6000);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.ReentryBlocked.selector, readyAt));
        vault.swap(t);
    }

    function test_LiquidityTooLowRefused() public {
        vm.prank(owner);
        vault.queuePool(wethPool, type(uint128).max);
        vm.warp(vm.getBlockTimestamp() + LOOSEN_DELAY);
        vault.applyPool();
        _refreshReference(wethPool);
        MandateVault.Trade memory t = _decide(_trade(wethPool, true, 10e6), 6000);
        vm.prank(agent);
        vm.expectPartialRevert(MandateVault.LiquidityTooLow.selector);
        vault.swap(t);
    }

    function test_LockedPoolRefused() public {
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 10e6), 6000);
        (uint160 s, int24 tick, uint16 i, uint16 c, uint16 n, uint8 f,) = IPoolOracle(whskPool).slot0();
        vm.mockCall(
            whskPool, abi.encodeWithSelector(IPoolOracle.slot0.selector), abi.encode(s, tick, i, c, n, f, false)
        );
        vm.prank(agent);
        vm.expectRevert(MandateVault.PoolLocked.selector);
        vault.swap(t);
    }

    function test_TwapUnavailableRefused() public {
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 10e6), 6000);
        vm.mockCallRevert(whskPool, abi.encodeWithSelector(IPoolOracle.observe.selector), "OLD");
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.TwapUnavailable.selector, whskPool));
        vault.swap(t);
    }

    function test_SpotOffTwapRefused() public {
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 10e6), 6000);
        _push(whskPool, false, 20_000e6);
        vm.prank(agent);
        vm.expectPartialRevert(MandateVault.SpotOffTwap.selector);
        vault.swap(t);
    }

    function test_TokenChangedRefused() public {
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 10e6), 6000);
        vm.etch(address(whsk), bytes.concat(address(whsk).code, hex"00"));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.TokenChanged.selector, address(whsk)));
        vault.swap(t);
    }

    // ------------------------------------------------------------------------------------------------ size and day

    function test_AgentBudgetRefused() public {
        vm.prank(owner);
        vault.queueAgent(agent, uint64(vm.getBlockTimestamp() + 30 days), 15e6);
        vm.warp(vm.getBlockTimestamp() + LOOSEN_DELAY);
        vault.applyAgent();
        _refreshReference(whskPool);
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 20e6), 6000);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.AgentBudget.selector, uint256(20e6), uint256(15e6)));
        vault.swap(t);
    }

    function test_TooManyTradesRefused() public {
        MandateVault.Mandate memory m = _mandate(2);
        m.maxTradesPerDay = 1;
        _setMandate(m);
        _buy(5e6);
        vm.warp(vm.getBlockTimestamp() + 11 minutes);
        _refreshReference(whskPool);
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 5e6), 6000);
        vm.prank(agent);
        vm.expectRevert(MandateVault.TooManyTrades.selector);
        vault.swap(t);
    }

    function test_DailyCostRefused() public {
        MandateVault.Mandate memory m = _mandate(2);
        m.dailyCostQuote = 1000; // a thousandth of a cent; one pool fee is far more
        _setMandate(m);
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 20e6), 6000);
        vm.prank(agent);
        vm.expectPartialRevert(MandateVault.DailyCost.selector);
        vault.swap(t);
    }

    function test_CashFloorRefused() public {
        MandateVault.Mandate memory m = _mandate(2);
        m.minCashBps = 9500;
        _setMandate(m);
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 20e6), 6000);
        vm.prank(agent);
        vm.expectPartialRevert(MandateVault.CashFloor.selector);
        vault.swap(t);
    }

    function test_AssetCapRefused() public {
        MandateVault.Mandate memory m = _mandate(2);
        m.maxAssetBps = 500;
        _setMandate(m);
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 20e6), 6000);
        vm.prank(agent);
        vm.expectPartialRevert(MandateVault.AssetCap.selector);
        vault.swap(t);
    }

    function test_DailyNotionalRefused() public {
        MandateVault.Mandate memory m = _mandate(2);
        m.dailyNotionalQuote = 25e6;
        _setMandate(m);
        _buy(20e6);
        vm.warp(vm.getBlockTimestamp() + 11 minutes);
        _refreshReference(whskPool);
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 10e6), 6000);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.DailyNotional.selector, uint256(30e6), uint256(25e6)));
        vault.swap(t);
    }

    function test_CooldownRefusedForBuysNotSells() public {
        uint256 got = _buy(10e6);
        MandateVault.Trade memory b = _decide(_trade(whskPool, true, 5e6), 6000);
        vm.prank(agent);
        vm.expectPartialRevert(MandateVault.Cooldown.selector);
        vault.swap(b);
        // reducing the position is never held to the cooldown
        _swap(_decide(_trade(whskPool, false, got), 6000));
    }

    function test_SellMoreThanHeldRefused() public {
        uint256 got = _buy(10e6);
        MandateVault.Trade memory s = _decide(_trade(whskPool, false, got + 1), 6000);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.ExceedsPosition.selector, got + 1, got));
        vault.swap(s);
    }

    // ------------------------------------------------------------------------------------------------ execution

    function test_PartialFillRefused() public {
        FaultyRouter r = new FaultyRouter(address(factory), FaultyRouter.Mode.PartialSpend);
        _vaultWith(address(r));
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 10e6), 6000);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.PartialFill.selector, uint256(5e6), uint256(10e6)));
        vault.swap(t);
    }

    function test_ReceivedMismatchRefused() public {
        FaultyRouter r = new FaultyRouter(address(factory), FaultyRouter.Mode.OverReport);
        _vaultWith(address(r));
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 10e6), 6000);
        vm.prank(agent);
        vm.expectPartialRevert(MandateVault.ReceivedMismatch.selector);
        vault.swap(t);
    }

    // ------------------------------------------------------------------------------------------------ exits

    function test_TrailingStopFollowsThePeak() public {
        MandateVault.Mandate memory m = _mandate(2);
        m.trailingBps = 500;
        m.stopLossBps = 0;
        vm.prank(owner);
        vault.setMandate(m);
        // turning the stop-loss off is a loosening: apply it after the delay
        vm.warp(vm.getBlockTimestamp() + LOOSEN_DELAY);
        vault.applyLoosening();
        _refreshReference(whskPool);
        uint256 got = _buy(20e6);
        // up about 10%: the peak is marked by anyone
        _push(whskPool, false, 25_000e6);
        vm.warp(vm.getBlockTimestamp() + 20 minutes);
        // the pool alone does not raise the peak: the world reference must agree
        vault.checkpoint();
        (,, uint256 peak,,) = vault.positions(address(whsk));
        assertEq(peak, 1e18 * 20e6 / got, "a pool move the world has not confirmed leaves the peak alone");
        _followReference(whskPool);
        vault.checkpoint();
        (,, peak,,) = vault.positions(address(whsk));
        assertGt(peak, 1e18 * 20e6 / got, "the peak rose with the price once both prices showed it");
        assertEq(uint8(vault.stopStatus(address(whsk))), uint8(MandateVault.StopReason.None));
        // back down by more than 5% from the peak
        _push(whskPool, true, 600_000e18);
        vm.warp(vm.getBlockTimestamp() + 20 minutes);
        // the world falls with the pool: the keeper follows, so the stop's prices agree
        _followReference(whskPool);
        assertEq(uint8(vault.stopStatus(address(whsk))), uint8(MandateVault.StopReason.Trailing));
        vm.prank(stranger);
        vault.stopOut(address(whsk), got);
    }

    function test_TimeStop() public {
        MandateVault.Mandate memory m = _mandate(2);
        m.maxHolding = 2 hours;
        m.heartbeatTimeout = 1 days;
        vm.prank(owner);
        vault.setMandate(m);
        vm.warp(vm.getBlockTimestamp() + LOOSEN_DELAY);
        vault.applyLoosening();
        _refreshReference(whskPool);
        _buy(20e6);
        vm.warp(vm.getBlockTimestamp() + 2 hours + 1);
        assertEq(uint8(vault.stopStatus(address(whsk))), uint8(MandateVault.StopReason.Time));
    }

    function test_TakeProfit() public {
        MandateVault.Mandate memory m = _mandate(2);
        m.takeProfitBps = 300;
        _setMandate(m);
        _buy(20e6);
        _push(whskPool, false, 25_000e6);
        vm.warp(vm.getBlockTimestamp() + 20 minutes);
        assertEq(uint8(vault.stopStatus(address(whsk))), uint8(MandateVault.StopReason.TakeProfit));
        // a stranger takes the profit only once the world price agrees with the pool
        (uint256 qty,,,,) = vault.positions(address(whsk));
        vm.prank(stranger);
        vm.expectPartialRevert(MandateVault.PoolOffReference.selector);
        vault.stopOut(address(whsk), qty);
        _followReference(whskPool);
        vm.prank(stranger);
        assertGt(vault.stopOut(address(whsk), qty), 0);
    }

    function test_DailyLossAndLadderHaltWithCloseOnHalt() public {
        // a small vault so one position's fall is a large share of it
        vm.prank(owner);
        vault.withdraw(address(usdt), 150e6);
        uint256 got = _buy(20e6);
        _push(whskPool, true, 2_000_000e18);
        vm.warp(vm.getBlockTimestamp() + 20 minutes);
        // a pool fall the world has not confirmed moves no latch, and no stranger can sell into it
        vault.checkpoint();
        assertEq(vault.ladderStep(), 0, "a pool fall the world has not confirmed trips nothing");
        vm.prank(stranger);
        vm.expectPartialRevert(MandateVault.PoolOffReference.selector);
        vault.stopOut(address(whsk), got);
        // the world falls too: the latches trip
        _followReference(whskPool);
        vault.checkpoint();
        assertEq(vault.ladderStep(), 3, "a fall of more than 10% of the vault reaches the top step");
        assertEq(vault.lossDay(), vault.day(), "the daily loss latch is set");
        assertEq(uint8(vault.stopStatus(address(whsk))), uint8(MandateVault.StopReason.Halt));
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 5e6), 6000);
        vm.prank(agent);
        vm.expectPartialRevert(MandateVault.EntriesArePaused.selector);
        vault.swap(t);
        vm.prank(stranger);
        vault.stopOut(address(whsk), got);
        // only the owner clears the top step, and the drawdown is measured afresh from then on
        vm.prank(owner);
        vault.resumeEntries();
        assertEq(vault.ladderStep(), 0);
    }

    function test_HaltWithoutCloseOnlyStopsBuying() public {
        MandateVault.Mandate memory m = _mandate(2);
        m.closeOnHalt = false;
        vm.prank(owner);
        vault.setMandate(m);
        vm.warp(vm.getBlockTimestamp() + LOOSEN_DELAY);
        vault.applyLoosening();
        _refreshReference(whskPool);
        vm.prank(owner);
        vault.withdraw(address(usdt), 150e6);
        MandateVault.Mandate memory cur = vault.currentMandate();
        assertFalse(cur.closeOnHalt);
        // turn the stop-loss off with a new loosening, so only the halt could close the position
        m = _mandate(3);
        m.closeOnHalt = false;
        m.stopLossBps = 0;
        vm.prank(owner);
        vault.setMandate(m);
        vm.warp(vm.getBlockTimestamp() + LOOSEN_DELAY);
        vault.applyLoosening();
        _refreshReference(whskPool);
        _buy(20e6);
        _push(whskPool, true, 2_000_000e18);
        vm.warp(vm.getBlockTimestamp() + 20 minutes);
        _followReference(whskPool);
        vault.checkpoint();
        assertEq(vault.ladderStep(), 3);
        assertEq(uint8(vault.stopStatus(address(whsk))), uint8(MandateVault.StopReason.None));
    }
}
