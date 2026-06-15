// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {DiemVault, IDiem, ISlipStreamRouter, ISlipStreamQuoter} from "../src/DiemVault.sol";
import {LvDIEMWrapper} from "../src/LvDIEMWrapper.sol";
import {MockSlipStreamRouter} from "./MockSlipStreamRouter.sol";
import {MockSlipStreamQuoter} from "./MockSlipStreamQuoter.sol";

contract LvDIEMWrapperTest is Test {
    address constant DIEM_ADDR = 0xF4d97F2da56e8c3098f3a8D538DB630A2606a024;
    address constant USDC_ADDR = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    int24 constant TICK_SPACING = 100;

    IDiem diem;
    IERC20 usdc;
    DiemVault vault;
    LvDIEMWrapper wrapper;
    MockSlipStreamRouter mockRouter;
    MockSlipStreamQuoter mockQuoter;

    address owner = makeAddr("owner");
    address keeper = makeAddr("keeper");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");
    address carol = makeAddr("carol");
    address eve = makeAddr("eve");

    // ─── Setup ────────────────────────────────────────────────────────────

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

        mockRouter = new MockSlipStreamRouter(USDC_ADDR, DIEM_ADDR, 1e18);
        mockQuoter = new MockSlipStreamQuoter(USDC_ADDR, DIEM_ADDR, 1e18);

        vault = new DiemVault(
            diem,
            usdc,
            ISlipStreamRouter(address(mockRouter)),
            ISlipStreamQuoter(address(mockQuoter)),
            TICK_SPACING,
            owner
        );

        wrapper = new LvDIEMWrapper(vault, IERC20(DIEM_ADDR));

        vm.prank(owner);
        vault.setKeeper(keeper);
    }

    // ─── Helpers ──────────────────────────────────────────────────────────

    /// @dev Deposit DIEM into the vault and return vDIEM shares.
    function _depositToVault(address from, uint256 assets) internal returns (uint256 shares) {
        deal(DIEM_ADDR, from, assets);
        vm.startPrank(from);
        IERC20(DIEM_ADDR).approve(address(vault), assets);
        shares = vault.deposit(assets, from);
        vm.stopPrank();
    }

    /// @dev Give `user` some vDIEM (by depositing DIEM for them) then mint lvDIEM.
    function _mintLvDiem(address user, uint256 assets) internal returns (uint256 shares) {
        shares = _depositToVault(user, assets);
        vm.startPrank(user);
        IERC20(address(vault)).approve(address(wrapper), shares);
        wrapper.mint(shares);
        vm.stopPrank();
    }

    /// @dev Fund the working capital pool with raw DIEM.
    function _fundPool(uint256 amount) internal {
        deal(DIEM_ADDR, address(wrapper), amount);
    }

    // ─── Tests ────────────────────────────────────────────────────────────

    // 1. mint transfers vDIEM in and mints lvDIEM 1:1
    function test_mint_transfersVdiem() public {
        uint256 shares = _depositToVault(alice, 100e18);

        uint256 wrapperVdiemBefore = IERC20(address(vault)).balanceOf(address(wrapper));

        vm.startPrank(alice);
        IERC20(address(vault)).approve(address(wrapper), shares);
        wrapper.mint(shares);
        vm.stopPrank();

        assertEq(wrapper.balanceOf(alice), shares, "lvDIEM minted 1:1 with vDIEM");
        assertEq(
            IERC20(address(vault)).balanceOf(address(wrapper)),
            wrapperVdiemBefore + shares,
            "wrapper holds the vDIEM"
        );
        assertEq(IERC20(address(vault)).balanceOf(alice), 0, "alice's vDIEM transferred");
    }

    // 2. mint without approval reverts
    function test_mint_requiresApproval() public {
        uint256 shares = _depositToVault(alice, 100e18);

        vm.prank(alice);
        // No approval — ERC20 transfer should revert.
        vm.expectRevert();
        wrapper.mint(shares);
    }

    // 3. burnInstant succeeds when pool holds enough DIEM
    function test_burnInstant_poolHasDiem() public {
        uint256 shares = _mintLvDiem(alice, 100e18);

        // Fund pool with 1:1 DIEM (at genesis rate convertToAssets is 1:1).
        uint256 diemOwed = vault.convertToAssets(shares);
        _fundPool(diemOwed);

        uint256 aliceDiemBefore = IERC20(DIEM_ADDR).balanceOf(alice);

        vm.prank(alice);
        wrapper.burnInstant(shares);

        assertEq(wrapper.balanceOf(alice), 0, "lvDIEM burned");
        assertEq(IERC20(DIEM_ADDR).balanceOf(alice) - aliceDiemBefore, diemOwed, "alice received DIEM");
    }

    // 4. burnInstant reverts when pool is empty
    function test_burnInstant_emptyPool_reverts() public {
        uint256 shares = _mintLvDiem(alice, 100e18);

        // Pool is empty — no deal(DIEM_ADDR, address(wrapper), ...) call.
        vm.prank(alice);
        vm.expectRevert("LvDIEM: pool empty, use burnQueued");
        wrapper.burnInstant(shares);
    }

    // 5. burnQueued kicks off a vault requestRedeem and records a pending claim
    function test_burnQueued_createsRequest() public {
        uint256 shares = _mintLvDiem(alice, 100e18);

        vm.prank(alice);
        uint256 claimId = wrapper.burnQueued(shares);

        (address beneficiary, uint32 batchId, uint256 assets) = wrapper.pendingClaims(claimId);
        assertEq(beneficiary, alice, "beneficiary recorded");
        assertEq(batchId, vault.currentBatch(), "claim uses correct batch");
        // Note: currentBatch has incremented if requestRedeem opened a new batch.
        // The batch from pendingClaims should match what was returned by requestRedeem.
        assertGt(assets, 0, "assets recorded");
    }

    // 6. burnQueued reduces lvDIEM supply immediately
    function test_burnQueued_reducesLvdiemSupply() public {
        uint256 shares = _mintLvDiem(alice, 100e18);
        uint256 supplyBefore = wrapper.totalSupply();

        vm.prank(alice);
        wrapper.burnQueued(shares);

        assertEq(wrapper.totalSupply(), supplyBefore - shares, "lvDIEM supply reduced");
        assertEq(wrapper.balanceOf(alice), 0, "alice's lvDIEM burned");
    }

    // 7. poolBalance() reflects actual DIEM balance
    function test_poolBalance_reflects_diem() public {
        assertEq(wrapper.poolBalance(), 0, "empty pool at start");

        _fundPool(50e18);
        assertEq(wrapper.poolBalance(), 50e18, "poolBalance matches funded amount");

        _fundPool(100e18); // deal overwrites, total 100e18
        assertEq(wrapper.poolBalance(), 100e18, "poolBalance updated");
    }

    // 8. mint with zero amount reverts
    function test_mint_zeroAmount_reverts() public {
        vm.prank(alice);
        vm.expectRevert("LvDIEM: zero amount");
        wrapper.mint(0);
    }

    // 9. burnInstant with zero amount reverts
    function test_burnInstant_zeroAmount_reverts() public {
        vm.prank(alice);
        vm.expectRevert("LvDIEM: zero amount");
        wrapper.burnInstant(0);
    }

    // 10. burning more lvDIEM than balance reverts
    function test_burn_moreThanBalance_reverts() public {
        uint256 shares = _mintLvDiem(alice, 100e18);
        uint256 tooMany = shares + 1;

        _fundPool(vault.convertToAssets(tooMany) + 1e18);

        vm.prank(alice);
        vm.expectRevert("LvDIEM: insufficient balance");
        wrapper.burnInstant(tooMany);
    }

    // 11. multiple users mint and each receives the correct amount
    function test_mint_multipleUsers_correct() public {
        uint256 aliceAssets = 100e18;
        uint256 bobAssets = 200e18;
        uint256 carolAssets = 300e18;

        uint256 aliceShares = _depositToVault(alice, aliceAssets);
        uint256 bobShares = _depositToVault(bob, bobAssets);
        uint256 carolShares = _depositToVault(carol, carolAssets);

        // Mint lvDIEM for each user.
        vm.startPrank(alice);
        IERC20(address(vault)).approve(address(wrapper), aliceShares);
        wrapper.mint(aliceShares);
        vm.stopPrank();

        vm.startPrank(bob);
        IERC20(address(vault)).approve(address(wrapper), bobShares);
        wrapper.mint(bobShares);
        vm.stopPrank();

        vm.startPrank(carol);
        IERC20(address(vault)).approve(address(wrapper), carolShares);
        wrapper.mint(carolShares);
        vm.stopPrank();

        assertEq(wrapper.balanceOf(alice), aliceShares, "alice lvDIEM correct");
        assertEq(wrapper.balanceOf(bob), bobShares, "bob lvDIEM correct");
        assertEq(wrapper.balanceOf(carol), carolShares, "carol lvDIEM correct");
        assertEq(wrapper.totalSupply(), aliceShares + bobShares + carolShares, "total supply correct");
    }

    // 12. burnInstant reverts when pool has only 50% of needed DIEM
    function test_burnInstant_partialPool() public {
        uint256 shares = _mintLvDiem(alice, 100e18);
        uint256 diemOwed = vault.convertToAssets(shares);

        // Fund only half.
        _fundPool(diemOwed / 2);

        vm.prank(alice);
        vm.expectRevert("LvDIEM: pool empty, use burnQueued");
        wrapper.burnInstant(shares);
    }

    // ─── Multi-user same-batch safety (the vulnerability fix) ─────────────

    /// @dev Runs the full vault batch lifecycle for a given batchId.
    ///      Warps past minBatchOpenSecs, flushes, waits cooldown, unstakes.
    function _completeBatch(uint32 batchId) internal {
        vm.warp(block.timestamp + 1 days + 1); // past minBatchOpenSecs
        vault.flush();
        uint256 cooldown = IDiem(DIEM_ADDR).cooldownDuration();
        vm.warp(block.timestamp + cooldown + 1);
        vault.unstakeBatch(batchId);
    }

    // 13. Two users burn into the same vault batch; claim A→B; each receives only their own assets.
    function test_claimPending_twoUsers_sameVaultBatch_claimAB() public {
        uint256 aliceShares = _mintLvDiem(alice, 100e18);
        uint256 bobShares   = _mintLvDiem(bob,    200e18);

        // Both burnQueued — wrapper makes two requestRedeem calls, both land in batch 0.
        vm.prank(alice);
        uint256 aliceClaimId = wrapper.burnQueued(aliceShares);

        vm.prank(bob);
        uint256 bobClaimId = wrapper.burnQueued(bobShares);

        (, uint32 aliceBatch,) = wrapper.pendingClaims(aliceClaimId);
        (, uint32 bobBatch,)   = wrapper.pendingClaims(bobClaimId);
        assertEq(aliceBatch, bobBatch, "same vault batch");

        // Record individually expected amounts.
        (,, uint256 aliceExpected) = wrapper.pendingClaims(aliceClaimId);
        (,, uint256 bobExpected)   = wrapper.pendingClaims(bobClaimId);
        assertGt(aliceExpected, 0);
        assertGt(bobExpected, 0);

        _completeBatch(aliceBatch);

        uint256 aliceBefore = IERC20(DIEM_ADDR).balanceOf(alice);
        uint256 bobBefore   = IERC20(DIEM_ADDR).balanceOf(bob);

        // Alice claims first — triggers vault.claimRedeem, populates buffer.
        wrapper.claimPending(aliceClaimId);
        // Bob claims second — uses buffer.
        wrapper.claimPending(bobClaimId);

        assertEq(IERC20(DIEM_ADDR).balanceOf(alice) - aliceBefore, aliceExpected, "alice received exact amount");
        assertEq(IERC20(DIEM_ADDR).balanceOf(bob)   - bobBefore,   bobExpected,   "bob received exact amount");

        // Buffer fully consumed.
        assertEq(wrapper.batchBuffer(aliceBatch), 0,  "buffer empty after both claims");
        assertEq(wrapper.totalEarmarked(),         0,  "nothing earmarked");
    }

    // 14. Same setup; claim B→A; order must not matter.
    function test_claimPending_twoUsers_sameVaultBatch_claimBA() public {
        uint256 aliceShares = _mintLvDiem(alice, 150e18);
        uint256 bobShares   = _mintLvDiem(bob,    50e18);

        vm.prank(alice);
        uint256 aliceClaimId = wrapper.burnQueued(aliceShares);

        vm.prank(bob);
        uint256 bobClaimId = wrapper.burnQueued(bobShares);

        (, uint32 batchId,)    = wrapper.pendingClaims(aliceClaimId);
        (,, uint256 aliceExpected) = wrapper.pendingClaims(aliceClaimId);
        (,, uint256 bobExpected)   = wrapper.pendingClaims(bobClaimId);

        _completeBatch(batchId);

        uint256 aliceBefore = IERC20(DIEM_ADDR).balanceOf(alice);
        uint256 bobBefore   = IERC20(DIEM_ADDR).balanceOf(bob);

        // Bob claims first this time.
        wrapper.claimPending(bobClaimId);
        wrapper.claimPending(aliceClaimId);

        assertEq(IERC20(DIEM_ADDR).balanceOf(alice) - aliceBefore, aliceExpected, "alice correct (BA order)");
        assertEq(IERC20(DIEM_ADDR).balanceOf(bob)   - bobBefore,   bobExpected,   "bob correct (BA order)");

        assertEq(wrapper.batchBuffer(batchId),  0, "buffer empty");
        assertEq(wrapper.totalEarmarked(),      0, "nothing earmarked");
    }

    // 15. Claiming the same claimId twice reverts on the second attempt.
    function test_claimPending_doubleClaim_reverts() public {
        uint256 shares = _mintLvDiem(alice, 100e18);

        vm.prank(alice);
        uint256 claimId = wrapper.burnQueued(shares);

        (, uint32 batchId,) = wrapper.pendingClaims(claimId);
        _completeBatch(batchId);

        wrapper.claimPending(claimId); // succeeds

        vm.expectRevert("LvDIEM: unknown claimId");
        wrapper.claimPending(claimId); // must revert
    }

    // 16. Claiming an unknown claimId reverts immediately.
    function test_claimPending_unknownClaimId_reverts() public {
        vm.expectRevert("LvDIEM: unknown claimId");
        wrapper.claimPending(9999);
    }

    // 17. burnInstant cannot drain DIEM that is mid-buffer (earmarked for a queued claimant).
    //     Setup: Alice and Bob both burnQueued in the same batch.
    //     After batch completes, Alice claims first — this triggers the vault pull and
    //     populates batchBuffer with Alice's + Bob's DIEM.  Alice's portion is paid out;
    //     Bob's remainder stays earmarked.  At that moment Eve (who holds lvDIEM) tries
    //     burnInstant and must be blocked.
    function test_burnInstant_cannotStealEarmarkedDiem() public {
        uint256 aliceShares = _mintLvDiem(alice, 100e18);
        uint256 bobShares   = _mintLvDiem(bob,   100e18);
        uint256 eveShares   = _mintLvDiem(eve,    50e18); // holds lvDIEM, does NOT burnQueued

        // Alice and Bob both burnQueued into the current (batch 0).
        vm.prank(alice);
        uint256 aliceClaimId = wrapper.burnQueued(aliceShares);

        vm.prank(bob);
        uint256 bobClaimId = wrapper.burnQueued(bobShares);

        (, uint32 batchId,)     = wrapper.pendingClaims(aliceClaimId);
        (,, uint256 bobExpected) = wrapper.pendingClaims(bobClaimId);
        _completeBatch(batchId);

        // Alice claims first → vault.claimRedeem pulls BOTH Alice's and Bob's DIEM
        // into the wrapper.  Alice is paid; Bob's portion stays in batchBuffer[batchId].
        wrapper.claimPending(aliceClaimId);

        // Verify: Bob's DIEM is earmarked; poolBalance() reports 0.
        assertEq(wrapper.totalEarmarked(), bobExpected, "Bob's DIEM earmarked");
        assertEq(wrapper.poolBalance(), 0, "no free pool; all DIEM earmarked for Bob");

        // Eve tries burnInstant — must fail; the wrapper has no free DIEM.
        vm.prank(eve);
        vm.expectRevert("LvDIEM: pool empty, use burnQueued");
        wrapper.burnInstant(eveShares);

        // Bob claims; earmark cleared.
        wrapper.claimPending(bobClaimId);
        assertEq(wrapper.totalEarmarked(), 0, "earmarked cleared after Bob claims");
    }
}
