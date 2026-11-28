// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {DecisionBook} from "../src/DecisionBook.sol";
import {MandateVault} from "../src/MandateVault.sol";
import {ReferenceFeed} from "../src/ReferenceFeed.sol";
import {ISwapRouter02} from "../src/interfaces/IHskSwap.sol";
import {IPoolOracle} from "../src/interfaces/IPoolOracle.sol";
import {Twap} from "../src/libraries/Twap.sol";
import {VaultForkBase} from "./VaultFork.base.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Test} from "forge-std/Test.sol";
import {console} from "forge-std/console.sol";

interface IRouterHelpers {
    function pull(address token, uint256 value) external payable;
    function sweepToken(address token, uint256 amountMinimum, address recipient) external payable;
}

/// @notice Everything the agent, a stranger and the market can do, in random order and amounts.
contract VaultHandler is Test {
    using Twap for IPoolOracle;

    MandateVault immutable vault;
    DecisionBook immutable book;
    ReferenceFeed immutable feed;
    IERC20 immutable usdt;
    IERC20 immutable whsk;
    ISwapRouter02 immutable router;
    address immutable pool;
    address immutable agent;
    address immutable keeper;
    address immutable stranger;
    uint256 nonce;

    // what the handler saw
    uint256 public buys;
    uint256 public refusedBuys;
    uint256 public largestBuy;
    uint256 public buysWhileBlocked;
    mapping(bytes4 => uint256) public refusalCount;
    bytes4[] public refusalKinds;

    function refusalKindCount() external view returns (uint256) {
        return refusalKinds.length;
    }

    constructor(
        MandateVault v,
        DecisionBook b,
        ReferenceFeed f,
        IERC20 u,
        IERC20 w,
        ISwapRouter02 r,
        address p,
        address a,
        address k,
        address s
    ) {
        vault = v;
        book = b;
        feed = f;
        usdt = u;
        whsk = w;
        router = r;
        pool = p;
        agent = a;
        keeper = k;
        stranger = s;
    }

    function _decideAndSwap(bool buy, uint256 amount) internal returns (bool ok) {
        MandateVault.Trade memory t;
        t.pool = pool;
        t.buy = buy;
        t.amountIn = amount;
        t.deadline = uint64(vm.getBlockTimestamp() + 60);
        (bool twapOk, int24 level) = IPoolOracle(pool).tryMeanTick(300, 0);
        if (!twapOk) return false;
        DecisionBook.Note memory n = DecisionBook.Note({
            pool: pool,
            above: buy, // WHSK is token0
            levelTick: buy ? level + 10 : level - 10,
            probBps: 6000,
            horizon: 1 hours,
            trade: true
        });
        bytes32 salt = keccak256(abi.encode("h", nonce++));
        bytes32 h = book.commitmentOf(n, salt, "x");
        bytes32 exec = vault.executionHashOf(t);
        vm.prank(agent);
        t.decisionId = book.commit(h, exec);
        vm.roll(vm.getBlockNumber() + 1);
        vm.warp(vm.getBlockTimestamp() + 2);
        book.reveal(t.decisionId, n, salt, "x");
        bool blocked = vault.entriesPaused() || vault.lossDay() == vault.day() || vault.ladderStep() == 3;
        vm.prank(agent);
        try vault.swap(t) {
            ok = true;
            if (buy) {
                buys++;
                if (amount > largestBuy) largestBuy = amount;
                if (blocked) buysWhileBlocked++;
            }
        } catch (bytes memory reason) {
            if (buy) {
                refusedBuys++;
                // the first four bytes of a revert are its selector; the length is checked on the same line
                // forge-lint: disable-next-line(unsafe-typecast)
                bytes4 sel = reason.length >= 4 ? bytes4(reason) : bytes4(0);
                if (refusalCount[sel] == 0) refusalKinds.push(sel);
                refusalCount[sel]++;
            }
        }
    }

    function agentBuy(uint256 seed) external {
        // mostly inside the 20 USDT cap of the cold-start tier, sometimes above it
        _decideAndSwap(true, 1e6 + (seed % 24e6));
    }

    function agentSell(uint256 seed) external {
        (uint256 qty,,,,) = vault.positions(address(whsk));
        if (qty == 0) return;
        _decideAndSwap(false, 1 + (seed % qty));
    }

    function marketMoves(uint256 seed) external {
        bool sellAsset = seed % 2 == 0;
        uint256 amount = sellAsset ? 1e18 + (seed % 40_000e18) : 1e6 + (seed % 3000e6);
        address tokenIn = sellAsset ? address(whsk) : address(usdt);
        address tokenOut = sellAsset ? address(usdt) : address(whsk);
        deal(tokenIn, stranger, amount);
        vm.startPrank(stranger);
        IERC20(tokenIn).approve(address(router), amount);
        try router.exactInputSingle(
            ISwapRouter02.ExactInputSingleParams({
                tokenIn: tokenIn,
                tokenOut: tokenOut,
                fee: 3000,
                recipient: stranger,
                amountIn: amount,
                amountOutMinimum: 0,
                sqrtPriceLimitX96: 0
            })
        ) {}
            catch {}
        vm.stopPrank();
    }

    function timePasses(uint256 seed) external {
        vm.warp(vm.getBlockTimestamp() + 30 + (seed % 3 hours));
        vm.roll(vm.getBlockNumber() + 1 + (seed % 2000));
        _keeperFollows();
    }

    function _keeperFollows() internal {
        (, int24 spot,,,,,) = IPoolOracle(pool).slot0();
        (int24 ref,,) = feed.read(pool);
        int256 step = int256(spot) - int256(ref);
        if (step > 400) step = 400;
        if (step < -400) step = -400;
        vm.prank(keeper);
        // the step is clamped to 400 ticks above, so the sum stays near the current reference
        // forge-lint: disable-next-line(unsafe-typecast)
        try feed.update(pool, int24(int256(ref) + step)) {} catch {}
    }

    function keeperFollows() external {
        _keeperFollows();
    }

    function strangerStops(uint256 seed) external {
        vm.prank(stranger);
        try vault.stopOut(address(whsk), 1 + (seed % 1e24)) {} catch {}
    }

    function strangerUsesRouterHelpers(uint256 seed) external {
        // the router's open helpers act on the caller's tokens and the router's own balance, never the vault's
        vm.startPrank(stranger);
        try IRouterHelpers(address(router)).sweepToken(address(usdt), 0, stranger) {} catch {}
        try IRouterHelpers(address(router)).sweepToken(address(whsk), 0, stranger) {} catch {}
        try IRouterHelpers(address(router)).pull(address(usdt), seed % 1e9) {} catch {}
        vm.stopPrank();
    }

    function strangerDonates(uint256 seed) external {
        uint256 amount = 1 + (seed % 1e18);
        deal(address(whsk), stranger, amount);
        vm.prank(stranger);
        require(whsk.transfer(address(vault), amount), "transfer");
        vault.reconcile(address(whsk));
    }

    function anyoneCheckpoints() external {
        vault.checkpoint();
    }
}

