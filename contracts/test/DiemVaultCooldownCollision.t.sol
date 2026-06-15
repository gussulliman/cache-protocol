// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {DiemVault, IDiem, ISlipStreamRouter, ISlipStreamQuoter} from "../src/DiemVault.sol";

/// @title DiemVaultCooldownCollisionTest
/// @notice Forks Base mainnet and collides harvest() with an in-flight Venice
///         cooldown — the one interaction no other test exercises, and the one
///         the entire async-redemption design silently assumes is safe.
///
/// The vault's design rests on three Venice-DIEM semantics that are asserted
/// nowhere else in the suite:
///   1. `stake()` does NOT revert while the holder has an active cooldown
///      (else any open redemption blocks compounding for the whole window —
///      griefable by keeping a redemption perpetually in flight);
///   2. `stake()` does NOT reset/extend the pending cooldown
///      (else `unstakeBatch` at the recorded `cooldownEnd` reverts and the
///      batch — users' burned-share funds — is stuck until the timer clears);
///   3. `unstake()` returns EXACTLY the initiated amount
///      (else `drainedClaimable` overstates the real balance and the last
///      claimant in a batch reverts on transfer).
///
/// Run with:
///   forge test --match-path test/DiemVaultCooldownCollision.t.sol \
///     --fork-url $BASE_RPC_URL -vvv
contract DiemVaultCooldownCollisionTest is Test {
    address constant DIEM_ADDR = 0xF4d97F2da56e8c3098f3a8D538DB630A2606a024;
    address constant USDC_ADDR = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    address constant SLIPSTREAM_ROUTER = 0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5;
    address constant SLIPSTREAM_QUOTER = 0x254cF9E1E6e233aa1AC962CB9B05b2cfeAaE15b0;
    int24 constant TICK_SPACING = 100;

    IDiem diem;
    IERC20 usdc;
    DiemVault vault;

    address owner = makeAddr("owner");
    address alice = makeAddr("alice");

    function setUp() public {
        string memory rpc = vm.envOr("BASE_RPC_URL", string("https://mainnet.base.org"));
        vm.createSelectFork(rpc);

        diem = IDiem(DIEM_ADDR);
        usdc = IERC20(USDC_ADDR);

        vault = new DiemVault(
            diem,
            usdc,
            ISlipStreamRouter(SLIPSTREAM_ROUTER),
            ISlipStreamQuoter(SLIPSTREAM_QUOTER),
            TICK_SPACING,
            owner
        );
    }

    function _depositAs(address who, uint256 amount) internal returns (uint256 shares) {
        deal(DIEM_ADDR, who, amount);
        vm.startPrank(who);
        IERC20(DIEM_ADDR).approve(address(vault), amount);
        shares = vault.deposit(amount, who);
        vm.stopPrank();
    }

    /// The headline collision: a batch is flushed (Venice cooldown ticking),
    /// then harvest() stakes fresh DIEM mid-cooldown. The batch must still
    /// drain at its originally-recorded cooldownEnd and pay claimants in full.
    function test_harvestDuringCooldown_drainStillSucceedsOnSchedule() public {
        // ── Setup: alice deposits, redeems half → batch 0 pending ──────────
        uint256 depositAmt = 1e16; // 0.01 DIEM
        uint256 shares = _depositAs(alice, depositAmt);

        vm.prank(alice);
        (uint32 batchId, uint256 reservedAssets) = vault.requestRedeem(shares / 2);

        // ── Flush: starts the REAL Venice cooldown for the vault ───────────
        vm.warp(block.timestamp + vault.minBatchOpenSecs() + 1);
        vault.flush();
        (, , , uint64 recordedCooldownEnd, ) = vault.batches(batchId);
        console.log("Venice cooldownDuration:", diem.cooldownDuration());
        console.log("Batch cooldownEnd as recorded at flush:", recordedCooldownEnd);

        // ── THE COLLISION: harvest (= diem.stake) mid-cooldown ─────────────
        uint256 usdcIn = 1e6; // 1 USDC via the live pool
        deal(USDC_ADDR, address(vault), usdcIn);
        vm.prank(owner);
        try vault.harvest(usdcIn) returns (uint256 diemOut) {
            console.log("harvest() succeeded mid-cooldown, diemOut:", diemOut);
            assertGt(diemOut, 0, "harvest produced DIEM");
        } catch (bytes memory reason) {
            console.logBytes(reason);
            fail(
                "VENICE SEMANTICS VIOLATION (1): diem.stake() reverted during an active cooldown. harvest() is blocked for the entire flush->drain window; any user can suppress compounding by keeping a redemption in flight. Mitigate: keeper must skip harvest while cooldownAmount > 0."
            );
        }

        // ── Drain at the ORIGINAL cooldownEnd: did stake() reset the clock? ─
        vm.warp(uint256(recordedCooldownEnd) + 1);
        uint256 balBefore = IERC20(DIEM_ADDR).balanceOf(address(vault));
        try vault.unstakeBatch(batchId) {
            // good — cooldown honored as recorded
        } catch (bytes memory reason) {
            console.logBytes(reason);
            fail(
                "VENICE SEMANTICS VIOLATION (2): unstake() reverted at the cooldownEnd recorded at flush time. stake() during cooldown reset/extended Venice's timer; the batch (users' burned-share funds) is stuck past its promised date."
            );
        }
        uint256 received = IERC20(DIEM_ADDR).balanceOf(address(vault)) - balBefore;
        console.log("DIEM received from Venice unstake():", received);
        console.log("Batch totalAssets recorded at flush:  ", reservedAssets);

        // ── Exactness: Venice returned precisely what was initiated ────────
        assertEq(
            received,
            reservedAssets,
            "VENICE SEMANTICS VIOLATION (3): unstake() returned != initiated amount; drainedClaimable overstates real balance and the last claimant reverts"
        );

        // ── Claim pays alice in full ────────────────────────────────────────
        uint256 aliceBefore = IERC20(DIEM_ADDR).balanceOf(alice);
        vm.prank(alice);
        uint256 claimed = vault.claimRedeem(batchId);
        assertEq(claimed, reservedAssets, "claim pays the full recorded assets");
        assertEq(
            IERC20(DIEM_ADDR).balanceOf(alice) - aliceBefore,
            claimed,
            "alice's DIEM balance grew by exactly the claim"
        );

        // ── Vault accounting stayed coherent through the collision ─────────
        // totalAssets must equal what alice left in (half) plus the harvest gain.
        assertEq(
            vault.totalStaked(),
            vault.totalAssets(),
            "no open batch -> totalStaked == totalAssets"
        );
        assertEq(vault.cooldownAmount(), 0, "no DIEM left in cooldown bucket");
        assertEq(vault.drainedClaimable(), 0, "claim emptied the drained bucket");
    }

    /// The reverse ordering: flush (initiateUnstake) immediately after a
    /// harvest's fresh stake() — the other untested adjacency.
    function test_flushImmediatelyAfterHarvest_cooldownHonored() public {
        uint256 shares = _depositAs(alice, 1e16);

        // Harvest first: fresh stake lands on Venice.
        uint256 usdcIn = 1e6;
        deal(USDC_ADDR, address(vault), usdcIn);
        vm.prank(owner);
        uint256 diemOut = vault.harvest(usdcIn);
        assertGt(diemOut, 0, "harvest produced DIEM");

        // Redeem ALL of alice's shares (includes her share of the harvest gain),
        // then flush as soon as the batch window allows.
        vm.prank(alice);
        (uint32 batchId, uint256 reservedAssets) = vault.requestRedeem(shares);
        vm.warp(block.timestamp + vault.minBatchOpenSecs() + 1);
        vault.flush(); // initiateUnstake right on the heels of a stake

        (, , , uint64 cooldownEnd, ) = vault.batches(batchId);
        vm.warp(uint256(cooldownEnd) + 1);

        uint256 balBefore = IERC20(DIEM_ADDR).balanceOf(address(vault));
        vault.unstakeBatch(batchId);
        uint256 received = IERC20(DIEM_ADDR).balanceOf(address(vault)) - balBefore;
        assertEq(received, reservedAssets, "unstake returned exactly the flushed amount");

        vm.prank(alice);
        uint256 claimed = vault.claimRedeem(batchId);
        assertEq(claimed, reservedAssets, "alice claimed her full redemption incl. harvest gain");
    }
}
