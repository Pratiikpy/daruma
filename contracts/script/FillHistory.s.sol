// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ISwapRouter02} from "../src/interfaces/IHskSwap.sol";
import {IPoolOracle} from "../src/interfaces/IPoolOracle.sol";
import {Networks} from "./Deploy.s.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {console} from "forge-std/Script.sol";

interface IWrapped {
    function deposit() external payable;
}

interface IQuoterFactory {
    function factory() external view returns (address);
}

interface IQuoterV2 {
    struct QuoteExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }

    function quoteExactInputSingle(QuoteExactInputSingleParams memory params)
        external
        returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate);
}

/// @notice Testnet only. A V3 pool takes the longer history `increaseObservationCardinalityNext` reserved only when
///         its write index wraps the current ring, and it writes at most one observation per block with a trade, so a
///         quiet testnet pool can sit below the vault's minimum for weeks. This makes `swaps` small real round trips,
///         one swap per transaction so each lands in its own block: `amountIn` of the wrapped native token sold for USDT,
///         then all that USDT bought back, each with a minimum of 99% of QuoterV2's quote. Every observation they write
///         is the pool's true price at that block; nothing is invented. Mainnet's pools already hold 240 observations,
///         and this refuses to run there.
contract FillHistory is Networks {
    address internal constant TESTNET_QUOTER = 0x73820d9eE5Bf1BfcD429580320FC7A374E8fa1cC;
    uint256 internal constant MIN_OUT_BPS = 9900;

    function run(address pool, uint256 swaps, uint256 amountIn) external {
        require(block.chainid == 133, "FillHistory: testnet only; mainnet pools already hold 240 observations");
        Net memory n = net();
        address asset;
        for (uint256 i = 0; i < n.pools.length; i++) {
            if (n.pools[i].pool == pool) asset = n.pools[i].asset;
        }
        require(asset != address(0), "FillHistory: the pool is not in this network's table");
        require(TESTNET_QUOTER.code.length > 0, "FillHistory: the quoter has no code");
        require(IQuoterFactory(TESTNET_QUOTER).factory() == n.factory, "FillHistory: the quoter is not HSKSwap's");
        uint24 fee = IPoolOracle(pool).fee();
        // the signer, whichever way it signs: it holds what is swapped and receives every output
        address me = startBroadcast();
        // no allowance left over from an earlier run that stopped between an approval and its swap
        if (IERC20(asset).allowance(me, n.router) != 0) IERC20(asset).approve(n.router, 0);
        if (IERC20(n.usdt).allowance(me, n.router) != 0) IERC20(n.usdt).approve(n.router, 0);
        IWrapped(asset).deposit{value: amountIn}();
        vm.stopBroadcast();
        // only what these swaps produce is swapped back: the signer's other USDT and WHSK are never touched
        uint256 usdtBefore = IERC20(n.usdt).balanceOf(me);
        uint256 assetBefore = IERC20(asset).balanceOf(me) - amountIn;
        for (uint256 i = 0; i < swaps; i++) {
            bool sell = i % 2 == 0;
            (address tin, address tout) = sell ? (asset, n.usdt) : (n.usdt, asset);
            uint256 amount = sell
                ? _min(IERC20(asset).balanceOf(me) - assetBefore, amountIn)
                : IERC20(n.usdt).balanceOf(me) - usdtBefore;
            require(amount > 0, "FillHistory: nothing of this run's left to swap");
            (uint256 quoted,,,) = IQuoterV2(TESTNET_QUOTER)
                .quoteExactInputSingle(IQuoterV2.QuoteExactInputSingleParams(tin, tout, amount, fee, 0));
            startBroadcast();
            // exactly this swap's amount: HSKSwap's router lets any caller `pull` what a holder has approved to it
            IERC20(tin).approve(n.router, amount);
            ISwapRouter02(n.router)
                .exactInputSingle(
                    ISwapRouter02.ExactInputSingleParams(tin, tout, fee, me, amount, quoted * MIN_OUT_BPS / 10_000, 0)
                );
            vm.stopBroadcast();
        }
        (,, uint16 index, uint16 cardinality, uint16 next,,) = IPoolOracle(pool).slot0();
        console.log("history", index, cardinality, next);
    }

    function _min(uint256 a, uint256 b) private pure returns (uint256) {
        return a < b ? a : b;
    }
}
