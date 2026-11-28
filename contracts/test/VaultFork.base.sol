// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {DecisionBook} from "../src/DecisionBook.sol";
import {MandateVault} from "../src/MandateVault.sol";
import {ReferenceFeed} from "../src/ReferenceFeed.sol";
import {IDecisionBookForVault, IReferenceForVault, ISwapRouter02, IV3Factory} from "../src/interfaces/IHskSwap.sol";
import {IPoolOracle} from "../src/interfaces/IPoolOracle.sol";
import {Twap} from "../src/libraries/Twap.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Test} from "forge-std/Test.sol";

/// @notice A vault wired to the real HSKSwap contracts on a fork of HSK Chain mainnet at a pinned block, with an owner,
///         a guardian, an agent, a stranger, and helpers to commit, reveal and trade as the agent would.
interface IERC20Decimals {
    function decimals() external view returns (uint8);
}

abstract contract VaultForkBase is Test {
    using Twap for IPoolOracle;

    /// @notice One network's HSKSwap contracts and tokens.
    struct Net {
        string rpc;
        uint256 forkBlock;
        address router;
        address factory;
        address usdt;
        address whsk;
        address whskPool;
        address weth;
        address wethPool;
        address wbtc;
        address wbtcPool;
    }

    ISwapRouter02 router;
    IV3Factory factory;
    IERC20 usdt;
    IERC20 whsk;
    IERC20 weth;
    IERC20 wbtc;
    address whskPool;
    address wethPool;
    address wbtcPool;
    uint256 forkBlock;

    /// @notice HSK Chain mainnet (research/hsk/HSK_FACTS.md). A testnet suite overrides this.
    function _net() internal pure virtual returns (Net memory) {
        return Net({
            rpc: "hsk",
            forkBlock: 30_744_000,
            router: 0x2c16f75b95Cf1390c328aB70e2CEE7f4b80bD8F3,
            factory: 0x972cA9D1662F5e029cD18327D29026532E84c742,
            usdt: 0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029,
            whsk: 0xB210D2120d57b758EE163cFfb43e73728c471Cf1,
            whskPool: 0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC,
            weth: 0xefd4bC9afD210517803f293ABABd701CaeeCdfd0,
            wethPool: 0xb92b79ed6b370D5cFee2E14B1D0983C258304C16,
            wbtc: 0x6119CA49a79f5825C8B345F8d7aC36B272565b14,
            wbtcPool: 0xd9EA2cE468957Ba49cCC38C4758Ed6ecD561449A
        });
    }

    uint32 constant LOOSEN_DELAY = 1 hours;

    MandateVault vault;
    DecisionBook book;
    ReferenceFeed feed;
    address owner = makeAddr("owner");
    address guardian = makeAddr("guardian");
    address agent = makeAddr("agent");
    address keeper = makeAddr("keeper");
    address stranger = makeAddr("stranger");
    address whale = makeAddr("whale");
    uint256 saltCounter;
    uint64 baseExpiry;

    /// @notice Anything a network needs before the vault is built on it. Mainnet needs nothing.
    function _prepareNetwork() internal virtual {}

    function setUp() public virtual {
        Net memory n = _net();
        router = ISwapRouter02(n.router);
        factory = IV3Factory(n.factory);
        usdt = IERC20(n.usdt);
        whsk = IERC20(n.whsk);
        weth = IERC20(n.weth);
        wbtc = IERC20(n.wbtc);
        whskPool = n.whskPool;
        wethPool = n.wethPool;
        wbtcPool = n.wbtcPool;
        forkBlock = n.forkBlock;
        vm.createSelectFork(n.rpc, n.forkBlock);
        _prepareNetwork();
        baseExpiry = uint64(vm.getBlockTimestamp() + 30 days);
        feed = new ReferenceFeed(owner, keeper);
        _configureReference(whskPool);
        if (wethPool != address(0)) _configureReference(wethPool);
        if (wbtcPool != address(0)) _configureReference(wbtcPool);
        book = new DecisionBook(owner, feed, 20, 5000, [uint16(2000), 2500, 3000], [uint16(10_000), 7500, 2500]);
        vault = new MandateVault(
            owner,
            guardian,
            router,
            factory,
            usdt,
            IDecisionBookForVault(address(book)),
            IReferenceForVault(address(feed)),
            LOOSEN_DELAY,
            _mandate(1)
        );
        vm.prank(owner);
        book.bindVault(address(vault));

        _list(whskPool);
        uint128 budget = uint128(_usd(1000));
        vm.prank(owner);
        vault.queueAgent(agent, uint64(vm.getBlockTimestamp() + 30 days), budget);
        vm.warp(vm.getBlockTimestamp() + LOOSEN_DELAY);
        vault.applyAgent();

        deal(address(usdt), owner, _usd(1000));
        vm.startPrank(owner);
        usdt.approve(address(vault), type(uint256).max);
        vault.deposit(address(usdt), _usd(200));
        vm.stopPrank();
        _refreshReference(whskPool);
    }

    // ------------------------------------------------------------------------------------------------ setup helpers

    /// @notice `whole` units of the quote token, in its base units (USDT has 6 decimals on mainnet, 18 on testnet).
    function _usd(uint256 whole) internal view returns (uint256) {
        return whole * 10 ** IERC20Decimals(address(usdt)).decimals();
    }

    function _mandate(uint64 version) internal view returns (MandateVault.Mandate memory m) {
        m.version = version;
        m.expiry = baseExpiry;
        m.maxTradeQuote = uint128(_usd(40));
        m.dailyNotionalQuote = uint128(_usd(120));
        m.dailyCostQuote = uint128(_usd(5));
        m.maxTradesPerDay = 6;
        m.cooldown = 10 minutes;
        m.maxAssetBps = 6000;
        m.minCashBps = 3000;
        m.maxSlippageBps = 100;
        m.maxSpotTwapBps = 150;
        m.maxRefDevBps = 300;
        m.maxImpactBps = 100;
        m.dailyLossBps = 500;
        m.minTradeProbBps = 5500;
        m.stopLossBps = 300;
        m.trailingBps = 0;
        m.maxHolding = 0;
        m.takeProfitBps = 0;
        m.exitSlipBps = 100;
        m.twapWindow = 450; // inside what 240 observations cover at one per 2-second block
        m.heartbeatTimeout = 2 hours;
        m.closeOnHalt = true;
    }

    function _configureReference(address pool) internal {
        (, int24 spot,,,,,) = IPoolOracle(pool).slot0();
        vm.prank(owner);
        feed.configure(
            pool,
            ReferenceFeed.Config({
                enabled: true, maxStepTicks: 500, maxHourTicks: 2000, minInterval: 0, maxAge: 1 days
            }),
            spot
        );
    }

    /// @notice The keeper writes the pool's current spot as the world price (a stand-in for the exchanges).
    function _refreshReference(address pool) internal {
        (, int24 spot,,,,,) = IPoolOracle(pool).slot0();
        vm.prank(keeper);
        feed.update(pool, spot);
    }

    /// @notice The keeper walks the world price to the pool's spot as fast as the feed allows (500 ticks per
    ///         step, 2,000 per hour), the way a real keeper follows a real move. The agent keeps its heartbeat.
    function _followReference(address pool) internal {
        for (uint256 i; i < 64; ++i) {
            (, int24 spot,,,,,) = IPoolOracle(pool).slot0();
            (int24 ref,,) = feed.read(pool);
            int256 gap = int256(spot) - int256(ref);
            if (gap == 0) return;
            if (gap > 500) gap = 500;
            if (gap < -500) gap = -500;
            vm.warp(vm.getBlockTimestamp() + 15 minutes);
            vm.roll(vm.getBlockNumber() + 450);
            vm.prank(keeper);
            // the step is clamped to 500 ticks above, so the sum stays a valid tick
            // forge-lint: disable-next-line(unsafe-typecast)
            feed.update(pool, int24(int256(ref) + gap));
            if (vault.agent() != address(0)) {
                vm.prank(vault.agent());
                vault.heartbeat();
            }
        }
        revert("reference did not reach the spot");
    }

    function _list(address pool) internal {
        vm.prank(owner);
        vault.queuePool(pool, 0);
        vm.warp(vm.getBlockTimestamp() + LOOSEN_DELAY);
        vault.applyPool();
    }

    // ------------------------------------------------------------------------------------------------ agent helpers

    function _twap(address pool) internal view returns (int24) {
        (bool ok, int24 tick) = IPoolOracle(pool).tryMeanTick(300, 0);
        require(ok, "twap");
        return tick;
    }

    function _trade(address pool, bool buy, uint256 amountIn) internal view returns (MandateVault.Trade memory t) {
        t.pool = pool;
        t.buy = buy;
        t.amountIn = amountIn;
        t.minOut = 0;
        t.deadline = uint64(vm.getBlockTimestamp() + 60);
    }

    /// @notice Commit and reveal a decision that backs the trade, then move to the next block.
    function _decide(MandateVault.Trade memory t, uint16 probBps) internal returns (MandateVault.Trade memory) {
        bool assetIsToken0 = IPoolOracle(t.pool).token1() == address(usdt);
        bool above = assetIsToken0 ? t.buy : !t.buy;
        DecisionBook.Note memory n = DecisionBook.Note({
            pool: t.pool,
            above: above,
            // ten ticks past the price on the claim's hard side, as the book requires
            levelTick: above ? _twap(t.pool) + 10 : _twap(t.pool) - 10,
            probBps: probBps,
            horizon: 1 hours,
            trade: true
        });
        bytes32 salt = keccak256(abi.encode(saltCounter++));
        string memory text = "a decision";
        // the deadline is fixed before the hash, so the trade sent in the next block matches it
        t.deadline = uint64(vm.getBlockTimestamp() + 60);
        bytes32 exec = vault.executionHashOf(t);
        bytes32 h = book.commitmentOf(n, salt, text);
        vm.prank(agent);
        t.decisionId = book.commit(h, exec);
        vm.roll(vm.getBlockNumber() + 1);
        vm.warp(vm.getBlockTimestamp() + 2);
        book.reveal(t.decisionId, n, salt, text);
        return t;
    }

    function _swap(MandateVault.Trade memory t) internal returns (uint256) {
        vm.prank(agent);
        return vault.swap(t);
    }

    /// @notice A third party moves a pool by swapping into it directly through the router.
    function _push(address pool, bool sellAsset, uint256 amount) internal {
        IPoolOracle p = IPoolOracle(pool);
        address asset = p.token0() == address(usdt) ? p.token1() : p.token0();
        address tokenIn = sellAsset ? asset : address(usdt);
        address tokenOut = sellAsset ? address(usdt) : asset;
        deal(tokenIn, whale, amount);
        vm.startPrank(whale);
        IERC20(tokenIn).approve(address(router), amount);
        router.exactInputSingle(
            ISwapRouter02.ExactInputSingleParams({
                tokenIn: tokenIn,
                tokenOut: tokenOut,
                fee: p.fee(),
                recipient: whale,
                amountIn: amount,
                amountOutMinimum: 0,
                sqrtPriceLimitX96: 0
            })
        );
        vm.stopPrank();
    }

    function _assertBookMatches() internal view {
        assertEq(vault.bookBalance(address(usdt)), usdt.balanceOf(address(vault)), "USDT book");
        assertEq(vault.bookBalance(address(whsk)), whsk.balanceOf(address(vault)), "WHSK book");
        assertEq(usdt.allowance(address(vault), address(router)), 0, "USDT allowance left");
        assertEq(whsk.allowance(address(vault), address(router)), 0, "WHSK allowance left");
    }
}
