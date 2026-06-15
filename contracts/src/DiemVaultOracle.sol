// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {DiemVault} from "./DiemVault.sol";

/// @notice Chainlink AggregatorV3Interface implemented by this oracle.
/// @dev    `latestRoundData` is declared non-`view` here (it is `view` in the
///         canonical Chainlink interface) because this oracle lazily advances
///         its round counter and `updatedAt` timestamp on read — see
///         DiemVaultOracle.latestRoundData for the rationale. Consumers must
///         therefore CALL it, not `staticcall` it.
interface AggregatorV3Interface {
    function decimals() external view returns (uint8);
    function description() external view returns (string memory);
    function latestRoundData()
        external
        returns (
            uint80 roundId,
            int256 answer,
            uint256 startedAt,
            uint256 updatedAt,
            uint256 answeredInRound
        );
}

/// @title  DiemVaultOracle — Chainlink-compatible price feed for vDIEM/DIEM.
/// @notice Reports the DIEM equivalent of 1e24 vDIEM shares by reading
///         `vault.convertToAssets(1e24)`. Answer is 18-decimal: at genesis
///         one vDIEM share = 1e18 (1 DIEM). After harvests the answer rises
///         monotonically, reflecting accrued yield.
/// @dev    No admin keys. `latestRoundData` performs a single SSTORE-bounded
///         update on read so that `roundId`/`updatedAt` are meaningful staleness
///         signals; everything else is read-only.
contract DiemVaultOracle is AggregatorV3Interface {
    /// @notice Raised when the vault has no shares outstanding, so there is no
    ///         meaningful share rate to report. Lets Chainlink consumers detect
    ///         an empty/uninitialised vault instead of reading a bogus answer.
    error VaultEmpty();

    /// @notice The vault whose share rate this oracle tracks.
    DiemVault public immutable vault;

    // ─── Round bookkeeping ───────────────────────────────────────────────
    // The round counter only advances when the vault's underlying state
    // (totalAssets or totalSupply) actually changes between reads. This makes
    // `updatedAt` a real staleness signal: a stalled vault (no deposits,
    // redeems, or harvests) leaves `updatedAt` frozen, so a Chainlink consumer
    // checking `block.timestamp - updatedAt` can detect it.

    /// @notice Monotonically increasing round id. Never decreases.
    uint80 public lastRoundId;
    /// @notice `vault.totalAssets()` as seen at the last round advance.
    uint256 public lastSeenTotalAssets;
    /// @notice `vault.totalSupply()` as seen at the last round advance.
    uint256 public lastSeenTotalSupply;
    /// @notice `block.timestamp` of the last round advance.
    uint256 public lastUpdatedAt;

    constructor(DiemVault _vault) {
        require(address(_vault) != address(0), "Oracle: zero vault");
        vault = _vault;
    }

    // ─── AggregatorV3Interface ───────────────────────────────────────────

    /// @notice Always 18. The answer represents DIEM (18 dp) per 1e24 vDIEM shares.
    function decimals() external pure override returns (uint8) {
        return 18;
    }

    /// @notice Human-readable feed identifier.
    function description() external pure override returns (string memory) {
        return "vDIEM/DIEM";
    }

    /// @notice Returns the current vDIEM-to-DIEM exchange rate.
    /// @dev    answer = vault.convertToAssets(1e24)
    ///           - At genesis (1 DIEM deposited, 1e24 shares minted due to decimalsOffset=6):
    ///             convertToAssets(1e24) = 1e18 (≈ 1 DIEM in 18 dp).
    ///           - After harvests the answer grows, giving integrators a live price feed.
    ///
    ///         Reverts {VaultEmpty} when `vault.totalSupply() == 0` so consumers
    ///         never read a price for an uninitialised vault.
    ///
    ///         `roundId` increments by one each time the vault's `totalAssets`
    ///         or `totalSupply` changes between reads, and `updatedAt` is set to
    ///         the block timestamp of that change. When nothing has changed the
    ///         previous round id and timestamp are returned unchanged, so a
    ///         stalled vault is detectable. `roundId` is strictly monotonic — it
    ///         never decreases, even if the share rate itself were to fall.
    ///
    ///         NOTE: this function is non-`view` (it may SSTORE the new round on
    ///         a state change). Consumers must CALL it, not `staticcall` it.
    function latestRoundData()
        external
        override
        returns (
            uint80 roundId,
            int256 answer,
            uint256 startedAt,
            uint256 updatedAt,
            uint256 answeredInRound
        )
    {
        uint256 supply = vault.totalSupply();
        if (supply == 0) revert VaultEmpty();

        uint256 assets = vault.totalAssets();

        // Advance the round only on a genuine state change since the last read.
        if (assets != lastSeenTotalAssets || supply != lastSeenTotalSupply) {
            lastRoundId += 1;
            lastSeenTotalAssets = assets;
            lastSeenTotalSupply = supply;
            lastUpdatedAt = block.timestamp;
        }

        roundId = lastRoundId;
        answer = int256(vault.convertToAssets(1e24));
        startedAt = lastUpdatedAt;
        updatedAt = lastUpdatedAt;
        answeredInRound = lastRoundId;
    }
}
