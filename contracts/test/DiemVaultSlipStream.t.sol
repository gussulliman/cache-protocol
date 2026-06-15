// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";

import {DiemVault, IDiem, ISlipStreamRouter, ISlipStreamQuoter} from "../src/DiemVault.sol";

/// @notice Integration test: harvest() against the LIVE Aerodrome SlipStream USDC/DIEM pool.
contract DiemVaultSlipStreamTest is Test {
    address constant DIEM_ADDR = 0xF4d97F2da56e8c3098f3a8D538DB630A2606a024;
    address constant USDC_ADDR = 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913;

    /// @notice Aerodrome SlipStream SwapRouter on Base.
    address constant SLIPSTREAM_ROUTER = 0xBE6D8f0d05cC4be24d5167a3eF062215bE6D18a5;
    /// @notice Aerodrome SlipStream Quoter on Base.
    address constant SLIPSTREAM_QUOTER = 0x254cF9E1E6e233aa1AC962CB9B05b2cfeAaE15b0;
    /// @notice USDC/DIEM SlipStream pool on Base. tickSpacing = 100.
    address constant USDC_DIEM_POOL = 0xBc3231036Ee1ECa03E5F67FEceDC640D21610823;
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

    function _giveDiem(address to, uint256 amount) internal {
        deal(DIEM_ADDR, to, amount);
    }

    function _giveUsdc(address to, uint256 amount) internal {
        deal(USDC_ADDR, to, amount);
    }

    /// @dev Quote a swap via the live SlipStream quoter — no state change.
    function _quote(uint256 usdcIn) internal returns (uint256 expectedDiemOut) {
        (bool ok, bytes memory ret) = SLIPSTREAM_QUOTER.call(
            abi.encodeWithSignature(
                "quoteExactInputSingle((address,address,uint256,int24,uint160))",
                USDC_ADDR,
                DIEM_ADDR,
                usdcIn,
                TICK_SPACING,
                uint160(0)
            )
        );
        require(ok, "quoter failed");
        (expectedDiemOut,,,) = abi.decode(ret, (uint256, uint160, uint32, uint256));
    }

    function test_reportPoolState() public {
        console.log("SlipStream pool:", USDC_DIEM_POOL);
        console.log("USDC reserve (raw):", IERC20(USDC_ADDR).balanceOf(USDC_DIEM_POOL));
        console.log("DIEM reserve (raw):", IERC20(DIEM_ADDR).balanceOf(USDC_DIEM_POOL));
        uint256 quoted = _quote(1e6);
        console.log("1 USDC -> DIEM (quoted):", quoted);
    }

    function test_harvestAgainstLivePool() public {
        // Seed vault with staked DIEM baseline.
        uint256 baseDeposit = 1e16; // 0.01 DIEM (~$18 at current price)
        _giveDiem(alice, baseDeposit);
        vm.startPrank(alice);
        IERC20(DIEM_ADDR).approve(address(vault), baseDeposit);
        vault.deposit(baseDeposit, alice);
        vm.stopPrank();

        uint256 totalAssetsBefore = vault.totalAssets();

        // Simulate Surplus payout: 1 USDC arrives.
        uint256 usdcIn = 1e6;
        _giveUsdc(address(vault), usdcIn);

        // Log expected output for visibility — slippage now enforced on-chain.
        uint256 expectedOut = _quote(usdcIn);
        console.log("Expected DIEM out:", expectedOut);
        console.log("On-chain enforced floor (1% slippage):", (expectedOut * 99) / 100);

        // Keeper/owner-only — using owner here. Slippage enforced on-chain.
        vm.prank(owner);
        uint256 diemOut = vault.harvest(usdcIn);

        assertGe(diemOut, (expectedOut * 99) / 100, "harvest met slippage floor enforced by contract");
        assertEq(vault.totalAssets(), totalAssetsBefore + diemOut, "share rate up by exactly diemOut");
        console.log("Actual DIEM acquired:", diemOut);
    }
}
