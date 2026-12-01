// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {DecisionBook} from "../src/DecisionBook.sol";
import {MandateVault} from "../src/MandateVault.sol";
import {IDecisionBookForVault, IReferenceForVault, ISwapRouter02} from "../src/interfaces/IHskSwap.sol";
import {IPoolOracle} from "../src/interfaces/IPoolOracle.sol";
import {VaultPricing} from "../src/libraries/VaultPricing.sol";
import {VaultForkBase} from "./VaultFork.base.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {TickMath} from "@uniswap/v4-core/src/libraries/TickMath.sol";

/// @notice A contract wallet that accepts what its one signer signed (ERC-1271).
contract OneSignerWallet is IERC1271 {
    address public immutable signer;

    constructor(address signer_) {
        signer = signer_;
    }

    function isValidSignature(bytes32 hash, bytes calldata signature) external view returns (bytes4) {
        return ECDSA.recover(hash, signature) == signer ? IERC1271.isValidSignature.selector : bytes4(0xffffffff);
    }
}

/// @notice One test per finding of the independent security review of B3 (BUILD-STATUS section 4), each showing
///         the attack the reviewer proved, or reasoned, now fails.
contract MandateVaultReviewForkTest is VaultForkBase {
    function _swapTo(address tokenIn, address tokenOut, uint256 amount, int24 limitTick) internal {
        IERC20(tokenIn).approve(address(router), amount);
        router.exactInputSingle(
            ISwapRouter02.ExactInputSingleParams({
                tokenIn: tokenIn,
                tokenOut: tokenOut,
                fee: IPoolOracle(whskPool).fee(),
                recipient: stranger,
                amountIn: amount,
                amountOutMinimum: 0,
                sqrtPriceLimitX96: TickMath.getSqrtPriceAtTick(limitTick)
            })
        );
    }

    function _deadAgentPosition() internal returns (uint256 got) {
        got = _swap(_decide(_trade(whskPool, true, 20e6), 6000));
        vm.warp(vm.getBlockTimestamp() + 2 hours + 1);
        vm.roll(vm.getBlockNumber() + 3600);
        _refreshReference(whskPool);
        assertEq(uint8(vault.stopStatus(address(whsk))), uint8(MandateVault.StopReason.DeadMan));
    }

    // ------------------------------------------------------------------------------------------------ H1: the stop sandwich

    /// The reviewer pushed spot about 3.9% under the TWAP, stopped the position into it and bought back: the vault
    /// lost 3.9% instead of 0.3%. Now a spot outside the mandate's band makes the stop refuse.
    function test_H1_SandwichedStopRefused() public {
        uint256 got = _deadAgentPosition();
        int24 tw = _twap(whskPool);
        deal(address(whsk), stranger, 10_000_000e18);
        vm.startPrank(stranger);
        _swapTo(address(whsk), address(usdt), 10_000_000e18, tw - 395);
        vm.expectPartialRevert(MandateVault.SpotOffAnchor.selector);
        vault.stopOut(address(whsk), got);
        vm.stopPrank();
    }

    /// Inside the band, a push can at worst make the stop refuse; whatever fills is at or above the TWAP floor.
    function test_H1_StopInsideTheBandNeverFillsUnderTheFloor() public {
        uint256 got = _deadAgentPosition();
        int24 tw = _twap(whskPool);
        uint256 floor = VaultPricing.exitFloor(true, IPoolOracle(whskPool).fee(), tw, got, 100);
        for (int24 push = 20; push <= 140; push += 40) {
            uint256 snap = vm.snapshotState();
            deal(address(whsk), stranger, 10_000_000e18);
            vm.startPrank(stranger);
            _swapTo(address(whsk), address(usdt), 10_000_000e18, tw - push);
            try vault.stopOut(address(whsk), got) returns (uint256 out) {
                assertGe(out, floor, "a stop filled under its TWAP floor");
            } catch {}
            vm.stopPrank();
            vm.revertToState(snap);
        }
        // and with no push the honest stop fills
        vm.prank(stranger);
        assertGe(vault.stopOut(address(whsk), got), floor);
    }

    // ------------------------------------------------------------------------------------------------ H2: tighten abuse

    function test_H2_AgentCannotJumpTheVersion() public {
        MandateVault.Mandate memory m = _mandate(type(uint64).max);
        m.maxTradeQuote = 10e6;
        vm.prank(agent);
        // a short string literal fits bytes32
        // forge-lint: disable-next-line(unsafe-typecast)
        vm.expectRevert(abi.encodeWithSelector(MandateVault.InvalidMandate.selector, bytes32("version")));
        vault.tighten(m);
        m.version = 3;
        vm.prank(agent);
        // a short string literal fits bytes32
        // forge-lint: disable-next-line(unsafe-typecast)
        vm.expectRevert(abi.encodeWithSelector(MandateVault.InvalidMandate.selector, bytes32("version")));
        vault.tighten(m);
        m.version = 2;
        vm.prank(agent);
        // the next version is the owner's to sign, never the agent's to take (F7b, M3)
        // a short string literal fits bytes32
        // forge-lint: disable-next-line(unsafe-typecast)
        vm.expectRevert(abi.encodeWithSelector(MandateVault.InvalidMandate.selector, bytes32("version")));
        vault.tighten(m);
        m.version = 1;
        vm.prank(agent);
        vault.tighten(m);
        assertEq(vault.currentMandate().maxTradeQuote, 10e6, "an honest narrowing of the version in force applies");
    }

    function test_H2_OwnerVersionStepIsBounded() public {
        MandateVault.Mandate memory m = _mandate(1 + 1001);
        vm.prank(owner);
        // a short string literal fits bytes32
        // forge-lint: disable-next-line(unsafe-typecast)
        vm.expectRevert(abi.encodeWithSelector(MandateVault.InvalidMandate.selector, bytes32("version")));
        vault.setMandate(m);
        m.version = 1 + 1000;
        vm.prank(owner);
        vault.setMandate(m);
        assertEq(vault.currentMandate().version, 1001);
    }

    function test_H2_AgentCannotArmOrShortenExits() public {
        _swap(_decide(_trade(whskPool, true, 20e6), 6000));
        uint8[6] memory fields = [uint8(17), 18, 21, 20, 16, 19];
        for (uint256 i; i < fields.length; ++i) {
            MandateVault.Mandate memory m = _mandate(1);
            if (fields[i] == 17) m.maxHolding = 1;
            if (fields[i] == 18) m.takeProfitBps = 1;
            if (fields[i] == 21) m.heartbeatTimeout = 1;
            if (fields[i] == 20) m.twapWindow = 480;
            if (fields[i] == 16) m.trailingBps = 1;
            if (fields[i] == 19) m.exitSlipBps = 50;
            vm.prank(agent);
            vm.expectRevert(abi.encodeWithSelector(MandateVault.NotTighter.selector, fields[i]));
            vault.tighten(m);
        }
        assertEq(uint8(vault.stopStatus(address(whsk))), uint8(MandateVault.StopReason.None));
    }

    function test_H2_TwapWindowBoundedByThePoolsHistory() public {
        MandateVault.Mandate memory m = _mandate(2);
        m.twapWindow = type(uint32).max;
        vm.prank(owner);
        // a short string literal fits bytes32
        // forge-lint: disable-next-line(unsafe-typecast)
        vm.expectRevert(abi.encodeWithSelector(MandateVault.InvalidMandate.selector, bytes32("twapWindow")));
        vault.setMandate(m);
        // 900 seconds is under the cap but beyond what 240 observations are sure to cover
        m.twapWindow = 900;
        vm.prank(owner);
        // a short string literal fits bytes32
        // forge-lint: disable-next-line(unsafe-typecast)
        vm.expectRevert(abi.encodeWithSelector(MandateVault.PoolInvalid.selector, bytes32("short history")));
        vault.setMandate(m);
        m.twapWindow = 480;
        vm.prank(owner);
        vault.setMandate(m);
        assertEq(vault.currentMandate().twapWindow, 480);
    }

    // ------------------------------------------------------------------------------------------------ H3: baselines

    /// The reviewer withdrew everything, deposited half back, and a stranger's checkpoint set the top ladder step.
    function test_H3_WithdrawAllThenRedepositTripsNothing() public {
        vm.startPrank(owner);
        vault.withdraw(address(usdt), _usd(200));
        vault.deposit(address(usdt), _usd(100));
        vm.stopPrank();
        vm.prank(stranger);
        vault.checkpoint();
        assertEq(vault.ladderStep(), 0);
        assertTrue(vault.lossDay() != vault.day());
    }

    /// A pool pushed up, without the world following, does not raise the high-water mark, so its return cannot be
    /// read as a drawdown.
    function test_H3_PushedPoolDoesNotRaiseTheHighWaterMark() public {
        _swap(_decide(_trade(whskPool, true, 20e6), 6000));
        vault.checkpoint();
        (,,,,, uint256 dayStart, uint256 hwmBefore,,,,) = vault.riskState();
        dayStart;
        _push(whskPool, false, 40_000e6);
        vm.warp(vm.getBlockTimestamp() + 20 minutes);
        vault.checkpoint();
        (,,,,,, uint256 hwmAfter,,,,) = vault.riskState();
        assertEq(hwmAfter, hwmBefore, "the high-water mark rose on the pool alone");
        // pushed down, away from the world price: no latch moves, and no stranger can sell into the pool
        _push(whskPool, true, 4_000_000e18);
        vm.warp(vm.getBlockTimestamp() + 20 minutes);
        vault.checkpoint();
        assertEq(vault.ladderStep(), 0, "a push the world does not confirm trips nothing");
        (uint256 qty,,,,) = vault.positions(address(whsk));
        if (vault.stopStatus(address(whsk)) != MandateVault.StopReason.None) {
            vm.prank(stranger);
            vm.expectPartialRevert(MandateVault.PoolOffReference.selector);
            vault.stopOut(address(whsk), qty);
        }
    }

    // ------------------------------------------------------------------------------------------------ medium findings

    /// M2: the cost of a sell is measured at the higher of TWAP and reference, so a TWAP under the world cannot hide it.
    function test_M2_CostMeasuredAgainstTheReferenceToo() public {
        uint256 got = _swap(_decide(_trade(whskPool, true, 20e6), 6000));
        vm.warp(vm.getBlockTimestamp() + 11 minutes);
        (, int24 spot,,,,,) = IPoolOracle(whskPool).slot0();
        vm.prank(keeper);
        feed.update(whskPool, spot + 250); // the world is 2.5% above the pool
        (,, uint128 costBefore,,,,,,,,) = vault.riskState();
        uint256 out = _swap(_decide(_trade(whskPool, false, got), 6000));
        (,, uint128 costAfter,,,,,,,,) = vault.riskState();
        uint256 atRef = VaultPricing.valueAtTick(true, spot + 250, got);
        assertEq(costAfter - costBefore, atRef - out, "the sell's cost is measured against the world price");
    }

    /// M3: a pool whose history cannot cover the window is refused, so its TWAP cannot be wiped to deny stops.
    function test_M3_ShortHistoryPoolRefusedForTheWindow() public {
        vm.mockCall(
            wethPool,
            abi.encodeWithSelector(IPoolOracle.slot0.selector),
            abi.encode(uint160(1 << 96), int24(0), uint16(0), uint16(200), uint16(200), uint8(0), true)
        );
        vm.prank(owner);
        // a short string literal fits bytes32
        // forge-lint: disable-next-line(unsafe-typecast)
        vm.expectRevert(abi.encodeWithSelector(MandateVault.PoolInvalid.selector, bytes32("short history")));
        vault.queuePool(wethPool, 0);
    }

    /// M4: an asset cannot be deposited while its price is unavailable, so no position is booked at zero cost.
    function test_M4_UnpricedDepositRefused() public {
        deal(address(whsk), owner, 10e18);
        vm.startPrank(owner);
        whsk.approve(address(vault), 10e18);
        vm.mockCallRevert(whskPool, abi.encodeWithSelector(IPoolOracle.observe.selector), "OLD");
        vm.expectRevert(abi.encodeWithSelector(MandateVault.TwapUnavailable.selector, whskPool));
        vault.deposit(address(whsk), 10e18);
        vm.clearMockedCalls();
        vault.deposit(address(whsk), 10e18);
        vm.stopPrank();
        (uint256 qty, uint256 cost,,,) = vault.positions(address(whsk));
        assertEq(qty, 10e18);
        assertGt(cost, 0);
    }

    // ------------------------------------------------------------------------------------------------ low findings

    function test_L_ZeroAmountRefused() public {
        MandateVault.Trade memory t = _trade(whskPool, true, 0);
        vm.prank(agent);
        vm.expectRevert(MandateVault.ZeroAmount.selector);
        vault.swap(t);
    }

    function test_L_LoosenDelayHasAFloor() public {
        // the mandate is built first: building it reads the token's decimals, which would spend the expectation
        MandateVault.Mandate memory initial = _mandate(1);
        vm.expectRevert(abi.encodeWithSelector(MandateVault.DelayTooShort.selector, uint32(0)));
        new MandateVault(
            owner,
            guardian,
            router,
            factory,
            usdt,
            IDecisionBookForVault(address(book)),
            IReferenceForVault(address(feed)),
            0,
            initial
        );
    }

    function test_L_ContractWalletOwnerSigns() public {
        (address signer, uint256 key) = makeAddrAndKey("wallet signer");
        OneSignerWallet wallet = new OneSignerWallet(signer);
        DecisionBook b =
            new DecisionBook(owner, feed, 20, 5000, [uint16(2000), 2500, 3000], [uint16(10_000), 7500, 2500]);
        MandateVault v = new MandateVault(
            address(wallet),
            guardian,
            router,
            factory,
            usdt,
            IDecisionBookForVault(address(b)),
            IReferenceForVault(address(feed)),
            LOOSEN_DELAY,
            _mandate(1)
        );
        MandateVault.Mandate memory m = _mandate(2);
        m.maxTradeQuote = 10e6;
        uint256 deadline = vm.getBlockTimestamp() + 1 hours;
        (uint8 vv, bytes32 r, bytes32 s) = vm.sign(key, v.mandateDigest(m, deadline));
        vm.prank(stranger);
        v.setMandateWithSig(m, deadline, abi.encodePacked(r, s, vv));
        assertEq(v.currentMandate().maxTradeQuote, 10e6);
    }

    function test_L_DisabledPoolCanBeListedAgain() public {
        vm.prank(guardian);
        vault.disablePool(whskPool, false);
        assertFalse(vault.pools(whskPool).enabled);
        vm.prank(owner);
        vault.queuePool(whskPool, 0);
        vm.warp(vm.getBlockTimestamp() + LOOSEN_DELAY);
        uint256 count = vault.poolCount();
        vault.applyPool();
        assertTrue(vault.pools(whskPool).enabled);
        assertEq(vault.poolCount(), count, "relisting does not add a second entry");
        _refreshReference(whskPool);
        _swap(_decide(_trade(whskPool, true, 5e6), 6000));
    }
}
