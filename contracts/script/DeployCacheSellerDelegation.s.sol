// SPDX-License-Identifier: MIT
// DEFAULT: DRY-RUN. Broadcasting is GATED behind CONFIRM_BROADCAST=1.
// Do not broadcast against Base mainnet without Angus's explicit instruction.
pragma solidity ^0.8.26;

import {Script, console} from "forge-std/Script.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {IERC4626} from "@openzeppelin/contracts/interfaces/IERC4626.sol";
import {CacheSellerDelegation} from "../src/CacheSellerDelegation.sol";
import {IAntseedRegistry} from "../src/external/antseed/interfaces/IAntseedRegistry.sol";

/// @notice ERC-8004 IdentityRegistry surface used by this deploy.
/// @dev    Verified against the live Base implementation
///         (impl 0x7274e874ca62410a93bd8bf61c69d8045e399c02, proxy
///         registry.identityRegistry() == 0x8004A169FB4a3325136EB29fA0ceB6D2e539a432).
///         `register(string)` mints an ERC-721 agent to the caller and returns
///         the new agentId; `transferFrom` hands it to the delegation.
interface IIdentityRegistry {
    function register(string calldata agentUri) external returns (uint256 agentId);
    function transferFrom(address from, address to, uint256 tokenId) external;
    function ownerOf(uint256 tokenId) external view returns (address);
}

/// @notice AntseedStaking surface used by this deploy.
/// @dev    `stakeFor(seller, agentId, amount)` requires `seller` to own
///         `agentId` and pulls `amount` USDC from msg.sender (the deployer).
///         Live Base address: registry.staking() == 0x3652E6B22919bd322A25723B94BB207602E5c8e6.
interface IAntseedStakingDeploy {
    function stakeFor(address seller, uint256 agentId, uint256 amount) external;
    function isStakedAboveMin(address seller) external view returns (bool);
}

