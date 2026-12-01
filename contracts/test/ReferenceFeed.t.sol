// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ReferenceFeed} from "../src/ReferenceFeed.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {Test} from "forge-std/Test.sol";

contract ReferenceFeedTest is Test {
    ReferenceFeed feed;
    address owner = makeAddr("owner");
    address keeper = makeAddr("keeper");
    address pool = makeAddr("pool");

    ReferenceFeed.Config cfg =
        ReferenceFeed.Config({enabled: true, maxStepTicks: 50, maxHourTicks: 200, minInterval: 30, maxAge: 600});

    function setUp() public {
        vm.warp(1_800_000_000);
        feed = new ReferenceFeed(owner, keeper);
        vm.prank(owner);
        feed.configure(pool, cfg, -25_000);
    }

    function test_KeeperUpdatesWithinStep() public {
        vm.warp(vm.getBlockTimestamp() + 30);
        vm.prank(keeper);
        feed.update(pool, -24_960);
        (int24 tick, uint64 at, bool fresh) = feed.read(pool);
        assertEq(tick, -24_960);
        assertEq(at, vm.getBlockTimestamp());
        assertTrue(fresh);
    }

    function test_OnlyKeeper() public {
        vm.warp(vm.getBlockTimestamp() + 30);
        vm.expectRevert(ReferenceFeed.NotKeeper.selector);
        feed.update(pool, -24_990);
    }

    function test_StepTooLarge() public {
        vm.warp(vm.getBlockTimestamp() + 30);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(ReferenceFeed.StepTooLarge.selector, uint256(51), uint24(50)));
        feed.update(pool, -24_949);
    }

    function test_TooSoon() public {
        vm.warp(vm.getBlockTimestamp() + 29);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(ReferenceFeed.TooSoon.selector, uint64(vm.getBlockTimestamp() + 1)));
        feed.update(pool, -24_990);
    }

    function test_BudgetRunsOutAndRefills() public {
        // four steps of 50 use the hour's whole budget of 200 within two minutes
        for (uint256 i = 1; i <= 4; ++i) {
            vm.warp(vm.getBlockTimestamp() + 30);
            vm.prank(keeper);
            // at most -24,800: fits int24
            // forge-lint: disable-next-line(unsafe-typecast)
            feed.update(pool, int24(-25_000 + int256(i) * 50));
        }
        vm.warp(vm.getBlockTimestamp() + 30);
        vm.prank(keeper);
        vm.expectRevert(); // 30 s refill is 1 tick: a step of 50 is refused
        feed.update(pool, -24_750);
        // after 15 minutes the budget has refilled by 50
        vm.warp(vm.getBlockTimestamp() + 900);
        vm.prank(keeper);
        feed.update(pool, -24_750);
    }

    function test_StaleAfterMaxAge() public {
        vm.warp(vm.getBlockTimestamp() + 601);
        (,, bool fresh) = feed.read(pool);
        assertFalse(fresh);
        vm.expectRevert();
        feed.readFresh(pool);
    }

    function test_DisabledPoolIsStaleAndRefusesUpdates() public {
        ReferenceFeed.Config memory off = cfg;
        off.enabled = false;
        vm.prank(owner);
        feed.configure(pool, off, -25_000);
        (,, bool fresh) = feed.read(pool);
        assertFalse(fresh);
        vm.warp(vm.getBlockTimestamp() + 30);
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(ReferenceFeed.PoolNotConfigured.selector, pool));
        feed.update(pool, -25_000);
    }

    /// F7b, M4 and the vault v2 review's M2: once a pool has a reference, the owner may change its bounds and keep the
    ///          tick, or reset the tick to correct a wrong one; a reset reads as stale until the keeper writes a step
    ///          from it, so the owner alone can never make a moved reference fresh.
    function test_AnOwnersResetReadsStaleUntilTheKeeperConfirmsIt() public {
        // narrower bounds at the same tick: the tick and the keeper's time are kept, the budget capped
        (, uint64 at0,) = feed.read(pool);
        vm.warp(vm.getBlockTimestamp() + 60);
        ReferenceFeed.Config memory narrow = cfg;
        narrow.maxStepTicks = 20;
        narrow.maxHourTicks = 40;
        vm.prank(owner);
        feed.configure(pool, narrow, -25_000);
        (int24 tick, uint64 at, uint24 budget) = feed.refOf(pool);
        assertEq(tick, -25_000);
        assertEq(at, at0, "the time of the last write stays the keeper's");
        assertLe(budget, narrow.maxHourTicks, "the budget is capped at the new bounds");
        (,, bool fresh) = feed.read(pool);
        assertTrue(fresh, "bounds alone leave the reference as it was");

        // a reset to another tick: taken, and stale at once
        vm.expectEmit(address(feed));
        emit ReferenceFeed.ReferenceReset(pool, -20_000, -25_000);
        vm.prank(owner);
        feed.configure(pool, cfg, -20_000);
        (tick,, fresh) = feed.read(pool);
        assertEq(tick, -20_000);
        assertFalse(fresh, "a reference the owner moved is not fresh until the keeper confirms it");
        vm.expectRevert(abi.encodeWithSelector(ReferenceFeed.Stale.selector, pool, uint64(1)));
        feed.readFresh(pool);

        // the keeper confirms it with a step from the reset tick, within the bounds; only then is it fresh
        vm.prank(keeper);
        vm.expectRevert(abi.encodeWithSelector(ReferenceFeed.StepTooLarge.selector, uint256(5000), uint24(50)));
        feed.update(pool, -25_000);
        vm.prank(keeper);
        feed.update(pool, -20_010);
        (tick,, fresh) = feed.read(pool);
        assertEq(tick, -20_010);
        assertTrue(fresh);
    }

    function test_UnconfiguredPoolIsStale() public {
        (,, bool fresh) = feed.read(makeAddr("other"));
        assertFalse(fresh);
    }

    function test_BoundsTooWideRefused() public {
        ReferenceFeed.Config memory wide = cfg;
        wide.maxStepTicks = 501;
        wide.maxHourTicks = 2000;
        vm.prank(owner);
        vm.expectRevert(ReferenceFeed.BoundsInvalid.selector);
        feed.configure(pool, wide, 0);

        wide = cfg;
        wide.maxStepTicks = 300;
        wide.maxHourTicks = 200; // a step larger than the hour's budget
        vm.prank(owner);
        vm.expectRevert(ReferenceFeed.BoundsInvalid.selector);
        feed.configure(pool, wide, 0);

        wide = cfg;
        wide.maxAge = 1 days + 1;
        vm.prank(owner);
        vm.expectRevert(ReferenceFeed.BoundsInvalid.selector);
        feed.configure(pool, wide, 0);
    }

    function test_OnlyOwnerConfiguresAndSetsKeeper() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, keeper));
        vm.prank(keeper);
        feed.configure(pool, cfg, 0);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, keeper));
        vm.prank(keeper);
        feed.setKeeper(keeper);
    }

    function test_RenounceDisabled() public {
        vm.prank(owner);
        vm.expectRevert(ReferenceFeed.RenounceDisabled.selector);
        feed.renounceOwnership();
        assertEq(feed.owner(), owner);
    }

    function test_UpdateManyLengthMismatch() public {
        address[] memory pools = new address[](2);
        int24[] memory ticks = new int24[](1);
        vm.prank(keeper);
        vm.expectRevert(ReferenceFeed.LengthMismatch.selector);
        feed.updateMany(pools, ticks);
    }

    /// @notice Over any sequence of accepted updates, the total movement in a period of T seconds never exceeds
    ///         maxHourTicks * (1 + T / 3600), and no single update exceeds maxStepTicks.
    function testFuzz_MovementIsRateLimited(uint256 seed) public {
        uint256 n = 41;
        uint256[] memory times = new uint256[](n);
        int256[] memory ticks = new int256[](n);
        times[0] = vm.getBlockTimestamp();
        ticks[0] = -25_000;
        int24 current = -25_000;
        for (uint256 i = 1; i < n; ++i) {
            seed = uint256(keccak256(abi.encode(seed, i)));
            vm.warp(vm.getBlockTimestamp() + 30 + (seed % 120));
            // mostly one direction, so the budget is pushed to its limit
            int256 delta = int256((seed >> 8) % 51) - ((seed >> 16) % 5 == 0 ? int256(50) : int256(0));
            // within a few thousand ticks of -25,000
            // forge-lint: disable-next-line(unsafe-typecast)
            int24 target = int24(int256(current) + delta);
            vm.prank(keeper);
            try feed.update(pool, target) {
                current = target;
            } catch {}
            times[i] = vm.getBlockTimestamp();
            ticks[i] = current;
            assertLe(_abs(ticks[i] - ticks[i - 1]), cfg.maxStepTicks, "one update moved further than a step");
        }
        // between every pair of moments, not only from the start
        for (uint256 i; i < n; ++i) {
            for (uint256 j = i + 1; j < n; ++j) {
                uint256 bound = uint256(cfg.maxHourTicks) + (uint256(cfg.maxHourTicks) * (times[j] - times[i])) / 3600;
                assertLe(_abs(ticks[j] - ticks[i]), bound, "moved further than the rate limit allows");
            }
        }
    }

    function _abs(int256 x) private pure returns (uint256) {
        return uint256(x >= 0 ? x : -x);
    }
}
