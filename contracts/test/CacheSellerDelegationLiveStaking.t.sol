// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {CacheSellerDelegation} from "../src/CacheSellerDelegation.sol";
import {IAntseedRegistry} from "../src/external/antseed/interfaces/IAntseedRegistry.sol";
import {IAntseedChannels} from "../src/external/antseed/interfaces/IAntseedChannels.sol";

// ─────────────────────────────────────────────────────────────────────────────
//  Live-contract read/write surfaces not present in the trimmed AntSeed mirrors.
// ─────────────────────────────────────────────────────────────────────────────

/// @dev ERC-8004 IdentityRegistry (proxy 0x8004A169…a432). `register(string)`
///      mints an agent NFT to the caller and returns its id.
interface IERC8004Identity {
    function register(string calldata agentUri) external returns (uint256 agentId);
    function transferFrom(address from, address to, uint256 tokenId) external;
    function ownerOf(uint256 tokenId) external view returns (address);
}

/// @dev AntseedStaking (0x3652E6…c8e6). `stakeFor` requires `seller` to own
///      `agentId` and pulls `amount` USDC from msg.sender.
interface IAntseedStakingLive {
    function stakeFor(address seller, uint256 agentId, uint256 amount) external;
    function isStakedAboveMin(address seller) external view returns (bool);
    function getStake(address seller) external view returns (uint256);
    function getAgentId(address seller) external view returns (uint256);
    function MIN_SELLER_STAKE() external view returns (uint256);
}

interface IChannelsRead {
    function domainSeparator() external view returns (bytes32);
    function PLATFORM_FEE_BPS() external view returns (uint256);
}

interface IDepositsExtra {
    function deposit(address buyer, uint256 amount) external;
}

