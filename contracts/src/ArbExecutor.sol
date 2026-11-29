// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {IV3Factory} from "./interfaces/IHskSwap.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuardTransient} from "@openzeppelin/contracts/utils/ReentrancyGuardTransient.sol";
import {SafeCast} from "@openzeppelin/contracts/utils/math/SafeCast.sol";

/// @notice The vault surface the executor reads: who may act, whether it is halted, and what it has listed.
interface IVaultForArb {
    function owner() external view returns (address);
    function QUOTE() external view returns (IERC20);
    function FACTORY() external view returns (IV3Factory);
    function paused() external view returns (bool);
    function entriesPaused() external view returns (bool);
    function poolOfAsset(address asset) external view returns (address);
    function agentState()
        external
        view
        returns (
            address key,
            uint64 expiry,
            uint128 budgetQuote,
            uint128 spentQuote,
            address pendingKey,
            uint64 pendingExpiry,
            uint128 pendingBudget,
            uint64 changeAt
        );
    function reconcile(address token) external returns (bool matches);
}

interface IV3PoolForArb {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function fee() external view returns (uint24);
    function swap(
        address recipient,
        bool zeroForOne,
        int256 amountSpecified,
        uint160 sqrtPriceLimitX96,
        bytes calldata data
    ) external returns (int256 amount0, int256 amount1);
}

interface IV2PairForArb {
    function token0() external view returns (address);
    function token1() external view returns (address);
    function getReserves() external view returns (uint256 reserve0, uint256 reserve1, uint256 blockTimestampLast);
    function swap(uint256 amount0Out, uint256 amount1Out, address to, bytes calldata data) external;
}

interface IUniV2FactoryForArb {
    function getPair(address tokenA, address tokenB) external view returns (address pair);
}

interface ISolidlyFactoryForArb {
    function getPair(address tokenA, address tokenB, bool stable) external view returns (address pair);
}

interface ISolidlyPairForArb {
    function stable() external view returns (bool);
    function getAmountOut(uint256 amountIn, address tokenIn) external view returns (uint256);
}

