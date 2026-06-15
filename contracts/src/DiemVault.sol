// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {ERC20} from "@openzeppelin/contracts/token/ERC20/ERC20.sol";
import {IERC20} from "@openzeppelin/contracts/token/ERC20/IERC20.sol";
import {ERC4626} from "@openzeppelin/contracts/token/ERC20/extensions/ERC4626.sol";
import {SafeERC20} from "@openzeppelin/contracts/token/ERC20/utils/SafeERC20.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {Math} from "@openzeppelin/contracts/utils/math/Math.sol";
import {IERC1271} from "@openzeppelin/contracts/interfaces/IERC1271.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";

interface IDiem is IERC20 {
    function stake(uint256 amount) external;
    function initiateUnstake(uint256 amount) external;
    function unstake() external;
    function cooldownDuration() external view returns (uint256);
}

/// @notice Aerodrome SlipStream (concentrated-liquidity) swap router on Base.
///         Uniswap-v3-style interface keyed by tickSpacing instead of fee tier.
interface ISlipStreamRouter {
    struct ExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        int24 tickSpacing;
        address recipient;
        uint256 deadline;
        uint256 amountIn;
        uint256 amountOutMinimum;
        uint160 sqrtPriceLimitX96;
    }

    function exactInputSingle(ExactInputSingleParams calldata params)
        external
        payable
        returns (uint256 amountOut);
}

/// @notice Aerodrome SlipStream Quoter — non-view (uses swap-then-revert pattern internally) but
///         does not mutate state. Costs gas similar to the swap itself.
interface ISlipStreamQuoter {
    struct QuoteExactInputSingleParams {
        address tokenIn;
        address tokenOut;
        uint256 amountIn;
        int24 tickSpacing;
        uint160 sqrtPriceLimitX96;
    }

    function quoteExactInputSingle(QuoteExactInputSingleParams calldata params)
        external
        returns (uint256 amountOut, uint160 sqrtPriceX96After, uint32 initializedTicksCrossed, uint256 gasEstimate);
}

