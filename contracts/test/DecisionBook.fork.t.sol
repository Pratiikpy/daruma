// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {DecisionBook} from "../src/DecisionBook.sol";
import {ReferenceFeed} from "../src/ReferenceFeed.sol";
import {IPoolOracle} from "../src/interfaces/IPoolOracle.sol";
import {VaultStandIn} from "./DecisionBook.t.sol";
import {Test} from "forge-std/Test.sol";

/// @notice A decision committed, revealed and settled against the real HSKSwap WHSK/USDT 0.30% pool, on a fork of
///         HSK Chain mainnet at a pinned block.
contract DecisionBookForkTest is Test {
    /// HSKSwap WHSK/USDT 0.30% on mainnet (research/hsk/HSK_FACTS.md)
    IPoolOracle constant POOL = IPoolOracle(0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC);
    address constant WHSK = 0xB210D2120d57b758EE163cFfb43e73728c471Cf1;
    address constant USDT = 0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029;
    uint256 constant FORK_BLOCK = 30_744_000;

    DecisionBook book;
    ReferenceFeed feed;
    VaultStandIn vault;
    address owner = makeAddr("owner");
    address agent = makeAddr("agent");
    address keeper = makeAddr("keeper");

    function setUp() public {
        vm.createSelectFork("hsk", FORK_BLOCK);
        feed = new ReferenceFeed(owner, keeper);
        (, int24 spot,,,,,) = POOL.slot0();
        vm.prank(owner);
        feed.configure(
            address(POOL),
            ReferenceFeed.Config({enabled: true, maxStepTicks: 100, maxHourTicks: 400, minInterval: 30, maxAge: 900}),
            spot
        );
        book = new DecisionBook(owner, feed, 20, 5000, [uint16(2000), 2500, 3000], [uint16(10_000), 7500, 2500]);
        vault = new VaultStandIn(agent);
        vault.setBook(book);
        vm.prank(owner);
        book.bindVault(address(vault));
    }

    /// @notice The pool is the one the facts file names: WHSK and USDT at 0.30%.
    function test_ThePoolIsWhskUsdt() public view {
        assertEq(POOL.token0(), WHSK);
        assertEq(POOL.token1(), USDT);
        assertEq(POOL.fee(), 3000);
    }

    /// @notice An independent mean tick from the pool's raw cumulatives, rounded toward negative infinity.
    function _independentMean(uint32 window, uint32 endAgo) internal view returns (int24) {
        uint32[] memory ago = new uint32[](2);
        ago[0] = endAgo + window;
        ago[1] = endAgo;
        (int56[] memory c,) = POOL.observe(ago);
        int256 delta = int256(c[1]) - int256(c[0]);
        int256 mean = delta / int256(uint256(window));
        if (delta < 0 && delta % int256(uint256(window)) != 0) mean -= 1;
        // a mean of int24 ticks fits int24
        // forge-lint: disable-next-line(unsafe-typecast)
        return int24(mean);
    }

    function test_CommitRevealSettleOnTheRealPool() public {
        // ten ticks above the price: the book refuses a claim the price standing still would make true
        int24 level = _independentMean(300, 0) + 10;
        DecisionBook.Note memory n = DecisionBook.Note({
            pool: address(POOL), above: true, levelTick: level, probBps: 5500, horizon: 1 hours, trade: false
        });
        bytes32 salt = keccak256("fork salt");
        string memory text = "I put 55% on WHSK being above where it is now, in one hour.";
        bytes32 commitHash = book.commitmentOf(n, salt, text);
        vm.prank(agent);
        uint256 id = book.commit(commitHash, bytes32(0));
        uint256 committedAt = vm.getBlockTimestamp();

        vm.roll(vm.getBlockNumber() + 1);
        vm.warp(vm.getBlockTimestamp() + 2);
        book.reveal(id, n, salt, text);
        assertEq(book.decision(id).commitTick, _independentMean(300, 2), "commit-time average from the real pool");

        vm.roll(vm.getBlockNumber() + 1800);
        vm.warp(committedAt + 1 hours + 60);
        book.settle(id);
        DecisionBook.Decision memory d = book.decision(id);
        assertEq(d.poolTick, _independentMean(600, 60), "settled on the real pool's average at the horizon");
        assertFalse(d.late);
        assertEq(d.poolOutcome, d.poolTick >= level);
        uint256 diff = d.poolOutcome ? 4500 : 5500;
        assertEq(d.squaredErrorBps2, diff * diff);
        (uint256 brier, uint256 covered,) = book.calibration();
        assertEq(covered, 1);
        assertEq(brier, diff * diff / 10_000);
    }
}
