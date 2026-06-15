// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title  Treasury — permanent DIEM sink for Protocol-Owned Inference.
/// @notice Accumulates a fraction of DiemVault yield. DIEM enters via `acceptDeposit`;
///         it never leaves. There is no withdraw function by design.
///
/// @dev    Deployment checklist:
///           1. Deploy Treasury(vault, diem, owner).
///           2. Call DiemVault.setTreasury(address(treasury), bps) from the Safe.
///           3. On each harvest the vault will approve + call acceptDeposit automatically.
///
///         Donations: anyone may call `diem.transfer(address(treasury), x)` directly.
///         These increment `totalDiemBalance()` but NOT `totalDeposited`.
///
///         ETH: no receive() / fallback() — ETH transfers revert at EVM level.
contract Treasury is Ownable {
    using SafeERC20 for IERC20;

    // ─── Immutables ──────────────────────────────────────────────────────

    /// @notice The DiemVault that is the sole permitted caller of `acceptDeposit`.
    address public immutable vault;

    /// @notice The DIEM token this treasury holds.
    IERC20 public immutable diem;

    // ─── State ───────────────────────────────────────────────────────────

    /// @notice Running total of DIEM deposited via `acceptDeposit` (excludes donations).
    uint256 public totalDeposited;

    // ─── Events ──────────────────────────────────────────────────────────

    /// @notice Emitted every time the vault successfully deposits DIEM into the treasury.
    /// @param  amount  DIEM amount transferred in this call.
    /// @param  total   Updated `totalDeposited` after this call.
    event Deposited(uint256 amount, uint256 total);

    // ─── Constructor ─────────────────────────────────────────────────────

    /// @param _vault   Address of the DiemVault. Immutable after deployment.
    /// @param _diem    Address of the DIEM ERC-20 token. Immutable after deployment.
    /// @param _owner   Initial owner (should be the Safe multisig).
    constructor(address _vault, address _diem, address _owner) Ownable(_owner) {
        require(_vault != address(0), "Treasury: zero vault");
        require(_diem != address(0), "Treasury: zero diem");
        require(_owner != address(0), "Treasury: zero owner");
        vault = _vault;
        diem = IERC20(_diem);
    }

    // ─── Core ────────────────────────────────────────────────────────────

    /// @notice Pull `amount` DIEM from the vault into the treasury.
    /// @dev    Caller must be the vault. The vault must have approved this contract for at least
    ///         `amount` before calling. Uses SafeERC20.safeTransferFrom so non-standard tokens
    ///         that return false instead of reverting are handled correctly.
    ///
    ///         Called automatically by DiemVault.harvest() when treasuryFractionBps > 0.
    ///
    /// @param  amount  Amount of DIEM to pull from the vault.
    function acceptDeposit(uint256 amount) external {
        require(msg.sender == vault, "Treasury: only vault");
        totalDeposited += amount;
        diem.safeTransferFrom(vault, address(this), amount);
        emit Deposited(amount, totalDeposited);
    }

    // ─── Views ───────────────────────────────────────────────────────────

    /// @notice Current DIEM balance of the treasury, including direct donations.
    /// @dev    Equivalent to `diem.balanceOf(address(this))`. Convenience wrapper.
    function totalDiemBalance() external view returns (uint256) {
        return diem.balanceOf(address(this));
    }
}
