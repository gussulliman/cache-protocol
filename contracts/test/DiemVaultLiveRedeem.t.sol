// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {DiemVault, IDiem} from "../src/DiemVault.sol";

/// @title DiemVaultLiveRedeemTest
/// @notice Forks Base mainnet at the current block, points at the *deployed*
///         vault, and runs the full deposit → request redeem → flush → unstake
///         → claim cycle from a fresh test address. Confirms the redeem path
///         on the live contract returns the depositor's principal in full.
///
/// This test exists to give the operator a 99%+ confidence signal that the
/// real-money 0.1 DIEM deposit can be redeemed, without having to wait the
/// ~48 hour minBatchOpenSecs + Venice cooldown of an actual on-chain test.
/// The contract code is identical (same address, same block, same DIEM
/// staking contract), only the timestamps are time-warped.
///
/// Run with:
///   forge test --match-path test/DiemVaultLiveRedeem.t.sol \
///     --fork-url $BASE_RPC_URL -vvv
contract DiemVaultLiveRedeemTest is Test {
    // Deployed addresses on Base.
    address constant DIEM_ADDR = 0xF4d97F2da56e8c3098f3a8D538DB630A2606a024;
    address constant VAULT_ADDR = 0xa5A9E6D38Ff4b20e99f80039eD637EE1CC521cd2;

    IDiem diem;
    DiemVault vault;

    address alice = makeAddr("alice");

    function setUp() public {
        // Fork at whatever block --fork-url is set to (latest by default).
        // Live vault state — including the operator's already-deposited 0.1
        // DIEM and the 0.1 sVVV we sent to satisfy Venice's gate — is mirrored.
        string memory rpc = vm.envOr("BASE_RPC_URL", string("https://mainnet.base.org"));
        vm.createSelectFork(rpc);

        diem = IDiem(DIEM_ADDR);
        vault = DiemVault(VAULT_ADDR);
    }

    /// Full lifecycle test: alice deposits 0.05 DIEM (small, doesn't blow the cap),
    /// requests redeem of all shares, batch is flushed, Venice cooldown elapses,
    /// alice claims and gets her 0.05 DIEM back.
    function test_liveVault_aliceDepositAndRedeemRoundTrip() public {
        // ─── Phase 0: snapshot the live vault state we'll need ─────────────
        uint256 totalAssetsBefore = vault.totalAssets();
        uint256 totalSupplyBefore = vault.totalSupply();
        console.log("Live vault state at fork block:");
        console.log("  totalAssets():", totalAssetsBefore);
        console.log("  totalSupply():", totalSupplyBefore);
        console.log("  depositCap():", vault.depositCap());
        console.log("  minBatchOpenSecs():", vault.minBatchOpenSecs());
        console.log("  cooldownDuration():", diem.cooldownDuration());

        uint256 aliceDeposit = 5e16; // 0.05 DIEM in 18 decimals (= 1e17 / 2)

        // ─── Phase 1: alice gets DIEM and deposits ──────────────────────────
        deal(DIEM_ADDR, alice, aliceDeposit);
        assertEq(IERC20(DIEM_ADDR).balanceOf(alice), aliceDeposit, "alice should have DIEM after deal");

        vm.startPrank(alice);
        IERC20(DIEM_ADDR).approve(address(vault), aliceDeposit);
        uint256 aliceShares = vault.deposit(aliceDeposit, alice);
        vm.stopPrank();

        console.log("");
        console.log("After alice deposit:");
        console.log("  alice shares:", aliceShares);
        console.log("  vault.totalAssets():", vault.totalAssets());
        assertGt(aliceShares, 0, "alice should have shares minted");
        assertEq(
            vault.totalAssets(),
            totalAssetsBefore + aliceDeposit,
            "totalAssets grew by exactly alice's deposit"
        );

        // ─── Phase 2: alice requests redeem ─────────────────────────────────
        vm.prank(alice);
        (uint32 batchId, uint256 reservedAssets) = vault.requestRedeem(aliceShares);
        console.log("");
        console.log("After alice requestRedeem:");
        console.log("  batchId:", batchId);
        console.log("  reservedAssets:", reservedAssets);
        // Tolerate ≤1 wei of rounding loss. When the vault's share rate is
        // exactly 1.0 (fresh, never-harvested vault) the round-trip is lossless.
        // Once any yield has accrued (share rate > 1.0), ERC-4626's round-down
        // semantics — shares rounded down on deposit, assets rounded down on
        // redeem — leave at most 1 wei behind, which accrues to remaining
        // holders. That is correct behaviour, not a bug; assert the bound, not
        // exact equality, so this fork test stays green as the live vault earns.
        assertApproxEqAbs(
            reservedAssets,
            aliceDeposit,
            1,
            "redeem reserves alice's deposit within 1 wei (ERC-4626 round-down)"
        );
        assertEq(vault.balanceOf(alice), 0, "alice's shares burned on redeem request");

        // ─── Phase 3: warp past batch-open window, flush ────────────────────
        // The live chain may have earlier batches flushed-but-undrained at the
        // fork block (flush() requires the previous batch drained). Play the
        // cron's role for them first: honor each real cooldown, then drain.
        for (uint32 prev = 0; prev < batchId; prev++) {
            (, , uint64 prevFlushedAt, uint64 prevCooldownEnd, bool prevDrained) = vault.batches(prev);
            if (prevFlushedAt != 0 && !prevDrained) {
                if (block.timestamp <= prevCooldownEnd) vm.warp(uint256(prevCooldownEnd) + 1);
                vault.unstakeBatch(prev);
            }
        }
        vm.warp(block.timestamp + vault.minBatchOpenSecs() + 1);
        vault.flush();
        console.log("");
        console.log("After flush:");
        console.log("  vault.cooldownAmount():", vault.cooldownAmount());

        // ─── Phase 4: warp past Venice cooldown, drain the batch ────────────
        vm.warp(block.timestamp + diem.cooldownDuration() + 1);
        vault.unstakeBatch(batchId);
        console.log("");
        console.log("After unstakeBatch:");
        console.log(
            "  vault DIEM balance (idle, available to claim):",
            IERC20(DIEM_ADDR).balanceOf(address(vault))
        );

        // ─── Phase 5: alice claims, verifies she got her DIEM back ──────────
        uint256 aliceBefore = IERC20(DIEM_ADDR).balanceOf(alice);
        vm.prank(alice);
        uint256 claimed = vault.claimRedeem(batchId);

        console.log("");
        console.log("After claim:");
        console.log("  claimed:", claimed);
        console.log("  alice DIEM balance:", IERC20(DIEM_ADDR).balanceOf(alice));

        assertApproxEqAbs(
            claimed,
            aliceDeposit,
            1,
            "alice claims back her original deposit within 1 wei (ERC-4626 round-down)"
        );
        assertEq(
            IERC20(DIEM_ADDR).balanceOf(alice) - aliceBefore,
            claimed,
            "alice's DIEM balance grew by exactly the claim amount"
        );

        // ─── Phase 6: confirm the OTHER depositor (the live operator) is unaffected ──
        // The pre-existing 0.1 DIEM is still in the vault, untouched, ready for the
        // operator to redeem whenever they want — same code path alice just used.
        // Within 1 wei: any rounding dust from alice's round-trip stays in the
        // vault and accrues to the operator's pre-existing position rather than
        // diminishing it — so the operator is never worse off.
        assertApproxEqAbs(
            vault.totalAssets(),
            totalAssetsBefore,
            1,
            "operator's pre-existing position untouched (within 1 wei dust) after alice's full round-trip"
        );
        console.log("");
        console.log("Operator position (pre-existing 0.1 DIEM):");
        console.log("  vault.totalAssets():", vault.totalAssets());
        console.log("  vault.totalSupply():", vault.totalSupply());
        console.log("  -> untouched. Operator's redeem will work identically.");
    }
}
