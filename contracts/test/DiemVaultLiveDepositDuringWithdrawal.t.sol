// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {DiemVault, IDiem} from "../src/DiemVault.sol";

/// @title DiemVaultLiveDepositDuringWithdrawalTest
/// @notice Answers a live operational question (2026-06-11): the operator's
///         full position (~0.5008 DIEM, batch #0) is flushed and inside
///         Venice's cooldown; the vault shows totalSupply == 0 with one
///         orphaned wei of staked DIEM (ERC-4626 round-down dust). Is it safe
///         to DEPOSIT NOW, before that withdrawal drains and is claimed?
///
/// Forks Base mainnet at the current block — the real vault, the real Venice
/// DIEM contract, the real in-flight batch — and proves:
///   1. the pending withdrawal lands in the requester's wallet, to the wei;
///   2. a deposit made while the batch is still cooling doesn't disturb it,
///      and the new depositor's own redeem cycle works end-to-end after it;
///   3. the orphaned 1 wei doubles the EMPTY-vault share rate (cosmetic — the
///      next depositor mints ~half the canonical shares but their redeemable
///      value is preserved to the wei). Pinned so the 2.0-ish baseline on the
///      dapp doesn't read as fund loss later.
///
/// Run:
///   forge test --match-path test/DiemVaultLiveDepositDuringWithdrawal.t.sol \
///     --fork-url $BASE_RPC_URL -vv
contract DiemVaultLiveDepositDuringWithdrawalTest is Test {
    address constant DIEM_ADDR = 0xF4d97F2da56e8c3098f3a8D538DB630A2606a024;
    address constant VAULT_ADDR = 0xa5A9E6D38Ff4b20e99f80039eD637EE1CC521cd2;
    /// The wallet that requested batch #0's redemption (RedeemRequested topic).
    address constant GUS = 0x3F858e6DB746fcafC0089bb20408E6D9E03bCc7c;
    uint32 constant BATCH = 0;

    IDiem diem;
    DiemVault vault;
    address alice = makeAddr("alice-new-depositor");

    function setUp() public {
        string memory rpc = vm.envOr("BASE_RPC_URL", string("https://mainnet.base.org"));
        vm.createSelectFork(rpc);
        diem = IDiem(DIEM_ADDR);
        vault = DiemVault(VAULT_ADDR);
    }

    /// Drain batch #0 if the cron hasn't already by the fork block, honoring
    /// the real cooldown timestamp. Returns the claimable amount recorded for GUS.
    function _ensureBatchDrained() internal returns (uint256 gusAssets) {
        gusAssets = vault.userBatchAssets(GUS, BATCH);
        require(gusAssets > 0, "batch #0 already claimed at fork block - question is moot, re-fork");

        (, , , uint64 cooldownEnd, bool drained) = vault.batches(BATCH);
        if (!drained) {
            if (block.timestamp <= cooldownEnd) vm.warp(uint256(cooldownEnd) + 1);
            vault.unstakeBatch(BATCH); // permissionless — the cron's exact call
        }
    }

    /// 1. The in-flight withdrawal, exactly as the cron + dapp will play it out.
    function test_live_pendingWithdrawalLandsInGusWallet() public {
        uint256 gusAssets = _ensureBatchDrained();

        uint256 before = IERC20(DIEM_ADDR).balanceOf(GUS);
        vm.prank(GUS);
        uint256 claimed = vault.claimRedeem(BATCH);

        assertEq(claimed, gusAssets, "claim pays exactly the recorded batch assets");
        assertEq(
            IERC20(DIEM_ADDR).balanceOf(GUS) - before,
            gusAssets,
            "GUS's wallet DIEM grew by exactly the withdrawal"
        );
        console.log("GUS receives (wei):", claimed);
    }

    /// 2. THE question: deposit now — while batch #0 is still cooling — then
    ///    let the withdrawal complete, then run the new depositor's own
    ///    redeem cycle. Nothing may interfere with anything.
    function test_live_depositNowIsSafe_withdrawalAndNextCycleUnaffected() public {
        uint256 gusAssets = vault.userBatchAssets(GUS, BATCH);
        require(gusAssets > 0, "batch #0 already claimed at fork block - re-fork");

        // ── Alice deposits 1 DIEM RIGHT NOW (cooldown still ticking) ────────
        uint256 depositAmt = 1e18;
        deal(DIEM_ADDR, alice, depositAmt);
        vm.startPrank(alice);
        IERC20(DIEM_ADDR).approve(VAULT_ADDR, depositAmt);
        uint256 aliceShares = vault.deposit(depositAmt, alice); // diem.stake() mid-cooldown
        vm.stopPrank();

        assertGt(aliceShares, 0, "deposit minted shares");
        // Value preserved despite the orphan-wei rate skew: what alice could
        // redeem right now equals what she put in, modulo round-down dust.
        assertApproxEqAbs(
            vault.previewRedeem(aliceShares),
            depositAmt,
            2,
            "alice's redeemable value == her deposit (within 2 wei round-down)"
        );
        // Her deposit didn't touch the in-flight batch's accounting.
        (uint256 b0Assets, , , , ) = vault.batches(BATCH);
        assertEq(b0Assets, gusAssets, "batch #0 totalAssets untouched by the deposit");
        assertEq(vault.userBatchAssets(GUS, BATCH), gusAssets, "GUS's claim untouched");

        // ── Withdrawal completes on schedule, full amount ────────────────────
        _ensureBatchDrained();
        uint256 gusBefore = IERC20(DIEM_ADDR).balanceOf(GUS);
        vm.prank(GUS);
        vault.claimRedeem(BATCH);
        assertEq(
            IERC20(DIEM_ADDR).balanceOf(GUS) - gusBefore,
            gusAssets,
            "GUS still receives every wei despite alice's interleaved deposit"
        );

        // ── And alice's own exit works end-to-end after it ───────────────────
        vm.prank(alice);
        (uint32 aliceBatch, uint256 aliceAssets) = vault.requestRedeem(aliceShares);
        vm.warp(block.timestamp + vault.minBatchOpenSecs() + 1);
        vault.flush(); // requires batch #0 drained — proven sequencing
        (, , , uint64 cd1, ) = vault.batches(aliceBatch);
        vm.warp(uint256(cd1) + 1);
        vault.unstakeBatch(aliceBatch);

        uint256 aliceBefore = IERC20(DIEM_ADDR).balanceOf(alice);
        vm.prank(alice);
        uint256 aliceClaimed = vault.claimRedeem(aliceBatch);
        assertEq(aliceClaimed, aliceAssets, "alice claims her recorded assets");
        assertEq(
            IERC20(DIEM_ADDR).balanceOf(alice) - aliceBefore,
            aliceClaimed,
            "alice's wallet grew by exactly her claim"
        );
        assertApproxEqAbs(
            aliceClaimed,
            depositAmt,
            2,
            "alice's full cycle returns her deposit (within 2 wei round-down)"
        );
        console.log("alice deposit (wei): ", depositAmt);
        console.log("alice claimed (wei): ", aliceClaimed);
    }

    /// 3. Pin the orphan-wei quirk so the ~2.0 share-rate baseline is a known,
    ///    documented cosmetic — not a suspected bug — when it shows on the dapp.
    function test_live_orphanWeiDoublesEmptyVaultRate_butLosesNoValue() public view {
        // Preconditions this question was asked under; if state moved on, the
        // other tests still cover safety and this pin is simply historical.
        if (vault.totalSupply() != 0 || vault.totalAssets() != 1) return;

        // Canonical empty vault (0 assets, 0 supply) mints assets * 10^6.
        // With the orphan wei: assets * (0 + 10^6) / (1 + 1) — half of that.
        uint256 minted = vault.previewDeposit(1e18);
        assertEq(minted, (1e18 * 1e6) / 2, "orphan wei halves minted shares (rate displays ~2.0)");

        // But no value is lost: the round-trip preserves the deposit.
        assertApproxEqAbs(
            vault.previewRedeem(minted),
            1e18,
            2,
            "round-trip value preserved to within 2 wei"
        );
    }
}
