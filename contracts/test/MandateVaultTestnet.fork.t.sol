// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MandateVault} from "../src/MandateVault.sol";
import {IPoolOracle} from "../src/interfaces/IPoolOracle.sol";
import {VaultForkBase} from "./VaultFork.base.sol";

/// @notice The vault on a fork of HSK Chain testnet, where USDT has 18 decimals and is token0 of the pool, the
///         opposite of mainnet. Every amount comes from the token's own decimals, so the arithmetic is tested on
///         both orders and both scales.
interface IPoolGrow {
    function increaseObservationCardinalityNext(uint16 next) external;
}

contract MandateVaultTestnetForkTest is VaultForkBase {
    /// @notice The testnet pool keeps 64 observations, about two minutes of history at one per block: too little
    ///         for the vault, which needs its whole TWAP window covered. Anyone may lengthen a pool's history; here it
    ///         is raised to 240, as on mainnet, and filled by trading across blocks. The deployment does the same.
    function _prepareNetwork() internal override {
        IPoolGrow(whskPool).increaseObservationCardinalityNext(240);
        for (uint256 i; i < 80; ++i) {
            vm.roll(vm.getBlockNumber() + 10);
            vm.warp(vm.getBlockTimestamp() + 20);
            // trades of about equal value each way (1 WHSK is about 54 testnet USDT), each large enough to change the
            // tick, since a pool writes an observation only when its tick changes
            _push(whskPool, i % 2 == 0, i % 2 == 0 ? 1e18 : 54e18);
        }
        // then a quiet window, so the TWAP the vault reads is the price the trades left
        vm.roll(vm.getBlockNumber() + 300);
        vm.warp(vm.getBlockTimestamp() + 600);
        (,,, uint16 cardinality,,,) = IPoolOracle(whskPool).slot0();
        assertEq(cardinality, 240, "the pool's history was lengthened");
    }

    /// HSKSwap on testnet (research/hsk/HSK_FACTS.md). The 0.05% WHSK/USDT pool is the one listed; the 0.30% pool
    /// keeps 16 observations and serves as the short-history pool that must be refused.
    function _net() internal pure override returns (Net memory) {
        return Net({
            rpc: "hsk_testnet",
            forkBlock: 36_326_000,
            router: 0xa6914E66690c6794244B5f66a09eAEbf66254237,
            factory: 0x2dC2c21D1049F786C535bF9d45F999dB5474f3A0,
            usdt: 0x98B6173A8B7DFc52ce8bc88f1184a918A1CCaa4F,
            whsk: 0xCA8aAceEC5Db1e91B9Ed3a344bA026c4a2B3ebF6,
            whskPool: 0xff2b7E501C870980Bf5641B4a70D0F9fb0f6f6ab,
            weth: address(0),
            wethPool: address(0),
            wbtc: address(0),
            wbtcPool: address(0)
        });
    }

    function test_UsdtIsToken0With18Decimals() public view {
        assertEq(IPoolOracle(whskPool).token0(), address(usdt));
        assertEq(_usd(1), 1e18);
    }

    function test_BuyThenSellOnTestnet() public {
        uint256 got = _swap(_decide(_trade(whskPool, true, _usd(20)), 6000));
        assertGt(got, 0);
        (uint256 qty, uint256 cost,,,) = vault.positions(address(whsk));
        assertEq(qty, got);
        assertEq(cost, _usd(20));
        _assertBookMatches();
        uint256 back = _swap(_decide(_trade(whskPool, false, got), 6000));
        assertGt(back, _usd(19), "a round trip at 0.05% costs about 0.1%");
        _assertBookMatches();
    }

    function test_ClaimDirectionFollowsTokenOrder() public {
        // WHSK is token1 here: a buy needs a claim that the tick falls (WHSK dearer means fewer WHSK per USDT)
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, _usd(20)), 6000);
        _swap(t);
    }

    function test_SizeCapInEighteenDecimals() public {
        MandateVault.Trade memory t = _decide(_trade(whskPool, true, _usd(21)), 6000);
        bytes memory expected = abi.encodeWithSelector(MandateVault.TradeTooLarge.selector, _usd(21), _usd(20));
        vm.prank(agent);
        vm.expectRevert(expected);
        vault.swap(t);
    }

    function test_ShortHistoryPoolRefused() public {
        address shortPool = 0xc076FB478b77633736738579c7f48D2539604a50;
        (,,, uint16 cardinality,,,) = IPoolOracle(shortPool).slot0();
        assertLt(cardinality, vault.MIN_CARDINALITY());
        vm.prank(owner);
        vm.expectRevert();
        vault.queuePool(shortPool, 0);
    }
}
