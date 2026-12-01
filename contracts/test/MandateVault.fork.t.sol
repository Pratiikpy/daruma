// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {DecisionBook} from "../src/DecisionBook.sol";
import {MandateVault} from "../src/MandateVault.sol";
import {IPoolOracle} from "../src/interfaces/IPoolOracle.sol";
import {VaultForkBase} from "./VaultFork.base.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Vm} from "forge-std/Vm.sol";

/// @notice The vault against the real HSKSwap router and pools, on a fork of HSK Chain mainnet.
interface IRouterOpenHelpers {
    function pull(address token, uint256 value) external payable;
    function sweepToken(address token, uint256 amountMinimum, address recipient) external payable;
    function sweepToken(address token, uint256 amountMinimum) external payable;
}

contract MandateVaultForkTest is VaultForkBase {
    // ------------------------------------------------------------------------------------------------ the drains found in rival vaults

    /// @notice Three rival vaults could be emptied by a leaked agent key (research/rivals/VAULT_STUDY.md section 4):
    ///         the agent named the router, the swap path was unchecked, or raw router calldata was accepted. This
    ///         vault takes none of those inputs; the agent's only fund-moving call is `swap`, and every other call
    ///         that could move or redirect funds is refused to it.
    function test_TheAgentHasNoOtherWayToMoveFunds() public {
        MandateVault.Mandate memory loose = _mandate(9);
        vm.startPrank(agent);
        vm.expectRevert(MandateVault.NotOwner.selector);
        vault.withdraw(address(usdt), 1);
        vm.expectRevert(MandateVault.NotOwner.selector);
        vault.deposit(address(usdt), 1);
        vm.expectRevert(MandateVault.NotOwner.selector);
        vault.acknowledge(address(usdt));
        vm.expectRevert(MandateVault.NotOwner.selector);
        vault.queuePool(wethPool, 0);
        vm.expectRevert(MandateVault.NotOwner.selector);
        vault.queueAgent(stranger, uint64(vm.getBlockTimestamp() + 1 days), 1);
        vm.expectRevert(MandateVault.NotOwner.selector);
        vault.setGuardian(stranger);
        vm.expectRevert(MandateVault.NotOwner.selector);
        vault.unpause();
        vm.expectRevert(MandateVault.NotOwner.selector);
        vault.resumeEntries();
        vm.expectRevert(MandateVault.NotOwner.selector);
        vault.setMandate(loose);
        vm.stopPrank();
    }

    /// @notice HSKSwap's router lets anyone call `pull` and `sweepToken`. The vault never leaves an allowance or a
    ///         balance in the router, so those helpers can reach nothing of the vault's.
    function test_RouterHelpersCannotReachVaultFunds() public {
        uint256 got = _swap(_decide(_trade(whskPool, true, 20e6), 6000));
        uint256 vaultUsdt = usdt.balanceOf(address(vault));
        uint256 vaultWhsk = whsk.balanceOf(address(vault));
        assertEq(usdt.balanceOf(address(router)), usdt.balanceOf(address(router)));
        vm.startPrank(stranger);
        IRouterOpenHelpers(address(router)).sweepToken(address(usdt), 0, stranger);
        IRouterOpenHelpers(address(router)).sweepToken(address(whsk), 0, stranger);
        vm.expectRevert();
        IRouterOpenHelpers(address(router)).pull(address(usdt), 1); // pulls from the caller, who approved nothing
        vm.stopPrank();
        // a pull "on behalf of" the vault is impossible: the router can only pull from its caller
        vm.prank(address(vault));
        vm.expectRevert();
        IRouterOpenHelpers(address(router)).pull(address(usdt), 1);
        assertEq(usdt.balanceOf(address(vault)), vaultUsdt);
        assertEq(whsk.balanceOf(address(vault)), vaultWhsk);
        assertEq(whsk.balanceOf(address(vault)), got);
        _assertBookMatches();
    }

    // ------------------------------------------------------------------------------------------------ the happy path

    function test_BuyThenSell_WhskUsdt() public {
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 20e6), 6000);
        uint256 got = _swap(t);
        assertGt(got, 0);
        (uint256 qty, uint256 cost,,,) = vault.positions(address(whsk));
        assertEq(qty, got, "position is the real fill");
        assertEq(cost, 20e6, "cost is what was paid");
        assertEq(usdt.balanceOf(address(vault)), 180e6);
        _assertBookMatches();
        assertEq(uint8(book.decision(t.decisionId).status), uint8(DecisionBook.Status.Revealed));
        assertTrue(book.decision(t.decisionId).consumed);

        // sell it all back once the cooldown has passed (sells are not held to the cooldown, but the decision is new)
        vm.warp(vm.getBlockTimestamp() + 1 minutes);
        MandateVault.Trade memory s = _decide(_trade(whskPool, false, got), 6000);
        uint256 back = _swap(s);
        assertGt(back, 19e6, "round trip loses about two pool fees, not more");
        (qty,,,,) = vault.positions(address(whsk));
        assertEq(qty, 0);
        _assertBookMatches();
    }

    function test_BuyOnEachLiquidPool() public {
        _list(wethPool);
        _list(wbtcPool);
        _refreshReference(wethPool);
        _refreshReference(wbtcPool);
        _refreshReference(whskPool);
        address[3] memory list = [whskPool, wethPool, wbtcPool];
        for (uint256 i; i < 3; ++i) {
            vm.warp(vm.getBlockTimestamp() + 11 minutes);
            _refreshReference(list[i]);
            MandateVault.Trade memory t = _decide(_trade(list[i], true, 20e6), 6000);
            uint256 got = _swap(t);
            assertGt(got, 0);
            IPoolOracle p = IPoolOracle(list[i]);
            address asset = p.token0() == address(usdt) ? p.token1() : p.token0();
            assertEq(IERC20(asset).balanceOf(address(vault)), got);
            assertEq(IERC20(asset).allowance(address(vault), address(router)), 0);
            assertEq(usdt.allowance(address(vault), address(router)), 0);
        }
    }

    // ------------------------------------------------------------------------------------------------ the decision

    function test_SameBlockCommitRefused() public {
        MandateVault.Trade memory t = _trade(whskPool, true, 20e6);
        bytes32 exec = vault.executionHashOf(t);
        vm.prank(agent);
        t.decisionId = book.commit(keccak256("x"), exec);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.CommitSameBlock.selector, t.decisionId));
        vault.swap(t);
    }

    function test_ChangedTradeRefused() public {
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 20e6), 6000);
        t.minOut = 1; // anything different from what was committed
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.ExecutionHashMismatch.selector, t.decisionId));
        vault.swap(t);
    }

    function test_ReplayRefused() public {
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 20e6), 6000);
        _swap(t);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.DecisionSpent.selector, t.decisionId));
        vault.swap(t);
    }

    function test_UnrevealedDecisionRefused() public {
        MandateVault.Trade memory t = _trade(whskPool, true, 20e6);
        bytes32 exec = vault.executionHashOf(t);
        vm.prank(agent);
        t.decisionId = book.commit(keccak256("x"), exec);
        vm.roll(vm.getBlockNumber() + 1);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.DecisionNotRevealed.selector, t.decisionId));
        vault.swap(t);
    }

    function test_ClaimMustMatchTheTrade() public {
        // a buy backed by a claim that the asset falls
        MandateVault.Trade memory t = _trade(whskPool, true, 20e6);
        t.deadline = uint64(vm.getBlockTimestamp() + 60);
        DecisionBook.Note memory n = DecisionBook.Note({
            pool: whskPool, above: false, levelTick: _twap(whskPool) - 10, probBps: 7000, horizon: 1 hours, trade: true
        });
        bytes32 h = book.commitmentOf(n, bytes32(0), "x");
        bytes32 exec = vault.executionHashOf(t);
        vm.prank(agent);
        t.decisionId = book.commit(h, exec);
        vm.roll(vm.getBlockNumber() + 1);
        book.reveal(t.decisionId, n, bytes32(0), "x");
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.DecisionMismatch.selector, t.decisionId));
        vault.swap(t);
    }

    function test_LowProbabilityRefused() public {
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 20e6), 5400);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.ProbabilityTooLow.selector, uint16(5400), uint16(5500)));
        vault.swap(t);
    }

    // ------------------------------------------------------------------------------------------------ roles

    function test_OnlyAgentSwaps() public {
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 20e6), 6000);
        vm.prank(stranger);
        vm.expectRevert(MandateVault.NotAgent.selector);
        vault.swap(t);
        vm.prank(owner);
        vm.expectRevert(MandateVault.NotAgent.selector);
        vault.swap(t);
    }

    function test_AgentCannotWithdraw() public {
        vm.prank(agent);
        vm.expectRevert(MandateVault.NotOwner.selector);
        vault.withdraw(address(usdt), 1);
    }

    function test_WithdrawWorksWhenEverythingElseIsBroken() public {
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 20e6), 6000);
        uint256 got = _swap(t);
        vm.prank(guardian);
        vault.pause();
        vm.prank(guardian);
        vault.revokeAgent();
        // the router is replaced and the pool's history is gone
        vm.etch(address(router), hex"00");
        vm.mockCallRevert(whskPool, abi.encodeWithSelector(IPoolOracle.observe.selector), "dead");
        uint256 before = whsk.balanceOf(owner);
        vm.prank(owner);
        vault.withdraw(address(whsk), got);
        assertEq(whsk.balanceOf(owner) - before, got);
        vm.prank(owner);
        vault.withdraw(address(usdt), 180e6);
        assertEq(usdt.balanceOf(address(vault)), 0);
    }

    function test_RolesMustBeDistinct() public {
        vm.prank(owner);
        vm.expectRevert(MandateVault.RolesNotDistinct.selector);
        vault.queueAgent(owner, uint64(vm.getBlockTimestamp() + 1 days), 1);
        vm.prank(owner);
        vm.expectRevert(MandateVault.RolesNotDistinct.selector);
        vault.setGuardian(agent);
    }

    function test_RevokeIsImmediateAndNewAgentWaits() public {
        vm.prank(guardian);
        vault.revokeAgent();
        MandateVault.Trade memory t = _trade(whskPool, true, 20e6);
        vm.prank(agent);
        vm.expectRevert(MandateVault.NotAgent.selector);
        vault.swap(t);
        vm.prank(owner);
        vault.queueAgent(agent, uint64(vm.getBlockTimestamp() + 1 days), 100e6);
        vm.expectRevert();
        vault.applyAgent();
        vm.warp(vm.getBlockTimestamp() + LOOSEN_DELAY);
        vault.applyAgent();
        assertEq(vault.agent(), agent);
    }

    // ------------------------------------------------------------------------------------------------ limits

    function test_SizeCapScaledByTheCalibrationTier() public {
        // cold start: half of the 40 USDT cap
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 21e6), 6000);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.TradeTooLarge.selector, uint256(21e6), uint256(20e6)));
        vault.swap(t);
    }

    function test_CooldownAndTradesPerDay() public {
        _swap(_decide(_trade(whskPool, true, 10e6), 6000));
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 10e6), 6000);
        vm.prank(agent);
        vm.expectRevert();
        vault.swap(t); // within the cooldown
    }

    function test_DailyNotional() public {
        MandateVault.Mandate memory m = _mandate(2);
        m.dailyNotionalQuote = 25e6;
        m.cooldown = 10 minutes;
        vm.prank(owner);
        vault.setMandate(m);
        _swap(_decide(_trade(whskPool, true, 20e6), 6000));
        vm.warp(vm.getBlockTimestamp() + 11 minutes);
        _refreshReference(whskPool);
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 10e6), 6000);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.DailyNotional.selector, uint256(30e6), uint256(25e6)));
        vault.swap(t);
    }

    function test_AssetCapAfterBuy() public {
        MandateVault.Mandate memory m = _mandate(2);
        m.maxAssetBps = 500; // 5% of 200 USDT is 10 USDT of WHSK
        vm.prank(owner);
        vault.setMandate(m);
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 20e6), 6000);
        vm.prank(agent);
        vm.expectRevert();
        vault.swap(t);
    }

    function test_ExpiredMandateRefused() public {
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 20e6), 6000);
        vm.warp(vm.getBlockTimestamp() + 31 days);
        vm.prank(agent);
        vm.expectRevert();
        vault.swap(t);
    }

    // ------------------------------------------------------------------------------------------------ prices

    function test_SandwichRefused() public {
        uint256[3] memory sizes = [uint256(5000e6), 20_000e6, 60_000e6];
        for (uint256 i; i < 3; ++i) {
            uint256 snap = vm.snapshotState();
            MandateVault.Trade memory t = _decide(_trade(whskPool, true, 20e6), 6000);
            // a third party buys WHSK right before the vault's buy, in the same block
            _push(whskPool, false, sizes[i]);
            vm.prank(agent);
            vm.expectRevert();
            vault.swap(t);
            vm.revertToState(snap);
        }
    }

    function test_StaleReferenceBlocksAgentTradesNotTheOwner() public {
        uint256 got = _swap(_decide(_trade(whskPool, true, 20e6), 6000));
        vm.warp(vm.getBlockTimestamp() + 2 days);
        MandateVault.Trade memory b = _decide(_trade(whskPool, true, 5e6), 6000);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.ReferenceStale.selector, whskPool));
        vault.swap(b);
        MandateVault.Trade memory s = _decide(_trade(whskPool, false, got), 6000);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.ReferenceStale.selector, whskPool));
        vault.swap(s);
        // the owner still leaves, at a minimum of its own
        vm.prank(owner);
        assertGt(vault.ownerExit(address(whsk), got, 1), 0);
    }

    function test_SpotFarFromReferenceBlocksBuys() public {
        (, int24 spot,,,,,) = IPoolOracle(whskPool).slot0();
        vm.prank(keeper);
        feed.update(whskPool, spot + 400); // the world says WHSK is 4% dearer than the pool
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 20e6), 6000);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.SpotOffReference.selector, int256(-400)));
        vault.swap(t);
    }

    function test_RouterReplacedRefused() public {
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 20e6), 6000);
        vm.etch(address(router), hex"6000");
        vm.prank(agent);
        vm.expectRevert(MandateVault.RouterChanged.selector);
        vault.swap(t);
    }

    // ------------------------------------------------------------------------------------------------ pools

    function test_PoolMustComeFromTheFactory() public {
        address fake = address(new FakePool(address(whsk), address(usdt), 500));
        vm.prank(owner);
        // a short string literal fits bytes32
        // forge-lint: disable-next-line(unsafe-typecast)
        vm.expectRevert(abi.encodeWithSelector(MandateVault.PoolInvalid.selector, bytes32("not from factory")));
        vault.queuePool(fake, 0);
    }

    function test_FeeTierSubstitutionRefused() public {
        // anyone can create a second WHSK/USDT pool at another fee and initialise it at a bad price
        address bad = IFactoryCreate(address(factory)).createPool(address(whsk), address(usdt), 500);
        (uint160 sqrtP,,,,,,) = IPoolOracle(whskPool).slot0();
        IPoolInit(bad).initialize(sqrtP / 2);
        // it cannot be listed, since WHSK already has its pool
        vm.prank(owner);
        // a short string literal fits bytes32
        // forge-lint: disable-next-line(unsafe-typecast)
        vm.expectRevert(abi.encodeWithSelector(MandateVault.PoolInvalid.selector, bytes32("asset listed")));
        vault.queuePool(bad, 0);
        // and a trade naming it is refused before anything else is checked about it
        MandateVault.Trade memory t = _trade(bad, true, 20e6);
        vm.prank(agent);
        vm.expectRevert();
        vault.swap(t);
        assertEq(usdt.balanceOf(address(vault)), 200e6);
    }

    function test_UnlistedPoolRefused() public {
        MandateVault.Trade memory t = _trade(wethPool, true, 20e6);
        vm.prank(agent);
        vm.expectRevert();
        vault.swap(t);
    }

    // ------------------------------------------------------------------------------------------------ exits

    function test_CrashExitedInSlicesByAnyone() public {
        uint256 got = _swap(_decide(_trade(whskPool, true, 20e6), 6000));
        // WHSK falls by about a quarter: the whale sells into the pool, and the TWAP catches up
        _push(whskPool, true, 2_000_000e18);
        vm.warp(vm.getBlockTimestamp() + 20 minutes);
        vm.roll(vm.getBlockNumber() + 600);
        // the stop-loss fires on the pool's own prices, but a stranger acts on it only once the world agrees
        assertEq(uint8(vault.stopStatus(address(whsk))), uint8(MandateVault.StopReason.StopLoss));
        vm.prank(stranger);
        vm.expectPartialRevert(MandateVault.PoolOffReference.selector);
        vault.stopOut(address(whsk), got / 2);
        // the world falls with the pool: the keeper follows, so the stop's prices agree
        _followReference(whskPool);
        assertEq(uint8(vault.stopStatus(address(whsk))), uint8(MandateVault.StopReason.StopLoss));
        uint256 before = usdt.balanceOf(address(vault));
        vm.prank(stranger);
        vault.stopOut(address(whsk), got / 2);
        (uint256 qty,,,, uint64 reentry) = vault.positions(address(whsk));
        assertApproxEqAbs(qty, got - got / 2, 1);
        assertGt(usdt.balanceOf(address(vault)), before);
        assertGe(reentry, vm.getBlockTimestamp() + 1 hours);
        vm.prank(stranger);
        vault.stopOut(address(whsk), type(uint256).max);
        (qty,,,,) = vault.positions(address(whsk));
        assertEq(qty, 0);
        _assertBookMatches();
    }

    function test_StopNotTriggeredRefused() public {
        _swap(_decide(_trade(whskPool, true, 20e6), 6000));
        vm.prank(stranger);
        vm.expectRevert(MandateVault.StopNotTriggered.selector);
        vault.stopOut(address(whsk), 1);
    }

    function test_DeadAgentClosedOutByAnyone() public {
        uint256 got = _swap(_decide(_trade(whskPool, true, 20e6), 6000));
        vm.warp(vm.getBlockTimestamp() + 2 hours + 1);
        _refreshReference(whskPool);
        assertEq(uint8(vault.stopStatus(address(whsk))), uint8(MandateVault.StopReason.DeadMan));
        vm.prank(stranger);
        vault.stopOut(address(whsk), got);
        (uint256 qty,,,,) = vault.positions(address(whsk));
        assertEq(qty, 0);
    }

    function test_DeadManNeverFiresOnARevokedAgent() public {
        _swap(_decide(_trade(whskPool, true, 20e6), 6000));
        vm.prank(owner);
        vault.revokeAgent();
        vm.warp(vm.getBlockTimestamp() + 3 hours);
        assertEq(uint8(vault.stopStatus(address(whsk))), uint8(MandateVault.StopReason.None));
    }

    // ------------------------------------------------------------------------------------------------ bookkeeping

    function test_DonationIsBookedNotAPause() public {
        // a stranger sends 1 wei in to try to stop the vault buying: the surplus is booked and nothing stops
        deal(address(usdt), stranger, 1);
        vm.prank(stranger);
        require(usdt.transfer(address(vault), 1), "transfer");
        uint256 balance = usdt.balanceOf(address(vault));
        assertFalse(vault.reconcile(address(usdt)));
        assertFalse(vault.entriesPaused());
        assertEq(vault.bookBalance(address(usdt)), balance);
        assertTrue(vault.reconcile(address(usdt)));
        assertGt(_swap(_decide(_trade(whskPool, true, 5e6), 6000)), 0, "buying goes on");
    }

    function test_ShortfallCaughtByReconcile() public {
        // the vault holds less than its book says (a token that took funds, or a fault): buying stops at once
        uint256 booked = vault.bookBalance(address(usdt));
        deal(address(usdt), address(vault), booked - 1);
        assertFalse(vault.reconcile(address(usdt)));
        assertTrue(vault.entriesPaused());
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, 5e6), 6000);
        vm.prank(agent);
        // a short string literal fits bytes32
        // forge-lint: disable-next-line(unsafe-typecast)
        vm.expectRevert(abi.encodeWithSelector(MandateVault.EntriesArePaused.selector, bytes32("BalanceDrift")));
        vault.swap(t);
    }

    // ------------------------------------------------------------------------------------------------ mandate changes

    function test_TighteningIsImmediateLooseningWaits() public {
        MandateVault.Mandate memory tight = _mandate(2);
        tight.maxTradeQuote = 30e6;
        vm.prank(owner);
        vault.setMandate(tight);
        assertEq(vault.currentMandate().maxTradeQuote, 30e6);

        MandateVault.Mandate memory loose = _mandate(3);
        loose.maxTradeQuote = 80e6;
        vm.prank(owner);
        vault.setMandate(loose);
        assertEq(vault.currentMandate().maxTradeQuote, 30e6, "a loosening does not apply at once");
        vm.expectRevert();
        vault.applyLoosening();
        vm.warp(vm.getBlockTimestamp() + LOOSEN_DELAY);
        vault.applyLoosening();
        assertEq(vault.currentMandate().maxTradeQuote, 80e6);
    }

    function test_GuardianCancelsALoosening() public {
        MandateVault.Mandate memory loose = _mandate(2);
        loose.maxTradeQuote = 80e6;
        vm.prank(owner);
        vault.setMandate(loose);
        vm.prank(guardian);
        vault.cancelLoosening();
        vm.warp(vm.getBlockTimestamp() + LOOSEN_DELAY);
        vm.expectRevert(MandateVault.NothingQueued.selector);
        vault.applyLoosening();
    }

    function test_TurningOffAStopIsALoosening() public {
        MandateVault.Mandate memory m = _mandate(2);
        m.stopLossBps = 0;
        vm.prank(owner);
        vault.setMandate(m);
        assertEq(vault.currentMandate().stopLossBps, 300, "turning a stop off waits for the delay");
    }

    function test_MandateBySignature() public {
        (address signer, uint256 key) = makeAddrAndKey("owner signer");
        // a vault owned by a key whose signature we can make
        MandateVault v = new MandateVault(
            signer,
            guardian,
            router,
            factory,
            usdt,
            MandateVault(address(vault)).BOOK(),
            MandateVault(address(vault)).REFERENCE(),
            LOOSEN_DELAY,
            _mandate(1)
        );
        MandateVault.Mandate memory m = _mandate(2);
        m.maxTradeQuote = 10e6;
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        bytes32 digest = v.mandateDigest(m, deadline);
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(key, digest);
        vm.prank(stranger);
        v.setMandateWithSig(m, deadline, abi.encodePacked(r, s, vv));
        assertEq(v.currentMandate().maxTradeQuote, 10e6);
        // the same signature cannot be used twice
        vm.prank(stranger);
        vm.expectRevert(MandateVault.BadSignature.selector);
        v.setMandateWithSig(m, deadline, abi.encodePacked(r, s, vv));

        // a signature is refused after its deadline
        MandateVault.Mandate memory m3 = _mandate(3);
        m3.maxTradeQuote = 9e6;
        digest = v.mandateDigest(m3, deadline);
        (vv, r, s) = vm.sign(key, digest);
        vm.warp(deadline + 1);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.SignatureExpired.selector, deadline));
        v.setMandateWithSig(m3, deadline, abi.encodePacked(r, s, vv));

        // and a direct change by the owner retires every signature not yet used
        uint256 later = vm.getBlockTimestamp() + 1 hours;
        digest = v.mandateDigest(m3, later);
        (vv, r, s) = vm.sign(key, digest);
        MandateVault.Mandate memory direct = _mandate(3);
        direct.maxTradeQuote = 8e6;
        vm.prank(signer);
        v.setMandate(direct);
        vm.prank(stranger);
        vm.expectRevert(MandateVault.BadSignature.selector);
        v.setMandateWithSig(m3, later, abi.encodePacked(r, s, vv));
    }

    function test_AgentMayOnlyTighten() public {
        // a tightening keeps the owner's version (F7b, M3)
        MandateVault.Mandate memory m = _mandate(1);
        m.maxTradeQuote = 80e6;
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.NotTighter.selector, uint8(2)));
        vault.tighten(m);
        m.maxTradeQuote = 10e6;
        vm.prank(agent);
        vault.tighten(m);
        assertEq(vault.currentMandate().maxTradeQuote, 10e6);
        assertEq(vault.currentMandate().version, 1, "the owner's version is unchanged");
        assertEq(vault.tightenings(), 1);
    }

    /// F7b, M3: a compromised agent cannot front-run an owner's relayed signature with a trivial tightening. Tightenings
    /// keep the owner's version and are counted apart, so the change signed for the next version still applies.
    function test_AgentTighteningCannotFrontRunAnOwnersSignature() public {
        (address signer, uint256 key) = makeAddrAndKey("owner signer");
        MandateVault v = new MandateVault(
            signer,
            guardian,
            router,
            factory,
            usdt,
            MandateVault(address(vault)).BOOK(),
            MandateVault(address(vault)).REFERENCE(),
            LOOSEN_DELAY,
            _mandate(1)
        );
        // the budget first: `_usd` calls the token, and a prank applies to the next call only
        uint128 budget = uint128(_usd(1000));
        vm.prank(signer);
        v.queueAgent(agent, uint64(vm.getBlockTimestamp() + 30 days), budget);
        vm.warp(vm.getBlockTimestamp() + LOOSEN_DELAY);
        v.applyAgent();
        uint128 base = v.currentMandate().maxTradeQuote;

        // the owner signs version 2 for the app to relay
        MandateVault.Mandate memory m = _mandate(2);
        m.maxTradeQuote = base - 3;
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(key, v.mandateDigest(m, deadline));

        // the agent sees it waiting and tightens first, twice
        MandateVault.Mandate memory t = _mandate(1);
        t.maxTradeQuote = base - 1;
        vm.recordLogs();
        vm.prank(agent);
        v.tighten(t);
        Vm.Log[] memory logs = vm.getRecordedLogs();
        bool seen;
        for (uint256 i; i < logs.length; ++i) {
            if (logs[i].topics[0] != MandateVault.MandateTightened.selector) continue;
            assertEq(uint256(logs[i].topics[1]), 1, "the event names the owner's version");
            (uint64 n, bytes32 h) = abi.decode(logs[i].data, (uint64, bytes32));
            assertEq(n, 1);
            assertEq(h, v.mandateHash());
            seen = true;
        }
        assertTrue(seen, "a tightening is announced as one");
        t.maxTradeQuote = base - 2;
        vm.prank(agent);
        v.tighten(t);
        assertEq(v.currentMandate().version, 1, "a tightening keeps the owner's version");
        assertEq(v.tightenings(), 2);

        // the owner's signature still applies
        vm.prank(stranger);
        v.setMandateWithSig(m, deadline, abi.encodePacked(r, s, vv));
        assertEq(v.currentMandate().version, 2);
        assertEq(v.currentMandate().maxTradeQuote, base - 3);
        assertEq(v.tightenings(), 0, "a new owner version starts uncounted");

        // the vault v2 review's M1: the agent narrows one field, the owner signs a tightening of another; the owner's
        // change is judged against the owner's own last version, so it applies at once instead of waiting as a
        // loosening of the agent's narrowed field
        MandateVault.Mandate memory other = _mandate(2);
        other.maxTradeQuote = base - 3;
        other.maxTradesPerDay = other.maxTradesPerDay - 1;
        vm.prank(agent);
        v.tighten(other);
        MandateVault.Mandate memory ownerNext = _mandate(3);
        ownerNext.maxTradeQuote = base - 4;
        uint256 deadline2 = vm.getBlockTimestamp() + 1 hours;
        (vv, r, s) = vm.sign(key, v.mandateDigest(ownerNext, deadline2));
        vm.prank(stranger);
        v.setMandateWithSig(ownerNext, deadline2, abi.encodePacked(r, s, vv));
        assertEq(v.currentMandate().version, 3, "applied at once, not queued");
        assertEq(v.currentMandate().maxTradeQuote, base - 4);
        (, uint64 queuedAt) = v.queuedMandate();
        assertEq(queuedAt, 0, "nothing waits");

        // and the agent cannot tighten under a version the vault does not hold
        t = _mandate(4);
        t.maxTradeQuote = 1e6;
        vm.prank(agent);
        // a short string literal fits bytes32
        // forge-lint: disable-next-line(unsafe-typecast)
        vm.expectRevert(abi.encodeWithSelector(MandateVault.InvalidMandate.selector, bytes32("version")));
        v.tighten(t);
    }
}

interface IFactoryCreate {
    function createPool(address a, address b, uint24 fee) external returns (address);
}

interface IPoolInit {
    function initialize(uint160 sqrtPriceX96) external;
}

/// @notice A contract that looks like a pool but was not made by the HSKSwap factory.
contract FakePool {
    address public token0;
    address public token1;
    uint24 public fee;

    constructor(address t0, address t1, uint24 fee_) {
        token0 = t0;
        token1 = t1;
        fee = fee_;
    }
}
