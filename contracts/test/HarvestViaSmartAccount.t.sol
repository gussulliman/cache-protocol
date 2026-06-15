// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {DiemVault, IDiem, ISlipStreamRouter, ISlipStreamQuoter} from "../src/DiemVault.sol";
import {MockSlipStreamRouter} from "./MockSlipStreamRouter.sol";
import {MockSlipStreamQuoter} from "./MockSlipStreamQuoter.sol";

// ╔══════════════════════════════════════════════════════════════════════════╗
// ║  HarvestViaSmartAccount — ERC-7715 keeper redeem path (TIER2A Sprint 1)    ║
// ║                                                                            ║
// ║  CHOSEN APPROACH (documented per spec §7):                                 ║
// ║                                                                            ║
// ║  We fork Base mainnet and FIRST assert that MetaMask's real Delegation     ║
// ║  Framework is live on Base — the DelegationManager and the three caveat    ║
// ║  enforcers we use (AllowedTargets, AllowedMethods, Timestamp) all have      ║
// ║  bytecode at their getSmartAccountsEnvironment() addresses. That proves     ║
// ║  production can redeem through the real on-chain DM.                        ║
// ║                                                                            ║
// ║  For the redeem ITSELF we deploy a faithful LOCAL model — LocalDelegation   ║
// ║  Manager + minimal enforcers + a HybridDeleGator-style SmartAccount —        ║
// ║  rather than the real DM. Why local rather than the real DM:                ║
// ║    1. Redeeming through the real DM requires a real signed delegation whose ║
// ║       ERC-1271 signature validates against a deployed DeleGator account     ║
// ║       (factory + proxy + passkey/EOA owner wiring). That is Sprint-2        ║
// ║       deploy-time work, not unit-testable here without broadcasting.        ║
// ║    2. The local enforcers parse the EXACT packed terms encoding the real    ║
// ║       framework uses (and that scripts/lib/smart-account.ts emits):         ║
// ║         - AllowedTargets : abi.encodePacked(address...)                     ║
// ║         - AllowedMethods : abi.encodePacked(bytes4...)                      ║
// ║         - Timestamp      : abi.encodePacked(uint128 after, uint128 before)  ║
// ║       so the caveat SEMANTICS under test are the real ones, not a stand-in. ║
// ║    3. The DeleGator models the framework's IDeleGatorCore.executeFromExecutor║
// ║       (single-call mode: abi.encodePacked(target, value, callData)).        ║
// ║                                                                            ║
// ║  The vault's own NotKeeper gate (see SmartAccountKeeper.t.sol) remains the  ║
// ║  on-chain backstop; this suite proves the ERC-7715 scoped-redeem path on    ║
// ║  top of it. NOTE: DiemVault has no `lastHarvestAt` field, so we assert the  ║
// ║  harvest happened via totalStaked / totalAssets growth instead.            ║
// ╚══════════════════════════════════════════════════════════════════════════╝

// ─── Framework-shaped types (match @metamask/delegation-framework) ──────────────

struct Caveat {
    address enforcer;
    bytes terms;
    bytes args;
}

struct Delegation {
    address delegate;
    address delegator;
    bytes32 authority;
    Caveat[] caveats;
    uint256 salt;
    bytes signature;
}

/// @dev The real framework's ICaveatEnforcer.beforeHook also receives
///      (bytes32 mode, bytes32 delegationHash, address delegator, address redeemer).
///      Our local model omits those — none of the three enforcers under test reads
///      them — to keep the redeem loop within the default (non-via-IR) stack limit.
interface ICaveatEnforcer {
    function beforeHook(bytes calldata terms, bytes calldata args, bytes calldata executionCalldata) external;
}

interface IDeleGatorCore {
    function executeFromExecutor(bytes32 mode, bytes calldata executionCalldata)
        external
        payable
        returns (bytes[] memory);
}

// ─── Minimal enforcers (parse the REAL packed terms encoding) ───────────────────

/// @dev terms = abi.encodePacked(address...). Reverts unless the execution target
///      is in the allow-list. Mirrors the framework's AllowedTargetsEnforcer.
contract LocalAllowedTargetsEnforcer is ICaveatEnforcer {
    error TargetNotAllowed(address target);

    function beforeHook(bytes calldata terms, bytes calldata, bytes calldata executionCalldata) external pure {
        address target = address(bytes20(executionCalldata[0:20]));
        uint256 n = terms.length / 20;
        for (uint256 i = 0; i < n; i++) {
            if (address(bytes20(terms[i * 20:i * 20 + 20])) == target) return;
        }
        revert TargetNotAllowed(target);
    }
}

