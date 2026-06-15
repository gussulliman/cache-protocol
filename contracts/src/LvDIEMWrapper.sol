// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

import {DiemVault} from "./DiemVault.sol";

/// @title  LvDIEMWrapper — liquid ERC-20 wrapper for the vDIEM vault share.
/// @notice vDIEM is an async-redeem ERC-4626 share. lvDIEM wraps it 1:1 and adds two
///         redemption paths:
///
///           • burnInstant — if the working capital pool (DIEM held in this contract) has
///             enough DIEM at the current share rate, the user gets DIEM immediately.
///           • burnQueued  — if the pool is insufficient, lvDIEM is burned, vault shares
///             are redeemed asynchronously, and the user calls claimPending() after the
///             vault's batch + cooldown cycle completes.
///
/// @dev    No admin keys. Fully permissionless. The vault's own async-redemption mechanism
///         does the heavy lifting on queued burns.
contract LvDIEMWrapper is ERC20, ReentrancyGuard {
    using SafeERC20 for IERC20;

    // ─── Immutables ──────────────────────────────────────────────────────

    /// @notice The underlying DiemVault (also the vDIEM ERC-20 token).
    DiemVault public immutable vault;

    /// @notice DIEM token — the asset underlying vDIEM shares.
    IERC20 public immutable diem;

    // ─── Queued redemption state ─────────────────────────────────────────

    struct PendingClaim {
        address beneficiary;
        uint32 batchId;
        uint256 assets; // DIEM owed, as recorded by the vault at requestRedeem time
    }

    /// @notice Next claimId to be assigned (monotonically increasing).
    uint256 public nextClaimId;

    /// @notice claimId → pending claim metadata.
    mapping(uint256 => PendingClaim) public pendingClaims;

    // ─── Per-batch buffer (multi-user safety) ────────────────────────────
    //
    // vault.claimRedeem(batchId) is keyed by msg.sender (the wrapper).  All
    // wrapper users who burnQueued into the same vault batch share ONE entry
    // in userBatchAssets[wrapper][batchId].  We must pull the full batch into
    // the wrapper exactly once, then pay each beneficiary their individual
    // recorded amount.  Without this, the first claimPending caller would
    // receive every other user's assets and subsequent callers would revert.
    //
    // batchPulled:    set to true the first time any claim in a batch calls
    //                 vault.claimRedeem — subsequent calls skip the vault.
    // batchBuffer:    DIEM held in this contract that is earmarked for a
    //                 specific batch; decremented as individual claims are paid.
    // totalEarmarked: sum of all batchBuffer values; used to prevent
    //                 burnInstant from accidentally draining queued-claim DIEM.

    mapping(uint32 => bool) public batchPulled;
    mapping(uint32 => uint256) public batchBuffer;
    uint256 public totalEarmarked;

    // ─── Events ──────────────────────────────────────────────────────────

    event Minted(address indexed user, uint256 vdiemIn, uint256 lvdiemOut);
    event BurnedInstant(address indexed user, uint256 lvdiemIn, uint256 diemOut);
    event BurnQueued(address indexed user, uint256 claimId, uint32 batchId, uint256 lvdiemIn, uint256 assets);
    event Claimed(address indexed user, uint256 claimId, uint256 assets);

    // ─── Constructor ─────────────────────────────────────────────────────

    constructor(DiemVault _vault, IERC20 _diem) ERC20("Liquid vDIEM", "lvDIEM") {
        require(address(_vault) != address(0), "LvDIEM: zero vault");
        require(address(_diem) != address(0), "LvDIEM: zero diem");
        vault = _vault;
        diem = _diem;
    }

    // ─── Core ────────────────────────────────────────────────────────────

    /// @notice Deposit vDIEM shares and receive lvDIEM 1:1.
    /// @param  vdiemAmount Number of vDIEM shares to wrap. Must be > 0.
    function mint(uint256 vdiemAmount) external nonReentrant {
        require(vdiemAmount > 0, "LvDIEM: zero amount");
        // Pull vDIEM (the vault share token) from the caller.
        IERC20(address(vault)).safeTransferFrom(msg.sender, address(this), vdiemAmount);
        _mint(msg.sender, vdiemAmount);
        emit Minted(msg.sender, vdiemAmount, vdiemAmount);
    }

    /// @notice Instantly redeem lvDIEM for DIEM from the working capital pool.
    /// @dev    The pool must hold >= the DIEM equivalent of `lvdiemAmount` shares.
    ///         The DIEM returned is vault.convertToAssets(lvdiemAmount) — so if the
    ///         share rate has appreciated, the user receives more DIEM than lvDIEM burned.
    ///         Pool drained or insufficient → reverts with a clear message.
    /// @param  lvdiemAmount Number of lvDIEM tokens to burn.
    function burnInstant(uint256 lvdiemAmount) external nonReentrant {
        require(lvdiemAmount > 0, "LvDIEM: zero amount");
        require(balanceOf(msg.sender) >= lvdiemAmount, "LvDIEM: insufficient balance");

        uint256 diemOut = vault.convertToAssets(lvdiemAmount);
        uint256 freePool = diem.balanceOf(address(this));
        freePool = freePool > totalEarmarked ? freePool - totalEarmarked : 0;
        require(freePool >= diemOut, "LvDIEM: pool empty, use burnQueued");

        _burn(msg.sender, lvdiemAmount);
        diem.safeTransfer(msg.sender, diemOut);
        emit BurnedInstant(msg.sender, lvdiemAmount, diemOut);
    }

    /// @notice Burn lvDIEM and queue an async vault redemption for the caller.
    /// @dev    Burns lvDIEM immediately, calls vault.requestRedeem() with the equivalent
    ///         vDIEM shares, and records the pending claim. User must call claimPending()
    ///         once the vault batch has been flushed, unstaked, and drained.
    /// @param  lvdiemAmount Number of lvDIEM tokens to burn.
    /// @return claimId Identifier for the pending claim; pass this to claimPending().
    function burnQueued(uint256 lvdiemAmount) external nonReentrant returns (uint256 claimId) {
        require(lvdiemAmount > 0, "LvDIEM: zero amount");
        require(balanceOf(msg.sender) >= lvdiemAmount, "LvDIEM: insufficient balance");

        _burn(msg.sender, lvdiemAmount);

        // Approve the vault to pull the shares it needs, then request the redeem.
        // The vault burns shares from this contract, so we must hold the vDIEM.
        IERC20(address(vault)).approve(address(vault), lvdiemAmount);
        // requestRedeem burns shares from msg.sender (this contract) via _burn.
        // DiemVault.requestRedeem uses msg.sender as the burner.
        (uint32 batchId, uint256 assets) = vault.requestRedeem(lvdiemAmount);

        claimId = nextClaimId++;
        pendingClaims[claimId] = PendingClaim({beneficiary: msg.sender, batchId: batchId, assets: assets});

        emit BurnQueued(msg.sender, claimId, batchId, lvdiemAmount, assets);
    }

    /// @notice After the vault batch has been fully drained, claim the owed DIEM.
    /// @dev    Pulls the full vault batch into an internal buffer on the first call for
    ///         each batchId, then pays exactly claim.assets to the recorded beneficiary.
    ///         This is safe regardless of how many wrapper users share the same vault batch
    ///         and regardless of the order in which they claim.
    ///         Can be called by anyone (permissionless relay); DIEM always lands with the
    ///         beneficiary recorded at burnQueued time.
    /// @param  claimId The id returned by burnQueued().
    function claimPending(uint256 claimId) external nonReentrant returns (uint256 assets) {
        PendingClaim memory claim = pendingClaims[claimId];
        require(claim.beneficiary != address(0), "LvDIEM: unknown claimId");

        // Pull the full batch from the vault once. All subsequent claims for this
        // batchId use the buffer populated here.
        if (!batchPulled[claim.batchId]) {
            batchPulled[claim.batchId] = true;
            uint256 received = vault.claimRedeem(claim.batchId);
            batchBuffer[claim.batchId] = received;
            totalEarmarked += received;
        }

        assets = claim.assets;
        // Underflow here would mean the sum of individual claims exceeds what the
        // vault paid out — should be impossible given consistent requestRedeem math.
        require(batchBuffer[claim.batchId] >= assets, "LvDIEM: batch buffer insufficient");
        batchBuffer[claim.batchId] -= assets;
        totalEarmarked -= assets;

        delete pendingClaims[claimId];

        diem.safeTransfer(claim.beneficiary, assets);
        emit Claimed(claim.beneficiary, claimId, assets);
    }

    // ─── Views ───────────────────────────────────────────────────────────

    /// @notice Current DIEM working capital pool available for instant redemptions.
    /// @dev    Excludes DIEM that is earmarked for pending queued claims (batchBuffer).
    function poolBalance() external view returns (uint256) {
        uint256 balance = diem.balanceOf(address(this));
        return balance > totalEarmarked ? balance - totalEarmarked : 0;
    }
}