/// @notice Forks Base mainnet and exercises the *real* AntSeed staking gate.
///
/// @dev    This is the companion to `CacheSellerDelegationForkTest`
///         (CacheSellerDelegation.t.sol), which `mockCall`s `isStakedAboveMin`
///         / `getAgentId` to drive the settle path in isolation. That proved the
///         USDC-forwarding logic; it did NOT prove the staking gate is
///         satisfiable for a *contract* seller. THIS test closes that gap
///         (verifier item AS-DELEGATION-2 / AS-DELEGATION-1 follow-up):
///
///           1. Deploy a fresh CacheSellerDelegation on the fork.
///           2. Register an ERC-8004 agent (owned by the test contract).
///           3. transferFrom the agent to the delegation (the seller).
///           4. Approve USDC, call AntseedStaking.stakeFor(delegation, id, 10 USDC).
///           5. Assert isStakedAboveMin(delegation) == true — NO mockCall.
///           6. Run a full reserve → settle round-trip with NO mockCalls at all
///              (real staking, real getAgentId, real emissions accrual).
///           7. Assert vault USDC increased by the expected post-fee amount.
///
///         No anti-griefing workaround was needed: stakeFor only requires the
///         seller to own the agent NFT and the caller to fund the USDC, both of
///         which a funded test address can satisfy. (If AntSeed ever adds such
///         protections, the deal-USDC + stake-from-funded-address shape used
///         here is already the documented fallback.)
contract CacheSellerDelegationLiveStakingTest is Test {
    // Base mainnet reference addresses.
    address constant REGISTRY = 0xf33fC901BFa97326379A369401F4490E231B69B0;
    address constant USDC = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;

    bytes32 constant RESERVE_AUTH_TYPEHASH =
        keccak256("ReserveAuth(bytes32 channelId,uint128 maxAmount,uint256 deadline)");
    bytes32 constant SPENDING_AUTH_TYPEHASH =
        keccak256("SpendingAuth(bytes32 channelId,uint256 cumulativeAmount,bytes32 metadataHash)");

    CacheSellerDelegation del;
    IAntseedRegistry registry;
    address channels;
    address deposits;
    address staking;
    address identity;

    address operator = makeAddr("operator");
    address vault = makeAddr("vault");

    address buyer;
    uint256 buyerKey;

    function setUp() public {
        string memory rpc = vm.envOr("BASE_RPC_URL", string("https://mainnet.base.org"));
        vm.createSelectFork(rpc);

        registry = IAntseedRegistry(REGISTRY);
        channels = registry.channels();
        deposits = registry.deposits();
        staking = registry.staking();
        identity = registry.identityRegistry();

        del = new CacheSellerDelegation(REGISTRY, operator, USDC, vault);

        (buyer, buyerKey) = makeAddrAndKey("buyer");
    }

    function _sign(bytes32 structHash) internal view returns (bytes memory) {
        bytes32 domainSep = IChannelsRead(channels).domainSeparator();
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSep, structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(buyerKey, digest);
        return abi.encodePacked(r, s, v);
    }

    /// @dev Register an agent (owned by a funded EOA), then hand it to the
    ///      delegation and stake `amount` USDC against it via the live staking
    ///      contract. Returns the agentId.
    /// @dev The registrant must be an EOA: `register` does a `_safeMint`, which
    ///      reverts `ERC721InvalidReceiver` for a contract with no
    ///      `onERC721Received` hook. A pranked EOA mirrors the production path
    ///      (a deployer/operator EOA registers, then transfers to the contract).
    function _registerTransferAndStake(uint256 amount) internal returns (uint256 agentId) {
        address agentOwner = makeAddr("agentOwner");
        vm.startPrank(agentOwner);

        // 1. Register an ERC-8004 agent — minted to the registrant EOA.
        agentId = IERC8004Identity(identity).register("https://cache.puttowork.co/agent.json");
        assertEq(IERC8004Identity(identity).ownerOf(agentId), agentOwner, "agent minted to registrant");
        assertGt(agentId, 0, "agentId is non-zero (0 == unset in staking)");

        // 2. Transfer the agent to the delegation (the seller). Plain transferFrom
        //    (not safeTransferFrom) so the contract recipient needs no receiver hook.
        IERC8004Identity(identity).transferFrom(agentOwner, address(del), agentId);
        assertEq(IERC8004Identity(identity).ownerOf(agentId), address(del), "delegation owns the agent");

        // 3. Fund USDC and stake. AntseedStaking.stakeFor pulls from msg.sender.
        vm.stopPrank();
        deal(USDC, agentOwner, amount);
        vm.startPrank(agentOwner);
        IERC20(USDC).approve(staking, amount);
        IAntseedStakingLive(staking).stakeFor(address(del), agentId, amount);

        vm.stopPrank();
    }

    /// @notice The staking gate is satisfiable for our contract seller. NO mockCall.
    function test_liveStaking_stakeMakesDelegationStakedAboveMin() public {
        uint256 minStake = IAntseedStakingLive(staking).MIN_SELLER_STAKE();
        assertFalse(IAntseedStakingLive(staking).isStakedAboveMin(address(del)), "not staked pre-stake");

        uint256 agentId = _registerTransferAndStake(minStake);

        assertTrue(IAntseedStakingLive(staking).isStakedAboveMin(address(del)), "staked above min");
        assertEq(IAntseedStakingLive(staking).getStake(address(del)), minStake, "stake recorded");
        assertEq(IAntseedStakingLive(staking).getAgentId(address(del)), agentId, "agent bound to seller");
    }

    /// @notice Full reserve → settle round trip against the LIVE staking gate,
    ///         with NO mockCalls. Proves a really-staked delegation can open a
    ///         channel (no SellerNotStaked revert) and that net USDC lands on the
    ///         immutable vault.
    function test_liveStaking_settleRoundTrip_noMocks() public {
        // Stake 10 USDC (== MIN_SELLER_STAKE) so reserve() passes the real gate.
        _registerTransferAndStake(IAntseedStakingLive(staking).MIN_SELLER_STAKE());
        assertTrue(IAntseedStakingLive(staking).isStakedAboveMin(address(del)), "live-staked above min");

        uint128 maxAmount = 1_000_000; // 1 USDC == FIRST_SIGN_CAP
        uint128 settleAmount = 500_000; // settle 0.5 USDC
        uint256 deadline = block.timestamp + 1 days;
        bytes32 salt = keccak256("cache.delegation.live-staking");

        // 1. Fund the buyer's deposit balance in the real AntseedDeposits.
        deal(USDC, address(this), maxAmount);
        IERC20(USDC).approve(deposits, maxAmount);
        IDepositsExtra(deposits).deposit(buyer, maxAmount);

        // 2. Buyer signs ReserveAuth; operator opens the channel via the delegation.
        bytes32 channelId = IAntseedChannels(channels).computeChannelId(buyer, address(del), salt);
        bytes32 reserveStruct = keccak256(abi.encode(RESERVE_AUTH_TYPEHASH, channelId, maxAmount, deadline));
        bytes memory reserveSig = _sign(reserveStruct);

        vm.prank(operator);
        del.reserve(buyer, salt, maxAmount, deadline, reserveSig);

        // 3. Buyer signs SpendingAuth; operator settles via the delegation.
        bytes memory metadata = "";
        bytes32 metadataHash = keccak256(metadata);
        bytes32 spendStruct =
            keccak256(abi.encode(SPENDING_AUTH_TYPEHASH, channelId, uint256(settleAmount), metadataHash));
        bytes memory spendingSig = _sign(spendStruct);

        uint256 vaultBefore = IERC20(USDC).balanceOf(vault);

        vm.prank(operator);
        uint256 net = del.settle(channelId, settleAmount, metadata, spendingSig);

        // 4. USDC lands on the immutable vault, net of the on-chain platform fee.
        uint256 feeBps = IChannelsRead(channels).PLATFORM_FEE_BPS();
        uint256 expected = settleAmount - (settleAmount * feeBps) / 10_000;
        assertEq(net, expected, "net payout net of platform fee");
        assertEq(IERC20(USDC).balanceOf(vault) - vaultBefore, expected, "vault credited post-fee amount");
        console.log("platform fee bps     :", feeBps);
        console.log("vault USDC delta     :", IERC20(USDC).balanceOf(vault) - vaultBefore);
    }
}
