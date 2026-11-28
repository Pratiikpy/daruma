// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {DecisionBook} from "../src/DecisionBook.sol";
import {MandateVault} from "../src/MandateVault.sol";
import {ReferenceFeed} from "../src/ReferenceFeed.sol";
import {IDecisionBookForVault, IReferenceForVault, ISwapRouter02, IV3Factory} from "../src/interfaces/IHskSwap.sol";
import {IPoolOracle} from "../src/interfaces/IPoolOracle.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Script, console} from "forge-std/Script.sol";

interface ITokenMeta {
    function decimals() external view returns (uint8);

    function symbol() external view returns (string memory);
}

interface IPoolHistory {
    function increaseObservationCardinalityNext(uint16 observationCardinalityNext) external;
}

/// @notice HSKSwap's addresses per network, every one checked against the chain before it is used: an address with no
///         code, a router that does not name the factory, a pool the factory did not create, or a token whose symbol
///         or decimals differ from the table stops the script. Any chain id but 177 and 133 is refused, so a network
///         can only ever be given its own addresses (research/hsk/HSK_FACTS.md).
abstract contract Networks is Script {
    /// @notice The vault prices from the pool's average over the mandate's window; this many observations keep it
    ///         answering at two-second blocks with room to spare (the mainnet pools already hold 240).
    uint16 internal constant HISTORY = 240;

    struct PoolEntry {
        address pool;
        address asset;
        string assetSymbol;
        uint8 assetDecimals;
    }

    struct Net {
        address router;
        address factory;
        address usdt;
        uint8 usdtDecimals;
        PoolEntry[] pools;
    }

    function net() internal view returns (Net memory n) {
        if (block.chainid == 177) {
            n.router = 0x2c16f75b95Cf1390c328aB70e2CEE7f4b80bD8F3;
            n.factory = 0x972cA9D1662F5e029cD18327D29026532E84c742;
            n.usdt = 0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029;
            n.usdtDecimals = 6;
            n.pools = new PoolEntry[](3);
            n.pools[0] = PoolEntry(
                0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC, 0xB210D2120d57b758EE163cFfb43e73728c471Cf1, "WHSK", 18
            );
            n.pools[1] = PoolEntry(
                0xb92b79ed6b370D5cFee2E14B1D0983C258304C16, 0xefd4bC9afD210517803f293ABABd701CaeeCdfd0, "WETH", 18
            );
            n.pools[2] = PoolEntry(
                0xd9EA2cE468957Ba49cCC38C4758Ed6ecD561449A, 0x6119CA49a79f5825C8B345F8d7aC36B272565b14, "WBTC", 8
            );
        } else if (block.chainid == 133) {
            n.router = 0xa6914E66690c6794244B5f66a09eAEbf66254237;
            n.factory = 0x2dC2c21D1049F786C535bF9d45F999dB5474f3A0;
            n.usdt = 0x98B6173A8B7DFc52ce8bc88f1184a918A1CCaa4F;
            n.usdtDecimals = 18;
            // testnet has no WETH/USDT or WBTC/USDT pool with liquidity (subgraph, 2026-11-28): WHSK/USDT only
            n.pools = new PoolEntry[](1);
            n.pools[0] = PoolEntry(
                0xff2b7E501C870980Bf5641B4a70D0F9fb0f6f6ab, 0xCA8aAceEC5Db1e91B9Ed3a344bA026c4a2B3ebF6, "WHSK", 18
            );
        } else {
            revert("Deploy: not HSK Chain mainnet (177) or testnet (133)");
        }
        check(n);
    }

    function check(Net memory n) internal view {
        require(n.router.code.length > 0 && n.factory.code.length > 0, "Deploy: router or factory has no code");
        require(ISwapRouter02(n.router).factory() == n.factory, "Deploy: the router does not point at the factory");
        requireToken(n.usdt, "USDT", n.usdtDecimals);
        for (uint256 i = 0; i < n.pools.length; i++) {
            PoolEntry memory e = n.pools[i];
            require(e.pool.code.length > 0, "Deploy: a pool has no code");
            requireToken(e.asset, e.assetSymbol, e.assetDecimals);
            IPoolOracle p = IPoolOracle(e.pool);
            (address t0, address t1) = (p.token0(), p.token1());
            require(
                (t0 == e.asset && t1 == n.usdt) || (t0 == n.usdt && t1 == e.asset),
                "Deploy: a pool's tokens are not its asset and USDT"
            );
            require(IV3Factory(n.factory).getPool(t0, t1, p.fee()) == e.pool, "Deploy: pool not from the factory");
        }
    }

    function requireToken(address token, string memory symbol, uint8 decimals) internal view {
        require(token.code.length > 0, "Deploy: a token has no code");
        require(
            keccak256(bytes(ITokenMeta(token).symbol())) == keccak256(bytes(symbol)),
            "Deploy: a token's symbol differs from the table"
        );
        require(ITokenMeta(token).decimals() == decimals, "Deploy: a token's decimals differ from the table");
    }

    /// @notice Whether the pool's history covers `window` seconds back from now: what the vault's TWAP reads.
    function historyCovers(address pool, uint32 window) internal view returns (bool) {
        uint32[] memory ago = new uint32[](2);
        ago[0] = window;
        try IPoolOracle(pool).observe(ago) returns (int56[] memory, uint160[] memory) {
            return true;
        } catch {
            return false;
        }
    }

    /// @notice Whether the vault would accept the pool's history now: the observations actually written (not the
    ///         longer history reserved for later), against the vault's minimum and its TWAP window at two-second blocks.
    function historyReady(MandateVault vault, address pool) internal view returns (bool) {
        (,,, uint16 cardinality,,,) = IPoolOracle(pool).slot0();
        return cardinality >= vault.MIN_CARDINALITY() && uint256(cardinality) * 2 >= vault.currentMandate().twapWindow;
    }

    /// @notice The feed's bounds for every pool, and its starting reference: the pool's mean over `window`.
    function configureFeed(ReferenceFeed feed, address pool, uint32 window) internal {
        feed.configure(
            pool,
            ReferenceFeed.Config({
                enabled: true, maxStepTicks: 500, maxHourTicks: 2000, minInterval: 0, maxAge: 1 days
            }),
            meanTick(pool, window)
        );
    }

    /// @notice Lengthen a pool's history to `HISTORY` observations when it holds fewer. Anyone may; the caller pays
    ///         for the new slots once. New slots fill as the pool trades: nothing here writes price history.
    function lengthenHistory(address pool) internal {
        (,,,, uint16 next,,) = IPoolOracle(pool).slot0();
        if (next < HISTORY) {
            IPoolHistory(pool).increaseObservationCardinalityNext(HISTORY);
            console.log("history lengthened", pool, HISTORY);
        }
    }

    /// @notice The broadcast is signed with DEPLOYER_KEY when it is set (read from the environment, never the command
    ///         line; a value that is not a key stops the script rather than falling back), and by the unlocked sender
    ///         otherwise (a local fork). Returns the address that signs.
    function startBroadcast() internal returns (address signer) {
        if (vm.envExists("DEPLOYER_KEY")) {
            uint256 key = vm.envUint("DEPLOYER_KEY");
            vm.startBroadcast(key);
            return vm.addr(key);
        }
        vm.startBroadcast();
        (, signer,) = vm.readCallers();
    }

    /// @notice The pool's mean tick over `window` seconds: a starting reference no single trade can set.
    function meanTick(address pool, uint32 window) internal view returns (int24) {
        uint32[] memory ago = new uint32[](2);
        ago[0] = window;
        (int56[] memory cum,) = IPoolOracle(pool).observe(ago);
        int56 delta = cum[1] - cum[0];
        // a signed window fits int56; the mean of int24 ticks is an int24
        // forge-lint: disable-next-line(unsafe-typecast)
        int56 mean = delta / int56(uint56(window));
        if (delta < 0 && delta % int56(uint56(window)) != 0) mean--;
        // forge-lint: disable-next-line(unsafe-typecast)
        return int24(mean);
    }
}

