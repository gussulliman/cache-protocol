// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

/**
 * E2E scenario test — simulates 30 days of vault operation.
 *
 * Timeline:
 *   Day 0:  Alice and Bob deposit DIEM.
 *   Day 1:  First harvest (1000 USDC inference revenue → 1000 DIEM).
 *   Day 7:  Eve deposits. Alice requests partial redeem (50% shares).
 *   Day 8:  Batch flush → Venice cooldown starts.
 *   Day 9+: Cooldown elapses, unstake. Alice claims.
 *   Day 14: Second harvest.
 *   Day 21: Bob requests full redeem.
 *   Day 22: Flush Bob's batch.
 *   Day 23+: Bob claims.
 *   Day 28: Third harvest.
 *   Day 30: Assert invariants.
 *
 * Invariants:
 *   - vDIEM/DIEM rate is monotonically non-decreasing
 *   - Claimants receive more DIEM than deposited (due to yield)
 *   - Vault is not empty (Eve still has shares)
 */

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {DiemVault, IDiem, ISlipStreamRouter, ISlipStreamQuoter} from "../src/DiemVault.sol";
import {Treasury} from "../src/Treasury.sol";
import {MockSlipStreamRouter} from "./MockSlipStreamRouter.sol";
import {MockSlipStreamQuoter} from "./MockSlipStreamQuoter.sol";

