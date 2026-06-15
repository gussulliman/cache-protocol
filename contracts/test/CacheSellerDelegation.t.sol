// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

import {CacheSellerDelegation} from "../src/CacheSellerDelegation.sol";
import {AntseedSellerDelegation} from "../src/external/antseed/AntseedSellerDelegation.sol";
import {IAntseedRegistry} from "../src/external/antseed/interfaces/IAntseedRegistry.sol";
import {IAntseedChannels} from "../src/external/antseed/interfaces/IAntseedChannels.sol";
import {IAntseedDeposits} from "../src/external/antseed/interfaces/IAntseedDeposits.sol";

// ═══════════════════════════════════════════════════════════════════════════
//                                  MOCKS
// ═══════════════════════════════════════════════════════════════════════════

/// @dev Minimal ERC20 with a public `mint` for test funding.
contract MockERC20 {
    string public name;
    string public symbol;
    uint8 public decimals;
    uint256 public totalSupply;
    mapping(address => uint256) public balanceOf;
    mapping(address => mapping(address => uint256)) public allowance;

    constructor(string memory n, string memory s, uint8 d) {
        name = n;
        symbol = s;
        decimals = d;
    }

    function mint(address to, uint256 amt) external {
        balanceOf[to] += amt;
        totalSupply += amt;
    }

    function transfer(address to, uint256 amt) external returns (bool) {
        balanceOf[msg.sender] -= amt;
        balanceOf[to] += amt;
        return true;
    }

    function approve(address sp, uint256 amt) external returns (bool) {
        allowance[msg.sender][sp] = amt;
        return true;
    }

    function transferFrom(address f, address t, uint256 amt) external returns (bool) {
        allowance[f][msg.sender] -= amt;
        balanceOf[f] -= amt;
        balanceOf[t] += amt;
        return true;
    }
}

/// @dev Registry: public vars satisfy the IAntseedRegistry getter surface.
contract MockAntseedRegistry is IAntseedRegistry {
    address public channels;
    address public stats;
    address public deposits;
    address public staking;
    address public emissions;
    address public antsToken;
    address public identityRegistry;
    address public protocolReserve;
    address public teamWallet;

    constructor(address _channels, address _deposits, address _staking, address _emissions, address _ants) {
        channels = _channels;
        deposits = _deposits;
        staking = _staking;
        emissions = _emissions;
        antsToken = _ants;
    }
}

/// @dev Deposits mock: the base only needs `usdc()`.
contract MockAntseedDeposits {
    address public usdc;

    constructor(address _usdc) {
        usdc = _usdc;
    }
}

/// @dev Channels mock: each lifecycle call mints `nextPayout` USDC to the
///      caller (the delegation contract), simulating a seller payout landing.
contract MockAntseedChannels {
    MockERC20 public usdc;
    uint256 public nextPayout;

    constructor(address _usdc) {
        usdc = MockERC20(_usdc);
    }

    function setNextPayout(uint256 p) external {
        nextPayout = p;
    }

    function _pay() internal {
        if (nextPayout > 0) usdc.mint(msg.sender, nextPayout);
    }

    function reserve(address, bytes32, uint128, uint256, bytes calldata) external {}

    function settle(bytes32, uint128, bytes calldata, bytes calldata) external {
        _pay();
    }

    function close(bytes32, uint128, bytes calldata, bytes calldata) external {
        _pay();
    }

    function topUp(bytes32, uint128, bytes calldata, bytes calldata, uint128, uint256, bytes calldata) external {
        _pay();
    }
}

/// @dev Emissions mock: claim mints `nextClaim` ANTS to the caller.
contract MockAntseedEmissions {
    MockERC20 public ants;
    uint256 public nextClaim;

    constructor(address _ants) {
        ants = MockERC20(_ants);
    }

    function setNextClaim(uint256 a) external {
        nextClaim = a;
    }

    function claimSellerEmissions(uint256[] calldata) external {
        if (nextClaim > 0) ants.mint(msg.sender, nextClaim);
    }

    function currentEpoch() external pure returns (uint256) {
        return 1;
    }

    function pendingEmissions(address, uint256[] calldata) external pure returns (uint256, uint256) {
        return (0, 0);
    }

    function accrueSellerPoints(address, uint256) external {}
    function accrueBuyerPoints(address, uint256) external {}
}