/// @title DeployCacheSellerDelegation
/// @notice Deploys `CacheSellerDelegation` and (optionally) wires up the
///         ERC-8004 agent + AntSeed seller stake in a single broadcast.
///
/// @dev    SAFETY MODEL — mirrors AntSeed's `script/DeployDiemStakingProxy.s.sol`:
///         this script defaults to DRY-RUN. It logs the constructor args and the
///         CREATE address the deploy WOULD use, and broadcasts NOTHING, unless
///         the operator explicitly sets `CONFIRM_BROADCAST=1`. Even then, a real
///         on-chain deploy only happens when forge is invoked with `--broadcast`.
///
/// Env (always read):
///   ANTSEED_REGISTRY  AntSeed address book (Base: 0xf33fC901BFa97326379A369401F4490E231B69B0)
///   OPERATOR_ADDRESS  First authorized operator EOA (tx-signer, never custodian)
///   USDC_ADDRESS      USDC on Base (0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913)
///   VAULT_ADDRESS     cache. DIEM vault (immutable USDC destination)
///
/// Env (broadcast path only, CONFIRM_BROADCAST=1):
///   DEPLOYER_PRIVATE_KEY  Deployer EOA key (owner = deployer at construct time)
///   CACHE_REGISTER_AGENT  1 = register a fresh ERC-8004 agent, transfer to delegation
///   CACHE_AGENT_URI       Agent metadata URI (e.g. https://cache.puttowork.co/agent.json)
///   CACHE_AGENT_ID        If REGISTER_AGENT != 1 and this > 0, transfer this existing agent
///   CACHE_STAKE_USDC      If > 0, approve + stakeFor(delegation, agentId, amount) (10000000 = 10 USDC)
///
/// DRY-RUN (default):
///   forge script script/DeployCacheSellerDelegation.s.sol --rpc-url $BASE_RPC_URL
///
/// BROADCAST (only on Angus's explicit instruction — see LAUNCH_RUNBOOK Part 13 Step 2):
///   CONFIRM_BROADCAST=1 DEPLOYER_PRIVATE_KEY=... CACHE_REGISTER_AGENT=1 \
///   CACHE_AGENT_URI="https://cache.puttowork.co/agent.json" CACHE_STAKE_USDC=10000000 \
///   forge script script/DeployCacheSellerDelegation.s.sol \
///     --rpc-url $BASE_RPC_URL --broadcast --verify
///
// ─────────────────────────────────────────────────────────────────────────────
// NEXT STEPS — Angus walks these via Safe UI (see scripts/safe-tx-builder.ts,
// which emits ready-to-import Safe Transaction Builder JSONs for steps 1-4):
//   1. transferOwnership(SAFE_ADDRESS) — call from deployer EOA (one-shot)
//   2. From the Safe, call setOperator(SMART_ACCOUNT_ADDRESS, true)
//   3. From the Safe, call setOperator(NODE_IDENTITY_ADDRESS, true)
//      (the libp2p node identity wallet — see LAUNCH_RUNBOOK Part 13 Step 6)
//   4. Set vault.keeper = SMART_ACCOUNT_ADDRESS (Safe tx on the vault contract)
// ─────────────────────────────────────────────────────────────────────────────
contract DeployCacheSellerDelegation is Script {
    function run() external {
        address registry = vm.envAddress("ANTSEED_REGISTRY");
        address operator = vm.envAddress("OPERATOR_ADDRESS");
        address usdc = vm.envAddress("USDC_ADDRESS");
        address vault = vm.envAddress("VAULT_ADDRESS");

        bool confirmBroadcast = vm.envOr("CONFIRM_BROADCAST", uint256(0)) == 1;

        console.log("=== CacheSellerDelegation deploy ===");
        console.log("registry :", registry);
        console.log("operator :", operator);
        console.log("usdc     :", usdc);
        console.log("vault    :", vault);

        if (!confirmBroadcast) {
            _dryRun();
            return;
        }

        _broadcast(registry, operator, usdc, vault);
    }

    // ─────────────────────────────────────────────────────────────────────
    //                              DRY-RUN
    // ─────────────────────────────────────────────────────────────────────

    function _dryRun() internal view {
        // Compute the address the contract WOULD deploy to from this sender's
        // current nonce, without broadcasting any transaction.
        uint256 nonce = vm.getNonce(msg.sender);
        address predicted = vm.computeCreateAddress(msg.sender, nonce);

        console.log("");
        console.log("**********************************************************************");
        console.log("*  DRY-RUN -- NOTHING WAS BROADCAST.                                 *");
        console.log("*  Set CONFIRM_BROADCAST=1 (and pass --broadcast) to deploy for real.*");
        console.log("**********************************************************************");
        console.log("deployer :", msg.sender);
        console.log("nonce    :", nonce);
        console.log("DRY_RUN -- would have deployed CacheSellerDelegation at:", predicted);
    }

    // ─────────────────────────────────────────────────────────────────────
    //                              BROADCAST
    // ─────────────────────────────────────────────────────────────────────

    function _broadcast(address registry, address operator, address usdc, address vault) internal {
        uint256 deployerPk = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address deployer = vm.addr(deployerPk);

        bool registerAgent = vm.envOr("CACHE_REGISTER_AGENT", uint256(0)) == 1;
        uint256 existingAgentId = vm.envOr("CACHE_AGENT_ID", uint256(0));
        uint256 stakeAmount = vm.envOr("CACHE_STAKE_USDC", uint256(0));
        string memory agentUri = vm.envOr("CACHE_AGENT_URI", string(""));

        // === Pre-broadcast safety checks ===
        // This whole method is the CONFIRM_BROADCAST=1 gate (run() only calls
        // _broadcast when confirmBroadcast is true), so these run before any
        // vm.startBroadcast state change but never on the dry-run path.
        {
            // CHECK 1: vault must implement ERC-4626 asset() returning DIEM.
            //           Guards against VAULT_ADDRESS env typo deploying delegation
            //           with wrong vault (IRREVERSIBLE — vault is immutable in
            //           CacheSellerDelegation).
            try IERC4626(vault).asset() returns (address assetAddr) {
                // DIEM on Base mainnet:
                require(
                    assetAddr == 0xF4d97F2da56e8c3098f3a8D538DB630A2606a024,
                    "DeployCacheSellerDelegation: VAULT_ADDRESS not a DIEM vault"
                );
            } catch {
                revert("DeployCacheSellerDelegation: VAULT_ADDRESS is not an ERC-4626");
            }

            // CHECK 2: refuse to deploy without stake.
            //           Avoids the "deployed but non-staked seller" footgun.
            require(
                stakeAmount > 0,
                "DeployCacheSellerDelegation: CACHE_STAKE_USDC must be >= 10000000 (10 USDC)"
            );
        }

        console.log("");
        console.log(">>> CONFIRM_BROADCAST=1 -- BROADCASTING. <<<");
        console.log("deployer :", deployer);

        address identity = IAntseedRegistry(registry).identityRegistry();
        address staking = IAntseedRegistry(registry).staking();
        console.log("identity :", identity);
        console.log("staking  :", staking);

        vm.startBroadcast(deployerPk);

        // 1. Deploy. Constructor sets owner = deployer (msg.sender during broadcast)
        //    so the same script can register/transfer/stake before hand-off.
        CacheSellerDelegation delegation = new CacheSellerDelegation(registry, operator, usdc, vault);

        // 2. Resolve / acquire the ERC-8004 agent and hand it to the delegation.
        uint256 agentId = 0;
        if (registerAgent) {
            agentId = IIdentityRegistry(identity).register(agentUri);
            IIdentityRegistry(identity).transferFrom(deployer, address(delegation), agentId);
        } else if (existingAgentId > 0) {
            agentId = existingAgentId;
            IIdentityRegistry(identity).transferFrom(deployer, address(delegation), agentId);
        }

        // 3. Stake the seller stake against the delegation (delegation must own
        //    agentId; AntseedStaking pulls USDC from the deployer).
        if (stakeAmount > 0) {
            require(agentId > 0, "stake requires an agent (set CACHE_REGISTER_AGENT=1 or CACHE_AGENT_ID)");
            IERC20(usdc).approve(staking, stakeAmount);
            IAntseedStakingDeploy(staking).stakeFor(address(delegation), agentId, stakeAmount);
        }

        vm.stopBroadcast();

        console.log("");
        console.log("=== DEPLOYED ===");
        console.log("CacheSellerDelegation :", address(delegation));
        console.log("agent ID              :", agentId);
        console.log("stake (USDC, 6dp)     :", stakeAmount);
        if (stakeAmount > 0) {
            console.log("isStakedAboveMin      :", IAntseedStakingDeploy(staking).isStakedAboveMin(address(delegation)));
        }
        console.log("etherscan             : https://basescan.org/address/", address(delegation));
        console.log("");
        console.log("NEXT: run scripts/safe-tx-builder.ts, then walk LAUNCH_RUNBOOK Part 13 Steps 3-5.");
    }
}
