// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MandateVault} from "../MandateVault.sol";
import {IPoolOracle} from "../interfaces/IPoolOracle.sol";
import {MandateRules} from "./MandateRules.sol";
import {SignatureChecker} from "@openzeppelin/contracts/utils/cryptography/SignatureChecker.sol";

/// @title VaultAdmin
/// @notice Changes to what the vault allows: the mandate (tightenings at once, loosenings after the delay), listing a
///         pool, and rotating the agent key. The vault checks who is calling; these functions check what is asked.
///         Runs on the vault's state through a storage pointer; linked into MandateVault.
library VaultAdmin {
    /// @notice Each block writes at most one observation, and HSK Chain makes a block every 2 seconds, so a pool's
    ///         history reaches back at least `cardinality * SECONDS_PER_BLOCK` seconds however hard it is traded. A pool
    ///         is listed, and a TWAP window is accepted, only while that covers the window: then no one can wipe the
    ///         history the vault averages over, and its stops and value reads keep working.
    uint32 internal constant SECONDS_PER_BLOCK = 2;
    // 300 / 2 = 150, a constant well inside uint16
    // forge-lint: disable-next-line(unsafe-typecast)
    uint16 internal constant MIN_CARDINALITY = uint16(MandateRules.MIN_TWAP_WINDOW / SECONDS_PER_BLOCK);
    uint256 internal constant MAX_POOLS = 8;
    /// @notice A queued loosening, pool or agent may be applied for this long after its delay, then it lapses.
    uint64 internal constant APPLY_WINDOW = 7 days;

    // ------------------------------------------------------------------------------------------------ the mandate

    /// @notice Apply `m` at once if it is at least as tight in every field, otherwise queue it for `loosenDelay`.
    function proposeMandate(MandateVault.State storage s, uint32 loosenDelay, MandateVault.Mandate calldata m) public {
        _check(s, m);
        // any change by the owner also retires every signature not yet used
        s.sigNonce++;
        // judged against the owner's own last version, not the agent's narrowing of it (vault v2 review, M1)
        if (MandateRules.looserField(m, s.ownerMandate) == 0) {
            _apply(s, m);
        } else {
            s.pendingMandate = m;
            s.loosenAt = uint64(block.timestamp) + loosenDelay;
            emit MandateVault.LooseningQueued(m.version, MandateRules.structHash(m, 0, 0), s.loosenAt);
        }
    }

    /// @notice The same, from the owner's signature over `digest` (the EIP-712 digest of `m` at the current nonce and
    ///         `deadline`). The owner may be an account or a contract wallet (ERC-1271).
    function proposeMandateWithSig(
        MandateVault.State storage s,
        address owner,
        uint32 loosenDelay,
        MandateVault.Mandate calldata m,
        uint256 deadline,
        bytes32 digest,
        bytes calldata signature
    ) external {
        if (block.timestamp > deadline) revert MandateVault.SignatureExpired(deadline);
        if (!SignatureChecker.isValidSignatureNow(owner, digest, signature)) revert MandateVault.BadSignature();
        proposeMandate(s, loosenDelay, m);
    }

    /// @notice Apply `m` only if it is at least as tight as the mandate in force in every field.
    ///         This is the agent's path: the version stays the owner's (counted apart in `tightenings`), so an owner's
    ///         change signed for the next version cannot be front-run by a trivial tightening (F7b, M3); the exit rules
    ///         stay as they are.
    function tighten(MandateVault.State storage s, MandateVault.Mandate calldata m) external {
        // the agent cannot take the place of the owner's queued change while it can still be applied; meanwhile the
        // agent may still pause buying
        if (s.loosenAt != 0 && block.timestamp <= s.loosenAt + APPLY_WINDOW) revert MandateVault.LooseningPending();
        MandateRules.validate(m);
        if (m.version != s.mandate.version) revert MandateVault.InvalidMandate("version");
        uint8 field = MandateRules.looserField(m, s.mandate);
        if (field == 0) field = MandateRules.exitRuleChanged(m, s.mandate);
        if (field != 0) revert MandateVault.NotTighter(field);
        s.mandate = m;
        s.tightenings += 1;
        emit MandateVault.MandateTightened(m.version, s.tightenings, MandateRules.structHash(m, 0, 0));
    }

    /// @notice Apply the queued loosening once its delay has passed, unless a later mandate superseded it.
    function applyLoosening(MandateVault.State storage s) external {
        if (s.loosenAt == 0) revert MandateVault.NothingQueued();
        if (block.timestamp < s.loosenAt) revert MandateVault.TooEarly(s.loosenAt);
        if (block.timestamp > s.loosenAt + APPLY_WINDOW) revert MandateVault.ChangeExpired(s.loosenAt);
        MandateVault.Mandate memory m = s.pendingMandate;
        delete s.pendingMandate;
        s.loosenAt = 0;
        if (m.version <= s.mandate.version) revert MandateVault.InvalidMandate("superseded");
        _checkHistory(s, m.twapWindow);
        _apply(s, m);
    }

    function _check(MandateVault.State storage s, MandateVault.Mandate calldata m) private view {
        MandateRules.validate(m);
        MandateRules.checkVersion(m.version, s.mandate.version);
        _checkHistory(s, m.twapWindow);
    }

    /// @dev Every listed pool's history must cover `window` (see SECONDS_PER_BLOCK).
    function _checkHistory(MandateVault.State storage s, uint32 window) private view {
        uint256 n = s.poolList.length;
        for (uint256 i; i < n; ++i) {
            _checkCardinality(s.poolList[i], window);
        }
    }

    function _checkCardinality(address pool, uint32 window) private view {
        (,,, uint16 cardinality,,,) = IPoolOracle(pool).slot0();
        if (cardinality < MIN_CARDINALITY || uint256(cardinality) * SECONDS_PER_BLOCK < window) {
            revert MandateVault.PoolInvalid("short history");
        }
    }

    function _apply(MandateVault.State storage s, MandateVault.Mandate memory m) private {
        s.mandate = m;
        s.ownerMandate = m;
        s.tightenings = 0;
        if (s.loosenAt != 0 && s.pendingMandate.version <= m.version) {
            delete s.pendingMandate;
            s.loosenAt = 0;
        }
        emit MandateVault.MandateApplied(m.version, MandateRules.structHash(m, 0, 0));
    }

    // ------------------------------------------------------------------------------------------------ pools

    /// @notice Queue `pool` for listing after the delay. Adding a market is a loosening.
    function queuePool(MandateVault.State storage s, MandateVault.Links memory l, address pool, uint128 minLiquidity)
        external
    {
        _checkPool(s, l, pool);
        s.pendingPool = pool;
        s.pendingPoolMinLiquidity = minLiquidity;
        s.poolAddAt = uint64(block.timestamp) + l.loosenDelay;
        emit MandateVault.PoolQueued(pool, s.poolAddAt);
    }

    /// @notice List the queued pool once its delay has passed, checking it again as it is now. A pool listed before
    ///         and disabled since is enabled again, with its new liquidity floor.
    function applyPool(MandateVault.State storage s, MandateVault.Links memory l) external {
        address pool = s.pendingPool;
        if (pool == address(0)) revert MandateVault.NothingQueued();
        if (block.timestamp < s.poolAddAt) revert MandateVault.TooEarly(s.poolAddAt);
        if (block.timestamp > s.poolAddAt + APPLY_WINDOW) revert MandateVault.ChangeExpired(s.poolAddAt);
        (address asset, bool assetIsToken0, uint24 fee) = _checkPool(s, l, pool);
        bool relisting = s.pools[pool].asset != address(0);
        if (!relisting && s.poolList.length >= MAX_POOLS) revert MandateVault.TooManyPools();
        s.pools[pool] = MandateVault.PoolCfg({
            asset: asset,
            assetIsToken0: assetIsToken0,
            fee: fee,
            enabled: true,
            sellOnly: false,
            minLiquidity: s.pendingPoolMinLiquidity,
            assetCodeHash: asset.codehash
        });
        if (!relisting) {
            s.poolOfAsset[asset] = pool;
            s.poolList.push(pool);
        }
        s.pendingPool = address(0);
        s.poolAddAt = 0;
        emit MandateVault.PoolAdded(pool, asset, fee);
    }

    /// @dev A pool qualifies if the factory made it, it pairs the quote token with an asset no other listed pool
    ///      trades, and its history covers the TWAP window.
    function _checkPool(MandateVault.State storage s, MandateVault.Links memory l, address pool)
        private
        view
        returns (address asset, bool assetIsToken0, uint24 fee)
    {
        if (pool == address(0)) revert MandateVault.ZeroAddress();
        IPoolOracle p = IPoolOracle(pool);
        address t0 = p.token0();
        address t1 = p.token1();
        fee = p.fee();
        if (l.factory.getPool(t0, t1, fee) != pool) revert MandateVault.PoolInvalid("not from factory");
        if (t0 == address(l.quote)) {
            asset = t1;
            assetIsToken0 = false;
        } else if (t1 == address(l.quote)) {
            asset = t0;
            assetIsToken0 = true;
        } else {
            revert MandateVault.PoolInvalid("not against quote");
        }
        address listed = s.poolOfAsset[asset];
        if (listed != address(0) && listed != pool) revert MandateVault.PoolInvalid("asset listed");
        _checkCardinality(pool, s.mandate.twapWindow);
    }

    // ------------------------------------------------------------------------------------------------ the agent

    /// @notice Make the queued agent key the agent once its delay has passed, with a fresh budget and heartbeat.
    function applyAgent(MandateVault.State storage s, address owner) external {
        address next = s.pendingAgent;
        if (next == address(0)) revert MandateVault.NothingQueued();
        if (block.timestamp < s.agentChangeAt) revert MandateVault.TooEarly(s.agentChangeAt);
        if (block.timestamp > s.agentChangeAt + APPLY_WINDOW) revert MandateVault.ChangeExpired(s.agentChangeAt);
        if (next == owner || next == s.guardian) revert MandateVault.RolesNotDistinct();
        s.agent = next;
        s.agentExpiry = s.pendingAgentExpiry;
        s.agentBudgetQuote = s.pendingAgentBudget;
        s.agentSpentQuote = 0;
        s.lastHeartbeat = uint64(block.timestamp);
        s.pendingAgent = address(0);
        s.agentChangeAt = 0;
        emit MandateVault.AgentSet(next, s.agentExpiry, s.agentBudgetQuote);
    }
}
