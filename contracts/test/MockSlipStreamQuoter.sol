// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ISlipStreamQuoter} from "../src/DiemVault.sol";

/// @dev Test-only quoter that mirrors MockSlipStreamRouter's exchange rate.
contract MockSlipStreamQuoter is ISlipStreamQuoter {
    address public immutable usdc;
    address public immutable diem;
    uint256 public rate; // DIEM out per USDC in, scaled by 1e18

    constructor(address _usdc, address _diem, uint256 _rate) {
        usdc = _usdc;
        diem = _diem;
        rate = _rate;
    }

    function setRate(uint256 newRate) external {
        rate = newRate;
    }

    function quoteExactInputSingle(QuoteExactInputSingleParams calldata params)
        external
        view
        returns (uint256 amountOut, uint160, uint32, uint256)
    {
        require(params.tokenIn == usdc && params.tokenOut == diem, "wrong path");
        amountOut = (params.amountIn * 1e12 * rate) / 1e18;
        return (amountOut, 0, 0, 0);
    }
}
