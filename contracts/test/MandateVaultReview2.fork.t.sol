// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MandateVault} from "../src/MandateVault.sol";
import {ISwapRouter02} from "../src/interfaces/IHskSwap.sol";
import {IPoolOracle} from "../src/interfaces/IPoolOracle.sol";
import {VaultPricing} from "../src/libraries/VaultPricing.sol";
import {VaultForkBase} from "./VaultFork.base.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";

/// @notice One test per finding of the second review round of B3 (the review of the first round's fixes).
contract MandateVaultReview2ForkTest is VaultForkBase {
    function _holdPoolDown(int24 ticks) internal {
        int24 target = _twap(whskPool) - ticks;
        deal(address(whsk), stranger, 50_000_000e18);
        vm.startPrank(stranger);
        whsk.approve(address(router), 50_000_000e18);
        router.exactInputSingle(
            ISwapRouter02.ExactInputSingleParams({
                tokenIn: address(whsk),
                tokenOut: address(usdt),
                fee: IPoolOracle(whskPool).fee(),
                recipient: stranger,
                amountIn: 50_000_000e18,
                amountOutMinimum: 0,
                sqrtPriceLimitX96: TickMath.getSqrtPriceAtTick(target)
            })
        );
        vm.stopPrank();
        // held for a whole window: the TWAP now agrees with the pushed spot
        vm.warp(vm.getBlockTimestamp() + 901);
        vm.roll(vm.getBlockNumber() + 450);
    }

    // ------------------------------------------------------------------------------------------------ N1

    /// A stranger holds the pool down for a window, then fires a stop that does not depend on price. The stop is
    /// anchored to the dearer of TWAP and the world reference, which still shows the fair price: it refuses.
    function test_N1_HeldPushThenStopRefused() public {
        uint256 got = _swap(_decide(_trade(whskPool, true, 20e6), 6000));
        vm.warp(vm.getBlockTimestamp() + 2 hours + 1);
        vm.roll(vm.getBlockNumber() + 3600);
        _refreshReference(whskPool); // the world price, at the fair price
        _holdPoolDown(1000);
        assertEq(uint8(vault.stopStatus(address(whsk))), uint8(MandateVault.StopReason.DeadMan));
        vm.prank(stranger);
        vm.expectPartialRevert(MandateVault.PoolOffReference.selector);
        vault.stopOut(address(whsk), got);
    }

    /// With the reference stale the pool's prices alone decide nothing for strangers or the guardian (G1): only the
    /// owner may run a stop, and the owner can always leave with a minimum of its own.
    function test_N1_StaleReferenceStopsOnlyForTheOwner() public {
        uint256 got = _swap(_decide(_trade(whskPool, true, 20e6), 6000));
        vm.warp(vm.getBlockTimestamp() + 1 days + 1); // the keeper is down
        vm.roll(vm.getBlockNumber() + 43_200);
        assertEq(uint8(vault.stopStatus(address(whsk))), uint8(MandateVault.StopReason.DeadMan));
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.ReferenceStale.selector, whskPool));
        vault.stopOut(address(whsk), got);
        vm.prank(guardian);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.ReferenceStale.selector, whskPool));
        vault.stopOut(address(whsk), got / 2);
        vm.prank(owner);
        vault.stopOut(address(whsk), got / 2);
        (uint256 left,,,,) = vault.positions(address(whsk));
        vm.prank(stranger);
        vm.expectRevert(MandateVault.NotOwner.selector);
        vault.ownerExit(address(whsk), left, 0);
        vm.prank(owner);
        uint256 out = vault.ownerExit(address(whsk), left, 1);
        assertGt(out, 0);
        (left,,,,) = vault.positions(address(whsk));
        assertEq(left, 0);
        _assertBookMatches();
    }

    // ------------------------------------------------------------------------------------------------ N2

    /// With the keeper down, a held push trips no latch and no stranger can sell (G2).
    function test_N2_StaleReferenceTripsAndSellsNothing() public {
        vm.prank(owner);
        vault.withdraw(address(usdt), 150e6);
        _swap(_decide(_trade(whskPool, true, 20e6), 6000));
        vault.checkpoint();
        vm.warp(vm.getBlockTimestamp() + 1 days + 1);
        vm.roll(vm.getBlockNumber() + 43_200);
        vm.prank(agent);
        vault.heartbeat();
        _holdPoolDown(1600);
        vm.prank(stranger);
        vault.checkpoint();
        assertEq(vault.ladderStep(), 0, "the latches move only on prices the world confirms");
        assertTrue(vault.lossDay() != vault.day());
        // the pool's own prices show an exit, but with no world price to confirm it no stranger may act on it
        assertTrue(vault.stopStatus(address(whsk)) != MandateVault.StopReason.None);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.ReferenceStale.selector, whskPool));
        vault.stopOut(address(whsk), type(uint256).max);
    }

    // ------------------------------------------------------------------------------------------------ N3

    /// The agent narrows the trading bands to one tick; stops use their own fields, so they still run.
    function test_N3_NarrowTradingBandsDoNotBlockStops() public {
        uint256 got = _swap(_decide(_trade(whskPool, true, 20e6), 6000));
        MandateVault.Mandate memory m = _mandate(2);
        m.maxSpotTwapBps = 1;
        m.maxImpactBps = 1;
        vm.prank(agent);
        vault.tighten(m);
        _push(whskPool, false, 50e6); // an ordinary trade by someone else
        vm.warp(vm.getBlockTimestamp() + 2 hours + 1);
        vm.roll(vm.getBlockNumber() + 3600);
        _refreshReference(whskPool);
        vm.prank(stranger);
        assertGt(vault.stopOut(address(whsk), got), 0);
    }

    // ------------------------------------------------------------------------------------------------ N4

    /// A stop larger than the band can absorb sells what fills inside it instead of failing, at or above the floor.
    function test_N4_LargeStopSellsWhatFitsTheBand() public {
        deal(address(whsk), owner, 3_000_000e18);
        vm.startPrank(owner);
        whsk.approve(address(vault), 3_000_000e18);
        vault.deposit(address(whsk), 3_000_000e18);
        vm.stopPrank();
        vm.warp(vm.getBlockTimestamp() + 2 hours + 1);
        vm.roll(vm.getBlockNumber() + 3600);
        _refreshReference(whskPool);
        assertEq(uint8(vault.stopStatus(address(whsk))), uint8(MandateVault.StopReason.DeadMan));
        (uint256 qty,,,,) = vault.positions(address(whsk));
        int24 tw = _twap(whskPool);
        uint256 before = usdt.balanceOf(address(vault));
        vm.prank(stranger);
        uint256 out = vault.stopOut(address(whsk), qty);
        (uint256 left,,,,) = vault.positions(address(whsk));
        uint256 sold = qty - left;
        assertGt(sold, 0, "something sold");
        assertGt(left, 0, "the band cut the fill short instead of reverting");
        assertGe(out, VaultPricing.exitFloor(true, IPoolOracle(whskPool).fee(), tw, sold, 100), "at or above the floor");
        assertEq(usdt.balanceOf(address(vault)) - before, out);
        _assertBookMatches();
    }

    // ------------------------------------------------------------------------------------------------ lows

    /// The daily cost bound refuses buys only: a sell that crosses it goes through, and buying stops for the day.
    function test_L_CostBoundNeverRefusesASell() public {
        MandateVault.Mandate memory m = _mandate(2);
        m.dailyCostQuote = 100_000; // 0.10 USDT
        vm.prank(owner);
        vault.setMandate(m);
        uint256 got = _swap(_decide(_trade(whskPool, true, 20e6), 6000));
        vm.warp(vm.getBlockTimestamp() + 11 minutes);
        _refreshReference(whskPool);
        _swap(_decide(_trade(whskPool, false, got), 6000));
        (,, uint128 cost,,,,,,,,) = vault.riskState();
        assertGt(cost, 100_000, "the sell went through past the bound");
        vm.warp(vm.getBlockTimestamp() + 11 minutes);
        _refreshReference(whskPool);
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 5e6), 6000);
        vm.prank(agent);
        vm.expectPartialRevert(MandateVault.DailyCost.selector);
        vault.swap(t);
    }

    function test_L_AgentCannotReplaceAQueuedLoosening() public {
        MandateVault.Mandate memory loose = _mandate(2);
        loose.maxTradeQuote = 80e6;
        vm.prank(owner);
        vault.setMandate(loose);
        MandateVault.Mandate memory tight = _mandate(2);
        tight.maxTradeQuote = 10e6;
        vm.prank(agent);
        vm.expectRevert(MandateVault.LooseningPending.selector);
        vault.tighten(tight);
        vm.warp(vm.getBlockTimestamp() + LOOSEN_DELAY);
        vault.applyLoosening();
        assertEq(vault.currentMandate().maxTradeQuote, 80e6);
    }

    /// R1: a keeper lifting its price cannot switch the stop-loss off: the exit fires on the pool, the latches
    ///     hold still (the prices disagree, so buying is refused anyway), and the owner can always act on it.
    function test_R1_LiftedReferenceMasksNothing() public {
        vm.prank(owner);
        vault.withdraw(address(usdt), 150e6);
        uint256 got = _swap(_decide(_trade(whskPool, true, 20e6), 6000));
        _push(whskPool, true, 2_000_000e18); // a real fall of the pool
        vm.warp(vm.getBlockTimestamp() + 20 minutes);
        (, int24 spot,,,,,) = IPoolOracle(whskPool).slot0();
        (int24 ref,,) = feed.read(whskPool);
        spot;
        vm.prank(keeper);
        feed.update(whskPool, ref + 500); // the keeper lifts the world price instead of following the fall
        vault.checkpoint();
        assertTrue(vault.stopStatus(address(whsk)) != MandateVault.StopReason.None, "the exit still fires");
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 5e6), 6000);
        vm.prank(agent);
        vm.expectRevert();
        vault.swap(t);
        vm.prank(stranger);
        vm.expectPartialRevert(MandateVault.PoolOffReference.selector);
        vault.stopOut(address(whsk), got);
        vm.prank(guardian);
        vm.expectPartialRevert(MandateVault.PoolOffReference.selector);
        vault.stopOut(address(whsk), got);
        vm.prank(owner);
        assertGt(vault.stopOut(address(whsk), got), 0, "the owner exits regardless of the keeper");
    }

    /// R4: a loosening that lapsed does not keep the agent from tightening.
    function test_R4_LapsedLooseningDoesNotBlockTightening() public {
        MandateVault.Mandate memory loose = _mandate(2);
        loose.maxTradeQuote = 80e6;
        vm.prank(owner);
        vault.setMandate(loose);
        vm.warp(vm.getBlockTimestamp() + LOOSEN_DELAY + 7 days + 1);
        MandateVault.Mandate memory tight = _mandate(2);
        tight.expiry = uint64(vm.getBlockTimestamp() + 1 days);
        tight.maxTradeQuote = 10e6;
        vm.prank(agent);
        vault.tighten(tight);
        assertEq(vault.currentMandate().maxTradeQuote, 10e6);
    }

    function test_L_QueuedChangesLapseAndPoolsCanBeCancelled() public {
        vm.prank(owner);
        vault.queuePool(wethPool, 0);
        vm.prank(guardian);
        vault.cancelPool();
        vm.expectRevert(MandateVault.NothingQueued.selector);
        vault.applyPool();
        vm.prank(owner);
        vault.queuePool(wethPool, 0);
        (,, uint64 at) = vault.pendingPoolState();
        vm.warp(uint256(at) + 7 days + 1);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.ChangeExpired.selector, at));
        vault.applyPool();
    }
}
