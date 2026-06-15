// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Script, console} from "forge-std/Script.sol";
import {DiemVault, IDiem, ISlipStreamRouter, ISlipStreamQuoter} from "../src/DiemVault.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

/// @notice Deploy DiemVault to Base mainnet.
/// @dev Usage:
///   forge script script/DeployDiemVault.s.sol \
///     --rpc-url $BASE_RPC_URL \
///     --private-key $DEPLOYER_PRIVATE_KEY \
///     --broadcast --verify
///
/// Deploy flow (atomic via vm.startBroadcast):
///   1. Deploy DiemVault with the deployer EOA as initial owner (so the
///      deployer can immediately call setDepositCap in the same script).
///   2. setDepositCap(VAULT_DEPOSIT_CAP) if provided.
///   3. transferOwnership(VAULT_OWNER) — hand off to the Safe (or whoever).
///
/// Why the deployer-then-transfer pattern (instead of constructing with the
/// final owner): vault.setDepositCap is `onlyOwner`, so if we constructed
/// with owner = Safe, the deployer wouldn't be able to set the cap in the
/// same broadcast. Either we'd have to do a second tx from the Safe (more
/// gas, more steps, easy to forget), or we deploy uncapped (dangerous —
/// briefly leaves the vault open before the Safe gets around to setting a
/// cap, during which someone could over-deposit). The deployer-then-transfer
/// pattern is the standard ergonomic fix.
///
/// Trust impact: zero. The vault is owned by the deployer for the duration
/// of this single script run (a few ms), then permanently by VAULT_OWNER.
/// No one else can interact in that window because the script is the only
/// thing executing.
contract DeployDiemVault is Script {
    // Base mainnet
    address constant DIEM = 0xF4d97F2da56e8c3098f3a8D538DB630A2606a024;
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    /// @notice Aerodrome SlipStream SwapRouter on Base.
    address constant SLIPSTREAM_ROUTER = 0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5;
    /// @notice Aerodrome SlipStream Quoter on Base.
    address constant SLIPSTREAM_QUOTER = 0x254cF9E1E6e233aa1AC962CB9B05b2cfeAaE15b0;
    /// @notice tickSpacing of the live USDC/DIEM SlipStream pool (0xbc3231036…0823).
    int24 constant USDC_DIEM_TICK_SPACING = 100;

    function run() external returns (DiemVault vault) {
        address finalOwner = vm.envAddress("VAULT_OWNER");
        uint256 depositCap = vm.envOr("VAULT_DEPOSIT_CAP", uint256(0));

        vm.startBroadcast();

        // 1. Deploy with deployer as initial owner so step 2 succeeds.
        vault = new DiemVault(
            IDiem(DIEM),
            IERC20(USDC),
            ISlipStreamRouter(SLIPSTREAM_ROUTER),
            ISlipStreamQuoter(SLIPSTREAM_QUOTER),
            USDC_DIEM_TICK_SPACING,
            msg.sender
        );

        // 2. Set the deposit cap before handing the vault off.
        if (depositCap > 0) {
            vault.setDepositCap(depositCap);
        }

        // 3. Transfer ownership to the final owner (Safe). Single-step because
        //    DiemVault uses OZ Ownable, not Ownable2Step.
        vault.transferOwnership(finalOwner);

        vm.stopBroadcast();

        console.log("DiemVault deployed at:", address(vault));
        console.log("Final owner:", finalOwner);
        console.log("Deposit cap (0 = uncapped):", depositCap);
    }
}
