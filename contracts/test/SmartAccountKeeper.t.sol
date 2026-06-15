// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {DiemVault, IDiem, ISlipStreamRouter, ISlipStreamQuoter} from "../src/DiemVault.sol";
import {MockSlipStreamRouter} from "./MockSlipStreamRouter.sol";
import {MockSlipStreamQuoter} from "./MockSlipStreamQuoter.sol";

// ╔══════════════════════════════════════════════════════════════════════════╗
// ║  SCOPE OF THIS TEST SUITE — READ FIRST                                     ║
// ║                                                                            ║
// ║  This validates the keeper rotation path with a minimal call-forwarder;    ║
// ║  ERC-4337/ERC-7715/1Shot integration is left for keeper/SPEC.md Phase 2     ║
// ║  and must be tested with the real SDKs before mainnet rotation.            ║
// ║                                                                            ║
// ║  Concretely: MockSmartAccount below is an UNRESTRICTED call-forwarder. It   ║
// ║  performs NO permission scoping — no target allowlist, no selector          ║
// ║  allowlist, no UserOp validation. A real ERC-7715 permission grant WOULD    ║
// ║  restrict which contract and which function the keeper key may call. So     ║
// ║  these tests do NOT prove a "permission boundary"; they prove the keeper    ║
// ║  ROTATION path works and that the DiemVault's own keeper check (the         ║
// ║  NotKeeper gate on harvest) is the real backstop. The wrong-vault and       ║
// ║  wrong-selector boundary tests below show the vault — not the mock — is      ║
// ║  what enforces the boundary, which is why the mock is sufficient for them.  ║
// ╚══════════════════════════════════════════════════════════════════════════╝

// ─── Mock Smart Account ───────────────────────────────────────────────────────
//
// Simulates an ERC-4337-style Smart Account without the full UserOp stack.
// Any call from `authorizedCaller` is forwarded to an arbitrary target with
// arbitrary calldata — there is intentionally NO target/selector scoping here,
// so this models only the "SA is the on-chain msg.sender" property, which is
// what DiemVault's keeper check actually relies on. It does NOT model the
// permission constraints a real ERC-7715 grant would impose.

contract MockSmartAccount {
    address public authorizedCaller;

    constructor(address _caller) {
        authorizedCaller = _caller;
    }

    function execute(address target, bytes calldata data) external returns (bytes memory) {
        require(msg.sender == authorizedCaller, "MSA: unauthorized");
        (bool ok, bytes memory ret) = target.call(data);
        require(ok, "MSA: call failed");
        return ret;
    }
}

// ─── Test contract ────────────────────────────────────────────────────────────

