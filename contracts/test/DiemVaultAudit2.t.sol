// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {DiemVault, IDiem, ISlipStreamRouter, ISlipStreamQuoter} from "../src/DiemVault.sol";
import {MockSlipStreamRouter} from "./MockSlipStreamRouter.sol";
import {MockSlipStreamQuoter} from "./MockSlipStreamQuoter.sol";

/// @notice Regression tests for GPT 5.5 round-2 audit findings.
contract DiemVaultAudit2Test is Test {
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

    // ─── MED: cap leak via drained-but-unclaimed ─────────────────────────

    /// @dev Audit round 2 MED. After unstakeBatch drains DIEM back into the vault, it sits in
    ///      balanceOf earmarked for the user's claimRedeem. cooldownAmount has already been
    ///      decremented, so the cap appears to free up — but gross custody is unchanged.
    ///      Post-fix: drainedClaimable is tracked and included in the cap.
    function test_AUDIT2_MED_capCountsDrainedClaimable() public {
        vm.prank(owner);
        vault.setDepositCap(100e18);

        uint256 aliceShares = _deposit(alice, 100e18);

        // Alice goes through requestRedeem -> flush -> unstakeBatch, but doesn't claim yet.
        vm.prank(alice);
        vault.requestRedeem(aliceShares);
        vm.warp(block.timestamp + vault.minBatchOpenSecs());
        vault.flush();
        vm.warp(block.timestamp + diem.cooldownDuration());
        vault.unstakeBatch(0);

        // Vault now has 100 DIEM in raw balance, owed to Alice.
        assertEq(IERC20(DIEM_ADDR).balanceOf(address(vault)), 100e18);
        assertEq(vault.totalStaked(), 0);
        assertEq(vault.cooldownAmount(), 0);
        assertEq(vault.drainedClaimable(), 100e18, "drainedClaimable tracks the owed amount");

        // Cap MUST stay full — vault is still custodying Alice's DIEM.
        assertEq(vault.maxDeposit(bob), 0, "cap blocks new deposits while custody is still 100 DIEM");

        // Bob can't sneak in.
        _giveDiem(bob, 1);
        vm.startPrank(bob);
        IERC20(DIEM_ADDR).approve(address(vault), 1);
        vm.expectRevert();
        vault.deposit(1, bob);
        vm.stopPrank();

        // After Alice claims, drainedClaimable drops to 0 and room frees up.
        vm.prank(alice);
        vault.claimRedeem(0);
        assertEq(vault.drainedClaimable(), 0);
        assertEq(vault.maxDeposit(bob), 100e18, "room reclaimed after claim");
    }

    // ─── Design Q: harvest when no shareholders ──────────────────────────

    /// @dev If totalSupply==0 (all shares burned via requestRedeem), harvest would mint DIEM
    ///      that's permanently absorbed by the virtual decimal offset and benefits no one.
    ///      Post-fix: harvest reverts to prevent wasted swap.
    function test_AUDIT2_harvestRevertsWhenNoShareholders() public {
        uint256 shares = _deposit(alice, 100e18);

        // Alice burns all shares via requestRedeem.
        vm.prank(alice);
        vault.requestRedeem(shares);
        assertEq(vault.totalSupply(), 0);

        _giveUsdc(address(vault), 10e6);
        _giveDiem(address(mockRouter), 10e18);

        vm.prank(owner);
        vm.expectRevert(DiemVault.NoShareholdersToCompound.selector);
        vault.harvest(10e6);
    }
}