/// @title  DiemVault — yield-bearing wrapper around staked DIEM.
/// @notice Deposit DIEM, receive vDIEM. The vault auto-stakes deposits on Venice's DIEM contract.
///         USDC earnings from off-chain inference resale (Surplus Intelligence) are harvested into
///         more DIEM via Aerodrome SlipStream. Share-to-asset ratio rises monotonically.
/// @dev    Deposits are ERC-4626 compliant and synchronous. Withdrawals are async via
///         requestRedeem + flush + unstakeBatch + claimRedeem because Venice's DIEM contract only
///         permits one cooldown per holder.
contract DiemVault is ERC4626, Ownable, ReentrancyGuard, IERC1271 {
    using SafeERC20 for IERC20;
    using Math for uint256;

    // ─── Immutables ──────────────────────────────────────────────────────

    IDiem public immutable diem;
    IERC20 public immutable usdc;
    ISlipStreamRouter public immutable swapRouter;
    ISlipStreamQuoter public immutable swapQuoter;
    /// @notice tickSpacing of the SlipStream pool we route through.
    int24 public immutable poolTickSpacing;

    // ─── Accounting ──────────────────────────────────────────────────────
    //
    // DIEM physically lives in three places:
    //   1. Staked on Venice's DIEM contract  — tracked here as totalStaked.
    //   2. In Venice's cooldown bucket       — tracked here as cooldownAmount (post-flush, pre-unstake).
    //   3. In the vault's own balanceOf      — earmarked for claimRedeem, tracked as drainedClaimable.
    //
    // Gross DIEM under custody at any moment = totalStaked + cooldownAmount + drainedClaimable.
    // (Plus any donations that landed in balanceOf — see totalAssets() — but those are inert.)
    //
    // pendingRedeemAssets is the running total of DIEM owed to users whose shares have been burned
    // but who haven't yet claimed. Kept for external observability; the share-math formula
    // (totalStaked - inCurrentBatch) does not depend on it.

    uint256 public totalStaked;
    uint256 public cooldownAmount;
    uint256 public drainedClaimable;
    uint256 public pendingRedeemAssets;

    /// @notice Optional cap on totalAssets (0 = uncapped). Bounds v1 blast radius.
    uint256 public depositCap;

    /// @notice Minimum seconds a batch must remain open before flush() may be called.
    uint64 public minBatchOpenSecs = 1 days;

    /// @notice Maximum slippage tolerated on harvest swaps, in basis points (100 = 1%).
    ///         Hard-capped at 500 (5%); owner can tighten but not loosen past that.
    uint16 public maxHarvestSlippageBps = 100;
    uint16 public constant MAX_HARVEST_SLIPPAGE_BPS_CEILING = 500;

    /// @notice EOA permitted to sign on behalf of the vault for off-chain protocols that
    ///         verify ERC-1271. Specifically: Venice's headless API-key issuance flow calls
    ///         isValidSignature(challengeHash, sig) — we return the magic value iff sig was
    ///         produced by this address. Settable by owner (Safe); operator never holds vault
    ///         custody, only the right to sign for Venice.
    address public authorizedSigner;
    bytes4 internal constant ERC1271_MAGIC_VALUE = 0x1626ba7e;
    bytes4 internal constant ERC1271_INVALID = 0xffffffff;

    /// @notice EOA permitted to call harvest(). Owner (Safe) is always also permitted as a
    ///         fallback. Permissioned because the on-chain spot quoter doesn't protect against
    ///         pre-quote pool manipulation (flashloan sandwich). v1.1 will add TWAP protection
    ///         and re-open harvest to anyone.
    address public keeper;

    // ─── Batched async redemption ────────────────────────────────────────

    struct UnstakeBatch {
        uint256 totalAssets;
        uint64 openedAt;
        uint64 flushedAt;
        uint64 cooldownEnd;
        bool drained;
    }

    uint32 public currentBatch;
    mapping(uint32 => UnstakeBatch) public batches;
    mapping(address => mapping(uint32 => uint256)) public userBatchAssets;

    // ─── Events ──────────────────────────────────────────────────────────

    event RedeemRequested(address indexed user, uint32 indexed batchId, uint256 shares, uint256 assets);
    event BatchFlushed(uint32 indexed batchId, uint256 totalAssets, uint64 cooldownEnd);
    event BatchDrained(uint32 indexed batchId, uint256 totalAssets);
    event RedeemClaimed(address indexed user, uint32 indexed batchId, uint256 assets);
    event Harvested(uint256 usdcIn, uint256 diemOut);
    event DepositCapSet(uint256 newCap);
    event MinBatchOpenSecsSet(uint64 newValue);
    event MaxHarvestSlippageBpsSet(uint16 newValue);
    event AuthorizedSignerSet(address indexed signer);
    event KeeperSet(address indexed keeper);

    // ─── Errors ──────────────────────────────────────────────────────────

    error WithdrawSynchronousDisabled();
    error BatchNotOpen();
    error BatchNotReady();
    error BatchAlreadyFlushed();
    error BatchAlreadyDrained();
    error PreviousBatchNotDrained();
    error CooldownNotElapsed();
    error NothingToClaim();
    error NothingToHarvest();
    error InvalidParam();
    error OwnershipRenouncementDisabled();
    error HarvestAmountExceedsBalance();
    error NoShareholdersToCompound();
    error NotKeeper();

    // ─── Constructor ─────────────────────────────────────────────────────

    constructor(
        IDiem _diem,
        IERC20 _usdc,
        ISlipStreamRouter _swapRouter,
        ISlipStreamQuoter _swapQuoter,
        int24 _poolTickSpacing,
        address initialOwner
    )
        ERC20("SurplusDiem Vault", "vDIEM")
        ERC4626(IERC20(address(_diem)))
        Ownable(initialOwner)
    {
        if (
            address(_diem) == address(0) || address(_usdc) == address(0)
                || address(_swapRouter) == address(0) || address(_swapQuoter) == address(0)
                || _poolTickSpacing <= 0 || initialOwner == address(0)
        ) revert InvalidParam();

        diem = _diem;
        usdc = _usdc;
        swapRouter = _swapRouter;
        swapQuoter = _swapQuoter;
        poolTickSpacing = _poolTickSpacing;
    }

    // ─── ERC-4626 overrides ──────────────────────────────────────────────

    /// @notice Active DIEM available to share-holders: staked DIEM less the amount earmarked
    ///         for in-flight redemption requests in the currently-open batch.
    /// @dev    Deliberately ignores raw `diem.balanceOf(this)` so that direct DIEM donations
    ///         cannot inflate share math. Donations sit inert in balanceOf and have no effect
    ///         on totalAssets, preview math, or flush() accounting.
    function totalAssets() public view override returns (uint256) {
        uint256 inCurrentBatch = batches[currentBatch].totalAssets;
        return totalStaked > inCurrentBatch ? totalStaked - inCurrentBatch : 0;
    }

    function _decimalsOffset() internal pure override returns (uint8) {
        return 6;
    }

    /// @notice Cap enforced against GROSS controlled DIEM (staked + cooldown + drained-claimable),
    ///         not against totalAssets(). In-flight redemptions — at any stage from open batch
    ///         through drained-but-unclaimed — keep occupying cap room until the user actually claims.
    function maxDeposit(address) public view override returns (uint256) {
        uint256 cap = depositCap;
        if (cap == 0) return type(uint256).max;
        uint256 controlled = totalStaked + cooldownAmount + drainedClaimable;
        return controlled >= cap ? 0 : cap - controlled;
    }

    function maxMint(address receiver) public view override returns (uint256) {
        return _convertToShares(maxDeposit(receiver), Math.Rounding.Floor);
    }

    function maxWithdraw(address) public pure override returns (uint256) {
        return 0;
    }

    function maxRedeem(address) public pure override returns (uint256) {
        return 0;
    }

    function withdraw(uint256, address, address) public pure override returns (uint256) {
        revert WithdrawSynchronousDisabled();
    }

    function redeem(uint256, address, address) public pure override returns (uint256) {
        revert WithdrawSynchronousDisabled();
    }

    function _deposit(address caller, address receiver, uint256 assets, uint256 shares)
        internal
        override
        nonReentrant
    {
        super._deposit(caller, receiver, assets, shares);
        totalStaked += assets;
        diem.stake(assets);
    }

    // ─── Async redemption flow ───────────────────────────────────────────

    /// @notice Burn vDIEM shares now, claim the underlying DIEM after batch flush + cooldown.
    /// @dev    USDC sitting in the vault that hasn't been harvested yet is NOT included in your
    ///         redemption assets — it stays in the vault for future shareholders. If you want it
    ///         captured before exit, coordinate with the keeper to call harvest() first.
    function requestRedeem(uint256 shares) external nonReentrant returns (uint32 batchId, uint256 assets) {
        return _requestRedeem(shares);
    }

    function _requestRedeem(uint256 shares) internal returns (uint32 batchId, uint256 assets) {
        if (shares == 0) revert NothingToClaim();
        assets = previewRedeem(shares);
        if (assets == 0) revert NothingToClaim();

        _burn(msg.sender, shares);
        pendingRedeemAssets += assets;

        batchId = currentBatch;
        UnstakeBatch storage b = batches[batchId];
        if (b.openedAt == 0) {
            b.openedAt = uint64(block.timestamp);
        }
        b.totalAssets += assets;
        userBatchAssets[msg.sender][batchId] += assets;

        emit RedeemRequested(msg.sender, batchId, shares, assets);
    }

    function flush() external nonReentrant {
        uint32 batchId = currentBatch;
        UnstakeBatch storage b = batches[batchId];
        if (b.openedAt == 0) revert BatchNotOpen();
        if (b.flushedAt != 0) revert BatchAlreadyFlushed();
        if (block.timestamp < uint256(b.openedAt) + minBatchOpenSecs) revert BatchNotReady();
        if (batchId > 0 && !batches[batchId - 1].drained) revert PreviousBatchNotDrained();

        uint256 amount = b.totalAssets;
        uint64 cooldown = uint64(diem.cooldownDuration());
        uint64 cooldownEnd = uint64(block.timestamp) + cooldown;

        totalStaked -= amount;
        cooldownAmount += amount;
        b.flushedAt = uint64(block.timestamp);
        b.cooldownEnd = cooldownEnd;
        currentBatch = batchId + 1;
        emit BatchFlushed(batchId, amount, cooldownEnd);

        diem.initiateUnstake(amount);
    }

    function unstakeBatch(uint32 batchId) external nonReentrant {
        UnstakeBatch storage b = batches[batchId];
        if (b.flushedAt == 0) revert BatchNotReady();
        if (b.drained) revert BatchAlreadyDrained();
        if (block.timestamp < b.cooldownEnd) revert CooldownNotElapsed();

        uint256 amount = b.totalAssets;
        cooldownAmount -= amount;
        drainedClaimable += amount;
        b.drained = true;

        diem.unstake();
        emit BatchDrained(batchId, amount);
    }

    function claimRedeem(uint32 batchId) external nonReentrant returns (uint256 assets) {
        UnstakeBatch storage b = batches[batchId];
        if (!b.drained) revert BatchNotReady();

        assets = userBatchAssets[msg.sender][batchId];
        if (assets == 0) revert NothingToClaim();

        userBatchAssets[msg.sender][batchId] = 0;
        pendingRedeemAssets -= assets;
        drainedClaimable -= assets;

        IERC20(address(diem)).safeTransfer(msg.sender, assets);
        emit RedeemClaimed(msg.sender, batchId, assets);
    }

    // ─── Harvest ─────────────────────────────────────────────────────────

    /// @notice Swap a caller-specified amount of the vault's USDC balance to DIEM via Aerodrome
    ///         SlipStream and stake the new DIEM. Permissioned to keeper (or owner).
    /// @param  amountIn USDC to swap, must be <= the vault's current USDC balance.
    /// @dev    Permissioned because the on-chain spot quoter doesn't defend against pre-quote
    ///         pool manipulation (flashloan sandwich). Even keeper-submitted harvests should
    ///         use private mempool submission to dodge mempool-MEV sandwiches.
    ///         v1.1 path: TWAP-anchored slippage floor → reopen to anyone.
    function harvest(uint256 amountIn) external nonReentrant returns (uint256) {
        if (msg.sender != keeper && msg.sender != owner()) revert NotKeeper();
        return _harvest(amountIn);
    }

    function _harvest(uint256 amountIn) internal returns (uint256 diemOut) {
        if (amountIn == 0) revert NothingToHarvest();
        if (amountIn > usdc.balanceOf(address(this))) revert HarvestAmountExceedsBalance();
        if (totalSupply() == 0) revert NoShareholdersToCompound();

        // On-chain quote → computed slippage floor.
        (uint256 expectedOut,,,) = swapQuoter.quoteExactInputSingle(
            ISlipStreamQuoter.QuoteExactInputSingleParams({
                tokenIn: address(usdc),
                tokenOut: address(diem),
                amountIn: amountIn,
                tickSpacing: poolTickSpacing,
                sqrtPriceLimitX96: 0
            })
        );
        uint256 minDiemOut = (expectedOut * (10000 - maxHarvestSlippageBps)) / 10000;

        IERC20(address(usdc)).forceApprove(address(swapRouter), amountIn);

        diemOut = swapRouter.exactInputSingle(
            ISlipStreamRouter.ExactInputSingleParams({
                tokenIn: address(usdc),
                tokenOut: address(diem),
                tickSpacing: poolTickSpacing,
                recipient: address(this),
                deadline: block.timestamp,
                amountIn: amountIn,
                amountOutMinimum: minDiemOut,
                sqrtPriceLimitX96: 0
            })
        );

        totalStaked += diemOut;
        diem.stake(diemOut);

        emit Harvested(amountIn, diemOut);
    }

    // ─── Admin ───────────────────────────────────────────────────────────

    function setDepositCap(uint256 newCap) external onlyOwner {
        depositCap = newCap;
        emit DepositCapSet(newCap);
    }

    function setMinBatchOpenSecs(uint64 newValue) external onlyOwner {
        if (newValue == 0 || newValue > 7 days) revert InvalidParam();
        minBatchOpenSecs = newValue;
        emit MinBatchOpenSecsSet(newValue);
    }

    function setMaxHarvestSlippageBps(uint16 newValue) external onlyOwner {
        if (newValue == 0 || newValue > MAX_HARVEST_SLIPPAGE_BPS_CEILING) revert InvalidParam();
        maxHarvestSlippageBps = newValue;
        emit MaxHarvestSlippageBpsSet(newValue);
    }

    /// @notice Set the EOA permitted to sign for Venice's ERC-1271 verification flow.
    ///         Can be set to address(0) to disable signing entirely.
    function setAuthorizedSigner(address newSigner) external onlyOwner {
        authorizedSigner = newSigner;
        emit AuthorizedSignerSet(newSigner);
    }

    /// @notice Set the EOA permitted to call harvest(). Can be set to address(0) to disable
    ///         keeper-initiated harvests (owner can still call harvest as fallback).
    function setKeeper(address newKeeper) external onlyOwner {
        keeper = newKeeper;
        emit KeeperSet(newKeeper);
    }

    // ─── ERC-1271 ────────────────────────────────────────────────────────

    /// @notice Implements ERC-1271 so external protocols (Venice's API-key issuance, primarily)
    ///         can verify contract-signed challenges. Returns the magic value iff the signature
    ///         recovers to the currently-authorized signer EOA.
    function isValidSignature(bytes32 hash, bytes calldata signature)
        external
        view
        override
        returns (bytes4)
    {
        address signer = authorizedSigner;
        if (signer == address(0)) return ERC1271_INVALID;
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(hash, signature);
        if (err != ECDSA.RecoverError.NoError) return ERC1271_INVALID;
        return recovered == signer ? ERC1271_MAGIC_VALUE : ERC1271_INVALID;
    }

    /// @notice Disabled. Owner-less vault would brick harvest() forever (USDC stranded), so
    ///         renouncing ownership is rejected. Transfer to a multisig instead.
    function renounceOwnership() public pure override {
        revert OwnershipRenouncementDisabled();
    }
}