contract SmartAccountKeeperTest is Test {
    address constant DIEM_ADDR = 0xF4d97F2da56e8c3098f3a8D538DB630A2606a024;
    address constant USDC_ADDR = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    int24 constant TICK_SPACING = 100;

    IDiem diem;
    IERC20 usdc;
    DiemVault vault;
    MockSlipStreamRouter mockRouter;
    MockSlipStreamQuoter mockQuoter;

    MockSmartAccount mockSA;

    address owner = makeAddr("owner");
    address saOperator = makeAddr("saOperator"); // the EOA that drives the mock SA
    address alice = makeAddr("alice");
    address randomEOA = makeAddr("randomEOA");

    // ─── helpers ─────────────────────────────────────────────────────────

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

        // Deploy the mock SA — saOperator is its trusted EOA driver.
        mockSA = new MockSmartAccount(saOperator);

        // Set the mock SA as the vault keeper (owner tx).
        vm.prank(owner);
        vault.setKeeper(address(mockSA));
    }

    /// @dev Give DIEM to address and deposit into vault.
    function _deposit(address from, uint256 assets) internal returns (uint256 shares) {
        deal(DIEM_ADDR, from, assets);
        vm.startPrank(from);
        IERC20(DIEM_ADDR).approve(address(vault), assets);
        shares = vault.deposit(assets, from);
        vm.stopPrank();
    }

    /// @dev Give USDC to vault + DIEM to router so harvest can execute.
    function _fundHarvest(uint256 usdcAmount, uint256 diemAmount) internal {
        deal(USDC_ADDR, address(vault), usdcAmount);
        deal(DIEM_ADDR, address(mockRouter), diemAmount);
    }

    /// @dev Build calldata for vault.harvest(amountIn).
    function _harvestCalldata(uint256 amountIn) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(DiemVault.harvest.selector, amountIn);
    }

    // ─── Tests ───────────────────────────────────────────────────────────

    /// @notice Mock SA call-forwarder (set as keeper) forwards harvest();
    ///         totalAssets should increase. Exercises the call-forwarder path only.
    function test_mockSA_callForwarder_canCallHarvest() public {
        _deposit(alice, 100e18);
        _fundHarvest(10e6, 10e18);

        uint256 totalAssetsBefore = vault.totalAssets();

        vm.prank(saOperator);
        mockSA.execute(address(vault), _harvestCalldata(10e6));

        assertGt(vault.totalAssets(), totalAssetsBefore, "totalAssets must increase after harvest");
    }

    /// @notice An arbitrary EOA that is NOT the keeper cannot call harvest().
    function test_nonKeeper_cannotHarvest() public {
        _deposit(alice, 100e18);
        _fundHarvest(1e6, 1e18);

        vm.prank(randomEOA);
        vm.expectRevert(DiemVault.NotKeeper.selector);
        vault.harvest(1e6);
    }

    /// @notice Owner rotates keeper from one mock SA call-forwarder to another;
    ///         the old forwarder can no longer harvest. Tests rotation only.
    function test_mockSA_callForwarder_keeperRotation() public {
        // First give alice a deposit so harvest has shareholders.
        _deposit(alice, 100e18);
        _fundHarvest(1e6, 1e18);

        // Deploy a second SA with a different operator as the "new" keeper.
        address newOperator = makeAddr("newOperator");
        MockSmartAccount newSA = new MockSmartAccount(newOperator);

        // Rotate: owner sets newSA as keeper.
        vm.prank(owner);
        vault.setKeeper(address(newSA));

        // saOperator driving the OLD mockSA must now fail.
        vm.prank(saOperator);
        (bool ok,) = address(mockSA).call(
            abi.encodeWithSelector(MockSmartAccount.execute.selector, address(vault), _harvestCalldata(1e6))
        );
        // mockSA.execute forwards to vault.harvest → NotKeeper revert →
        // mockSA "call failed" revert → execute reverts.
        assertFalse(ok, "old SA should revert after rotation");

        // New SA can harvest.
        deal(USDC_ADDR, address(vault), 1e6); // refund USDC
        deal(DIEM_ADDR, address(mockRouter), 1e18);
        vm.prank(newOperator);
        newSA.execute(address(vault), _harvestCalldata(1e6));
        assertEq(vault.totalStaked(), 101e18, "new keeper harvested successfully");
    }

    /// @notice The mock forwarder forwards ANY selector (it imposes no scoping);
    ///         an unknown selector is rejected by the vault's own dispatch, not by
    ///         the SA. This is a dispatch-level rejection, not the keeper check.
    function test_mockSA_callForwarder_rejectsUnknownSelector() public {
        _deposit(alice, 100e18);

        // Garbage selector: the vault has no such function and no payable fallback,
        // so the inner call reverts and the forwarder bubbles "MSA: call failed".
        bytes memory junk = abi.encodeWithSignature("notAFunction(uint256)", 42);

        vm.prank(saOperator);
        vm.expectRevert("MSA: call failed");
        mockSA.execute(address(vault), junk);
    }

    /// @notice Harvest increases totalAssets by at least the DIEM converted from USDC.
    function test_harvestIncreasesTotalAssets() public {
        _deposit(alice, 100e18);

        uint256 usdcIn = 20e6; // 20 USDC
        uint256 expectedDiemOut = 20e18; // 1:1 rate from mock

        _fundHarvest(usdcIn, expectedDiemOut);

        uint256 totalAssetsBefore = vault.totalAssets();

        vm.prank(saOperator);
        bytes memory ret = mockSA.execute(address(vault), _harvestCalldata(usdcIn));
        uint256 diemOut = abi.decode(ret, (uint256));

        assertGe(diemOut, expectedDiemOut, "diemOut at least expected");
        assertEq(vault.totalAssets(), totalAssetsBefore + diemOut, "totalAssets rose by diemOut");
        assertGt(vault.totalAssets(), totalAssetsBefore, "totalAssets strictly increased");
    }

    /// @notice Setting keeper to zero address disables keeper-initiated harvests.
    function test_setKeeperZero_disablesHarvest() public {
        _deposit(alice, 100e18);
        _fundHarvest(1e6, 1e18);

        // Disable keeper.
        vm.prank(owner);
        vault.setKeeper(address(0));

        // The old SA can no longer harvest (vault.keeper() is now zero, SA addr != owner).
        vm.prank(saOperator);
        (bool ok,) = address(mockSA).call(
            abi.encodeWithSelector(MockSmartAccount.execute.selector, address(vault), _harvestCalldata(1e6))
        );
        assertFalse(ok, "SA harvest must fail when keeper is zero");

        // Owner can still harvest as the fallback.
        vm.prank(owner);
        vault.harvest(1e6);
        assertGt(vault.totalAssets(), 100e18, "owner fallback still works");
    }

    // ─── Boundary tests (vault is the real enforcer) ──────────────────────
    //
    // The mock SA imposes no target/selector scoping, so these boundaries are
    // enforced by the DiemVault itself — which is exactly why a mock forwarder
    // is sufficient to test them; no real ERC-7715/1Shot SDK is required.

    /// @notice WRONG VAULT: the SA is keeper of `vault`, but forwarding harvest
    ///         to a DIFFERENT vault (where it is not keeper) must fail at that
    ///         vault's own keeper check (NotKeeper). Keeper authority does not
    ///         transfer across vaults.
    function test_boundary_wrongVault_failsAtVaultKeeperCheck() public {
        // A second, independent vault. mockSA is NOT its keeper (default zero).
        DiemVault otherVault = new DiemVault(
            diem,
            usdc,
            ISlipStreamRouter(address(mockRouter)),
            ISlipStreamQuoter(address(mockQuoter)),
            TICK_SPACING,
            owner
        );
        assertEq(otherVault.keeper(), address(0), "precondition: SA not keeper of other vault");

        // Pin the underlying cause to the vault's keeper check by pranking the
        // SA address directly into the wrong vault.
        vm.prank(address(mockSA));
        vm.expectRevert(DiemVault.NotKeeper.selector);
        otherVault.harvest(1e6);

        // Through the forwarder the same call bubbles up as a failed inner call.
        vm.prank(saOperator);
        (bool ok,) = address(mockSA).call(
            abi.encodeWithSelector(
                MockSmartAccount.execute.selector, address(otherVault), _harvestCalldata(1e6)
            )
        );
        assertFalse(ok, "forwarder to wrong vault must fail");
    }

    /// @notice WRONG SELECTOR: the keeper grant authorises only harvest. Even
    ///         though the mock forwards any selector, the keeper SA cannot drive
    ///         a different vault function (here onlyOwner setKeeper) — the vault's
    ///         own access control rejects it, so the keeper key cannot escalate.
    function test_boundary_wrongSelector_failsAtVaultAccessControl() public {
        address attacker = makeAddr("attacker");

        // Sanity: the SA *can* call the one selector it is permitted — harvest.
        _deposit(alice, 100e18);
        _fundHarvest(1e6, 1e18);
        vm.prank(saOperator);
        mockSA.execute(address(vault), _harvestCalldata(1e6));

        // But forwarding a different selector (setKeeper, onlyOwner) is rejected
        // by the vault — pin the cause with a direct prank from the SA address.
        vm.prank(address(mockSA));
        vm.expectRevert(); // Ownable: SA is keeper, not owner
        vault.setKeeper(attacker);
        assertEq(vault.keeper(), address(mockSA), "keeper unchanged: escalation blocked");

        // Through the forwarder the same call bubbles up as a failed inner call.
        bytes memory setKeeperCall = abi.encodeWithSelector(DiemVault.setKeeper.selector, attacker);
        vm.prank(saOperator);
        (bool ok,) = address(mockSA).call(
            abi.encodeWithSelector(MockSmartAccount.execute.selector, address(vault), setKeeperCall)
        );
        assertFalse(ok, "forwarder cannot escalate via a different selector");
    }
}
