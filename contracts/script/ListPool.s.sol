// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {MandateVault} from "../src/MandateVault.sol";
import {ReferenceFeed} from "../src/ReferenceFeed.sol";
import {Networks} from "./Deploy.s.sol";
import {console} from "forge-std/Script.sol";

/// @notice The listing steps after the deploy, one transaction each, so a run can stop and resume between them:
///         `queue(vault, pool)` by the owner (the pool must be in this network's table, its history must cover the
///         mandate's TWAP window, and nothing may be pending), then `applyPending(vault)` by anyone once the loosening
///         delay has passed. `daruma_core.deploy` runs them in turn for every pool in the table.
contract ListPool is Networks {
    function queue(MandateVault vault, address pool) external {
        Net memory n = net();
        bool known = false;
        for (uint256 i = 0; i < n.pools.length; i++) {
            if (n.pools[i].pool == pool) known = true;
        }
        require(known, "ListPool: the pool is not in this network's table");
        (address pending,, uint64 at) = vault.pendingPoolState();
        // a queued pool not applied within the vault's seven-day window has expired and may be queued over
        require(pending == address(0) || block.timestamp > at + 7 days, "ListPool: another pool is pending");
        require(historyCovers(pool, vault.currentMandate().twapWindow), "ListPool: the pool's history is too short");
        require(historyReady(vault, pool), "ListPool: the pool holds too few observations; fill it first");
        ReferenceFeed feed = ReferenceFeed(address(vault.REFERENCE()));
        (bool enabled,,,,) = feed.configOf(pool);
        startBroadcast();
        // a pool the deploy could not configure (its history was short then) is configured now, from its average
        if (!enabled) configureFeed(feed, pool, vault.currentMandate().twapWindow);
        vault.queuePool(pool, 0);
        vm.stopBroadcast();
        console.log("queued", pool);
    }

    function applyPending(MandateVault vault) external {
        (address pool,,) = vault.pendingPoolState();
        require(pool != address(0), "ListPool: nothing is pending");
        startBroadcast();
        vault.applyPool();
        vm.stopBroadcast();
        console.log("applied", pool);
    }
}
