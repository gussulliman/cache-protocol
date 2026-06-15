// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {DiemVault, IDiem, ISlipStreamRouter, ISlipStreamQuoter} from "../src/DiemVault.sol";
import {MockSlipStreamRouter} from "./MockSlipStreamRouter.sol";
import {MockSlipStreamQuoter} from "./MockSlipStreamQuoter.sol";

/// @notice Regression tests for each finding from the GPT 5.5 audit (2026-05-24). All tests
///         pass against the FIXED vault — they previously reproduced the bugs and would fail
///         on the pre-fix contract. Keeping them locks the fixes in.
contract DiemVaultAuditTest is Test {
    address constant DIEM_ADDR = 0xF4d97F2da56e8c3098f3a8D538DB630A2606a024;
    address constant USDC_ADDR = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    int24 constant TICK_SPACING = 100;

    IDiem diem;
    IERC20 usdc;
    DiemVault vault;
    MockSlipStreamRouter mockRouter;

    address owner = makeAddr("owner");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address attacker = makeAddr("attacker");

    function setUp() public {
        string memory rpc = vm.envOr("BASE_RPC_URL", string("https://mainnet.base.org"));
        vm.createSelectFork(rpc);

        diem = IDiem(DIEM_ADDR);
        usdc = IERC20(USDC_ADDR);
        mockRouter = new MockSlipStreamRouter(USDC_ADDR, DIEM_ADDR, 1e18);
        MockSlipStreamQuoter mockQuoter = new MockSlipStreamQuoter(USDC_ADDR, DIEM_ADDR, 1e18);
        vault = new DiemVault(
            diem,
            usdc,
            ISlipStreamRouter(address(mockRouter)),
            ISlipStreamQuoter(address(mockQuoter)),
            TICK_SPACING,
            owner
        );
    }

    function _giveDiem(address to, uint256 amount) internal { deal(DIEM_ADDR, to, amount); }
    function _giveUsdc(address to, uint256 amount) internal { deal(USDC_ADDR, to, amount); }

    function _deposit(address from, uint256 assets) internal returns (uint256 shares) {
        _giveDiem(from, assets);
        vm.startPrank(from);
        IERC20(DIEM_ADDR).approve(address(vault), assets);
        shares = vault.deposit(assets, from);
        vm.stopPrank();
    }

    // ─── HIGH 1: donation cannot inflate totalAssets ─────────────────────

    /// @dev Pre-fix bug: a direct DIEM donation inflated totalAssets, leading previewRedeem to
    ///      reserve more than totalStaked. flush() then underflowed and stranded the batch.
    ///      Post-fix: totalAssets ignores raw DIEM balance entirely.
    function test_AUDIT_HIGH_donationDoesNotAffectShareMath() public {
        uint256 shares = _deposit(alice, 100e18);
        uint256 taBefore = vault.totalAssets();

        // Donation arrives.
        _giveDiem(attacker, 2);
        vm.prank(attacker);
        IERC20(DIEM_ADDR).transfer(address(vault), 2);

        // totalAssets unchanged — donation is inert.
        assertEq(vault.totalAssets(), taBefore, "totalAssets ignores donations");
        assertEq(IERC20(DIEM_ADDR).balanceOf(address(vault)), 2, "donation sits in balanceOf");

        // previewRedeem still reflects the real staked amount.
        uint256 quoted = vault.previewRedeem(shares);
        assertLe(quoted, vault.totalStaked(), "preview never exceeds staked");

        // Full redemption lifecycle still works.
        vm.prank(alice);
        (uint32 batchId,) = vault.requestRedeem(shares);
        vm.warp(block.timestamp + vault.minBatchOpenSecs());
        vault.flush(); // does NOT underflow
        vm.warp(block.timestamp + diem.cooldownDuration());
        vault.unstakeBatch(batchId);
        vm.prank(alice);
        vault.claimRedeem(batchId);

        // 2-wei donation is still there, orphaned.
        assertEq(IERC20(DIEM_ADDR).balanceOf(address(vault)), 2, "donation remains inert");
    }

    // ─── MED 1: harvest binds to caller-supplied amountIn ────────────────

    /// @dev Pre-fix bug: harvest swapped balanceOf at execution time, so USDC arriving between
    ///      quote and inclusion enlarged the swap beyond what minDiemOut was sized for.
    ///      Post-fix: harvest takes an explicit amountIn; extra USDC arriving stays for next cycle.
    function test_AUDIT_MED1_harvestRespectsExplicitAmountIn() public {
        _deposit(alice, 10e18);
        _giveDiem(address(mockRouter), 200e18);

        // Caller passes the amount they want to swap; on-chain quoter handles slippage.
        uint256 quotedBalance = 10e6;

        // Between quote and execution, 100 USDC extra arrives.
        deal(USDC_ADDR, address(vault), quotedBalance + 100e6);

        // harvest swaps EXACTLY amountIn (keeper/owner-only now; using owner here).
        vm.prank(owner);
        uint256 diemOut = vault.harvest(quotedBalance);

        assertEq(diemOut, 10e18, "swapped exactly amountIn, not the live balance");
        assertEq(IERC20(USDC_ADDR).balanceOf(address(vault)), 100e6, "extra USDC stayed in vault");
    }

    // ─── MED 2: depositCap is gross-controlled, not active-shares ────────

    /// @dev Pre-fix: cap was enforced against totalAssets() (subtracts pending), so users could
    ///      refill the cap by queuing redemptions. Gross controlled DIEM could exceed cap.
    ///      Post-fix: cap enforced against totalStaked + cooldownAmount.
    function test_AUDIT_MED2_depositCapEnforcedOnGrossControlled() public {
        vm.prank(owner);
        vault.setDepositCap(100e18);

        uint256 aliceShares = _deposit(alice, 100e18);
        assertEq(vault.totalStaked(), 100e18);

        // Alice queues redeem — but the gross-controlled cap math should NOT free room.
        vm.prank(alice);
        vault.requestRedeem(aliceShares);

        assertEq(vault.maxDeposit(bob), 0, "cap still full; redemption doesn't free room");

        _giveDiem(bob, 1);
        vm.startPrank(bob);
        IERC20(DIEM_ADDR).approve(address(vault), 1);
        vm.expectRevert(); // ERC4626ExceededMaxDeposit
        vault.deposit(1, bob);
        vm.stopPrank();

        // After Alice's redemption fully completes, room frees up.
        vm.warp(block.timestamp + vault.minBatchOpenSecs());
        vault.flush();
        vm.warp(block.timestamp + diem.cooldownDuration());
        vault.unstakeBatch(0);
        vm.prank(alice);
        vault.claimRedeem(0);
        assertEq(vault.maxDeposit(bob), 100e18, "room reclaimed after claim");
    }

    // ─── LOW 2: renounceOwnership disabled ───────────────────────────────

    function test_AUDIT_LOW2_renounceOwnershipDisabled() public {
        vm.prank(owner);
        vm.expectRevert(DiemVault.OwnershipRenouncementDisabled.selector);
        vault.renounceOwnership();
        assertEq(vault.owner(), owner);
    }
}
