// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {DiemVault, IDiem, ISlipStreamRouter, ISlipStreamQuoter} from "../src/DiemVault.sol";
import {DiemVaultOracle} from "../src/DiemVaultOracle.sol";
import {MockSlipStreamRouter} from "./MockSlipStreamRouter.sol";
import {MockSlipStreamQuoter} from "./MockSlipStreamQuoter.sol";

contract DiemVaultOracleTest is Test {
    address constant DIEM_ADDR = 0xF4d97F2da56e8c3098f3a8D538DB630A2606a024;
    address constant USDC_ADDR = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;
    int24 constant TICK_SPACING = 100;

    IDiem diem;
    IERC20 usdc;
    DiemVault vault;
    DiemVaultOracle oracle;
    MockSlipStreamRouter mockRouter;
    MockSlipStreamQuoter mockQuoter;

    address owner = makeAddr("owner");
    address keeper = makeAddr("keeper");
    address alice = makeAddr("alice");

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

        oracle = new DiemVaultOracle(vault);

        vm.prank(owner);
        vault.setKeeper(keeper);
    }

    // ─── Helpers ──────────────────────────────────────────────────────────

    function _deposit(address from, uint256 assets) internal returns (uint256 shares) {
        deal(DIEM_ADDR, from, assets);
        vm.startPrank(from);
        IERC20(DIEM_ADDR).approve(address(vault), assets);
        shares = vault.deposit(assets, from);
        vm.stopPrank();
    }

    // ─── Tests ────────────────────────────────────────────────────────────

    // 1. At vault genesis the answer equals 1e18 (one DIEM per vDIEM share)
    function test_oracle_returnsValidPrice_atGenesis() public {
        // Deposit 1 DIEM to establish share supply.
        _deposit(alice, 1e18);

        (, int256 answer,,,) = oracle.latestRoundData();

        // convertToAssets(1e24): 1e24 shares → at genesis rate 1 share = 1e-6 DIEM (due to
        // decimalsOffset=6, 1 DIEM = 1e24 shares). So 1e24 shares → 1e18 DIEM.
        assertEq(answer, int256(1e18), "genesis price = 1e18");
    }

    // 2. After a simulated harvest (extra DIEM added to totalStaked) the price increases
    function test_oracle_priceIncreasesAfterHarvest() public {
        _deposit(alice, 100e18);

        (, int256 priceBefore,,,) = oracle.latestRoundData();

        // Simulate a harvest: keeper swaps USDC → DIEM (mockRouter + mockQuoter) and stakes.
        deal(USDC_ADDR, address(vault), 50e6);
        deal(DIEM_ADDR, address(mockRouter), 50e18);
        vm.prank(keeper);
        vault.harvest(50e6);

        (, int256 priceAfter,,,) = oracle.latestRoundData();

        assertGt(priceAfter, priceBefore, "price increases after harvest");
        // With 100 DIEM staked and 50 more harvested: rate = 150/100 = 1.5
        // convertToAssets(1e24) should now be 1.5e18.
        assertApproxEqAbs(uint256(priceAfter), 15e17, 1e12, "price ~1.5e18 after 50% harvest");
    }

    // 3. Even with a single vDIEM share, the answer is > 0
    function test_oracle_neverReturnsZero() public {
        _deposit(alice, 1e18);

        (, int256 answer,,,) = oracle.latestRoundData();

        assertGt(answer, 0, "price never zero");
    }

    // 4. decimals() returns 18
    function test_oracle_decimals() public view {
        assertEq(oracle.decimals(), 18, "decimals = 18");
    }

    // 5. description() returns "vDIEM/DIEM"
    function test_oracle_description() public view {
        assertEq(oracle.description(), "vDIEM/DIEM", "description matches");
    }

    // ─── Stress: empty vault + monotonic round id ─────────────────────────

    // 6. Empty vault: latestRoundData reverts VaultEmpty when no shares exist,
    //    so consumers can't read a price for an uninitialised vault.
    function test_oracle_emptyVault_reverts() public {
        // No deposit in setUp() and the vault mints no genesis shares, so
        // vault.totalSupply() == 0 here.
        assertEq(vault.totalSupply(), 0, "precondition: empty vault");
        vm.expectRevert(DiemVaultOracle.VaultEmpty.selector);
        oracle.latestRoundData();
    }

    // 7. roundId advances only on a genuine vault state change, and updatedAt
    //    freezes when nothing changes — the staleness signal for consumers.
    function test_oracle_roundId_advancesOnlyOnStateChange() public {
        _deposit(alice, 100e18);

        (uint80 r1,,, uint256 u1,) = oracle.latestRoundData();
        assertEq(r1, 1, "first read establishes round 1");

        // Second read with no state change: same round, same (frozen) timestamp.
        vm.warp(block.timestamp + 1 hours);
        (uint80 r2,,, uint256 u2,) = oracle.latestRoundData();
        assertEq(r2, r1, "no state change -> roundId unchanged");
        assertEq(u2, u1, "no state change -> updatedAt frozen (stalled-vault signal)");

        // A deposit moves totalAssets/totalSupply: round advances, time moves.
        vm.warp(block.timestamp + 1 hours);
        _deposit(alice, 50e18);
        (uint80 r3,,, uint256 u3,) = oracle.latestRoundData();
        assertEq(r3, r1 + 1, "state change -> roundId increments by one");
        assertGt(u3, u2, "state change -> updatedAt advances");
    }

    // 8. Non-monotonic share rate (impossible in practice — convertToAssets only
    //    rises): even if the rate FELL, roundId must stay monotonic and the
    //    oracle must report the lower value without clamping. Mocked, since the
    //    real vault can't produce a falling rate.
    function test_oracle_roundId_monotonic_evenIfShareRateFalls() public {
        _deposit(alice, 100e18);

        (uint80 r1, int256 a1,,,) = oracle.latestRoundData();
        assertEq(r1, 1, "round 1");
        assertGt(a1, 1, "sanity: answer high enough to fake a lower one");

        // Force a changed-but-lower state: supply differs (so the round must
        // advance) while convertToAssets returns LESS than before (rate fell).
        uint256 fakeSupply = vault.totalSupply() + 1;
        uint256 fakeAssets = vault.totalAssets();
        uint256 lowerAnswer = uint256(a1) - 1;

        vm.mockCall(
            address(vault), abi.encodeWithSelector(vault.totalSupply.selector), abi.encode(fakeSupply)
        );
        vm.mockCall(
            address(vault), abi.encodeWithSelector(vault.totalAssets.selector), abi.encode(fakeAssets)
        );
        vm.mockCall(
            address(vault),
            abi.encodeWithSelector(vault.convertToAssets.selector, uint256(1e24)),
            abi.encode(lowerAnswer)
        );

        (uint80 r2, int256 a2,,,) = oracle.latestRoundData();

        assertEq(r2, r1 + 1, "roundId still increments on a downward state change");
        assertGt(r2, r1, "roundId is monotonic -> never decreases");
        assertLt(a2, a1, "oracle faithfully reports the lower share rate (no clamp)");

        vm.clearMockedCalls();
    }
}
