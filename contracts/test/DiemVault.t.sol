// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";
import {MessageHashUtils} from "@openzeppelin/contracts/utils/cryptography/MessageHashUtils.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";

import {DiemVault, IDiem, ISlipStreamRouter, ISlipStreamQuoter} from "../src/DiemVault.sol";
import {MockSlipStreamRouter} from "./MockSlipStreamRouter.sol";
import {MockSlipStreamQuoter} from "./MockSlipStreamQuoter.sol";

contract DiemVaultTest is Test {
    address constant DIEM_ADDR = 0xF4d97F2da56e8c3098f3a8D538DB630A2606a024;
    address constant USDC_ADDR = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    int24 constant TICK_SPACING = 100;

    IDiem diem;
    IERC20 usdc;
    DiemVault vault;
    MockSlipStreamRouter mockRouter;
    MockSlipStreamQuoter mockQuoter;

    address owner = makeAddr("owner");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address keeper = makeAddr("keeper");

    function setUp() public {
        string memory rpc = vm.envOr("BASE_RPC_URL", string("https://mainnet.base.org"));
        uint256 forkBlock = vm.envOr("BASE_FORK_BLOCK", uint256(0));
        if (forkBlock == 0) {
            vm.createSelectFork(rpc);
        } else {
            vm.createSelectFork(rpc, forkBlock);
        }

        diem = IDiem(DIEM_ADDR);
        usdc = IERC20(USDC_ADDR);

        mockRouter = new MockSlipStreamRouter(USDC_ADDR, DIEM_ADDR, 1e18); // 1 DIEM per USDC
        mockQuoter = new MockSlipStreamQuoter(USDC_ADDR, DIEM_ADDR, 1e18); // same rate

        vault = new DiemVault(
            diem,
            usdc,
            ISlipStreamRouter(address(mockRouter)),
            ISlipStreamQuoter(address(mockQuoter)),
            TICK_SPACING,
            owner
        );

        // Authorize the keeper EOA so harvest tests can call as keeper without scaffolding.
        vm.prank(owner);
        vault.setKeeper(keeper);
    }

    function _giveDiem(address to, uint256 amount) internal {
        deal(DIEM_ADDR, to, amount);
    }

    function _giveUsdc(address to, uint256 amount) internal {
        deal(USDC_ADDR, to, amount);
    }

    function _deposit(address from, uint256 assets) internal returns (uint256 shares) {
        _giveDiem(from, assets);
        vm.startPrank(from);
        IERC20(DIEM_ADDR).approve(address(vault), assets);
        shares = vault.deposit(assets, from);
        vm.stopPrank();
    }

    // ─── Deposit / share math ────────────────────────────────────────────

    function test_deposit_mintsSharesAndAutoStakes() public {
        uint256 assets = 100e18;
        uint256 shares = _deposit(alice, assets);

        assertEq(shares, assets * 1e6, "first deposit share ratio reflects decimalsOffset=6");
        assertEq(vault.balanceOf(alice), shares);
        assertEq(vault.totalStaked(), assets, "deposit auto-staked");
        assertEq(IERC20(DIEM_ADDR).balanceOf(address(vault)), 0, "DIEM moved to staking contract");
        assertEq(vault.totalAssets(), assets, "totalAssets counts staked");
    }

    function test_synchronousWithdrawDisabled() public {
        _deposit(alice, 10e18);
        vm.prank(alice);
        vm.expectRevert(DiemVault.WithdrawSynchronousDisabled.selector);
        vault.withdraw(1e18, alice, alice);
    }

    function test_synchronousRedeemDisabled() public {
        uint256 shares = _deposit(alice, 10e18);
        vm.prank(alice);
        vm.expectRevert(DiemVault.WithdrawSynchronousDisabled.selector);
        vault.redeem(shares, alice, alice);
    }

    function test_depositCap_enforced() public {
        vm.prank(owner);
        vault.setDepositCap(100e18);

        _deposit(alice, 100e18);

        _giveDiem(bob, 1);
        vm.startPrank(bob);
        IERC20(DIEM_ADDR).approve(address(vault), 1);
        vm.expectRevert(abi.encodeWithSelector(ERC4626.ERC4626ExceededMaxDeposit.selector, bob, 1, 0));
        vault.deposit(1, bob);
        vm.stopPrank();
    }

    // ─── Async redemption ────────────────────────────────────────────────

    function test_asyncRedeem_fullLifecycle() public {
        uint256 assets = 100e18;
        uint256 shares = _deposit(alice, assets);

        vm.prank(alice);
        (uint32 batchId, uint256 reservedAssets) = vault.requestRedeem(shares);
        assertEq(batchId, 0);
        assertEq(reservedAssets, assets);
        assertEq(vault.balanceOf(alice), 0, "shares burned");
        assertEq(vault.pendingRedeemAssets(), assets);
        assertEq(vault.totalAssets(), 0, "totalAssets excludes pending");

        vm.expectRevert(DiemVault.BatchNotReady.selector);
        vault.flush();

        vm.warp(block.timestamp + vault.minBatchOpenSecs());
        vault.flush();
        assertEq(vault.totalStaked(), 0, "staked moved to cooldown");
        assertEq(vault.cooldownAmount(), assets);

        uint256 cd = diem.cooldownDuration();
        vm.expectRevert(DiemVault.CooldownNotElapsed.selector);
        vault.unstakeBatch(batchId);

        vm.warp(block.timestamp + cd);
        vault.unstakeBatch(batchId);
        assertEq(vault.cooldownAmount(), 0);
        assertEq(IERC20(DIEM_ADDR).balanceOf(address(vault)), assets, "DIEM returned from cooldown");

        uint256 aliceBefore = IERC20(DIEM_ADDR).balanceOf(alice);
        vm.prank(alice);
        uint256 claimed = vault.claimRedeem(batchId);
        assertEq(claimed, assets);
        assertEq(IERC20(DIEM_ADDR).balanceOf(alice) - aliceBefore, assets);
        assertEq(vault.pendingRedeemAssets(), 0);
    }

    function test_asyncRedeem_secondBatchBlockedUntilFirstDrained() public {
        uint256 shares = _deposit(alice, 100e18);

        vm.prank(alice);
        (uint32 b0,) = vault.requestRedeem(shares / 2);

        vm.warp(block.timestamp + vault.minBatchOpenSecs());
        vault.flush();

        vm.prank(alice);
        (uint32 b1,) = vault.requestRedeem(shares / 2);
        assertEq(b1, b0 + 1);

        vm.warp(block.timestamp + vault.minBatchOpenSecs());
        vm.expectRevert(DiemVault.PreviousBatchNotDrained.selector);
        vault.flush();

        vm.warp(block.timestamp + diem.cooldownDuration());
        vault.unstakeBatch(b0);
        vault.flush();
    }

    function test_requestRedeem_zeroShares_reverts() public {
        vm.expectRevert(DiemVault.NothingToClaim.selector);
        vault.requestRedeem(0);
    }

    // ─── Harvest ─────────────────────────────────────────────────────────

    function test_harvest_revertsOnZeroAmountIn() public {
        vm.prank(keeper);
        vm.expectRevert(DiemVault.NothingToHarvest.selector);
        vault.harvest(0);
    }

    function test_harvest_revertsWhenAmountExceedsBalance() public {
        _giveUsdc(address(vault), 5e6);
        vm.prank(keeper);
        vm.expectRevert(DiemVault.HarvestAmountExceedsBalance.selector);
        vault.harvest(10e6);
    }

    function test_harvest_swapsUsdcToDiemAndStakes() public {
        _deposit(alice, 100e18);

        uint256 stakedBefore = vault.totalStaked();
        uint256 totalAssetsBefore = vault.totalAssets();

        _giveUsdc(address(vault), 10e6);
        _giveDiem(address(mockRouter), 10e18);

        vm.prank(keeper);
        uint256 diemOut = vault.harvest(10e6);

        assertEq(diemOut, 10e18, "1 USDC -> 1 DIEM at rate=1e18");
        assertEq(vault.totalStaked(), stakedBefore + diemOut, "harvested DIEM staked");
        assertEq(vault.totalAssets(), totalAssetsBefore + diemOut, "share rate up");
    }

    function test_harvest_revertsForRandomCaller() public {
        _deposit(alice, 10e18);
        _giveUsdc(address(vault), 1e6);
        _giveDiem(address(mockRouter), 1e18);

        vm.prank(alice);
        vm.expectRevert(DiemVault.NotKeeper.selector);
        vault.harvest(1e6);

        vm.prank(bob);
        vm.expectRevert(DiemVault.NotKeeper.selector);
        vault.harvest(1e6);
    }

    function test_harvest_allowedFromOwnerAsFallback() public {
        _deposit(alice, 10e18);
        _giveUsdc(address(vault), 1e6);
        _giveDiem(address(mockRouter), 1e18);

        // Owner (Safe) can harvest as fallback even when keeper is set.
        vm.prank(owner);
        vault.harvest(1e6);
        assertEq(vault.totalStaked(), 11e18, "owner fallback works");
    }

    function test_harvest_enforcesSlippageFromQuoter() public {
        _deposit(alice, 100e18);
        _giveUsdc(address(vault), 10e6);
        _giveDiem(address(mockRouter), 10e18);

        // Router rate = 1 DIEM per USDC, quoter says same → minDiemOut = 9.9e18 (1% slip).
        // Drop the router rate below the slippage floor to force the swap to fail.
        mockRouter.setRate(98e16); // 0.98 DIEM per USDC = 2% worse than quote
        vm.prank(keeper);
        vm.expectRevert("slippage");
        vault.harvest(10e6);

        // Restore: now within 1% of quote → swap succeeds.
        mockRouter.setRate(995e15); // 0.995 DIEM per USDC = 0.5% slip
        vm.prank(keeper);
        vault.harvest(10e6);
        assertEq(vault.totalStaked(), 100e18 + 995e16);
    }

    function test_harvest_partialAmount_leavesRestForNextCycle() public {
        _deposit(alice, 100e18);
        _giveUsdc(address(vault), 10e6);
        _giveDiem(address(mockRouter), 10e18);

        vm.prank(keeper);
        vault.harvest(3e6); // harvest only $3 of $10

        assertEq(IERC20(USDC_ADDR).balanceOf(address(vault)), 7e6, "leftover USDC stays in vault");
    }

    /// @dev Documents the known trade-off: unharvested USDC accrued during a user's tenure stays
    ///      in the vault if they exit before the next keeper harvest. Goes to remaining/future
    ///      shareholders rather than being externalised. Acceptable behavior; UI should prompt
    ///      "wait for next harvest if you have meaningful pending value to capture."
    function test_plainRequestRedeem_strandsUnharvestedUsdc() public {
        uint256 aliceShares = _deposit(alice, 100e18);

        _giveUsdc(address(vault), 10e6);

        vm.prank(alice);
        (, uint256 assets) = vault.requestRedeem(aliceShares);

        assertApproxEqAbs(assets, 100e18, 1, "claim only reflects staked DIEM");
        assertEq(IERC20(USDC_ADDR).balanceOf(address(vault)), 10e6, "USDC stays for future shareholders");
    }

    function test_setKeeper_onlyOwner() public {
        vm.expectRevert();
        vault.setKeeper(makeAddr("attacker"));
    }

    function test_setKeeper_rotates() public {
        address newKeeper = makeAddr("newKeeper");
        vm.prank(owner);
        vault.setKeeper(newKeeper);
        assertEq(vault.keeper(), newKeeper);

        // Old keeper no longer authorized.
        _deposit(alice, 10e18);
        _giveUsdc(address(vault), 1e6);
        _giveDiem(address(mockRouter), 1e18);
        vm.prank(keeper);
        vm.expectRevert(DiemVault.NotKeeper.selector);
        vault.harvest(1e6);

        vm.prank(newKeeper);
        vault.harvest(1e6);
        assertEq(vault.totalStaked(), 11e18);
    }

    function test_setMaxHarvestSlippageBps_bounds() public {
        vm.startPrank(owner);
        vm.expectRevert(DiemVault.InvalidParam.selector);
        vault.setMaxHarvestSlippageBps(0);
        vm.expectRevert(DiemVault.InvalidParam.selector);
        vault.setMaxHarvestSlippageBps(501);
        vault.setMaxHarvestSlippageBps(200);
        assertEq(vault.maxHarvestSlippageBps(), 200);
        vm.stopPrank();
    }

    function test_renounceOwnership_disabled() public {
        vm.prank(owner);
        vm.expectRevert(DiemVault.OwnershipRenouncementDisabled.selector);
        vault.renounceOwnership();
        assertEq(vault.owner(), owner, "owner unchanged");
    }

    /// @notice depositCap is a deposit gate, not a ceiling on vault size. Harvest is allowed
    ///         to grow totalStaked past the cap — only NEW user deposits get blocked once full.
    function test_harvestCanGrowVaultPastDepositCap() public {
        vm.prank(owner);
        vault.setDepositCap(10e18);

        _deposit(alice, 10e18); // cap maxed
        assertEq(vault.maxDeposit(bob), 0, "new deposits blocked at cap");

        // Harvest pushes totalStaked past the cap. No revert.
        _giveUsdc(address(vault), 5e6);
        _giveDiem(address(mockRouter), 5e18);
        vm.prank(keeper);
        uint256 diemOut = vault.harvest(5e6);
        assertEq(diemOut, 5e18);
        assertEq(vault.totalStaked(), 15e18, "totalStaked exceeds cap via harvest - expected");

        // New deposits still blocked.
        assertEq(vault.maxDeposit(bob), 0, "still blocked after harvest");

        // Owner raises cap → room reappears, deposit succeeds.
        vm.prank(owner);
        vault.setDepositCap(20e18);
        assertEq(vault.maxDeposit(bob), 5e18, "room == cap minus current controlled");
        _deposit(bob, 5e18);
        assertEq(vault.totalStaked(), 20e18);
    }

    function test_shareRateRisesOnHarvest_twoDepositors() public {
        uint256 aliceShares = _deposit(alice, 100e18);
        uint256 bobShares = _deposit(bob, 100e18);
        assertEq(aliceShares, bobShares, "equal deposits give equal shares");

        _giveUsdc(address(vault), 50e6);
        _giveDiem(address(mockRouter), 50e18);
        vm.prank(keeper);
        vault.harvest(50e6);

        uint256 aliceAssets = vault.convertToAssets(aliceShares);
        uint256 bobAssets = vault.convertToAssets(bobShares);
        assertApproxEqAbs(aliceAssets, 125e18, 1, "alice ~125 DIEM after harvest");
        assertApproxEqAbs(bobAssets, 125e18, 1, "bob ~125 DIEM after harvest");
    }

    function test_secondDepositAfterHarvest_getsFewerShares() public {
        uint256 aliceShares = _deposit(alice, 100e18);

        _giveUsdc(address(vault), 100e6);
        _giveDiem(address(mockRouter), 100e18);
        vm.prank(keeper);
        vault.harvest(100e6);

        uint256 bobShares = _deposit(bob, 100e18);
        assertApproxEqAbs(bobShares, aliceShares / 2, aliceShares / 1e10, "bob shares ~ half alice's");
    }

    // ─── Admin ───────────────────────────────────────────────────────────

    function test_setMinBatchOpenSecs_bounds() public {
        vm.startPrank(owner);
        vm.expectRevert(DiemVault.InvalidParam.selector);
        vault.setMinBatchOpenSecs(0);
        vm.expectRevert(DiemVault.InvalidParam.selector);
        vault.setMinBatchOpenSecs(8 days);
        vault.setMinBatchOpenSecs(1 hours);
        assertEq(vault.minBatchOpenSecs(), 1 hours);
        vm.stopPrank();
    }

    // ─── ERC-1271 (Venice API-key issuance flow) ─────────────────────────

    bytes4 constant ERC1271_MAGIC = 0x1626ba7e;
    bytes4 constant ERC1271_INVALID = 0xffffffff;

    function _sign(uint256 pk, bytes32 hash) internal pure returns (bytes memory) {
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, hash);
        return abi.encodePacked(r, s, v);
    }

    function test_isValidSignature_rejectsWhenSignerUnset() public view {
        bytes32 hash = keccak256("venice-challenge-token");
        bytes memory sig = new bytes(65);
        bytes4 result = IERC1271(address(vault)).isValidSignature(hash, sig);
        assertEq(result, ERC1271_INVALID, "unset signer => invalid");
    }

    function test_isValidSignature_acceptsAuthorizedSigner() public {
        (address operator, uint256 operatorPk) = makeAddrAndKey("operator");

        vm.prank(owner);
        vault.setAuthorizedSigner(operator);

        // Simulate Venice's challenge: operator personal_signs a token string.
        bytes32 hash = MessageHashUtils.toEthSignedMessageHash(
            bytes("venice api-key challenge token 0xabc123")
        );
        bytes memory sig = _sign(operatorPk, hash);

        bytes4 result = IERC1271(address(vault)).isValidSignature(hash, sig);
        assertEq(result, ERC1271_MAGIC, "operator-signed challenge accepted");
    }

    function test_isValidSignature_rejectsWrongSigner() public {
        (address operator,) = makeAddrAndKey("operator");
        (, uint256 imposterPk) = makeAddrAndKey("imposter");

        vm.prank(owner);
        vault.setAuthorizedSigner(operator);

        bytes32 hash = MessageHashUtils.toEthSignedMessageHash(bytes("challenge"));
        bytes memory sig = _sign(imposterPk, hash);

        bytes4 result = IERC1271(address(vault)).isValidSignature(hash, sig);
        assertEq(result, ERC1271_INVALID, "imposter-signed challenge rejected");
    }

    function test_isValidSignature_rejectsMalformedSignature() public {
        (address operator,) = makeAddrAndKey("operator");
        vm.prank(owner);
        vault.setAuthorizedSigner(operator);

        bytes32 hash = keccak256("challenge");
        bytes memory tooShort = new bytes(20);
        bytes4 result = IERC1271(address(vault)).isValidSignature(hash, tooShort);
        assertEq(result, ERC1271_INVALID, "malformed sig rejected");
    }

    function test_setAuthorizedSigner_rotates() public {
        (address signerA, uint256 pkA) = makeAddrAndKey("signerA");
        (address signerB, uint256 pkB) = makeAddrAndKey("signerB");

        vm.prank(owner);
        vault.setAuthorizedSigner(signerA);

        bytes32 hash = MessageHashUtils.toEthSignedMessageHash(bytes("challenge"));
        assertEq(
            IERC1271(address(vault)).isValidSignature(hash, _sign(pkA, hash)),
            ERC1271_MAGIC,
            "A accepted before rotation"
        );

        // Rotate.
        vm.prank(owner);
        vault.setAuthorizedSigner(signerB);

        assertEq(
            IERC1271(address(vault)).isValidSignature(hash, _sign(pkA, hash)),
            ERC1271_INVALID,
            "A rejected after rotation"
        );
        assertEq(
            IERC1271(address(vault)).isValidSignature(hash, _sign(pkB, hash)),
            ERC1271_MAGIC,
            "B accepted after rotation"
        );
    }

    function test_setAuthorizedSigner_onlyOwner() public {
        vm.expectRevert();
        vault.setAuthorizedSigner(makeAddr("nope"));
    }
}