contract MandateVaultInvariantForkTest is VaultForkBase {
    VaultHandler handler;
    uint256 ownerUsdtStart;
    uint256 ownerWhskStart;

    function setUp() public override {
        super.setUp();
        handler = new VaultHandler(vault, book, feed, usdt, whsk, router, whskPool, agent, keeper, stranger);
        ownerUsdtStart = usdt.balanceOf(owner);
        ownerWhskStart = whsk.balanceOf(owner);
        targetContract(address(handler));
        // a fixed sender, so the fuzzer never asks the remote chain about random accounts (the public endpoint
        // rate-limits that, research/hsk/HSK_FACTS.md probe P7); what varies is the actions and their amounts
        targetSender(address(0xD0A1));
    }

    /// @notice The handler's buy path trades for real; without this the invariants could pass on refusals alone.
    function test_HandlerBuysForReal() public {
        handler.agentBuy(15e6);
        assertEq(handler.buys(), 1);
        assertEq(handler.refusedBuys(), 0);
    }

    /// @notice How much each run really traded, so a pass cannot hide a run in which every buy was refused.
    uint256 totalBuys;

    function afterInvariant() public {
        totalBuys += handler.buys();
        console.log("buys executed", handler.buys(), "buys refused", handler.refusedBuys());
        for (uint256 i; i < handler.refusalKindCount(); ++i) {
            bytes4 sel = handler.refusalKinds(i);
            console.logBytes4(sel);
            console.log("  times", handler.refusalCount(sel));
        }
    }

    /// @notice The router never holds an allowance from the vault outside a swap.
    /// forge-config: default.invariant.runs = 32
    /// forge-config: default.invariant.depth = 40
    function invariant_NoAllowanceLeft() public view {
        assertEq(usdt.allowance(address(vault), address(router)), 0);
        assertEq(whsk.allowance(address(vault), address(router)), 0);
    }

    /// @notice The day's totals never exceed the mandate's limits.
    /// forge-config: default.invariant.runs = 32
    /// forge-config: default.invariant.depth = 40
    function invariant_DailyLimitsHold() public view {
        MandateVault.Mandate memory m = vault.currentMandate();
        assertLe(vault.dayNotional(), m.dailyNotionalQuote);
        assertLe(vault.dayCost(), m.dailyCostQuote);
        assertLe(vault.dayTrades(), m.maxTradesPerDay);
        assertLe(vault.agentSpentQuote(), vault.agentBudgetQuote());
    }

    /// @notice No buy ever went through above the size cap, or while buying was blocked.
    /// forge-config: default.invariant.runs = 32
    /// forge-config: default.invariant.depth = 40
    function invariant_NoBuyAboveCapOrWhileBlocked() public view {
        uint256 cap = vault.currentMandate().maxTradeQuote * book.sizeTierBps() / 10_000;
        assertLe(handler.largestBuy(), cap);
        assertEq(handler.buysWhileBlocked(), 0);
    }

    /// @notice Nothing anyone but the owner does takes funds from the owner, and the book matches the balances
    ///         (a stranger's donation is booked by the reconcile that follows it).
    /// forge-config: default.invariant.runs = 32
    /// forge-config: default.invariant.depth = 40
    function invariant_BookAndOwnerSafe() public view {
        assertEq(usdt.balanceOf(owner), ownerUsdtStart);
        assertEq(whsk.balanceOf(owner), ownerWhskStart);
        assertEq(vault.bookBalance(address(usdt)), usdt.balanceOf(address(vault)));
        assertEq(vault.bookBalance(address(whsk)), whsk.balanceOf(address(vault)));
        (uint256 qty,,,,) = vault.positions(address(whsk));
        assertLe(qty, whsk.balanceOf(address(vault)));
    }
}
