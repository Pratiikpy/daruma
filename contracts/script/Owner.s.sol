// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MandateVault} from "../src/MandateVault.sol";
import {ISwapRouter02, IV3Factory} from "../src/interfaces/IHskSwap.sol";
import {Networks} from "./Deploy.s.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {console} from "forge-std/Script.sol";

interface IWrappedNative {
    function deposit() external payable;
}

interface IQuoter {
    struct QuoteExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        uint24 fee;
        uint160 sqrtPriceLimitX96;
    }

    function factory() external view returns (address);

    function quoteExactInputSingle(QuoteExactInputSingleParams memory params)
        external
        returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate);
}

/// @notice The owner's own steps on a deployed vault, one call each, signed with DEPLOYER_KEY (the owner's key) from
///         the environment, or by the unlocked sender on a local fork. In the product the owner takes these steps in
///         the app with their own wallet; this script takes the same steps for an operator.
///
///         `appoint(vault, agent, days, budget)` queues the agent (a loosening: it waits the vault's delay);
///         `applyAgent(vault)` applies it once the delay has passed; `fund(vault, hskIn)` wraps `hskIn` of the
///         native token, buys USDT with it through the WHSK/USDT pool that quotes the most, at 99% of QuoterV2's quote,
///         and deposits exactly what it bought; `gas(to, amount)` sends the native token for an operator key's fees.
contract Owner is Networks {
    uint256 internal constant MIN_OUT_BPS = 9900;

    function quoter() internal view returns (address q) {
        if (block.chainid == 177) q = 0x603f70466fDdbE3F238220B9a74FFF419a2BbFDD;
        else if (block.chainid == 133) q = 0x73820d9eE5Bf1BfcD429580320FC7A374E8fa1cC;
        else revert("Owner: not HSK Chain mainnet or testnet");
        require(q.code.length > 0 && IQuoter(q).factory() == net().factory, "Owner: the quoter is not HSKSwap's");
    }

    function appoint(MandateVault vault, address agent, uint256 days_, uint128 budgetQuote) external {
        require(days_ >= 1 && days_ <= 365, "Owner: an agent's term is 1 to 365 days");
        address me = startBroadcast();
        require(vault.owner() == me, "Owner: the signer does not own this vault");
        // now plus at most a year: fits uint64
        // forge-lint: disable-next-line(unsafe-typecast)
        vault.queueAgent(agent, uint64(block.timestamp + days_ * 1 days), budgetQuote);
        vm.stopBroadcast();
        console.log("agent queued", agent);
    }

    function applyAgent(MandateVault vault) external {
        startBroadcast();
        vault.applyAgent();
        vm.stopBroadcast();
        console.log("agent", vault.agent());
    }

    /// @notice Wrap `hskIn` and buy USDT with it through whichever of HSKSwap's WHSK/USDT pools quotes the most for
    ///         it now, at 99% of that quote, then deposit exactly what was bought. The owner's funding swap is not the
    ///         vault's trade, so any pool the factory created may serve it; the vault's own listed pool can be too
    ///         thin (on testnet on 2026-12-01 it held 79.7 USDT, the 0.30% pool 26,390).
    function fund(MandateVault vault, uint256 hskIn) external {
        Net memory n = net();
        require(keccak256(bytes(n.pools[0].assetSymbol)) == keccak256("WHSK"), "Owner: funds come from wrapped HSK");
        address whsk = n.pools[0].asset;
        (uint24 fee, uint256 quoted) = bestPool(n, whsk, hskIn);
        address me = startBroadcast();
        require(vault.owner() == me, "Owner: the signer does not own this vault");
        uint256 before = IERC20(n.usdt).balanceOf(me);
        IWrappedNative(whsk).deposit{value: hskIn}();
        // exactly this swap's amount: HSKSwap's router lets any caller `pull` what a holder has approved to it
        IERC20(whsk).approve(n.router, hskIn);
        ISwapRouter02(n.router)
            .exactInputSingle(
                ISwapRouter02.ExactInputSingleParams(whsk, n.usdt, fee, me, hskIn, quoted * MIN_OUT_BPS / 10_000, 0)
            );
        uint256 bought = IERC20(n.usdt).balanceOf(me) - before;
        IERC20(n.usdt).approve(address(vault), bought);
        vault.deposit(n.usdt, bought);
        vm.stopBroadcast();
        console.log("through the pool with fee", fee);
        console.log("deposited", bought);
    }

    /// @dev HSKSwap's fee tiers, each asked of the factory and quoted by QuoterV2; a tier with no pool, or one whose
    ///      quote reverts (no liquidity), is skipped.
    function bestPool(Net memory n, address whsk, uint256 hskIn) internal returns (uint24 fee, uint256 quoted) {
        uint24[4] memory fees = [uint24(100), 500, 3000, 10_000];
        address q = quoter();
        for (uint256 i = 0; i < fees.length; i++) {
            if (IV3Factory(n.factory).getPool(whsk, n.usdt, fees[i]) == address(0)) continue;
            try IQuoter(q)
                .quoteExactInputSingle(IQuoter.QuoteExactInputSingleParams(whsk, n.usdt, hskIn, fees[i], 0)) returns (
                uint256 out, uint160, uint32, uint256
            ) {
                if (out > quoted) (fee, quoted) = (fees[i], out);
            } catch {}
        }
        require(quoted > 0, "Owner: no WHSK/USDT pool quotes this amount");
    }

    function gas(address to, uint256 amount) external {
        startBroadcast();
        payable(to).transfer(amount);
        vm.stopBroadcast();
        console.log("sent", to, amount);
    }
}
