// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ISlipStreamRouter} from "../src/DiemVault.sol";

/// @dev Test-only SlipStream router that returns a configurable USDC→DIEM rate.
contract MockSlipStreamRouter is ISlipStreamRouter {
    address public immutable usdc;
    address public immutable diem;
    /// @notice DIEM out per USDC in, scaled by 1e18. 1e18 = 1 DIEM per 1 USDC.
    uint256 public rate;

    constructor(address _usdc, address _diem, uint256 _rate) {
        usdc = _usdc;
        diem = _diem;
        rate = _rate;
    }

    function setRate(uint256 newRate) external {
        rate = newRate;
    }

    function exactInputSingle(ExactInputSingleParams calldata params)
        external
        payable
        returns (uint256 amountOut)
    {
        require(params.tokenIn == usdc && params.tokenOut == diem, "wrong path");
        IERC20(usdc).transferFrom(msg.sender, address(this), params.amountIn);

        // USDC 6 decimals, DIEM 18 decimals. Scale: (amountIn * 1e12) * rate / 1e18.
        amountOut = (params.amountIn * 1e12 * rate) / 1e18;
        require(amountOut >= params.amountOutMinimum, "slippage");

        IERC20(diem).transfer(params.recipient, amountOut);
    }
}
