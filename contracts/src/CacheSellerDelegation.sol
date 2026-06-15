// SPDX-License-Identifier: MIT
// NOTE: This contract inherits AntseedSellerDelegation, which is GPL-3.0 in the
// upstream AntSeed repo (see contracts/src/external/antseed/). The deployed
// bytecode is one composed work; we keep this file's SPDX as MIT for now per
// owner decision (AS-DELEGATION-1 spec). Revisit if license auditing comes up.
pragma solidity ^0.8.24;

import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Pausable} from "@openzeppelin/contracts/utils/Pausable.sol";

import {AntseedSellerDelegation} from "./external/antseed/AntseedSellerDelegation.sol";

/// @title CacheSellerDelegation
/// @notice AntSeed seller façade for the cache. DIEM vault. USDC payouts
///         routed atomically to an immutable vault address; the vault's
///         existing harvest cron converts USDC → DIEM → stake to grow the
///         vDIEM share rate.
/// @dev    The delegation contract IS the AntSeed seller (`channel.seller`).
///         Operators are tx-signers, never custodians: every USDC cent that
///         lands here on a settle/topUp/close is forwarded in the same
///         transaction to the immutable `vault` address. There is no setter
///         for `vault` — not even the owner can redirect funds. The operator
///         fee is hard-zeroed in the constructor: cache. takes no skim.
/// @dev    SEC-CSD-FEESWITCH: the inherited `setOperatorFee` is overridden
///         below to a capped (5%) + 7-day-timelocked scheduler. We chose the
///         primary path from the Sprint 4b spec (`setOperatorFee` schedules)
///         rather than the rename-to-`scheduleOperatorFee` fallback, because
///         the spec's own test suite drives scheduling through
///         `setOperatorFee(...)`. Overriding requires the parent function to
///         be `virtual`; the upstream mirror was given a one-word `virtual`
///         marker (logic unchanged) to enable this. This genuinely closes the
///         finding — the inherited path that let the owner Safe set up to 20%
///         instantly is no longer reachable.
contract CacheSellerDelegation is AntseedSellerDelegation, Pausable {
    using SafeERC20 for IERC20;

    /// @notice USDC token (the AntSeed seller payout token on Base).
    IERC20 public immutable usdc;

    /// @notice Immutable destination for all forwarded USDC payouts.
    address public immutable vault;

    /// @notice Emitted when a net USDC payout is forwarded to the vault.
    event UsdcForwarded(uint256 netPayout);

    /// @param _registry AntSeed address book (resolves channels/deposits/etc).
    /// @param _operator First authorized operator EOA (tx-signer).
    /// @param _usdc     USDC token address on Base.
    /// @param _vault    cache. DIEM vault — immutable USDC destination.
    constructor(address _registry, address _operator, address _usdc, address _vault)
        AntseedSellerDelegation(_registry, _operator)
    {
        if (_usdc == address(0) || _vault == address(0)) revert InvalidAddress();
        usdc = IERC20(_usdc);
        vault = _vault;
        // cache.: no operator skim — every cent goes to the vault.
        operatorFeeBps = 0;
        operatorFeeRecipient = address(0);
        emit OperatorFeeSet(0, address(0));
    }

    /// @notice Settle a channel, then forward the net USDC payout to the vault.
    function settle(bytes32 channelId, uint128 cumulativeAmount, bytes calldata metadata, bytes calldata buyerSig)
        public
        override
        nonReentrant
        whenNotPaused
        returns (uint256 netPayout)
    {
        netPayout = super.settle(channelId, cumulativeAmount, metadata, buyerSig);
        _forward(netPayout);
    }

    /// @notice Top up a channel, then forward the net USDC payout to the vault.
    function topUp(
        bytes32 channelId,
        uint128 cumulativeAmount,
        bytes calldata metadata,
        bytes calldata spendingSig,
        uint128 newMaxAmount,
        uint256 deadline,
        bytes calldata reserveSig
    ) public override nonReentrant whenNotPaused returns (uint256 netPayout) {
        netPayout = super.topUp(channelId, cumulativeAmount, metadata, spendingSig, newMaxAmount, deadline, reserveSig);
        _forward(netPayout);
    }

    /// @notice Close a channel, then forward the net USDC payout to the vault.
    function close(bytes32 channelId, uint128 finalAmount, bytes calldata metadata, bytes calldata buyerSig)
        public
        override
        nonReentrant
        whenNotPaused
        returns (uint256 netPayout)
    {
        netPayout = super.close(channelId, finalAmount, metadata, buyerSig);
        _forward(netPayout);
    }

    /// @dev Atomically forward `amount` USDC to the immutable vault.
    function _forward(uint256 amount) internal {
        if (amount > 0) {
            usdc.safeTransfer(vault, amount);
            emit UsdcForwarded(amount);
        }
    }

    /// @notice Owner can claim seller-side ANTS emissions to an arbitrary recipient.
    /// @dev    Default route is treasury / cold; we do NOT auto-forward (ANTS isn't
    ///         USDC and we don't want it accidentally hitting the harvest path).
    function claimAntsTo(uint256[] calldata epochs, address recipient) external onlyOwner returns (uint256 net) {
        if (recipient == address(0)) revert InvalidAddress();
        net = _claimSellerEmissions(epochs);
        if (net > 0) IERC20(registry.antsToken()).safeTransfer(recipient, net);
    }

    // ═══════════════════════════════════════════════════════════════════
    //                 CAPPED + TIMELOCKED OPERATOR FEE SWITCH
    // ═══════════════════════════════════════════════════════════════════

    /// @notice Hard cap on the operator fee. Lower than upstream's 20%.
    ///         Even the owner cannot exceed this. Enforced in setOperatorFee().
    uint256 public constant CACHE_MAX_OPERATOR_FEE_BPS = 500; // 5%

    /// @notice Minimum delay between a fee change being scheduled and taking effect.
    ///         Gives depositors a full redeem cycle to exit before any new fee applies.
    uint256 public constant FEE_CHANGE_DELAY = 7 days;

    struct PendingFeeChange {
        uint256 feeBps;
        address recipient;
        uint64 effectiveAt; // 0 = no pending change
    }

    /// @notice Currently scheduled fee change, if any.
    PendingFeeChange public pendingFeeChange;

    event FeeChangeScheduled(uint256 feeBps, address recipient, uint64 effectiveAt);
    event FeeChangeCancelled();
    event FeeChangeApplied(uint256 feeBps, address recipient);

    error FeeAboveCap();
    error NoPendingChange();
    error TimelockNotExpired();

    /// @notice Schedule a future operator-fee change. Subject to:
    ///         - max 5% (lower than upstream's 20%)
    ///         - 7-day timelock before it takes effect
    ///         - owner-revocable via cancelFeeChange()
    ///         Today's value: 0%. The constructor hard-zeros the inherited
    ///         fee state; this override governs any future change. This
    ///         replaces the inherited instant setter, closing the security
    ///         finding (owner could otherwise divert up to 20% with no delay).
    function setOperatorFee(uint256 feeBps, address recipient) external override onlyOwner {
        if (feeBps > CACHE_MAX_OPERATOR_FEE_BPS) revert FeeAboveCap();
        if (feeBps > 0 && recipient == address(0)) revert InvalidAddress();

        pendingFeeChange = PendingFeeChange({
            feeBps: feeBps,
            recipient: recipient,
            effectiveAt: uint64(block.timestamp + FEE_CHANGE_DELAY)
        });
        emit FeeChangeScheduled(feeBps, recipient, pendingFeeChange.effectiveAt);
    }

    /// @notice Apply the pending fee change. Permissionless — anyone can poke after timelock.
    function applyFeeChange() external {
        PendingFeeChange memory pending = pendingFeeChange;
        // `effectiveAt == 0` is the explicit "no pending change" sentinel (a
        // scheduled change always sets it to block.timestamp + delay > 0). This
        // is a sentinel test, not a value/timestamp equality, so slither's
        // incorrect-equality warning is a false positive here.
        // slither-disable-next-line incorrect-equality
        if (pending.effectiveAt == 0) revert NoPendingChange();
        if (block.timestamp < pending.effectiveAt) revert TimelockNotExpired();

        // Direct writes to the inherited state vars (they're declared public on the parent).
        operatorFeeBps = pending.feeBps;
        operatorFeeRecipient = pending.recipient;
        delete pendingFeeChange;
        emit FeeChangeApplied(pending.feeBps, pending.recipient);
    }

    /// @notice Owner can cancel a scheduled change mid-window (used if the Safe
    ///         spots an attack and wants to abort).
    function cancelFeeChange() external onlyOwner {
        delete pendingFeeChange;
        emit FeeChangeCancelled();
    }

    /// @notice Pause channel lifecycle entry points (owner only).
    function pause() external onlyOwner {
        _pause();
    }

    /// @notice Resume channel lifecycle entry points (owner only).
    function unpause() external onlyOwner {
        _unpause();
    }
}