/// @dev terms = abi.encodePacked(bytes4...). Reverts unless the call's selector is
///      in the allow-list. Mirrors the framework's AllowedMethodsEnforcer.
contract LocalAllowedMethodsEnforcer is ICaveatEnforcer {
    error MethodNotAllowed(bytes4 selector);

    function beforeHook(bytes calldata terms, bytes calldata, bytes calldata executionCalldata) external pure {
        // single-call executionCalldata = abi.encodePacked(target(20), value(32), callData)
        bytes calldata callData = executionCalldata[52:];
        bytes4 selector = bytes4(callData[0:4]);
        uint256 n = terms.length / 4;
        for (uint256 i = 0; i < n; i++) {
            if (bytes4(terms[i * 4:i * 4 + 4]) == selector) return;
        }
        revert MethodNotAllowed(selector);
    }
}

/// @dev terms = abi.encodePacked(uint128 afterThreshold, uint128 beforeThreshold).
///      Mirrors the framework's TimestampEnforcer. A zero threshold means "unbounded".
contract LocalTimestampEnforcer is ICaveatEnforcer {
    error TooEarly();
    error Expired();

    function beforeHook(bytes calldata terms, bytes calldata, bytes calldata) external view {
        uint128 afterThreshold = uint128(bytes16(terms[0:16]));
        uint128 beforeThreshold = uint128(bytes16(terms[16:32]));
        if (afterThreshold != 0 && block.timestamp < afterThreshold) revert TooEarly();
        if (beforeThreshold != 0 && block.timestamp > beforeThreshold) revert Expired();
    }
}

// ─── HybridDeleGator-style Smart Account ────────────────────────────────────────
//
// Models the framework's IDeleGatorCore: only the DelegationManager may drive
// executeFromExecutor, which decodes a single-call execution and forwards it.
contract LocalSmartAccount is IDeleGatorCore {
    address public immutable delegationManager;

    error NotDelegationManager();
    error CallFailed();

    constructor(address _delegationManager) {
        delegationManager = _delegationManager;
    }

    function executeFromExecutor(bytes32, bytes calldata executionCalldata)
        external
        payable
        returns (bytes[] memory results)
    {
        if (msg.sender != delegationManager) revert NotDelegationManager();
        address target = address(bytes20(executionCalldata[0:20]));
        uint256 value = uint256(bytes32(executionCalldata[20:52]));
        bytes calldata callData = executionCalldata[52:];
        (bool ok, bytes memory ret) = target.call{value: value}(callData);
        if (!ok) revert CallFailed();
        results = new bytes[](1);
        results[0] = ret;
    }
}

// ─── Local DelegationManager (faithful redeem model) ────────────────────────────
//
// Models DelegationManager.redeemDelegations for a single leaf delegation:
//   1. require msg.sender == delegation.delegate (the session key)
//   2. run every caveat's beforeHook (target / method / timestamp enforcement)
//   3. call delegation.delegator.executeFromExecutor(mode, executionCalldata)
// The real DM also verifies the delegation's ERC-1271 signature against the
// delegator; we omit that here (the delegation is constructed in-test, "as if"
// the Safe-owned account already signed it) and document it above.
contract LocalDelegationManager {
    error NotDelegate();

    function redeemDelegation(Delegation calldata delegation, bytes32 mode, bytes calldata executionCalldata)
        external
        returns (bytes[] memory)
    {
        if (msg.sender != delegation.delegate) revert NotDelegate();

        for (uint256 i = 0; i < delegation.caveats.length; i++) {
            Caveat calldata c = delegation.caveats[i];
            ICaveatEnforcer(c.enforcer).beforeHook(c.terms, c.args, executionCalldata);
        }

        return IDeleGatorCore(delegation.delegator).executeFromExecutor(mode, executionCalldata);
    }
}

// ─── Test contract ──────────────────────────────────────────────────────────────

