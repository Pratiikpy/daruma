// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {DecisionBook, IAgentSource} from "../src/DecisionBook.sol";
import {ReferenceFeed} from "../src/ReferenceFeed.sol";
import {MockPool} from "./mocks/MockPool.sol";
import {Test} from "forge-std/Test.sol";

/// @notice Stands in for the vault until MandateVault exists (B3): it names the agent and spends commitments.
contract VaultStandIn is IAgentSource {
    address public override agent;
    DecisionBook public book;

    constructor(address agent_) {
        agent = agent_;
    }

    function setBook(DecisionBook book_) external {
        book = book_;
    }

    function spend(uint256 id, bytes32 executionHash) external {
        book.consume(id, executionHash);
    }
}

    contract DecisionBookTest is Test {
        DecisionBook book;
        ReferenceFeed feed;
        MockPool pool;
        VaultStandIn vault;
        address owner = makeAddr("owner");
        address agent = makeAddr("agent");
        address keeper = makeAddr("keeper");
        address stranger = makeAddr("stranger");

        int24 constant TICK = -25_000;
        bytes32 constant EXEC = keccak256("the exact trade");
        bytes32 constant SALT = keccak256("salt");
        string constant TEXT = "Buy 250 WHSK for 20 USDT. I put 55% on WHSK being dearer in 24 hours.";

        function setUp() public {
            vm.warp(1_800_000_000);
            vm.roll(30_000_000);
            feed = new ReferenceFeed(owner, keeper);
            pool = new MockPool(makeAddr("WHSK"), makeAddr("USDT"), TICK);
            vm.prank(owner);
            feed.configure(
                address(pool),
                ReferenceFeed.Config({
                    enabled: true, maxStepTicks: 100, maxHourTicks: 400, minInterval: 30, maxAge: 900
                }),
                TICK
            );
            book = new DecisionBook(owner, feed, 20, 5000, [uint16(2000), 2500, 3000], [uint16(10_000), 7500, 2500]);
            vault = new VaultStandIn(agent);
            vault.setBook(book);
            vm.prank(owner);
            book.bindVault(address(vault));
            // give the pool an hour of history before any decision
            vm.warp(vm.getBlockTimestamp() + 3600);
        }

        // ------------------------------------------------------------------------------------------------ helpers

        function _note(bool above, int24 level, uint16 prob, bool trade)
            internal
            view
            returns (DecisionBook.Note memory)
        {
            return DecisionBook.Note({
                pool: address(pool), above: above, levelTick: level, probBps: prob, horizon: 1 hours, trade: trade
            });
        }

        function _commit(DecisionBook.Note memory n, bytes32 exec) internal returns (uint256 id) {
            bytes32 h = book.commitmentOf(n, SALT, TEXT);
            vm.prank(agent);
            id = book.commit(h, exec);
        }

        /// @notice The keeper writes the world price: a settlement counts only what the world confirms.
        function _world(int24 tick) internal {
            vm.prank(keeper);
            feed.update(address(pool), tick);
        }

        function _commitAndReveal(DecisionBook.Note memory n, bytes32 exec) internal returns (uint256 id) {
            id = _commit(n, exec);
            book.reveal(id, n, SALT, TEXT);
        }

        function _next() internal {
            vm.roll(vm.getBlockNumber() + 1);
            vm.warp(vm.getBlockTimestamp() + 2);
        }

        // ------------------------------------------------------------------------------------------------ binding

        function test_VaultBindsOnce() public {
            vm.prank(owner);
            vm.expectRevert(DecisionBook.VaultAlreadyBound.selector);
            book.bindVault(stranger);
        }

        function test_CommitBeforeBindingReverts() public {
            DecisionBook fresh =
                new DecisionBook(owner, feed, 20, 5000, [uint16(2000), 2500, 3000], [uint16(10_000), 7500, 2500]);
            vm.prank(agent);
            vm.expectRevert(DecisionBook.VaultNotBound.selector);
            fresh.commit(bytes32(0), bytes32(0));
        }

        function test_RenounceDisabled() public {
            vm.prank(owner);
            vm.expectRevert(DecisionBook.RenounceDisabled.selector);
            book.renounceOwnership();
        }

        function test_InvalidTiersRefused() public {
            // a worse score earning a larger tier
            vm.expectRevert(DecisionBook.InvalidTiers.selector);
            new DecisionBook(owner, feed, 20, 5000, [uint16(2000), 2500, 3000], [uint16(5000), 7500, 2500]);
            // thresholds out of order
            vm.expectRevert(DecisionBook.InvalidTiers.selector);
            new DecisionBook(owner, feed, 20, 5000, [uint16(2500), 2000, 3000], [uint16(10_000), 7500, 2500]);
            // a tier above 100%
            vm.expectRevert(DecisionBook.InvalidTiers.selector);
            new DecisionBook(owner, feed, 20, 10_001, [uint16(2000), 2500, 3000], [uint16(10_000), 7500, 2500]);
        }

        // ------------------------------------------------------------------------------------------------ commit / consume

        function test_OnlyAgentCommits() public {
            vm.prank(stranger);
            vm.expectRevert(DecisionBook.NotAgent.selector);
            book.commit(bytes32(uint256(1)), EXEC);
        }

        function test_ConsumeOnlyFromLaterBlock() public {
            uint256 id = _commit(_note(true, TICK + 10, 5500, true), EXEC);
            vm.expectRevert(abi.encodeWithSelector(DecisionBook.CommitSameBlock.selector, id));
            vault.spend(id, EXEC);
            _next();
            vault.spend(id, EXEC);
            assertTrue(book.decision(id).consumed);
        }

        function test_ConsumeOnlyByVault() public {
            uint256 id = _commit(_note(true, TICK + 10, 5500, true), EXEC);
            _next();
            vm.prank(agent);
            vm.expectRevert(DecisionBook.NotVault.selector);
            book.consume(id, EXEC);
        }

        function test_ConsumeOnce() public {
            uint256 id = _commit(_note(true, TICK + 10, 5500, true), EXEC);
            _next();
            vault.spend(id, EXEC);
            vm.expectRevert(abi.encodeWithSelector(DecisionBook.AlreadyConsumed.selector, id));
            vault.spend(id, EXEC);
        }

        function test_ConsumeExactExecutionHash() public {
            uint256 id = _commit(_note(true, TICK + 10, 5500, true), EXEC);
            _next();
            vm.expectRevert(abi.encodeWithSelector(DecisionBook.ExecutionHashMismatch.selector, id));
            vault.spend(id, keccak256("a different trade"));
        }

        function test_ConsumeTooOld() public {
            uint256 id = _commit(_note(true, TICK + 10, 5500, true), EXEC);
            vm.roll(vm.getBlockNumber() + book.MAX_COMMIT_AGE_BLOCKS() + 1);
            vm.expectRevert(abi.encodeWithSelector(DecisionBook.CommitTooOld.selector, id));
            vault.spend(id, EXEC);
            vm.roll(vm.getBlockNumber() - 1); // exactly the last allowed block
            vault.spend(id, EXEC);
        }

        function test_RefusalCannotBeConsumed() public {
            uint256 id = _commit(_note(false, TICK - 10, 4000, false), bytes32(0));
            _next();
            vm.expectRevert(abi.encodeWithSelector(DecisionBook.NoTradeCommitted.selector, id));
            vault.spend(id, bytes32(0));
        }

        function test_ConsumeAfterReveal() public {
            uint256 id = _commitAndReveal(_note(true, TICK + 10, 5500, true), EXEC);
            _next();
            vault.spend(id, EXEC);
        }

        // ------------------------------------------------------------------------------------------------ reveal

        function test_RevealPublishesTheNote() public {
            DecisionBook.Note memory n = _note(true, TICK + 40, 5500, true);
            uint256 id = _commitAndReveal(n, EXEC);
            DecisionBook.Decision memory d = book.decision(id);
            assertEq(uint8(d.status), uint8(DecisionBook.Status.Revealed));
            assertEq(d.note.levelTick, TICK + 40);
            assertEq(d.note.probBps, 5500);
        }

        function test_RevealByAnyoneWithThePreimage() public {
            DecisionBook.Note memory n = _note(true, TICK + 10, 5500, true);
            uint256 id = _commit(n, EXEC);
            vm.prank(stranger);
            book.reveal(id, n, SALT, TEXT);
        }

        /// @notice Any change to any field, the salt or the sentence fails to reveal.
        function testFuzz_RevealMustMatch(uint8 which, uint256 noise) public {
            DecisionBook.Note memory n = _note(true, TICK + 10, 5500, true);
            uint256 id = _commit(n, EXEC);
            DecisionBook.Note memory m = n;
            bytes32 salt = SALT;
            string memory text = TEXT;
            which = which % 7;
            if (which == 0) m.pool = address(uint160(uint256(keccak256(abi.encode(noise)))) | 1);
            if (which == 1) m.above = false;
            // below 1,000: fits int24
            // forge-lint: disable-next-line(unsafe-typecast)
            if (which == 2) m.levelTick = TICK + int24(int256(noise % 1000)) + 11; // any level but the committed TICK + 10
            if (which == 3) m.probBps = uint16(5501 + (noise % 4499));
            if (which == 4) m.horizon = uint32(1 hours + 1 + (noise % 1000));
            if (which == 5) salt = keccak256(abi.encode(noise, "other salt"));
            if (which == 6) text = string.concat(TEXT, " ");
            vm.expectRevert(abi.encodeWithSelector(DecisionBook.RevealMismatch.selector, id));
            book.reveal(id, m, salt, text);
        }

        function test_InvalidNotesRefused() public {
            DecisionBook.Note memory n = _note(true, TICK + 10, 10_001, true);
            uint256 id = _commit(n, EXEC);
            vm.expectRevert(DecisionBook.InvalidNote.selector);
            book.reveal(id, n, SALT, TEXT);

            n = _note(true, TICK + 10, 5000, true);
            n.horizon = 599;
            id = _commit(n, EXEC);
            vm.expectRevert(DecisionBook.InvalidNote.selector);
            book.reveal(id, n, SALT, TEXT);

            n.horizon = 7 days + 1;
            id = _commit(n, EXEC);
            vm.expectRevert(DecisionBook.InvalidNote.selector);
            book.reveal(id, n, SALT, TEXT);
        }

        function test_TradeFlagMustMatchCommitment() public {
            DecisionBook.Note memory n = _note(true, TICK + 10, 5000, false); // says refusal, committed with a trade
            uint256 id = _commit(n, EXEC);
            vm.expectRevert(abi.encodeWithSelector(DecisionBook.TradeFlagMismatch.selector, id));
            book.reveal(id, n, SALT, TEXT);
        }

        function test_RevealTwiceRefused() public {
            DecisionBook.Note memory n = _note(true, TICK + 10, 5500, true);
            uint256 id = _commitAndReveal(n, EXEC);
            vm.expectRevert(abi.encodeWithSelector(DecisionBook.WrongStatus.selector, id, DecisionBook.Status.Revealed));
            book.reveal(id, n, SALT, TEXT);
        }

        // ------------------------------------------------------------------------------------------------ settle

        function test_SettleBeforeHorizonRefused() public {
            uint256 id = _commitAndReveal(_note(true, TICK + 10, 5500, true), EXEC);
            vm.warp(vm.getBlockTimestamp() + 1 hours - 1);
            vm.expectRevert();
            book.settle(id);
        }

        function test_SettleOnPoolAverageAtHorizon() public {
            uint256 id = _commitAndReveal(_note(true, TICK + 50, 7000, true), EXEC);
            // the pool sits at TICK + 100 for the last half hour before the horizon, then drops after it
            vm.warp(vm.getBlockTimestamp() + 30 minutes);
            pool.setTick(TICK + 100);
            vm.warp(vm.getBlockTimestamp() + 25 minutes);
            _world(TICK + 100);
            vm.warp(vm.getBlockTimestamp() + 5 minutes);
            pool.setTick(TICK - 500);
            vm.warp(vm.getBlockTimestamp() + 5 minutes);
            vm.prank(stranger);
            book.settle(id);
            DecisionBook.Decision memory d = book.decision(id);
            assertEq(d.poolTick, TICK + 100, "measured over the window ending at the horizon, not now");
            assertTrue(d.poolOutcome);
            assertFalse(d.late);
            // stated 70%, came true: (10000 - 7000)^2
            assertEq(d.squaredErrorBps2, 9_000_000);
            assertEq(uint8(d.status), uint8(DecisionBook.Status.Settled));
        }

        function test_SettleBelowClaim() public {
            uint256 id = _commitAndReveal(_note(false, TICK - 10, 3000, true), EXEC);
            vm.warp(vm.getBlockTimestamp() + 1 hours);
            _world(TICK);
            book.settle(id);
            DecisionBook.Decision memory d = book.decision(id);
            assertFalse(d.poolOutcome, "pool at TICK is not at or below TICK - 10");
            assertEq(d.squaredErrorBps2, 9_000_000);
        }

        function test_SettleLateWhenHorizonWindowIsOutOfReach() public {
            uint256 id = _commitAndReveal(_note(true, TICK + 15, 5000, false), bytes32(0));
            vm.warp(vm.getBlockTimestamp() + 1 hours);
            pool.setTick(TICK + 20);
            vm.warp(vm.getBlockTimestamp() + 1 days);
            // the pool's ring of observations has wrapped past the horizon, but still covers the latest window
            pool.forgetBefore(uint32(vm.getBlockTimestamp() - 700));
            book.settle(id);
            DecisionBook.Decision memory d = book.decision(id);
            assertTrue(d.late, "measured on the latest window, and marked so");
            assertEq(d.poolTick, TICK + 20);
            assertTrue(d.poolOutcome);
        }

        function test_LateSettlementScoresTheWorseOutcome() public {
            // stated 90% and came true: on time it would score (10000 - 9000)^2; late it scores the worse, 9000^2
            uint256 id = _commitAndReveal(_note(true, TICK + 10, 9000, false), bytes32(0));
            pool.setTick(TICK + 20);
            vm.warp(vm.getBlockTimestamp() + 1 hours + 1 days);
            pool.forgetBefore(uint32(vm.getBlockTimestamp() - 700));
            book.settle(id);
            DecisionBook.Decision memory d = book.decision(id);
            assertTrue(d.late);
            assertTrue(d.poolOutcome);
            assertEq(d.squaredErrorBps2, 81_000_000);
        }

        function test_SettleRevertsWithNoUsableWindow() public {
            uint256 id = _commitAndReveal(_note(true, TICK + 10, 5000, false), bytes32(0));
            vm.warp(vm.getBlockTimestamp() + 1 hours + 1 days);
            pool.forgetBefore(uint32(vm.getBlockTimestamp() - 300)); // less than one settle window of history left
            vm.expectRevert(abi.encodeWithSelector(DecisionBook.TwapUnavailable.selector, address(pool)));
            book.settle(id);
        }

        function test_LevelMustBeNearThePriceAtCommit() public {
            // a claim 51 ticks above the commit-time average is refused; 50 is accepted
            DecisionBook.Note memory far = _note(true, TICK + 51, 9900, false);
            uint256 id = _commit(far, bytes32(0));
            vm.expectRevert(abi.encodeWithSelector(DecisionBook.LevelOutOfBand.selector, TICK + 51, TICK));
            book.reveal(id, far, SALT, TEXT);
            DecisionBook.Note memory near = _note(true, TICK + 50, 9900, false);
            id = _commit(near, bytes32(0));
            book.reveal(id, near, SALT, TEXT);
            assertEq(book.decision(id).commitTick, TICK);
        }

        function test_LevelMustBeOnTheClaimsHardSide() public {
            // "ends above" a level under the price, or "ends below" a level over it, is true if nothing moves: refused
            DecisionBook.Note memory easyUp = _note(true, TICK - 10, 9900, false);
            uint256 id = _commit(easyUp, bytes32(0));
            vm.expectRevert(abi.encodeWithSelector(DecisionBook.LevelOutOfBand.selector, TICK - 10, TICK));
            book.reveal(id, easyUp, SALT, TEXT);
            DecisionBook.Note memory easyDown = _note(false, TICK + 10, 9900, false);
            id = _commit(easyDown, bytes32(0));
            vm.expectRevert(abi.encodeWithSelector(DecisionBook.LevelOutOfBand.selector, TICK + 10, TICK));
            book.reveal(id, easyDown, SALT, TEXT);
            // a level at the price, or nearer than ten ticks on the hard side, is refused too: a nudge would settle it
            DecisionBook.Note memory atPrice = _note(true, TICK, 5000, false);
            id = _commit(atPrice, bytes32(0));
            vm.expectRevert(abi.encodeWithSelector(DecisionBook.LevelOutOfBand.selector, TICK, TICK));
            book.reveal(id, atPrice, SALT, TEXT);
            DecisionBook.Note memory near = _note(true, TICK + 9, 5000, false);
            id = _commit(near, bytes32(0));
            vm.expectRevert(abi.encodeWithSelector(DecisionBook.LevelOutOfBand.selector, TICK + 9, TICK));
            book.reveal(id, near, SALT, TEXT);
            // ten ticks on the hard side, and up to the band, both directions are accepted
            DecisionBook.Note memory up = _note(true, TICK + 10, 5000, false);
            id = _commit(up, bytes32(0));
            book.reveal(id, up, SALT, TEXT);
            DecisionBook.Note memory down = _note(false, TICK - 50, 5000, false);
            id = _commit(down, bytes32(0));
            book.reveal(id, down, SALT, TEXT);
        }

        function test_LevelIsCheckedAgainstThePriceWhenCommittedNotWhenRevealed() public {
            // the price moves after the commitment; the band follows the price at the commitment
            DecisionBook.Note memory n = _note(true, TICK + 40, 6000, false);
            uint256 id = _commit(n, bytes32(0));
            vm.warp(vm.getBlockTimestamp() + 1);
            pool.setTick(TICK + 400);
            vm.warp(vm.getBlockTimestamp() + 20 minutes);
            book.reveal(id, n, SALT, TEXT);
            assertEq(book.decision(id).commitTick, TICK);
        }

        function test_PoolAndWorldDisagreeingScoresTheWorseOutcome() public {
            // the pool is nudged over the level at the horizon while the world stays under it: the claim earns the
            // worse of the two scores, so a thin pool cannot be walked across a level to build a record
            uint256 id = _commitAndReveal(_note(true, TICK + 10, 9900, true), EXEC);
            pool.setTick(TICK + 20);
            vm.warp(vm.getBlockTimestamp() + 1 hours - 60);
            vm.prank(keeper);
            feed.update(address(pool), TICK);
            vm.warp(vm.getBlockTimestamp() + 120);
            book.settle(id);
            DecisionBook.Decision memory d = book.decision(id);
            assertTrue(d.poolOutcome);
            assertTrue(d.refFresh);
            assertFalse(d.refOutcome);
            assertEq(d.squaredErrorBps2, uint32(9900) * 9900, "scored as if the claim had failed");
        }

        function test_SilentKeeperScoresTheWorseOutcome() public {
            // no world price near the horizon: the pool's outcome is not confirmed, so it scores the worse of the two
            uint256 id = _commitAndReveal(_note(false, TICK - 10, 3000, true), EXEC);
            vm.warp(vm.getBlockTimestamp() + 1 hours);
            book.settle(id);
            DecisionBook.Decision memory d = book.decision(id);
            assertFalse(d.refFresh);
            assertFalse(d.poolOutcome);
            assertEq(d.squaredErrorBps2, 49_000_000, "(10000 - 3000)^2, as if the claim had come true");
        }

        function test_ReferenceRecordedBesideTheOutcome() public {
            uint256 id = _commitAndReveal(_note(true, TICK + 50, 6000, true), EXEC);
            vm.warp(vm.getBlockTimestamp() + 1 hours - 60);
            vm.prank(keeper);
            feed.update(address(pool), TICK + 80); // the world is above the level, the pool is not
            vm.warp(vm.getBlockTimestamp() + 120);
            book.settle(id);
            DecisionBook.Decision memory d = book.decision(id);
            assertFalse(d.poolOutcome);
            assertTrue(d.refOutcome);
            assertTrue(d.refFresh, "written within one window of the horizon");
            assertEq(d.refTick, TICK + 80);
        }

        function test_ReferenceMarkedWhenNotWrittenNearHorizon() public {
            uint256 id = _commitAndReveal(_note(true, TICK + 10, 6000, true), EXEC);
            vm.warp(vm.getBlockTimestamp() + 1 hours + 1);
            book.settle(id);
            assertFalse(book.decision(id).refFresh, "last written at setup, an hour before the horizon");
        }

        function test_SettleOnlyOnce() public {
            uint256 id = _commitAndReveal(_note(true, TICK + 10, 6000, true), EXEC);
            vm.warp(vm.getBlockTimestamp() + 1 hours);
            book.settle(id);
            vm.expectRevert(abi.encodeWithSelector(DecisionBook.WrongStatus.selector, id, DecisionBook.Status.Settled));
            book.settle(id);
        }

        function test_UnrevealedSettlesAsWorst() public {
            uint256 id = _commit(_note(true, TICK + 10, 9000, true), EXEC);
            vm.warp(vm.getBlockTimestamp() + 7 days + 1 days);
            vm.expectRevert();
            book.settleUnrevealed(id);
            vm.warp(vm.getBlockTimestamp() + 1);
            vm.prank(stranger);
            book.settleUnrevealed(id);
            DecisionBook.Decision memory d = book.decision(id);
            assertEq(uint8(d.status), uint8(DecisionBook.Status.Unrevealed));
            assertEq(d.squaredErrorBps2, book.WORST_SQUARED_ERROR());
            (uint256 brier, uint256 covered,) = book.calibration();
            assertEq(brier, 10_000);
            assertEq(covered, 1);
        }

        function test_RevealedCannotBeSettledAsUnrevealed() public {
            uint256 id = _commitAndReveal(_note(true, TICK + 10, 9000, true), EXEC);
            vm.warp(vm.getBlockTimestamp() + 9 days);
            vm.expectRevert(abi.encodeWithSelector(DecisionBook.WrongStatus.selector, id, DecisionBook.Status.Revealed));
            book.settleUnrevealed(id);
        }

        // ------------------------------------------------------------------------------------------------ calibration

        /// @notice The Brier score over the last 64 settled decisions equals an independent computation.
        function testFuzz_CalibrationMatchesIndependentComputation(uint256 seed, uint8 count) public {
            uint256 n = 1 + (uint256(count) % 90);
            uint256[] memory se = new uint256[](n);
            for (uint256 i; i < n; ++i) {
                seed = uint256(keccak256(abi.encode(seed, i)));
                // at most 10,000: fits uint16
                // forge-lint: disable-next-line(unsafe-typecast)
                uint16 prob = uint16(seed % 10_001);
                bool above = (seed >> 20) % 2 == 0;
                uint256 id = _commitAndReveal(_note(above, above ? TICK + 10 : TICK - 10, prob, false), bytes32(0));
                vm.warp(vm.getBlockTimestamp() + 1 hours);
                _world(TICK);
                book.settle(id);
                // the pool sits at TICK, so "above TICK + 1" and "below TICK - 1" both come false
                uint256 diff = uint256(prob);
                se[i] = diff * diff;
            }
            uint256 covered = n < 64 ? n : 64;
            uint256 sum;
            for (uint256 i = n - covered; i < n; ++i) {
                sum += se[i];
            }
            (uint256 brier, uint256 c, uint256 total) = book.calibration();
            assertEq(c, covered);
            assertEq(total, n);
            assertEq(brier, sum / covered / 10_000);
        }

        function test_SizeTierColdStartThenEarned() public {
            assertEq(book.sizeTierBps(), 5000, "cold start before 20 settled decisions");
            // twenty confident, correct decisions (2% that the price rises; it does not): Brier near zero, the best tier
            for (uint256 i; i < 20; ++i) {
                uint256 id = _commitAndReveal(_note(true, TICK + 10, 200, false), bytes32(0));
                vm.warp(vm.getBlockTimestamp() + 1 hours);
                _world(TICK);
                book.settle(id);
            }
            assertEq(book.sizeTierBps(), 10_000);
        }

        function test_SizeTierFallsWithPoorCalibration() public {
            // twenty confident, wrong decisions
            for (uint256 i; i < 20; ++i) {
                uint256 id = _commitAndReveal(_note(true, TICK + 10, 9000, false), bytes32(0));
                vm.warp(vm.getBlockTimestamp() + 1 hours);
                book.settle(id);
            }
            (uint256 brier,,) = book.calibration();
            assertEq(brier, 8100);
            assertEq(book.sizeTierBps(), 0);
        }

        // ------------------------------------------------------------------------------------------------ anchors and liveness

        function test_AnchorsAreContiguousAndChained() public {
            vm.prank(agent);
            book.anchor(keccak256("root0"), 0, 99);
            vm.prank(agent);
            vm.expectRevert(abi.encodeWithSelector(DecisionBook.AnchorNotContiguous.selector, uint64(100)));
            book.anchor(keccak256("root1"), 101, 150);
            vm.prank(agent);
            vm.expectEmit(address(book));
            emit DecisionBook.Anchored(1, keccak256("root1"), 100, 150, keccak256("root0"));
            book.anchor(keccak256("root1"), 100, 150);
            assertEq(book.lastRoot(), keccak256("root1"));
            assertEq(book.anchorCount(), 2);
        }

        function test_AnchorOnlyAgent() public {
            vm.prank(stranger);
            vm.expectRevert(DecisionBook.NotAgent.selector);
            book.anchor(keccak256("root0"), 0, 1);
        }

        function test_OldestOpenTracksSettlement() public {
            uint256 a = _commitAndReveal(_note(true, TICK + 10, 6000, false), bytes32(0));
            uint256 b = _commitAndReveal(_note(true, TICK + 10, 6000, false), bytes32(0));
            (uint256 oldest,) = book.oldestOpen();
            assertEq(oldest, a);
            vm.warp(vm.getBlockTimestamp() + 1 hours);
            book.settle(a);
            (oldest,) = book.oldestOpen();
            assertEq(oldest, b);
            book.settle(b);
            (oldest,) = book.oldestOpen();
            assertEq(oldest, book.count());
        }
    }
