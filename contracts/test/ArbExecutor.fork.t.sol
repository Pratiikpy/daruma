// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ArbExecutor, IVaultForArb} from "../src/ArbExecutor.sol";
import {MandateVault} from "../src/MandateVault.sol";
import {VaultForkBase} from "./VaultFork.base.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

/// @notice A pair that answers like a real one for the right tokens but belongs to no approved factory.
contract FakePair {
    address public token0;
    address public token1;

    constructor(address a, address b) {
        (token0, token1) = (a, b);
    }

    function fee() external pure returns (uint24) {
        return 3000;
    }

    function stable() external pure returns (bool) {
        return false;
    }
}

/// @notice AR3 (PRD T3) on a fork of HSK Chain mainnet: the executor against the real HSKSwap pool, HyperIndex and
///         WoofSwap, for a vault built by the same base the vault's own tests use. A gap is opened by a whale's trade,
///         as a real one opens; a profitable arbitrage pays the vault and leaves the executor holding nothing; every
///         other case reverts.
contract ArbExecutorForkTest is VaultForkBase {
    address constant HYPER_FACTORY = 0x09ee9eCc6E2B458508E05Da7f90E324AE54620D2;
    address constant HYPER_PAIR = 0xF8365695ccC4FCa53241d7d42BbDc3b2e7d43AE4;
    address constant WOOF_FACTORY = 0x40d7C438Cc61D97597284994379166Ad571c27c4;
    address constant WOOF_PAIR = 0x340bDfC78724B3C4E28385462D9A36d469ad047B;

    ArbExecutor arbx;

    function setUp() public override {
        super.setUp();
        arbx = new ArbExecutor(IVaultForArb(address(vault)));
        vm.startPrank(owner);
        arbx.setFactory(HYPER_FACTORY, ArbExecutor.Kind.UniV2, 30);
        arbx.setFactory(WOOF_FACTORY, ArbExecutor.Kind.Solidly, 0);
        vm.stopPrank();
    }

    function _v3() internal view returns (ArbExecutor.Leg memory) {
        return ArbExecutor.Leg(ArbExecutor.Kind.V3, whskPool);
    }

    function _hyper() internal pure returns (ArbExecutor.Leg memory) {
        return ArbExecutor.Leg(ArbExecutor.Kind.UniV2, HYPER_PAIR);
    }

    function _woof() internal pure returns (ArbExecutor.Leg memory) {
        return ArbExecutor.Leg(ArbExecutor.Kind.Solidly, WOOF_PAIR);
    }

    function _factory(ArbExecutor.Leg memory l) internal pure returns (address) {
        return l.kind == ArbExecutor.Kind.UniV2
            ? HYPER_FACTORY
            : l.kind == ArbExecutor.Kind.Solidly ? WOOF_FACTORY : address(0);
    }

    function _arb(ArbExecutor.Leg memory buy, ArbExecutor.Leg memory sell, uint256 amountIn, uint256 floor)
        internal
        returns (uint256)
    {
        vm.prank(agent);
        return arbx.arb(
            address(whsk), buy, _factory(buy), sell, _factory(sell), amountIn, floor, uint64(block.timestamp + 60)
        );
    }

    /// @notice Sizes from 0.02 to 2 USDT, smallest first, until one profits: the venues are thin, so the profitable
    ///         size is small (the exact size comes from the core's sizing, AR2). Returns the profit and the size.
    function _firstProfitable(ArbExecutor.Leg memory buy, ArbExecutor.Leg memory sell)
        internal
        returns (uint256 profit, uint256 size)
    {
        uint256 step = _usd(1) / 50;
        for (uint256 k = 1; k <= 100; ++k) {
            size = step * k;
            vm.prank(agent);
            try arbx.arb(
                address(whsk), buy, _factory(buy), sell, _factory(sell), size, 1, uint64(block.timestamp + 60)
            ) returns (
                uint256 p
            ) {
                return (p, size);
            } catch {}
        }
        return (0, 0);
    }

    /// @notice The executor holds nothing and the vault's book equals its balances.
    function _clean() internal view {
        assertEq(usdt.balanceOf(address(arbx)), 0, "executor holds USDT");
        assertEq(whsk.balanceOf(address(arbx)), 0, "executor holds WHSK");
        _assertBookMatches();
    }

    // ------------------------------------------------------------------------------------------------ profitable

    function test_buy_on_hyperindex_sell_on_hskswap_after_hskswap_rises_pays_the_vault() public {
        _push(whskPool, false, _usd(5000)); // a whale buys WHSK on HSKSwap: dear there, cheap on HyperIndex
        uint256 before = usdt.balanceOf(address(vault));
        (uint256 profit,) = _firstProfitable(_hyper(), _v3());
        assertGt(profit, 0);
        assertEq(usdt.balanceOf(address(vault)), before + profit, "the vault got the profit");
        _clean();
    }

    function test_buy_on_hskswap_sell_on_woofswap_after_hskswap_falls_pays_the_vault() public {
        _push(whskPool, true, 6000 ether); // a whale sells WHSK on HSKSwap: cheap there, dear on WoofSwap
        uint256 before = usdt.balanceOf(address(vault));
        (uint256 profit,) = _firstProfitable(_v3(), _woof());
        assertGt(profit, 0);
        assertEq(usdt.balanceOf(address(vault)), before + profit);
        _clean();
    }

    function test_v2_to_v2_buy_on_woofswap_sell_on_hyperindex() public {
        // a whale buys WHSK on HyperIndex: dear there, cheap on WoofSwap
        deal(address(usdt), whale, _usd(20));
        (uint256 r0, uint256 r1,) = IPair(HYPER_PAIR).getReserves();
        bool usdtIs0 = IPair(HYPER_PAIR).token0() == address(usdt);
        (uint256 rIn, uint256 rOut) = usdtIs0 ? (r0, r1) : (r1, r0);
        uint256 out = (_usd(20) * 997 * rOut) / (rIn * 1000 + _usd(20) * 997);
        vm.startPrank(whale);
        assertTrue(usdt.transfer(HYPER_PAIR, _usd(20)));
        IPair(HYPER_PAIR).swap(usdtIs0 ? 0 : out, usdtIs0 ? out : 0, whale, "");
        vm.stopPrank();
        (uint256 profit,) = _firstProfitable(_woof(), _hyper());
        assertGt(profit, 0);
        _clean();
    }

    // ------------------------------------------------------------------------------------------------ reverted

    function test_with_no_gap_it_reverts_and_nothing_moves() public {
        uint256 vaultBefore = usdt.balanceOf(address(vault));
        uint256 three = _usd(3);
        // HyperIndex sells WHSK a little cheaper than HSKSwap buys it back, but not by its 0.30% fee and the 3 USDT's
        // impact: the sale cannot repay the pair
        vm.expectPartialRevert(ArbExecutor.CannotRepay.selector);
        _arb(_hyper(), _v3(), three, 1);
        assertEq(usdt.balanceOf(address(vault)), vaultBefore);
        _clean();
    }

    function test_a_floor_above_the_profit_reverts() public {
        _push(whskPool, false, _usd(5000));
        (uint256 three, uint256 floor) = (_usd(3) / 10, _usd(1000));
        vm.expectPartialRevert(ArbExecutor.NotProfitable.selector);
        _arb(_hyper(), _v3(), three, floor);
        _clean();
    }

    // ------------------------------------------------------------------------------------------------ refused

    function test_only_the_vaults_agent_may_call() public {
        _push(whskPool, false, _usd(5000));
        uint256 one = _usd(3);
        vm.prank(stranger);
        vm.expectRevert(ArbExecutor.NotAgent.selector);
        arbx.arb(address(whsk), _hyper(), HYPER_FACTORY, _v3(), address(0), one, 1, uint64(block.timestamp + 60));
    }

    function test_a_halted_vault_stops_it() public {
        _push(whskPool, false, _usd(5000));
        vm.prank(guardian);
        vault.pause();
        uint256 three = _usd(3);
        vm.expectRevert(ArbExecutor.VaultHalted.selector);
        _arb(_hyper(), _v3(), three, 1);
    }

    function test_an_asset_the_vault_has_not_listed_is_refused() public {
        uint256 one = _usd(1);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(ArbExecutor.AssetNotListed.selector, address(weth)));
        arbx.arb(
            address(weth),
            ArbExecutor.Leg(ArbExecutor.Kind.V3, wethPool),
            address(0),
            _hyper(),
            HYPER_FACTORY,
            one,
            1,
            uint64(block.timestamp + 60)
        );
    }

    function test_a_pair_from_no_approved_factory_is_refused() public {
        uint256 one = _usd(1);
        FakePair fake = new FakePair(address(whsk), address(usdt));
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(ArbExecutor.NotAVenue.selector, address(fake)));
        arbx.arb(
            address(whsk),
            ArbExecutor.Leg(ArbExecutor.Kind.UniV2, address(fake)),
            HYPER_FACTORY,
            _v3(),
            address(0),
            one,
            1,
            uint64(block.timestamp + 60)
        );
        // and a fake posing as an HSKSwap pool
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(ArbExecutor.NotAVenue.selector, address(fake)));
        arbx.arb(
            address(whsk),
            ArbExecutor.Leg(ArbExecutor.Kind.V3, address(fake)),
            address(0),
            _hyper(),
            HYPER_FACTORY,
            one,
            1,
            uint64(block.timestamp + 60)
        );
    }

    function test_an_unapproved_factory_is_refused_and_only_the_owner_approves() public {
        uint256 one = _usd(1);
        vm.prank(stranger);
        vm.expectRevert(ArbExecutor.NotOwner.selector);
        arbx.setFactory(stranger, ArbExecutor.Kind.UniV2, 30);
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(ArbExecutor.UnknownFactory.selector, stranger));
        arbx.arb(address(whsk), _hyper(), stranger, _v3(), address(0), one, 1, uint64(block.timestamp + 60));
    }

    function test_no_one_can_make_it_pay_through_a_callback() public {
        uint256 five = _usd(5);
        deal(address(usdt), address(arbx), five); // even when it holds something
        vm.startPrank(stranger);
        vm.expectRevert(abi.encodeWithSelector(ArbExecutor.UnexpectedCaller.selector, stranger));
        arbx.uniswapV3SwapCallback(SafeCast.toInt256(five), 0, "");
        vm.expectRevert(abi.encodeWithSelector(ArbExecutor.UnexpectedCaller.selector, stranger));
        arbx.hyperindexV2Call(address(arbx), 0, five, "");
        vm.expectRevert(abi.encodeWithSelector(ArbExecutor.UnexpectedCaller.selector, stranger));
        arbx.hook(address(arbx), 0, five, "");
        vm.stopPrank();
        // the real pool calling back outside an arbitrage is refused too
        vm.prank(whskPool);
        vm.expectRevert(abi.encodeWithSelector(ArbExecutor.UnexpectedCaller.selector, whskPool));
        arbx.uniswapV3SwapCallback(SafeCast.toInt256(five), 0, "");
        assertEq(usdt.balanceOf(address(arbx)), five);
    }

    function test_an_expired_deadline_and_a_zero_floor_are_refused() public {
        uint256 one = _usd(1);
        vm.prank(agent);
        vm.expectRevert(ArbExecutor.Expired.selector);
        arbx.arb(address(whsk), _hyper(), HYPER_FACTORY, _v3(), address(0), one, 1, uint64(block.timestamp - 1));
        vm.prank(agent);
        vm.expectRevert(ArbExecutor.BadLeg.selector);
        arbx.arb(address(whsk), _hyper(), HYPER_FACTORY, _v3(), address(0), one, 0, uint64(block.timestamp + 60));
    }

    // ------------------------------------------------------------------------------------------------ fuzz

    /// @notice Whatever the size: either it reverts, or the vault gains at least the floor and the executor holds
    ///         nothing.
    function testFuzz_any_size_profits_or_reverts(uint256 amountIn) public {
        amountIn = bound(amountIn, 1, _usd(2)); // where the thin venues can profit: both outcomes occur
        _push(whskPool, false, _usd(5000));
        uint256 before = usdt.balanceOf(address(vault));
        vm.prank(agent);
        try arbx.arb(
            address(whsk), _hyper(), HYPER_FACTORY, _v3(), address(0), amountIn, 1, uint64(block.timestamp + 60)
        ) returns (
            uint256 profit
        ) {
            assertGe(profit, 1);
            assertEq(usdt.balanceOf(address(vault)), before + profit);
        } catch (bytes memory why) {
            // only the two reasons a size can fail: the sale cannot repay, or the profit is under the floor
            assertGe(why.length, 4, "a revert with no reason");
            // the first four bytes of the revert data are the error's selector: the cut is the point
            // forge-lint: disable-next-line(unsafe-typecast)
            bytes4 sel = bytes4(why);
            assertTrue(
                sel == ArbExecutor.CannotRepay.selector || sel == ArbExecutor.NotProfitable.selector, "other revert"
            );
            assertEq(usdt.balanceOf(address(vault)), before);
        }
        _clean();
    }

    /// @notice The fuzzed region is not all reverts: a profitable size exists in it after the gap opens.
    function test_the_fuzzed_region_holds_profitable_sizes() public {
        _push(whskPool, false, _usd(5000));
        (uint256 profit, uint256 size) = _firstProfitable(_hyper(), _v3());
        assertGt(profit, 0);
        assertLe(size, _usd(2));
    }

    // ------------------------------------------------------------------------------------------------ review gaps

    function _buyWhskOn(address pair, uint256 usdIn) internal {
        deal(address(usdt), whale, usdIn);
        bool usdtIs0 = IPair(pair).token0() == address(usdt);
        uint256 out;
        if (pair == WOOF_PAIR) {
            out = ISolidly(pair).getAmountOut(usdIn, address(usdt));
        } else {
            (uint256 r0, uint256 r1,) = IPair(pair).getReserves();
            (uint256 rIn, uint256 rOut) = usdtIs0 ? (r0, r1) : (r1, r0);
            out = (usdIn * 997 * rOut) / (rIn * 1000 + usdIn * 997);
        }
        vm.startPrank(whale);
        assertTrue(usdt.transfer(pair, usdIn));
        IPair(pair).swap(usdtIs0 ? 0 : out, usdtIs0 ? out : 0, whale, "");
        vm.stopPrank();
    }

    function test_route_hskswap_to_hyperindex() public {
        _push(whskPool, true, 70_000 ether);
        (uint256 profit,) = _firstProfitable(_v3(), _hyper());
        assertGt(profit, 0);
        _clean();
    }

    function test_route_hyperindex_to_woofswap() public {
        _buyWhskOn(WOOF_PAIR, _usd(20));
        (uint256 profit,) = _firstProfitable(_hyper(), _woof());
        assertGt(profit, 0);
        _clean();
    }

    function test_route_woofswap_to_hskswap() public {
        _push(whskPool, false, _usd(5000));
        (uint256 profit,) = _firstProfitable(_woof(), _v3());
        assertGt(profit, 0);
        _clean();
    }

    /// @notice Both legs on HSKSwap: the sell leg's callback runs inside the buy leg's. A second WHSK/USDT pool is
    ///         created through HSKSwap's own factory (so it is a genuine venue), priced 3% above the main pool.
    function test_route_hskswap_to_hskswap_runs_the_nested_callback() public {
        address second = IV3FactoryCreate(address(factory)).createPool(address(whsk), address(usdt), 500);
        (uint160 mainSqrt,,,,,,) = IV3Pool(whskPool).slot0();
        bool whskIs0 = IV3Pool(second).token0() == address(whsk);
        // WHSK 3% dearer in the second pool: the price is token1 per token0, so the root moves by about 1.5%
        uint160 sqrt =
            whskIs0 ? uint160(uint256(mainSqrt) * 10_149 / 10_000) : uint160(uint256(mainSqrt) * 10_000 / 10_149);
        IV3Pool(second).initialize(sqrt);
        (, int24 tick,,,,,) = IV3Pool(second).slot0();
        int24 lo = (tick / 10 - 300) * 10;
        int24 hi = (tick / 10 + 300) * 10;
        Minter m = new Minter();
        deal(address(whsk), address(m), 1_000_000 ether);
        deal(address(usdt), address(m), _usd(100_000));
        m.mint(second, lo, hi, 2e18);
        (uint256 profit,) = _firstProfitable(_v3(), ArbExecutor.Leg(ArbExecutor.Kind.V3, second));
        assertGt(profit, 0);
        _clean();
    }

    function test_the_same_pool_for_both_legs_is_refused() public {
        uint256 one = _usd(1);
        vm.prank(agent);
        vm.expectRevert(ArbExecutor.BadLeg.selector);
        arbx.arb(address(whsk), _v3(), address(0), _v3(), address(0), one, 1, uint64(block.timestamp + 60));
    }

    function test_an_expired_agent_and_an_expired_mandate_are_refused() public {
        uint256 one = _usd(1);
        // the mandate tightened to end in an hour: a tightening applies at once
        MandateVault.Mandate memory m = _mandate(2);
        m.expiry = uint64(block.timestamp + 1 hours);
        vm.prank(owner);
        vault.setMandate(m);
        vm.warp(block.timestamp + 1 hours + 1);
        vm.prank(agent);
        vm.expectRevert(ArbExecutor.MandateExpired.selector);
        arbx.arb(address(whsk), _hyper(), HYPER_FACTORY, _v3(), address(0), one, 1, uint64(block.timestamp + 60));
        vm.warp(block.timestamp + 31 days);
        vm.prank(agent);
        vm.expectRevert(ArbExecutor.NotAgent.selector);
        arbx.arb(address(whsk), _hyper(), HYPER_FACTORY, _v3(), address(0), one, 1, uint64(block.timestamp + 60));
    }

    function test_paused_entries_stop_it() public {
        uint256 one = _usd(1);
        vm.prank(guardian);
        vault.pauseEntries("owner says stop");
        vm.prank(agent);
        vm.expectRevert(ArbExecutor.EntriesPaused.selector);
        arbx.arb(address(whsk), _hyper(), HYPER_FACTORY, _v3(), address(0), one, 1, uint64(block.timestamp + 60));
    }

    function test_a_withdrawn_factory_and_a_bad_fee_are_refused() public {
        uint256 one = _usd(1);
        vm.startPrank(owner);
        vm.expectRevert(ArbExecutor.BadLeg.selector);
        arbx.setFactory(HYPER_FACTORY, ArbExecutor.Kind.UniV2, 0);
        vm.expectRevert(ArbExecutor.BadLeg.selector);
        arbx.setFactory(HYPER_FACTORY, ArbExecutor.Kind.UniV2, 10_000);
        arbx.setFactory(HYPER_FACTORY, ArbExecutor.Kind.V3, 0); // withdrawn
        vm.stopPrank();
        vm.prank(agent);
        vm.expectRevert(abi.encodeWithSelector(ArbExecutor.UnknownFactory.selector, HYPER_FACTORY));
        arbx.arb(address(whsk), _hyper(), HYPER_FACTORY, _v3(), address(0), one, 1, uint64(block.timestamp + 60));
    }

    function test_a_spoofed_uniswap_v2_callback_is_refused() public {
        uint256 five = _usd(5);
        deal(address(usdt), address(arbx), five);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(ArbExecutor.UnexpectedCaller.selector, stranger));
        arbx.uniswapV2Call(address(arbx), 0, five, "");
        assertEq(usdt.balanceOf(address(arbx)), five);
    }

    function test_stray_tokens_stay_out_of_the_profit_and_only_the_owner_sweeps_them_to_the_vault() public {
        uint256 stray = _usd(2);
        deal(address(usdt), address(arbx), stray);
        _push(whskPool, false, _usd(5000));
        uint256 before = usdt.balanceOf(address(vault));
        (uint256 profit,) = _firstProfitable(_hyper(), _v3());
        assertGt(profit, 0);
        assertEq(usdt.balanceOf(address(vault)), before + profit, "only the profit, not the stray tokens");
        assertEq(usdt.balanceOf(address(arbx)), stray);
        vm.prank(stranger);
        vm.expectRevert(ArbExecutor.NotOwner.selector);
        arbx.sweep(usdt);
        vm.prank(owner);
        arbx.sweep(usdt);
        assertEq(usdt.balanceOf(address(arbx)), 0);
        _assertBookMatches();
    }

    /// @notice Review L1: a vault already short of its book is never "made whole" by a profit: the call stands down,
    ///         the vault pauses its entries and records the drift, and nothing is traded.
    function test_a_short_vault_stands_down_and_pauses_instead_of_hiding_the_shortfall() public {
        _push(whskPool, false, _usd(5000));
        uint256 short = usdt.balanceOf(address(vault)) - 1;
        deal(address(usdt), address(vault), short);
        uint256 three = _usd(3) / 10;
        vm.expectEmit(address(arbx));
        emit ArbExecutor.StoodDownForDrift();
        uint256 profit = _arb(_hyper(), _v3(), three, 1);
        assertEq(profit, 0);
        assertTrue(vault.entriesPaused());
        assertEq(usdt.balanceOf(address(vault)), short);
    }

    /// @notice Review L3: the floor is the price protection, so the off-chain size is sent with a floor at its
    ///         expected profit: exactly that passes, one unit more does not; and the event carries the trade.
    function test_a_floor_at_the_expected_profit_passes_and_one_more_does_not() public {
        _push(whskPool, false, _usd(5000));
        uint256 snap = vm.snapshotState();
        (uint256 expected, uint256 size) = _firstProfitable(_hyper(), _v3());
        assertGt(expected, 0);
        vm.revertToState(snap);
        vm.expectPartialRevert(ArbExecutor.NotProfitable.selector);
        _arb(_hyper(), _v3(), size, expected + 1);
        vm.expectEmit(true, true, true, false, address(arbx));
        emit ArbExecutor.Arbitraged(address(whsk), HYPER_PAIR, whskPool, size, 0, expected);
        assertEq(_arb(_hyper(), _v3(), size, expected), expected);
        _clean();
    }
}