contract E2EScenarioTest is Test {
    address constant DIEM_ADDR = 0xF4d97F2da56e8c3098f3a8D538DB630A2606a024;
    address constant USDC_ADDR = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    int24 constant TICK_SPACING = 100;

    // 1 USDC → 1 DIEM (mock router, 1e18 scale)
    uint256 constant DIEM_PER_USDC = 1e18;
    // $1000 USDC per harvest
    uint256 constant HARVEST_USDC = 1000e6;
    // Expected DIEM out per harvest (1 USDC = 1 DIEM, 6→18 decimal conversion in mock)
    uint256 constant HARVEST_DIEM = 1000e18;

    IDiem diem;
    IERC20 usdc;
    DiemVault vault;
    Treasury treasury;
    MockSlipStreamRouter mockRouter;
    MockSlipStreamQuoter mockQuoter;

    address owner = makeAddr("owner");
    address keeper = makeAddr("keeper");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address eve = makeAddr("eve");

    uint256[] rateCheckpoints;

    function setUp() public {
        string memory rpc = vm.envOr("BASE_RPC_URL", string("https://mainnet.base.org"));
        vm.createSelectFork(rpc);

        diem = IDiem(DIEM_ADDR);
        usdc = IERC20(USDC_ADDR);

        mockRouter = new MockSlipStreamRouter(USDC_ADDR, DIEM_ADDR, DIEM_PER_USDC);
        mockQuoter = new MockSlipStreamQuoter(USDC_ADDR, DIEM_ADDR, DIEM_PER_USDC);

        vault = new DiemVault(
            diem,
            usdc,
            ISlipStreamRouter(address(mockRouter)),
            ISlipStreamQuoter(address(mockQuoter)),
            TICK_SPACING,
            owner
        );

        treasury = new Treasury(address(vault), DIEM_ADDR, owner);

        vm.prank(owner);
        vault.setKeeper(keeper);
    }

    // ─── Helpers ─────────────────────────────────────────────────────────────

    function _deposit(address who, uint256 assets) internal returns (uint256 shares) {
        deal(DIEM_ADDR, who, assets);
        vm.startPrank(who);
        IERC20(DIEM_ADDR).approve(address(vault), assets);
        shares = vault.deposit(assets, who);
        vm.stopPrank();
    }

    function _harvest() internal {
        deal(USDC_ADDR, address(vault), HARVEST_USDC);
        deal(DIEM_ADDR, address(mockRouter), HARVEST_DIEM);
        vm.prank(keeper);
        vault.harvest(HARVEST_USDC);
    }

    function _recordRate() internal {
        rateCheckpoints.push(vault.convertToAssets(1e24));
    }

    function _assertRateNonDecreasing() internal view {
        for (uint256 i = 1; i < rateCheckpoints.length; i++) {
            assertGe(rateCheckpoints[i], rateCheckpoints[i - 1], "share rate decreased");
        }
    }

    // ─── Scenario ────────────────────────────────────────────────────────────

    function test_30DayScenario() public {
        // ── Day 0 ────────────────────────────────────────────────────────────
        _recordRate(); // checkpoint 0: 1.0 (no shares yet, virtual offset)

        uint256 aliceShares = _deposit(alice, 10_000e18);
        uint256 bobShares   = _deposit(bob,   20_000e18);
        _recordRate(); // checkpoint 1: same rate (no yield yet)

        assertEq(vault.totalAssets(), 30_000e18, "initial TVL");
        assertGt(aliceShares, 0);
        assertGt(bobShares, 0);

        // ── Day 1: harvest ────────────────────────────────────────────────────
        vm.warp(block.timestamp + 1 days);
        _harvest();
        _recordRate(); // checkpoint 2: rate rises

        assertGe(vault.totalAssets(), 30_000e18 + HARVEST_DIEM - 1, "post-harvest TVL");
        assertGt(rateCheckpoints[2], rateCheckpoints[1], "rate rose after first harvest");

        // ── Day 7: Eve joins; Alice requests partial redeem ───────────────────
        vm.warp(block.timestamp + 6 days);
        uint256 eveShares = _deposit(eve, 5_000e18);
        assertGt(eveShares, 0);
        _recordRate(); // checkpoint 3

        uint256 aliceRedeemShares = aliceShares / 2;
        vm.prank(alice);
        (uint32 aliceBatchId,) = vault.requestRedeem(aliceRedeemShares);
        assertEq(aliceBatchId, 0, "alice in batch 0");
        _recordRate(); // checkpoint 4

        // ── Day 8: flush ──────────────────────────────────────────────────────
        vm.warp(block.timestamp + 1 days);
        vault.flush();
        _recordRate(); // checkpoint 5

        // ── Day 9+: cooldown elapses; Alice claims ────────────────────────────
        uint256 cooldown = diem.cooldownDuration();
        vm.warp(block.timestamp + cooldown + 1);
        vault.unstakeBatch(aliceBatchId);
        _recordRate(); // checkpoint 6

        uint256 aliceBefore = IERC20(DIEM_ADDR).balanceOf(alice);
        vm.prank(alice);
        vault.claimRedeem(aliceBatchId);
        uint256 aliceReceived = IERC20(DIEM_ADDR).balanceOf(alice) - aliceBefore;

        assertGt(aliceReceived, 0, "alice received DIEM");
        // Alice redeemed at post-harvest rate → 50% of shares worth > 5000 DIEM
        assertGt(aliceReceived, 5_000e18, "alice got yield on her half");

        // ── Day 14: second harvest ────────────────────────────────────────────
        vm.warp(block.timestamp + 5 days);
        _harvest();
        _recordRate(); // checkpoint 7

        // ── Day 21: Bob requests full redeem ──────────────────────────────────
        vm.warp(block.timestamp + 7 days);
        vm.prank(bob);
        (uint32 bobBatchId,) = vault.requestRedeem(bobShares);
        assertEq(bobBatchId, 1, "bob in batch 1");

        // ── Day 22: flush Bob's batch ─────────────────────────────────────────
        vm.warp(block.timestamp + 1 days);
        vault.flush();

        // ── Day 23+: Bob claims ───────────────────────────────────────────────
        vm.warp(block.timestamp + cooldown + 1);
        vault.unstakeBatch(bobBatchId);

        uint256 bobBefore = IERC20(DIEM_ADDR).balanceOf(bob);
        vm.prank(bob);
        vault.claimRedeem(bobBatchId);
        uint256 bobReceived = IERC20(DIEM_ADDR).balanceOf(bob) - bobBefore;

        assertGt(bobReceived, 0, "bob received DIEM");
        // Bob had 20k, ≥2 harvests accrued during his hold → redeems > 20k
        assertGt(bobReceived, 20_000e18, "bob got yield");

        // ── Day 28: third harvest ─────────────────────────────────────────────
        vm.warp(block.timestamp + 5 days);
        _harvest();
        _recordRate(); // checkpoint 8

        // ── Day 30: invariants ────────────────────────────────────────────────
        vm.warp(block.timestamp + 2 days);
        _recordRate(); // checkpoint 9

        _assertRateNonDecreasing();

        // Eve's shares are worth more than her 5000 DIEM deposit
        assertGt(vault.convertToAssets(eveShares), 5_000e18, "eve's shares appreciated");

        // Vault is not empty (Eve still holds shares)
        assertGt(vault.totalAssets(), 0, "vault not empty");

        // Alice still has her remaining half-shares with value
        uint256 aliceRemaining = vault.balanceOf(alice);
        assertGt(aliceRemaining, 0, "alice has remaining shares");
        assertGt(vault.convertToAssets(aliceRemaining), 0, "alice remaining shares have value");

        console.log("--- Day 30 ---");
        console.log("Alice received (partial redeem):", aliceReceived / 1e18, "DIEM");
        console.log("Bob received (full redeem):     ", bobReceived / 1e18, "DIEM");
        console.log("Eve redeemable:                 ", vault.convertToAssets(eveShares) / 1e18, "DIEM");
        console.log("Vault TVL:                      ", vault.totalAssets() / 1e18, "DIEM");
        console.log("Rate (DIEM per 1e24 vDIEM):     ", vault.convertToAssets(1e24));
    }
}
