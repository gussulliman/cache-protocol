// SPDX-License-Identifier: MIT
// DEFAULT: DRY-RUN. Broadcasting is GATED behind CONFIRM_BROADCAST=1.
// DRY-RUN ONLY. Mini agents NEVER set CONFIRM_BROADCAST=1.
pragma solidity ^0.8.26;

import {Script, console} from "forge-std/Script.sol";
import {CacheUsageLogger} from "../src/CacheUsageLogger.sol";

/// @title DeployCacheUsageLogger
/// @notice Deploys `CacheUsageLogger`, the weekly Merkle-root attestation
///         contract for the hybrid-mode depositor-quota system.
///
/// @dev    SAFETY MODEL — mirrors `DeployCacheSellerDelegation.s.sol`:
///         this script defaults to DRY-RUN. It logs the constructor args and
///         the CREATE address the deploy WOULD use, and broadcasts NOTHING,
///         unless the operator explicitly sets `CONFIRM_BROADCAST=1`. Even
///         then, a real on-chain deploy only happens when forge is invoked
///         with `--broadcast`.
///
/// Env (always read):
///   CACHE_PUBLISHER_ADDRESS  Backend signer EOA authorised to publish roots
///
/// Env (broadcast path only, CONFIRM_BROADCAST=1):
///   DEPLOYER_PRIVATE_KEY     Deployer EOA key (owner = deployer at construct time)
///
/// DRY-RUN (default):
///   CACHE_PUBLISHER_ADDRESS=0x... \
///   forge script script/DeployCacheUsageLogger.s.sol --rpc-url $BASE_RPC_URL
///
/// BROADCAST (only on Angus's explicit instruction):
///   CONFIRM_BROADCAST=1 DEPLOYER_PRIVATE_KEY=... CACHE_PUBLISHER_ADDRESS=0x... \
///   forge script script/DeployCacheUsageLogger.s.sol \
///     --rpc-url $BASE_RPC_URL --broadcast --verify
///
/// POST-DEPLOY: owner = deployer EOA. Transfer ownership to the Safe via a
/// separate runbook step (`transferOwnership(SAFE_ADDRESS)`), then rotate
/// the publisher with `setPublisher` if needed.
contract DeployCacheUsageLogger is Script {
    function run() external {
        address publisher = vm.envAddress("CACHE_PUBLISHER_ADDRESS");

        bool confirmBroadcast = vm.envOr("CONFIRM_BROADCAST", uint256(0)) == 1;

        console.log("=== CacheUsageLogger deploy ===");
        console.log("publisher :", publisher);

        if (!confirmBroadcast) {
            _dryRun(publisher);
            return;
        }

        _broadcast(publisher);
    }

    // ─────────────────────────────────────────────────────────────────────
    //                              DRY-RUN
    // ─────────────────────────────────────────────────────────────────────

    function _dryRun(address publisher) internal view {
        // Compute the address the contract WOULD deploy to from this sender's
        // current nonce, without broadcasting any transaction.
        uint256 nonce = vm.getNonce(msg.sender);
        address predicted = vm.computeCreateAddress(msg.sender, nonce);

        console.log("");
        console.log("**********************************************************************");
        console.log("*  DRY-RUN -- NOTHING WAS BROADCAST.                                 *");
        console.log("*  DRY-RUN ONLY. Mini agents NEVER set CONFIRM_BROADCAST=1.          *");
        console.log("*  Set CONFIRM_BROADCAST=1 (and pass --broadcast) to deploy for real.*");
        console.log("**********************************************************************");
        console.log("deployer  :", msg.sender);
        console.log("nonce     :", nonce);
        console.log("publisher :", publisher);
        console.log("DRY_RUN -- would have deployed CacheUsageLogger at:", predicted);
    }

    // ─────────────────────────────────────────────────────────────────────
    //                              BROADCAST
    // ─────────────────────────────────────────────────────────────────────

    function _broadcast(address publisher) internal {
        uint256 deployerPk = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address deployer = vm.addr(deployerPk);

        console.log("");
        console.log(">>> CONFIRM_BROADCAST=1 -- BROADCASTING. <<<");
        console.log("deployer :", deployer);

        vm.startBroadcast(deployerPk);

        // Constructor sets owner = deployer (msg.sender during broadcast).
        CacheUsageLogger logger = new CacheUsageLogger(publisher);

        vm.stopBroadcast();

        console.log("");
        console.log("=== DEPLOYED ===");
        console.log("CacheUsageLogger :", address(logger));
        console.log("publisher        :", logger.publisher());
        console.log("owner            :", logger.owner());
        console.log("etherscan        : https://basescan.org/address/", address(logger));
        console.log("");
        console.log("NEXT: transferOwnership(SAFE_ADDRESS) from the deployer EOA (one-shot).");
    }
}