interface IPair {
    function token0() external view returns (address);
    function getReserves() external view returns (uint256, uint256, uint256);
    function swap(uint256, uint256, address, bytes calldata) external;
}

interface ISolidly {
    function getAmountOut(uint256, address) external view returns (uint256);
}

interface IV3FactoryCreate {
    function createPool(address, address, uint24) external returns (address);
}

interface IV3Pool {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function slot0() external view returns (uint160, int24, uint16, uint16, uint16, uint8, bool);
    function initialize(uint160) external;
    function mint(address, int24, int24, uint128, bytes calldata) external returns (uint256, uint256);
}

/// @notice Adds liquidity to a pool, paying in its mint callback from its own balance.
contract Minter {
    function mint(address pool, int24 lo, int24 hi, uint128 amount) external {
        IV3Pool(pool).mint(address(this), lo, hi, amount, abi.encode(pool));
    }

    function uniswapV3MintCallback(uint256 owed0, uint256 owed1, bytes calldata data) external {
        address pool = abi.decode(data, (address));
        require(msg.sender == pool, "not the pool");
        if (owed0 > 0) require(IERC20(IV3Pool(pool).token0()).transfer(pool, owed0), "pay0");
        if (owed1 > 0) require(IERC20(IV3Pool(pool).token1()).transfer(pool, owed1), "pay1");
    }
}