/// @title ArbExecutor
/// @notice Atomic arbitrage between HSKSwap and the other DEXs on HSK Chain (PRD T3), for one vault. One transaction:
///         take the asset from the cheap venue on credit (a V3 swap paid in its callback, or a V2 flash swap), sell it
///         on the dear venue, repay the first venue, and keep the difference, or revert. It never uses the vault's
///         money: the vault only receives the profit, and the executor holds nothing between calls.
/// @dev Who may act and when is the vault's own word: only the vault's appointed agent, before its expiry, while the
///      vault is not halted, on an asset the vault has listed (so it passed the token check). A V3 pool must be the
///      HSKSwap factory's pool for its tokens and fee; a V2 pair must be what an owner-approved factory returns for
///      its tokens. Every callback is accepted only from the pool this call is waiting on, so no one else can make the
///      executor pay. The sizing is off chain and exact (core `execution/arb.py`); this contract only refuses a loss.
contract ArbExecutor is ReentrancyGuardTransient {
    using SafeERC20 for IERC20;

    /// @notice How a venue is reached: a Uniswap V3 pool (HSKSwap), a Uniswap V2 pair, or a Solidly volatile pair.
    enum Kind {
        V3,
        UniV2,
        Solidly
    }

    struct Leg {
        Kind kind;
        address pool;
    }

    /// @notice An owner-approved V2 factory: its kind and, for a Uniswap V2 fork, its fixed fee in basis points.
    struct Factory {
        Kind kind;
        uint16 feeBps;
    }

    IVaultForArb public immutable VAULT;
    IERC20 public immutable QUOTE;
    IV3Factory public immutable V3_FACTORY;

    uint160 internal constant MIN_SQRT_RATIO = 4_295_128_739;
    uint160 internal constant MAX_SQRT_RATIO = 1_461_446_703_485_210_103_287_273_052_203_988_822_378_723_970_342;

    mapping(address factory => Factory) public factories;

    // the one call in flight: what it is waiting for, and what it must do when the venue calls back
    address internal transient _waitingOn;
    address internal transient _asset;
    uint256 internal transient _amountIn;
    Kind internal transient _sellKind;
    address internal transient _sellPool;
    address internal transient _sellFactory;
    address internal transient _buyPool;
    address internal transient _buyFactory;
    Kind internal transient _buyKind;

    event FactorySet(address indexed factory, Kind kind, uint16 feeBps);
    event Swept(address indexed token, uint256 amount);
    /// @notice The vault's quote balance was short of its book before this call: the vault paused entries and
    ///         nothing was traded, so a profit can never hide the shortfall (review L1).
    event StoodDownForDrift();
    event Arbitraged(
        address indexed asset,
        address indexed buyPool,
        address indexed sellPool,
        uint256 amountIn,
        uint256 assetAmount,
        uint256 profit
    );

    error NotAgent();
    error NotOwner();
    error VaultHalted();
    error Expired();
    error AssetNotListed(address asset);
    error NotAVenue(address pool);
    error UnknownFactory(address factory);
    error BadLeg();
    error NotProfitable(uint256 got, uint256 floor);
    error UnexpectedCaller(address caller);
    error Leftover(address token, uint256 amount);
    /// @notice The sale did not bring back enough to repay the venue that lent the asset: no profit at this size.
    error CannotRepay(uint256 have, uint256 owe);
    error EntriesPaused();
    error MandateExpired();

    constructor(IVaultForArb vault) {
        VAULT = vault;
        QUOTE = vault.QUOTE();
        V3_FACTORY = vault.FACTORY();
    }

    // ------------------------------------------------------------------------------------------------ owner

    /// @notice Approve a V2 factory, or withdraw approval (`feeBps` 0 with `kind` V3). Only the vault's owner.
    function setFactory(address factory, Kind kind, uint16 feeBps) external {
        if (msg.sender != VAULT.owner()) revert NotOwner();
        if (kind == Kind.UniV2 && (feeBps == 0 || feeBps >= 10_000)) revert BadLeg();
        uint16 stored = kind == Kind.UniV2 ? feeBps : 0;
        factories[factory] = Factory(kind, stored);
        emit FactorySet(factory, kind, stored);
    }

    /// @notice Send anything left in the executor (someone may send tokens to it) to the vault. Only the vault's owner.
    function sweep(IERC20 token) external nonReentrant {
        if (msg.sender != VAULT.owner()) revert NotOwner();
        uint256 amount = token.balanceOf(address(this));
        token.safeTransfer(address(VAULT), amount);
        if (address(token) == address(QUOTE)) VAULT.reconcile(address(QUOTE));
        emit Swept(address(token), amount);
    }

    // ------------------------------------------------------------------------------------------------ arbitrage

    /// @notice Spend `amountIn` of the quote token on `buy`'s venue for `asset`, sell all of it on `sell`'s venue,
    ///         repay, and send what is left to the vault. Reverts unless at least `minProfit` (more than zero) is left.
    /// @param buyFactory, sellFactory The V2 factory each V2 leg comes from (ignored for a V3 leg).
    function arb(
        address asset,
        Leg calldata buy,
        address buyFactory,
        Leg calldata sell,
        address sellFactory,
        uint256 amountIn,
        uint256 minProfit,
        uint64 deadline
    ) external nonReentrant returns (uint256 profit) {
        _authorise(asset);
        if (block.timestamp > deadline) revert Expired();
        if (amountIn == 0 || minProfit == 0 || buy.pool == sell.pool) revert BadLeg();
        _checkVenue(buy, buyFactory, asset);
        _checkVenue(sell, sellFactory, asset);
        // the book first: a shortfall the vault has not seen pauses its entries now, and this call returns without
        // trading (a revert would undo the pause), so the profit can never land on top of it and hide it
        VAULT.reconcile(address(QUOTE));
        if (VAULT.entriesPaused()) {
            emit StoodDownForDrift();
            return 0;
        }

        uint256 quoteBefore = QUOTE.balanceOf(address(this));
        uint256 assetBefore = IERC20(asset).balanceOf(address(this));
        (_asset, _amountIn, _sellKind, _sellPool, _sellFactory) = (asset, amountIn, sell.kind, sell.pool, sellFactory);
        (_buyPool, _buyFactory, _buyKind) = (buy.pool, buyFactory, buy.kind);

        uint256 assetAmount;
        if (buy.kind == Kind.V3) {
            // the asset arrives in the callback, which sells it and pays the pool there
            bool zeroForOne = IV3PoolForArb(buy.pool).token0() == address(QUOTE);
            _waitingOn = buy.pool;
            (int256 d0, int256 d1) = IV3PoolForArb(buy.pool)
                .swap(
                    address(this),
                    zeroForOne,
                    SafeCast.toInt256(amountIn),
                    zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1,
                    ""
                );
            assetAmount = uint256(-(zeroForOne ? d1 : d0));
        } else {
            // a flash swap: the asset is sent first, sold in the callback, and the pair is paid there
            assetAmount = _v2Out(buy.kind, buyFactory, buy.pool, amountIn, address(QUOTE));
            bool assetIs0 = IV2PairForArb(buy.pool).token0() == asset;
            _waitingOn = buy.pool;
            IV2PairForArb(buy.pool).swap(assetIs0 ? assetAmount : 0, assetIs0 ? 0 : assetAmount, address(this), "x");
        }
        if (_waitingOn != address(0)) revert UnexpectedCaller(address(0)); // the venue never called back
        _amountIn = 0;

        uint256 assetAfter = IERC20(asset).balanceOf(address(this));
        if (assetAfter != assetBefore) {
            revert Leftover(asset, assetAfter > assetBefore ? assetAfter - assetBefore : assetBefore - assetAfter);
        }
        uint256 quoteAfter = QUOTE.balanceOf(address(this));
        profit = quoteAfter > quoteBefore ? quoteAfter - quoteBefore : 0;
        if (profit < minProfit) revert NotProfitable(profit, minProfit);

        QUOTE.safeTransfer(address(VAULT), profit);
        // the vault books the profit at once: a surplus can only add to the owner's funds
        VAULT.reconcile(address(QUOTE));
        emit Arbitraged(asset, buy.pool, sell.pool, amountIn, assetAmount, profit);
    }

    // ------------------------------------------------------------------------------------------------ callbacks

    /// @notice HSKSwap's pool calling back: as the buy leg it has sent the asset, which is sold here before the pool is
    ///         paid; as the sell leg it is owed the asset.
    function uniswapV3SwapCallback(int256 amount0Delta, int256 amount1Delta, bytes calldata) external {
        address pool = msg.sender;
        if (pool != _waitingOn || pool == address(0)) revert UnexpectedCaller(pool);
        _waitingOn = address(0);
        bool token0In = amount0Delta > 0;
        uint256 owed = uint256(token0In ? amount0Delta : amount1Delta);
        IERC20 tokenOwed = IERC20(token0In ? IV3PoolForArb(pool).token0() : IV3PoolForArb(pool).token1());
        if (pool == _buyPool && _buyKind == Kind.V3 && _amountIn != 0 && address(tokenOwed) == address(QUOTE)) {
            uint256 received = uint256(-(token0In ? amount1Delta : amount0Delta));
            _amountIn = 0; // the buy leg is spent: a second callback from this pool is the sell leg's, never this one
            _sellAll(received);
        }
        if (address(tokenOwed) == address(QUOTE)) {
            uint256 have = QUOTE.balanceOf(address(this));
            if (have < owed) revert CannotRepay(have, owed);
        }
        tokenOwed.safeTransfer(pool, owed);
    }

    /// @notice HyperIndex's pair calling back on a flash swap.
    function hyperindexV2Call(address sender, uint256 amount0, uint256 amount1, bytes calldata) external {
        _flashed(sender, amount0, amount1);
    }

    /// @notice WoofSwap's (Solidly-style) pair calling back on a flash swap.
    function hook(address sender, uint256 amount0, uint256 amount1, bytes calldata) external {
        _flashed(sender, amount0, amount1);
    }

    /// @notice The standard Uniswap V2 callback, for any other approved Uniswap V2 fork.
    function uniswapV2Call(address sender, uint256 amount0, uint256 amount1, bytes calldata) external {
        _flashed(sender, amount0, amount1);
    }

    // ------------------------------------------------------------------------------------------------ internals

    function _flashed(address sender, uint256 amount0, uint256 amount1) internal {
        address pair = msg.sender;
        if (pair != _waitingOn || pair == address(0) || pair != _buyPool || sender != address(this)) {
            revert UnexpectedCaller(pair);
        }
        _waitingOn = address(0);
        uint256 amountIn = _amountIn;
        _amountIn = 0;
        _sellAll(amount0 > 0 ? amount0 : amount1);
        // repay the pair in the quote token: its own K check refuses anything short
        uint256 have = QUOTE.balanceOf(address(this));
        if (have < amountIn) revert CannotRepay(have, amountIn);
        QUOTE.safeTransfer(pair, amountIn);
    }

    /// @notice Sell `amount` of the asset on the sell leg; the quote token comes back to this contract.
    function _sellAll(uint256 amount) internal {
        address asset = _asset;
        address pool = _sellPool;
        if (_sellKind == Kind.V3) {
            bool zeroForOne = IV3PoolForArb(pool).token0() == asset;
            _waitingOn = pool;
            IV3PoolForArb(pool)
                .swap(
                    address(this),
                    zeroForOne,
                    SafeCast.toInt256(amount),
                    zeroForOne ? MIN_SQRT_RATIO + 1 : MAX_SQRT_RATIO - 1,
                    ""
                );
            if (_waitingOn != address(0)) revert UnexpectedCaller(address(0));
        } else {
            uint256 out = _v2Out(_sellKind, _sellFactory, pool, amount, asset);
            IERC20(asset).safeTransfer(pool, amount);
            bool quoteIs0 = IV2PairForArb(pool).token0() == address(QUOTE);
            IV2PairForArb(pool).swap(quoteIs0 ? out : 0, quoteIs0 ? 0 : out, address(this), "");
        }
    }

    /// @notice A V2 venue's output by its own math: Uniswap V2's formula with the factory's fee, or the Solidly pair's
    ///         own `getAmountOut` (which reads its factory's current fee).
    function _v2Out(Kind kind, address factory, address pair, uint256 amountIn, address tokenIn)
        internal
        view
        returns (uint256)
    {
        if (kind == Kind.Solidly) return ISolidlyPairForArb(pair).getAmountOut(amountIn, tokenIn);
        (uint256 r0, uint256 r1,) = IV2PairForArb(pair).getReserves();
        (uint256 rIn, uint256 rOut) = IV2PairForArb(pair).token0() == tokenIn ? (r0, r1) : (r1, r0);
        uint256 withFee = amountIn * (10_000 - factories[factory].feeBps);
        return withFee * rOut / (rIn * 10_000 + withFee);
    }

    /// @notice The vault's own gates for its agent (`TradeGates.planTrade`): halted, the agent and its expiry, the
    ///         mandate's expiry, entries paused. The daily-loss and drawdown stops are not applied: they protect the
    ///         owner's money from trades, and an arbitrage never spends it, it can only add to it.
    function _authorise(address asset) internal view {
        if (VAULT.paused()) revert VaultHalted();
        (address key, uint64 expiry,,,,,,) = VAULT.agentState();
        if (msg.sender != key || key == address(0) || block.timestamp > expiry) revert NotAgent();
        if (block.timestamp > _mandateExpiry()) revert MandateExpired();
        if (VAULT.entriesPaused()) revert EntriesPaused();
        if (VAULT.poolOfAsset(asset) == address(0) || asset == address(QUOTE)) revert AssetNotListed(asset);
    }

    /// @notice The mandate's expiry: the second field of `currentMandate()`, a static tuple returned in place.
    function _mandateExpiry() internal view returns (uint64 expiry) {
        (bool ok, bytes memory data) = address(VAULT).staticcall(abi.encodeWithSignature("currentMandate()"));
        if (!ok || data.length < 64) revert MandateExpired();
        (, expiry) = abi.decode(data, (uint64, uint64));
    }

    /// @notice The leg is a real venue for exactly the quote token and `asset`.
    function _checkVenue(Leg calldata leg, address factory, address asset) internal view {
        address t0 = IV2PairForArb(leg.pool).token0();
        address t1 = IV2PairForArb(leg.pool).token1();
        if (!((t0 == asset && t1 == address(QUOTE)) || (t1 == asset && t0 == address(QUOTE)))) revert BadLeg();
        if (leg.kind == Kind.V3) {
            if (V3_FACTORY.getPool(t0, t1, IV3PoolForArb(leg.pool).fee()) != leg.pool) revert NotAVenue(leg.pool);
            return;
        }
        Factory memory f = factories[factory];
        if (factory == address(0) || f.kind != leg.kind) revert UnknownFactory(factory);
        address listed = leg.kind == Kind.UniV2
            ? IUniV2FactoryForArb(factory).getPair(t0, t1)
            : ISolidlyFactoryForArb(factory).getPair(t0, t1, false);
        if (listed != leg.pool) revert NotAVenue(leg.pool);
        if (leg.kind == Kind.Solidly && ISolidlyPairForArb(leg.pool).stable()) revert NotAVenue(leg.pool);
    }
}