/// @dev Staking mock: above-min by default; unstake returns nothing.
contract MockAntseedStaking {
    function unstake() external {}

    function isStakedAboveMin(address) external pure returns (bool) {
        return true;
    }

    function getAgentId(address) external pure returns (uint256) {
        return 0;
    }
}

// ═══════════════════════════════════════════════════════════════════════════
//                              UNIT TESTS
// ═══════════════════════════════════════════════════════════════════════════

contract CacheSellerDelegationTest is Test {
    MockERC20 usdc;
    MockERC20 ants;
    MockAntseedRegistry registry;
    MockAntseedDeposits deposits;
    MockAntseedChannels channels;
    MockAntseedEmissions emissions;
    MockAntseedStaking staking;

    CacheSellerDelegation del;

    address operator = makeAddr("operator");
    address vault = makeAddr("vault");
    address treasury = makeAddr("treasury");
    address stranger = makeAddr("stranger");
    address recipient = makeAddr("recipient");

    // Re-declared to assert emission in expectEmit.
    event UsdcForwarded(uint256 netPayout);
    event FeeChangeScheduled(uint256 feeBps, address recipient, uint64 effectiveAt);

    function setUp() public {
        usdc = new MockERC20("USD Coin", "USDC", 6);
        ants = new MockERC20("AntSeed", "ANTS", 18);
        deposits = new MockAntseedDeposits(address(usdc));
        channels = new MockAntseedChannels(address(usdc));
        emissions = new MockAntseedEmissions(address(ants));
        staking = new MockAntseedStaking();
        registry = new MockAntseedRegistry(
            address(channels), address(deposits), address(staking), address(emissions), address(ants)
        );
        // owner = this test contract (Ownable(msg.sender)).
        del = new CacheSellerDelegation(address(registry), operator, address(usdc), vault);
    }

    // ─── constructor ──────────────────────────────────────────────────

    function test_constructor_setsImmutables() public view {
        assertEq(address(del.usdc()), address(usdc));
        assertEq(del.vault(), vault);
        assertEq(address(del.registry()), address(registry));
        assertTrue(del.isOperator(operator));
        assertEq(del.owner(), address(this));
    }

    function test_constructor_zeroAddressReverts() public {
        vm.expectRevert(AntseedSellerDelegation.InvalidAddress.selector);
        new CacheSellerDelegation(address(registry), operator, address(0), vault);

        vm.expectRevert(AntseedSellerDelegation.InvalidAddress.selector);
        new CacheSellerDelegation(address(registry), operator, address(usdc), address(0));
    }

    function test_constructor_setsOperatorFeeToZero() public view {
        assertEq(del.operatorFeeBps(), 0);
        assertEq(del.operatorFeeRecipient(), address(0));
    }

    // ─── settle ───────────────────────────────────────────────────────

    function test_settle_forwardsUsdcToVault() public {
        channels.setNextPayout(100);
        vm.expectEmit(true, true, true, true, address(del));
        emit UsdcForwarded(100);
        vm.prank(operator);
        uint256 net = del.settle(bytes32(0), 1, "", "");
        assertEq(net, 100);
        assertEq(usdc.balanceOf(vault), 100);
    }

    function test_settle_zeroPayoutNoOp() public {
        channels.setNextPayout(0);
        vm.prank(operator);
        uint256 net = del.settle(bytes32(0), 1, "", "");
        assertEq(net, 0);
        assertEq(usdc.balanceOf(vault), 0);
    }

    function test_settle_nonOperatorReverts() public {
        channels.setNextPayout(100);
        vm.prank(stranger);
        vm.expectRevert(AntseedSellerDelegation.NotOperator.selector);
        del.settle(bytes32(0), 1, "", "");
    }

    // ─── topUp ────────────────────────────────────────────────────────

    function test_topUp_forwardsUsdcToVault() public {
        channels.setNextPayout(250);
        vm.expectEmit(true, true, true, true, address(del));
        emit UsdcForwarded(250);
        vm.prank(operator);
        uint256 net = del.topUp(bytes32(0), 1, "", "", 2, block.timestamp + 1, "");
        assertEq(net, 250);
        assertEq(usdc.balanceOf(vault), 250);
    }

    // ─── close ────────────────────────────────────────────────────────

    function test_close_forwardsUsdcToVault() public {
        channels.setNextPayout(77);
        vm.expectEmit(true, true, true, true, address(del));
        emit UsdcForwarded(77);
        vm.prank(operator);
        uint256 net = del.close(bytes32(0), 1, "", "");
        assertEq(net, 77);
        assertEq(usdc.balanceOf(vault), 77);
    }

    // ─── pause / unpause ────────────────────────────────────────────────

    function test_pause_blocksLifecycle() public {
        channels.setNextPayout(100);
        del.pause();

        vm.startPrank(operator);
        vm.expectRevert(Pausable.EnforcedPause.selector);
        del.settle(bytes32(0), 1, "", "");

        vm.expectRevert(Pausable.EnforcedPause.selector);
        del.topUp(bytes32(0), 1, "", "", 2, block.timestamp + 1, "");

        vm.expectRevert(Pausable.EnforcedPause.selector);
        del.close(bytes32(0), 1, "", "");
        vm.stopPrank();
    }

    function test_unpause_restoresLifecycle() public {
        channels.setNextPayout(100);
        del.pause();
        del.unpause();
        vm.prank(operator);
        del.settle(bytes32(0), 1, "", "");
        assertEq(usdc.balanceOf(vault), 100);
    }

    // ─── operator management ────────────────────────────────────────────

    function test_owner_canSetOperator() public {
        address newOp = makeAddr("newOp");
        del.setOperator(newOp, true);
        assertTrue(del.isOperator(newOp));
        del.setOperator(newOp, false);
        assertFalse(del.isOperator(newOp));
    }

    // ─── vault immutability ─────────────────────────────────────────────

    function test_owner_cannotChangeVaultPostDeploy() public view {
        // `vault` is `immutable` and there is no setter. This test documents
        // that invariant: the getter remains the constructor value and the
        // owner has no path to redirect funds. (Verified by inspection — no
        // setVault / setter exists on the contract.)
        assertEq(del.vault(), vault);
    }

    // ─── claimAntsTo ────────────────────────────────────────────────────

    function test_claimAntsTo_routesToRecipient() public {
        emissions.setNextClaim(500);
        uint256[] memory epochs = new uint256[](1);
        epochs[0] = 1;
        uint256 net = del.claimAntsTo(epochs, treasury);
        assertEq(net, 500);
        assertEq(ants.balanceOf(treasury), 500);
        assertEq(ants.balanceOf(address(del)), 0);
    }

    function test_claimAntsTo_zeroRecipientReverts() public {
        uint256[] memory epochs = new uint256[](1);
        epochs[0] = 1;
        vm.expectRevert(AntseedSellerDelegation.InvalidAddress.selector);
        del.claimAntsTo(epochs, address(0));
    }

    function test_claimAntsTo_nonOwnerReverts() public {
        uint256[] memory epochs = new uint256[](1);
        epochs[0] = 1;
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        del.claimAntsTo(epochs, treasury);
    }

    // ─── SEC-CSD-FEESWITCH: capped + timelocked fee switch ───────────────
    //
    // The test contract is the owner (Ownable(msg.sender)); owner-only calls
    // are made directly. Non-owner calls are pranked as `stranger`.

    function test_constants_capAndDelay() public view {
        assertEq(del.CACHE_MAX_OPERATOR_FEE_BPS(), 500);
        assertEq(del.FEE_CHANGE_DELAY(), 7 days);
    }

    function test_setOperatorFee_revertsAboveCap() public {
        vm.expectRevert(CacheSellerDelegation.FeeAboveCap.selector);
        del.setOperatorFee(501, recipient);
    }

    function test_setOperatorFee_revertsAt5PlusOne() public {
        vm.expectRevert();
        del.setOperatorFee(501, recipient);
    }

    function test_setOperatorFee_acceptsAtCap() public {
        del.setOperatorFee(500, recipient);
        // Should NOT apply yet — only schedule.
        assertEq(del.operatorFeeBps(), 0);
        (uint256 feeBps, address rcpt, uint64 effectiveAt) = del.pendingFeeChange();
        assertEq(feeBps, 500);
        assertEq(rcpt, recipient);
        assertEq(effectiveAt, uint64(block.timestamp + 7 days));
    }

    function test_setOperatorFee_nonZeroFeeRequiresRecipient() public {
        vm.expectRevert(AntseedSellerDelegation.InvalidAddress.selector);
        del.setOperatorFee(100, address(0));
    }

    function test_setOperatorFee_zeroFeeAllowsZeroRecipient() public {
        del.setOperatorFee(0, address(0)); // no revert
        (uint256 feeBps, address rcpt, uint64 effectiveAt) = del.pendingFeeChange();
        assertEq(feeBps, 0);
        assertEq(rcpt, address(0));
        assertEq(effectiveAt, uint64(block.timestamp + 7 days));
    }

    function test_setOperatorFee_nonOwnerReverts() public {
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        del.setOperatorFee(100, recipient);
    }

    function test_setOperatorFee_emitsScheduled() public {
        vm.expectEmit(false, false, false, true, address(del));
        emit FeeChangeScheduled(300, recipient, uint64(block.timestamp + 7 days));
        del.setOperatorFee(300, recipient);
    }

    function test_applyFeeChange_revertsBeforeTimelock() public {
        del.setOperatorFee(300, recipient);
        vm.warp(block.timestamp + 7 days - 1);
        vm.expectRevert(CacheSellerDelegation.TimelockNotExpired.selector);
        del.applyFeeChange();
    }

    function test_applyFeeChange_appliesAtTimelock() public {
        del.setOperatorFee(300, recipient);
        vm.warp(block.timestamp + 7 days);
        del.applyFeeChange();
        assertEq(del.operatorFeeBps(), 300);
        assertEq(del.operatorFeeRecipient(), recipient);
    }

    function test_applyFeeChange_clearsPending() public {
        del.setOperatorFee(300, recipient);
        vm.warp(block.timestamp + 7 days);
        del.applyFeeChange();
        (uint256 feeBps,, uint64 effectiveAt) = del.pendingFeeChange();
        assertEq(feeBps, 0);
        assertEq(effectiveAt, 0);
    }

    function test_applyFeeChange_revertsIfNoPending() public {
        vm.expectRevert(CacheSellerDelegation.NoPendingChange.selector);
        del.applyFeeChange();
    }

    function test_applyFeeChange_anyoneCanCall() public {
        del.setOperatorFee(300, recipient);
        vm.warp(block.timestamp + 7 days);
        vm.prank(makeAddr("randomKeeper"));
        del.applyFeeChange(); // permissionless
        assertEq(del.operatorFeeBps(), 300);
    }

    function test_cancelFeeChange_clearsPending() public {
        del.setOperatorFee(300, recipient);
        del.cancelFeeChange();
        (uint256 feeBps,, uint64 effectiveAt) = del.pendingFeeChange();
        assertEq(feeBps, 0);
        assertEq(effectiveAt, 0);
    }

    function test_cancelFeeChange_nonOwnerReverts() public {
        del.setOperatorFee(300, recipient);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        del.cancelFeeChange();
    }

    /// @dev The critical integration assert: after a 3% fee is scheduled +
    ///      applied, a settle of 100k USDC must have the parent's
    ///      `_takeOperatorFee` skim 3% to the recipient BEFORE the child
    ///      `_forward` routes the remainder to the immutable vault.
    function test_e2eSettle_atFee300_routesCorrectly() public {
        // Schedule + apply 3% fee.
        del.setOperatorFee(300, recipient);
        vm.warp(block.timestamp + 7 days);
        del.applyFeeChange();
        assertEq(del.operatorFeeBps(), 300);
        assertEq(del.operatorFeeRecipient(), recipient);

        // Simulate a settle of 100k USDC landing on the delegation.
        channels.setNextPayout(100_000);
        vm.prank(operator);
        uint256 net = del.settle(bytes32(0), 1, "", "");

        // Parent skims 3_000 to recipient; child forwards 97_000 to vault.
        assertEq(net, 97_000);
        assertEq(usdc.balanceOf(recipient), 3_000);
        assertEq(usdc.balanceOf(vault), 97_000);
    }
}

