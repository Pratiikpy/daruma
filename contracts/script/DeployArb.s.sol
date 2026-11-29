// SPDX-License-Identifier: MIT
pragma solidity 0.8.28;

import {ArbExecutor, IVaultForArb} from "../src/ArbExecutor.sol";
import {Script, console} from "forge-std/Script.sol";

interface IV2FactoryLength {
    function allPairsLength() external view returns (uint256);
}

/// @notice Deploys the vault's `ArbExecutor` and approves the V2 venues it may trade, signed by the vault's owner.
///         Reads VAULT, and DEPLOYER_KEY when set (from the environment, never the command line). On HSK Chain mainnet
///         it approves HyperIndex (a Uniswap V2 fork, fee fixed at 30 bp) and WoofSwap (Solidly-style, fee read from
///         its factory on every trade); on testnet neither exists, so none is approved. Each factory must have code and
///         answer `allPairsLength`, or the script stops (research/hsk/HSK_FACTS.md).
contract DeployArb is Script {
    address internal constant HYPERINDEX = 0x09ee9eCc6E2B458508E05Da7f90E324AE54620D2;
    address internal constant WOOFSWAP = 0x40d7C438Cc61D97597284994379166Ad571c27c4;

    function run() external returns (ArbExecutor executor) {
        require(block.chainid == 177 || block.chainid == 133, "not HSK Chain");
        IVaultForArb vault = IVaultForArb(vm.envAddress("VAULT"));
        require(address(vault).code.length > 0, "no vault at VAULT");
        if (vm.envExists("DEPLOYER_KEY")) vm.startBroadcast(vm.envUint("DEPLOYER_KEY"));
        else vm.startBroadcast();
        executor = new ArbExecutor(vault);
        if (block.chainid == 177) {
            approve(executor, HYPERINDEX, ArbExecutor.Kind.UniV2, 30);
            approve(executor, WOOFSWAP, ArbExecutor.Kind.Solidly, 0);
        }
        vm.stopBroadcast();
        console.log("executor", address(executor));
    }

    function approve(ArbExecutor executor, address factory, ArbExecutor.Kind kind, uint16 feeBps) internal {
        require(factory.code.length > 0, "a venue factory has no code");
        IV2FactoryLength(factory).allPairsLength();
        executor.setFactory(factory, kind, feeBps);
    }
}