contract HarvestViaSmartAccountTest is Test {
    address constant DIEM_ADDR = 0xF4d97F2da56e8c3098f3a8D538DB630A2606a024;
    address constant USDC_ADDR = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    int24 constant TICK_SPACING = 100;

    // Real MetaMask Delegation Framework on Base (getSmartAccountsEnvironment(8453)).
    address constant REAL_DELEGATION_MANAGER = 0xdb9B1e94B5b69Df7e401DDbedE43491141047dB3;
    address constant REAL_TIMESTAMP_ENFORCER = 0x1046bb45C8d673d4ea75321280DB34899413c069;
    address constant REAL_ALLOWED_TARGETS_ENFORCER = 0x7F20f61b1f09b08D970938F6fa563634d65c4EeB;
    address constant REAL_ALLOWED_METHODS_ENFORCER = 0x2c21fD0Cb9DC8445CB3fb0DC5E7Bb0Aca01842B5;

    bytes32 constant SINGLE_MODE = bytes32(0); // CALLTYPE_SINGLE / EXECTYPE_DEFAULT

    IDiem diem;
    IERC20 usdc;
    DiemVault vault;
    MockSlipStreamRouter mockRouter;
    MockSlipStreamQuoter mockQuoter;

    LocalDelegationManager dm;
    LocalAllowedTargetsEnforcer targetsEnforcer;
    LocalAllowedMethodsEnforcer methodsEnforcer;
    LocalTimestampEnforcer timestampEnforcer;
    LocalSmartAccount smartAccount;

    address owner = makeAddr("owner");
    address sessionKey = makeAddr("sessionKey"); // 1Shot relayer EOA (the delegate)
    address alice = makeAddr("alice");
    address stranger = makeAddr("stranger");

    uint128 expiry; // absolute unix expiry for the keeper delegation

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
            diem, usdc, ISlipStreamRouter(address(mockRouter)), ISlipStreamQuoter(address(mockQuoter)), TICK_SPACING, owner
        );

        // Local framework model.
        dm = new LocalDelegationManager();
        targetsEnforcer = new LocalAllowedTargetsEnforcer();
        methodsEnforcer = new LocalAllowedMethodsEnforcer();
        timestampEnforcer = new LocalTimestampEnforcer();
        smartAccount = new LocalSmartAccount(address(dm));

        // Rotate the vault keeper to the Smart Account (owner tx).
        vm.prank(owner);
        vault.setKeeper(address(smartAccount));

        expiry = uint128(block.timestamp + 30 days);
    }

    // ─── helpers ──────────────────────────────────────────────────────────

    function _deposit(address from, uint256 assets) internal returns (uint256 shares) {
        deal(DIEM_ADDR, from, assets);
        vm.startPrank(from);
        IERC20(DIEM_ADDR).approve(address(vault), assets);
        shares = vault.deposit(assets, from);
        vm.stopPrank();
    }

    function _fundHarvest(uint256 usdcAmount, uint256 diemAmount) internal {
        deal(USDC_ADDR, address(vault), usdcAmount);
        deal(DIEM_ADDR, address(mockRouter), diemAmount);
    }

    /// @dev single-call execution = abi.encodePacked(target, value, callData).
    function _execution(address target, uint256 value, bytes memory callData) internal pure returns (bytes memory) {
        return abi.encodePacked(bytes20(target), bytes32(value), callData);
    }

    function _harvestCalldata(uint256 amountIn) internal pure returns (bytes memory) {
        return abi.encodeWithSelector(DiemVault.harvest.selector, amountIn);
    }

    /// @dev Build the keeper delegation: delegate=sessionKey, delegator=smartAccount,
    ///      scoped to vault.harvest with the three real-shape caveats.
    function _keeperDelegation(address target, bytes4 selector, uint128 afterT, uint128 beforeT)
        internal
        view
        returns (Delegation memory d)
    {
        Caveat[] memory caveats = new Caveat[](3);
        caveats[0] = Caveat({enforcer: address(targetsEnforcer), terms: abi.encodePacked(bytes20(target)), args: ""});
        caveats[1] = Caveat({enforcer: address(methodsEnforcer), terms: abi.encodePacked(selector), args: ""});
        caveats[2] =
            Caveat({enforcer: address(timestampEnforcer), terms: abi.encodePacked(afterT, beforeT), args: ""});

        d = Delegation({
            delegate: sessionKey,
            delegator: address(smartAccount),
            authority: bytes32(type(uint256).max), // ROOT_AUTHORITY
            caveats: caveats,
            salt: 0,
            signature: ""
        });
    }

    /// @dev The canonical keeper delegation used by most tests.
    function _harvestDelegation() internal view returns (Delegation memory) {
        return _keeperDelegation(address(vault), DiemVault.harvest.selector, 0, expiry);
    }

    // ─── Real-framework presence on Base ──────────────────────────────────

    /// @notice The real MetaMask DelegationManager is deployed on Base mainnet,
    ///         so production can redeem ERC-7715 grants through it.
    function test_realDelegationManager_isDeployedOnBase() public view {
        assertGt(REAL_DELEGATION_MANAGER.code.length, 0, "real DelegationManager has bytecode on Base");
    }

    /// @notice The three caveat enforcers we scope grants with are live on Base.
    function test_realCaveatEnforcers_areDeployedOnBase() public view {
        assertGt(REAL_TIMESTAMP_ENFORCER.code.length, 0, "TimestampEnforcer live");
        assertGt(REAL_ALLOWED_TARGETS_ENFORCER.code.length, 0, "AllowedTargetsEnforcer live");
        assertGt(REAL_ALLOWED_METHODS_ENFORCER.code.length, 0, "AllowedMethodsEnforcer live");
    }

    // ─── Keeper rotation ──────────────────────────────────────────────────

    function test_smartAccount_isVaultKeeper() public view {
        assertEq(vault.keeper(), address(smartAccount), "Smart Account is the keeper");
    }

    // ─── Happy path: session key redeems → harvest ─────────────────────────

    function test_redeemDelegation_harvests_increasesTotalAssets() public {
        _deposit(alice, 100e18);
        _fundHarvest(10e6, 10e18);

        uint256 totalAssetsBefore = vault.totalAssets();

        bytes memory execution = _execution(address(vault), 0, _harvestCalldata(10e6));
        vm.prank(sessionKey);
        dm.redeemDelegation(_harvestDelegation(), SINGLE_MODE, execution);

        assertGt(vault.totalAssets(), totalAssetsBefore, "totalAssets grew after redeemed harvest");
    }

    function test_redeemDelegation_increasesTotalStaked() public {
        _deposit(alice, 100e18);
        _fundHarvest(20e6, 20e18);

        bytes memory execution = _execution(address(vault), 0, _harvestCalldata(20e6));
        vm.prank(sessionKey);
        dm.redeemDelegation(_harvestDelegation(), SINGLE_MODE, execution);

        assertEq(vault.totalStaked(), 120e18, "20 DIEM compounded into the 100 deposit");
    }

    function test_redeem_compoundsAcrossMultipleHarvests() public {
        _deposit(alice, 100e18);

        bytes memory exec1 = _execution(address(vault), 0, _harvestCalldata(5e6));
        _fundHarvest(5e6, 5e18);
        vm.prank(sessionKey);
        dm.redeemDelegation(_harvestDelegation(), SINGLE_MODE, exec1);

        bytes memory exec2 = _execution(address(vault), 0, _harvestCalldata(7e6));
        _fundHarvest(7e6, 7e18);
        vm.prank(sessionKey);
        dm.redeemDelegation(_harvestDelegation(), SINGLE_MODE, exec2);

        assertEq(vault.totalStaked(), 112e18, "both harvests compounded");
    }

    // ─── Negative: delegate / caveat enforcement ───────────────────────────

    function test_redeem_byNonDelegate_reverts() public {
        _deposit(alice, 100e18);
        _fundHarvest(10e6, 10e18);

        bytes memory execution = _execution(address(vault), 0, _harvestCalldata(10e6));
        // stranger is not the delegate (sessionKey) on the grant.
        vm.prank(stranger);
        vm.expectRevert(LocalDelegationManager.NotDelegate.selector);
        dm.redeemDelegation(_harvestDelegation(), SINGLE_MODE, execution);
    }

    function test_caveat_wrongTarget_reverts() public {
        _deposit(alice, 100e18);
        _fundHarvest(10e6, 10e18);

        // Delegation is target-locked to the vault; try to redeem against USDC.
        bytes memory execution = _execution(USDC_ADDR, 0, _harvestCalldata(10e6));
        vm.prank(sessionKey);
        vm.expectRevert(abi.encodeWithSelector(LocalAllowedTargetsEnforcer.TargetNotAllowed.selector, USDC_ADDR));
        dm.redeemDelegation(_harvestDelegation(), SINGLE_MODE, execution);
    }

    function test_caveat_wrongSelector_reverts() public {
        _deposit(alice, 100e18);
        _fundHarvest(10e6, 10e18);

        // Grant allows only harvest(uint256); try setKeeper(address) instead.
        bytes memory badCall = abi.encodeWithSelector(DiemVault.setKeeper.selector, stranger);
        bytes memory execution = _execution(address(vault), 0, badCall);
        vm.prank(sessionKey);
        vm.expectRevert(
            abi.encodeWithSelector(LocalAllowedMethodsEnforcer.MethodNotAllowed.selector, DiemVault.setKeeper.selector)
        );
        dm.redeemDelegation(_harvestDelegation(), SINGLE_MODE, execution);
    }

    function test_caveat_expired_reverts() public {
        _deposit(alice, 100e18);
        _fundHarvest(10e6, 10e18);

        // Warp past the grant's expiry.
        vm.warp(uint256(expiry) + 1);

        bytes memory execution = _execution(address(vault), 0, _harvestCalldata(10e6));
        vm.prank(sessionKey);
        vm.expectRevert(LocalTimestampEnforcer.Expired.selector);
        dm.redeemDelegation(_harvestDelegation(), SINGLE_MODE, execution);
    }

    function test_caveat_notYetValid_reverts() public {
        _deposit(alice, 100e18);
        _fundHarvest(10e6, 10e18);

        // A grant that only becomes valid in the future.
        uint128 notBefore = uint128(block.timestamp + 1 days);
        Delegation memory d = _keeperDelegation(address(vault), DiemVault.harvest.selector, notBefore, expiry);

        bytes memory execution = _execution(address(vault), 0, _harvestCalldata(10e6));
        vm.prank(sessionKey);
        vm.expectRevert(LocalTimestampEnforcer.TooEarly.selector);
        dm.redeemDelegation(d, SINGLE_MODE, execution);
    }

    // ─── SmartAccount access control ───────────────────────────────────────

    function test_smartAccount_onlyDelegationManager_canExecute() public {
        bytes memory execution = _execution(address(vault), 0, _harvestCalldata(1e6));
        // The session key cannot drive the account directly — only the DM may.
        vm.prank(sessionKey);
        vm.expectRevert(LocalSmartAccount.NotDelegationManager.selector);
        smartAccount.executeFromExecutor(SINGLE_MODE, execution);
    }

    // ─── Boundary: vault keeper gate still backstops ───────────────────────

    function test_directHarvest_byNonKeeper_reverts() public {
        _deposit(alice, 100e18);
        _fundHarvest(1e6, 1e18);

        // Even the session key, calling the vault directly (not via the SA keeper),
        // is rejected by the vault's own NotKeeper gate.
        vm.prank(sessionKey);
        vm.expectRevert(DiemVault.NotKeeper.selector);
        vault.harvest(1e6);
    }

    function test_redeem_afterKeeperRotation_oldAccountFails() public {
        _deposit(alice, 100e18);
        _fundHarvest(10e6, 10e18);

        // Owner rotates the keeper away from our Smart Account.
        address newKeeper = makeAddr("newKeeper");
        vm.prank(owner);
        vault.setKeeper(newKeeper);

        // The redeem now bubbles up the vault's NotKeeper revert as a failed inner
        // call inside executeFromExecutor → LocalSmartAccount.CallFailed.
        bytes memory execution = _execution(address(vault), 0, _harvestCalldata(10e6));
        vm.prank(sessionKey);
        vm.expectRevert(LocalSmartAccount.CallFailed.selector);
        dm.redeemDelegation(_harvestDelegation(), SINGLE_MODE, execution);
    }

    // ─── Terms-encoding sanity (ties local model to the TS lib output) ──────

    function test_allowedTargetsTerms_packedEncoding() public view {
        // scripts/lib/smart-account.ts emits AllowedTargets terms as packed 20-byte
        // addresses; assert our enforcer reads exactly that layout.
        Delegation memory d = _harvestDelegation();
        assertEq(d.caveats[0].terms.length, 20, "one packed 20-byte target");
        assertEq(address(bytes20(d.caveats[0].terms)), address(vault), "decodes to the vault");
    }

    function test_allowedMethodsTerms_packedEncoding() public view {
        Delegation memory d = _harvestDelegation();
        assertEq(d.caveats[1].terms.length, 4, "one packed 4-byte selector");
        assertEq(bytes4(d.caveats[1].terms), DiemVault.harvest.selector, "decodes to harvest selector");
    }

    function test_timestampTerms_packedEncoding() public view {
        Delegation memory d = _harvestDelegation();
        assertEq(d.caveats[2].terms.length, 32, "after(16) || before(16)");
        uint128 beforeT = uint128(bytes16(_sliceLast16(d.caveats[2].terms)));
        assertEq(beforeT, expiry, "before-threshold equals the configured expiry");
    }

    function _sliceLast16(bytes memory b) internal pure returns (bytes16 out) {
        assembly {
            out := mload(add(b, 0x30)) // skip length(0x20) + first 16 bytes(0x10)
        }
    }
}
