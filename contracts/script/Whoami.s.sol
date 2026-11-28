// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {Script, console} from "forge-std/Script.sol";

/// @notice The address DEPLOYER_KEY signs for, derived from the key itself: the deploy tool compares it with the
///         address it was told, before anything is sent. The key stays in the environment.
contract Whoami is Script {
    function run() external view {
        console.log("signer", vm.addr(vm.envUint("DEPLOYER_KEY")));
    }
}