// ═══════════════════════════════════════════════════════════════════════════
//                              FORK TEST
// ═══════════════════════════════════════════════════════════════════════════

/// @dev Read surface on the live AntseedChannels not exposed by the trimmed
///      interface mirror.
interface IChannelsRead {
    function domainSeparator() external view returns (bytes32);
    function PLATFORM_FEE_BPS() external view returns (uint256);
}

/// @dev `deposit` is not part of the trimmed IAntseedDeposits mirror.
interface IDepositsExtra {
    function deposit(address buyer, uint256 amount) external;
}

/// @notice Forks Base mainnet, deploys CacheSellerDelegation against the live
///         AntSeed registry, and runs a real buyer-deposit → reserve → settle
///         round trip, asserting USDC lands on the immutable vault address net
///         of the on-chain platform fee.
contract CacheSellerDelegationForkTest is Test {
    // Base mainnet reference addresses (AS-DELEGATION-1 spec).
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
    address emissions;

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
        emissions = registry.emissions();

        del = new CacheSellerDelegation(REGISTRY, operator, USDC, vault);

        (buyer, buyerKey) = makeAddrAndKey("buyer");
    }

    function _sign(bytes32 structHash) internal view returns (bytes memory) {
        bytes32 domainSep = IChannelsRead(channels).domainSeparator();
        bytes32 digest = keccak256(abi.encodePacked("\x19\x01", domainSep, structHash));
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(buyerKey, digest);
        return abi.encodePacked(r, s, v);
    }

    function test_fork_settleRoundTrip() public {
        uint128 maxAmount = 1_000_000; // 1 USDC == FIRST_SIGN_CAP
        uint128 settleAmount = 500_000; // settle 0.5 USDC
        uint256 deadline = block.timestamp + 1 days;
        bytes32 salt = keccak256("cache.delegation.fork");

        // Force the delegation to read as staked-above-min, and as having no
        // ERC-8004 agentId (so the channels stats path is skipped). The real
        // staking contract would otherwise revert reserve() with SellerNotStaked.
        vm.mockCall(staking, abi.encodeWithSignature("isStakedAboveMin(address)", address(del)), abi.encode(true));
        vm.mockCall(staking, abi.encodeWithSignature("getAgentId(address)", address(del)), abi.encode(uint256(0)));
        // Neutralize emissions point accrual (called by channels mid-settle) so
        // the test does not depend on the live emissions contract's access rules.
        vm.mockCall(emissions, abi.encodeWithSelector(bytes4(keccak256("accrueSellerPoints(address,uint256)"))), "");
        vm.mockCall(emissions, abi.encodeWithSelector(bytes4(keccak256("accrueBuyerPoints(address,uint256)"))), "");

        // 1. Fund the buyer's deposit balance in the real AntseedDeposits.
        deal(USDC, address(this), maxAmount);
        IERC20(USDC).approve(deposits, maxAmount);
        IDepositsExtra(deposits).deposit(buyer, maxAmount);

        // 2. Buyer signs ReserveAuth; operator opens the channel via the delegation.
        bytes32 channelId =
            IAntseedChannels(channels).computeChannelId(buyer, address(del), salt);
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

        vm.prank(operator);
        uint256 net = del.settle(channelId, settleAmount, metadata, spendingSig);

        // 4. USDC lands on the immutable vault, net of the on-chain platform fee.
        uint256 feeBps = IChannelsRead(channels).PLATFORM_FEE_BPS();
        uint256 expected = settleAmount - (settleAmount * feeBps) / 10_000;
        assertGt(IERC20(USDC).balanceOf(vault), 0);
        assertEq(IERC20(USDC).balanceOf(vault), expected);
        assertEq(net, expected);
        console.log("platform fee bps:", feeBps);
        console.log("vault USDC after settle:", IERC20(USDC).balanceOf(vault));
    }
}