/// @notice Deploys Daruma's contracts for one owner on HSK Chain mainnet (177) or testnet (133), and on a local fork of
///         either (its chain id is the forked one). The broadcaster is the owner.
///
///         Environment: GUARDIAN, KEEPER (addresses, distinct from the owner); LOOSEN_DELAY (seconds, default 3600);
///         MANDATE_DAYS (default 30); DEPLOYER_KEY (optional). The feed is configured for every pool in the table and
///         the first pool is queued; it is applied once the loosening delay has passed (`applyPool`, callable by
///         anyone). The vault holds one pending pool at a time, so the others are listed in turn by `ListPool.s.sol`
///         (`daruma_core.deploy` runs the sequence). The agent is the owner's separate step (`queueAgent`).
contract Deploy is Networks {
    /// @notice A conservative first mandate, in the quote token's own units; the owner tightens or loosens it later.
    function initialMandate(uint8 decimals, uint64 expiry) internal pure returns (MandateVault.Mandate memory m) {
        uint128 usd = uint128(10 ** decimals);
        m.version = 1;
        m.expiry = expiry;
        m.maxTradeQuote = 20 * usd;
        m.dailyNotionalQuote = 100 * usd;
        m.dailyCostQuote = 2 * usd;
        m.maxTradesPerDay = 10;
        m.cooldown = 10 minutes;
        m.maxAssetBps = 6000;
        m.minCashBps = 3000;
        m.maxSlippageBps = 100;
        m.maxSpotTwapBps = 150;
        m.maxRefDevBps = 300;
        m.maxImpactBps = 100;
        m.dailyLossBps = 500;
        m.minTradeProbBps = 5500;
        m.stopLossBps = 500;
        m.trailingBps = 0;
        m.maxHolding = 0;
        m.takeProfitBps = 0;
        m.exitSlipBps = 100;
        m.twapWindow = 450;
        m.heartbeatTimeout = 2 hours;
        m.closeOnHalt = true;
    }

    function run() external returns (ReferenceFeed feed, DecisionBook book, MandateVault vault) {
        Net memory n = net();
        address guardian = vm.envAddress("GUARDIAN");
        address keeper = vm.envAddress("KEEPER");
        uint256 delayIn = vm.envOr("LOOSEN_DELAY", uint256(3600));
        uint256 days_ = vm.envOr("MANDATE_DAYS", uint256(30));
        require(delayIn <= 30 days && days_ >= 1 && days_ <= 365, "Deploy: delay up to 30 days, mandate 1 to 365 days");
        // at most 30 days in seconds: fits uint32
        // forge-lint: disable-next-line(unsafe-typecast)
        uint32 delay = uint32(delayIn);
        // now plus at most a year: fits uint64
        // forge-lint: disable-next-line(unsafe-typecast)
        uint64 expiry = uint64(block.timestamp + days_ * 1 days);
        MandateVault.Mandate memory mandate = initialMandate(n.usdtDecimals, expiry);
        require(historyCovers(n.pools[0].pool, mandate.twapWindow), "Deploy: the first pool's history is too short");

        address owner = startBroadcast();
        require(owner != guardian && owner != keeper && guardian != keeper, "Deploy: owner, guardian, keeper distinct");
        feed = new ReferenceFeed(owner, keeper);
        book = new DecisionBook(owner, feed, 20, 5000, [uint16(2000), 2500, 3000], [uint16(10_000), 7500, 2500]);
        vault = new MandateVault(
            owner,
            guardian,
            ISwapRouter02(n.router),
            IV3Factory(n.factory),
            IERC20(n.usdt),
            IDecisionBookForVault(address(book)),
            IReferenceForVault(address(feed)),
            delay,
            mandate
        );
        book.bindVault(address(vault));
        for (uint256 i = 0; i < n.pools.length; i++) {
            address pool = n.pools[i].pool;
            lengthenHistory(pool);
            // a pool whose history does not cover the window yet is configured when it is listed (ListPool.s.sol),
            // from its average then: never from a spot price one trade can set
            if (historyCovers(pool, mandate.twapWindow)) configureFeed(feed, pool, mandate.twapWindow);
        }
        // the deploy tool lists every pool itself after checking the deployed code (QUEUE_FIRST=0); a plain run
        // queues the first pool here when the vault would take its history
        if (vm.envOr("QUEUE_FIRST", true) && historyReady(vault, n.pools[0].pool)) vault.queuePool(n.pools[0].pool, 0);
        vm.stopBroadcast();

        console.log("chain", block.chainid);
        console.log("router", n.router);
        console.log("factory", n.factory);
        console.log("usdt", n.usdt);
        console.log("feed", address(feed));
        console.log("book", address(book));
        console.log("vault", address(vault));
        console.log("pool", n.pools[0].pool);
        for (uint256 i = 0; i < n.pools.length; i++) {
            console.log("table", n.pools[i].pool);
        }
    }
}
