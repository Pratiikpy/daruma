// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {DecisionBook} from "../src/DecisionBook.sol";
import {MandateVault} from "../src/MandateVault.sol";
import {ReferenceFeed} from "../src/ReferenceFeed.sol";
import {IDecisionBookForVault, IReferenceForVault, ISwapRouter02, IV3Factory} from "../src/interfaces/IHskSwap.sol";
import {IPoolOracle} from "../src/interfaces/IPoolOracle.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Script, console} from "forge-std/Script.sol";

interface IDecimals {
    function decimals() external view returns (uint8);
}

/// @notice Deploys Daruma's contracts for one owner on HSK Chain mainnet (177) or testnet (133), and on a local fork
///         of either (its chain id is the forked one). The broadcaster is the owner. Every HSKSwap address comes from
///         the table below and is checked against the chain before anything is deployed: a wrong network, a router
///         that does not point at the factory, or a pool the factory did not create stops the script.
///
///         Environment: GUARDIAN, KEEPER (addresses, distinct from the owner); LOOSEN_DELAY (seconds, default 3600);
///         MANDATE_DAYS (default 30). The pool is queued for listing; it is applied once the loosening delay has
///         passed (`applyPool`, callable by anyone), as is the agent (`queueAgent` is the owner's separate step).
contract Deploy is Script {
    struct Net {
        address router;
        address factory;
        address usdt;
        address pool;
    }

    function net() internal view returns (Net memory n) {
        if (block.chainid == 177) {
            n = Net({
                router: 0x2c16f75b95Cf1390c328aB70e2CEE7f4b80bD8F3,
                factory: 0x972cA9D1662F5e029cD18327D29026532E84c742,
                usdt: 0xF1B50eD67A9e2CC94Ad3c477779E2d4cBfFf9029,
                pool: 0x4ff515761864e7838B0AdB8b5b2B8B7A068905dC
            });
        } else if (block.chainid == 133) {
            n = Net({
                router: 0xa6914E66690c6794244B5f66a09eAEbf66254237,
                factory: 0x2dC2c21D1049F786C535bF9d45F999dB5474f3A0,
                usdt: 0x98B6173A8B7DFc52ce8bc88f1184a918A1CCaa4F,
                pool: 0xff2b7E501C870980Bf5641B4a70D0F9fb0f6f6ab
            });
        } else {
            revert("Deploy: not HSK Chain mainnet (177) or testnet (133)");
        }
        require(ISwapRouter02(n.router).factory() == n.factory, "Deploy: the router does not point at the factory");
        IPoolOracle p = IPoolOracle(n.pool);
        require(
            IV3Factory(n.factory).getPool(p.token0(), p.token1(), p.fee()) == n.pool,
            "Deploy: pool not from the factory"
        );
    }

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
        uint8 decimals = IDecimals(n.usdt).decimals();

        vm.startBroadcast();
        address owner = msg.sender;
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
            initialMandate(decimals, expiry)
        );
        book.bindVault(address(vault));
        (, int24 spot,,,,,) = IPoolOracle(n.pool).slot0();
        feed.configure(
            n.pool,
            ReferenceFeed.Config({
                enabled: true, maxStepTicks: 500, maxHourTicks: 2000, minInterval: 0, maxAge: 1 days
            }),
            spot
        );
        vault.queuePool(n.pool, 0);
        vm.stopBroadcast();

        console.log("chain", block.chainid);
        console.log("feed", address(feed));
        console.log("book", address(book));
        console.log("vault", address(vault));
        console.log("pool", n.pool);
    }
}
