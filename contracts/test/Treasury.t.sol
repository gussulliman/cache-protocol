// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

import {Treasury} from "../src/Treasury.sol";

contract TreasuryTest is Test {
    address constant DIEM_ADDR = 0xF4d97F2da56e8c3098f3a8D538DB630A2606a024;

    IERC20 diem;
    Treasury treasury;

    address owner = makeAddr("owner");
    address vault = makeAddr("vault");
    address alice = makeAddr("alice");
    address bob = makeAddr("bob");

    function setUp() public {
        string memory rpc = vm.envOr("BASE_RPC_URL", string("https://mainnet.base.org"));
        uint256 forkBlock = vm.envOr("BASE_FORK_BLOCK", uint256(0));
        if (forkBlock == 0) {
            vm.createSelectFork(rpc);
        } else {
            vm.createSelectFork(rpc, forkBlock);
        }

        diem = IERC20(DIEM_ADDR);

        treasury = new Treasury(vault, DIEM_ADDR, owner);
    }

    // ─── Helpers ─────────────────────────────────────────────────────────

    function _giveDiem(address to, uint256 amount) internal {
        deal(DIEM_ADDR, to, amount);
    }

    /// @dev Simulates the vault approving + calling acceptDeposit as it would during harvest().
    function _vaultDeposit(uint256 amount) internal {
        _giveDiem(vault, amount);
        vm.startPrank(vault);
        diem.approve(address(treasury), amount);
        treasury.acceptDeposit(amount);
        vm.stopPrank();
    }

    // ─── 1. Constructor immutables ────────────────────────────────────────

    function test_constructor_setsImmutables() public view {
        assertEq(treasury.vault(), vault, "vault address mismatch");
        assertEq(address(treasury.diem()), DIEM_ADDR, "diem address mismatch");
        assertEq(treasury.owner(), owner, "owner address mismatch");
        assertEq(treasury.totalDeposited(), 0, "totalDeposited should start at zero");
    }

    // ─── 2. acceptDeposit pulls DIEM from vault ────────────────────────────

    function test_acceptDeposit_pullsFromVault() public {
        uint256 amount = 500e18;
        _giveDiem(vault, amount);

        uint256 treasuryBefore = diem.balanceOf(address(treasury));
        uint256 vaultBefore = diem.balanceOf(vault);

        vm.startPrank(vault);
        diem.approve(address(treasury), amount);
        treasury.acceptDeposit(amount);
        vm.stopPrank();

        assertEq(diem.balanceOf(address(treasury)), treasuryBefore + amount, "treasury balance did not increase");
        assertEq(diem.balanceOf(vault), vaultBefore - amount, "vault balance did not decrease");
    }

    // ─── 3. acceptDeposit updates totalDeposited ──────────────────────────

    function test_acceptDeposit_updatesTotalDeposited() public {
        uint256 amount = 100e18;
        assertEq(treasury.totalDeposited(), 0);

        _vaultDeposit(amount);

        assertEq(treasury.totalDeposited(), amount, "totalDeposited should equal deposited amount");
    }

    // ─── 4. acceptDeposit emits Deposited event ────────────────────────────

    function test_acceptDeposit_emitsEvent() public {
        uint256 amount = 250e18;
        _giveDiem(vault, amount);

        vm.startPrank(vault);
        diem.approve(address(treasury), amount);

        vm.expectEmit(true, true, true, true, address(treasury));
        emit Treasury.Deposited(amount, amount); // total = amount since first deposit

        treasury.acceptDeposit(amount);
        vm.stopPrank();
    }

    // ─── 5. acceptDeposit reverts for non-vault callers ───────────────────

    function test_acceptDeposit_revertsForNonVault() public {
        _giveDiem(alice, 100e18);

        vm.startPrank(alice);
        diem.approve(address(treasury), 100e18);
        vm.expectRevert(bytes("Treasury: only vault"));
        treasury.acceptDeposit(100e18);
        vm.stopPrank();
    }

    function test_acceptDeposit_revertsForOwner() public {
        // Even the owner cannot call acceptDeposit — only the vault can.
        _giveDiem(owner, 100e18);

        vm.startPrank(owner);
        diem.approve(address(treasury), 100e18);
        vm.expectRevert(bytes("Treasury: only vault"));
        treasury.acceptDeposit(100e18);
        vm.stopPrank();
    }

    // ─── 6. Donations show in totalDiemBalance ────────────────────────────

    function test_balance_showsDonations() public {
        uint256 donation = 77e18;
        _giveDiem(bob, donation);

        uint256 before = treasury.totalDiemBalance();

        // Direct transfer — anyone can donate, no approval of treasury needed.
        vm.prank(bob);
        diem.transfer(address(treasury), donation);

        assertEq(treasury.totalDiemBalance(), before + donation, "donation not reflected in totalDiemBalance");

        // Donations do NOT increment totalDeposited.
        assertEq(treasury.totalDeposited(), 0, "donations must not touch totalDeposited");
    }

    // ─── 7. Owner has no withdrawal powers ────────────────────────────────

    function test_noWithdraw_ownerCannotMoveTokens() public {
        // Fund the treasury via a legitimate vault deposit.
        uint256 amount = 200e18;
        _vaultDeposit(amount);

        uint256 balanceBefore = treasury.totalDiemBalance();

        // Owner performs every Ownable action available (transferOwnership).
        // The treasury balance must be completely unaffected.
        address newOwner = makeAddr("newOwner");
        vm.prank(owner);
        treasury.transferOwnership(newOwner);

        assertEq(treasury.totalDiemBalance(), balanceBefore, "owner action must not affect DIEM balance");

        // Confirm there is no function selector for `withdraw` or `rescue` on this contract.
        // If such a function existed, `abi.encodeWithSignature` would succeed and a low-level
        // call would not return the "unknown function" revert. We check the inverse: any call
        // to a made-up withdrawal selector reverts (i.e., falls through to the absent fallback).
        bytes memory withdrawCall = abi.encodeWithSignature("withdraw(uint256)", amount);
        (bool success,) = address(treasury).call(withdrawCall);
        assertFalse(success, "no withdraw function should exist");

        bytes memory rescueCall = abi.encodeWithSignature("rescue(address,uint256)", DIEM_ADDR, amount);
        (success,) = address(treasury).call(rescueCall);
        assertFalse(success, "no rescue function should exist");
    }

    // ─── 8. Multiple deposits accumulate correctly ────────────────────────

    function test_multipleDeposits_accumulate() public {
        uint256 first = 100e18;
        uint256 second = 250e18;
        uint256 third = 50e18;

        _vaultDeposit(first);
        assertEq(treasury.totalDeposited(), first);

        _vaultDeposit(second);
        assertEq(treasury.totalDeposited(), first + second);

        _vaultDeposit(third);
        assertEq(treasury.totalDeposited(), first + second + third, "totalDeposited should be sum of all deposits");

        // Balance also matches (no donations in this test).
        assertEq(treasury.totalDiemBalance(), first + second + third, "totalDiemBalance should match totalDeposited");
    }

    // ─── 9. Constructor rejects zero addresses ────────────────────────────

    function test_constructor_rejectsZeroVault() public {
        vm.expectRevert(bytes("Treasury: zero vault"));
        new Treasury(address(0), DIEM_ADDR, owner);
    }

    function test_constructor_rejectsZeroDiem() public {
        vm.expectRevert(bytes("Treasury: zero diem"));
        new Treasury(vault, address(0), owner);
    }

    function test_constructor_rejectsZeroOwner() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableInvalidOwner.selector, address(0)));
        new Treasury(vault, DIEM_ADDR, address(0));
    }

    // ─── 10. ETH is rejected ─────────────────────────────────────────────

    function test_noEthAccepted() public {
        vm.deal(alice, 1 ether);
        vm.prank(alice);
        (bool success,) = address(treasury).call{value: 1 ether}("");
        assertFalse(success, "treasury must not accept ETH");
    }

    // ─── 11. Deposited event total tracks correctly across deposits ────────

    function test_depositedEvent_totalIncrements() public {
        uint256 amount1 = 100e18;
        uint256 amount2 = 200e18;

        _giveDiem(vault, amount1 + amount2);
        vm.startPrank(vault);
        diem.approve(address(treasury), amount1 + amount2);

        // First deposit: total emitted = amount1.
        vm.expectEmit(true, true, true, true, address(treasury));
        emit Treasury.Deposited(amount1, amount1);
        treasury.acceptDeposit(amount1);

        // Second deposit: total emitted = amount1 + amount2.
        vm.expectEmit(true, true, true, true, address(treasury));
        emit Treasury.Deposited(amount2, amount1 + amount2);
        treasury.acceptDeposit(amount2);

        vm.stopPrank();

        assertEq(treasury.totalDeposited(), amount1 + amount2);
    }
}
