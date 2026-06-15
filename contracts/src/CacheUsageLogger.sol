// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

/// @title CacheUsageLogger
/// @notice Weekly attestation of depositor self-consumption against
///         cache.'s Venice daily-allowance pool.
///
/// Cache. backend publishes a Merkle root each week summarising per-
/// depositor consumption. Anyone can verify their record matches the
/// root via inclusion proof (the leaf is keccak256-encoded as
/// `(depositorAddress, weekId, consumedUsdMicro, requestCount)`).
///
/// The publisher role is a hot-wallet EOA controlled by cache.'s
/// backend. Compromise risk: publisher key can publish a false root
/// for the current week. Mitigation: Safe-owned `setPublisher` rotates
/// the key; the full ledger lives on IPFS so any depositor can verify;
/// reputation-destroying fraud is detectable cryptographically.
contract CacheUsageLogger is Ownable {
    /// @notice The address authorised to publish weekly roots.
    /// @dev Cache.'s backend signer key. Owner-settable.
    address public publisher;

    /// @notice The minimum delay between scheduling and applying a publisher change.
    uint256 public constant PUBLISHER_CHANGE_DELAY = 24 hours;

    struct PendingPublisherChange {
        address newPublisher;
        uint64 effectiveAt;
    }

    PendingPublisherChange public pendingPublisherChange;

    struct Root {
        bytes32 root;
        string ipfsPointer; // "ipfs://<cid>" — the full ledger for the week
        uint64 publishedAt;
        address publishedBy;
    }

    /// @notice weekId (floor(timestamp / 604800)) -> Root
    mapping(uint256 => Root) public weeklyRoots;

    /// @notice ordered list of weekIds for indexer enumeration.
    uint256[] public publishedWeeks;

    event RootPublished(
        uint256 indexed weekId, bytes32 root, string ipfsPointer, uint64 publishedAt, address publishedBy
    );

    event PublisherChangeScheduled(address newPublisher, uint64 effectiveAt);
    event PublisherChangeCancelled();
    event PublisherChangeApplied(address newPublisher);
    event PublisherRevoked(address indexed oldPublisher);

    error NotPublisher();
    error AlreadyPublished();
    error InvalidRoot();
    error InvalidIpfsPointer();
    error InvalidAddress();
    error NoPendingChange();
    error TimelockNotExpired();

    constructor(address _publisher) Ownable(msg.sender) {
        if (_publisher == address(0)) revert InvalidAddress();
        publisher = _publisher;
    }

    modifier onlyPublisher() {
        if (msg.sender != publisher) revert NotPublisher();
        _;
    }

    /// @notice Publish a weekly root. Callable by the publisher role only.
    /// @dev Once a week's root is published, it CANNOT be overwritten. This
    ///      makes a published root final from the perspective of off-chain
    ///      verifiers.
    function publishWeeklyRoot(uint256 weekId, bytes32 root, string calldata ipfsPointer)
        external
        onlyPublisher
    {
        if (weeklyRoots[weekId].publishedAt != 0) revert AlreadyPublished();
        if (root == bytes32(0)) revert InvalidRoot();
        if (bytes(ipfsPointer).length == 0) revert InvalidIpfsPointer();

        weeklyRoots[weekId] = Root({
            root: root,
            ipfsPointer: ipfsPointer,
            publishedAt: uint64(block.timestamp),
            publishedBy: msg.sender
        });
        publishedWeeks.push(weekId);

        emit RootPublished(weekId, root, ipfsPointer, uint64(block.timestamp), msg.sender);
    }

    /// @notice Schedule a publisher key rotation. Owner-only; 24h timelock.
    function setPublisher(address newPublisher) external onlyOwner {
        if (newPublisher == address(0)) revert InvalidAddress();
        pendingPublisherChange = PendingPublisherChange({
            newPublisher: newPublisher,
            effectiveAt: uint64(block.timestamp + PUBLISHER_CHANGE_DELAY)
        });
        emit PublisherChangeScheduled(newPublisher, pendingPublisherChange.effectiveAt);
    }

    /// @notice Permissionless: apply the scheduled publisher change after timelock.
    function applyPublisherChange() external {
        PendingPublisherChange memory pending = pendingPublisherChange;
        // `newPublisher == address(0)` is the "no pending change" sentinel: a
        // scheduled change always sets a non-zero address (setPublisher reverts
        // on the zero address), and `delete` resets it to address(0). Using the
        // address field rather than `effectiveAt == 0` keeps the sentinel off a
        // timestamp-tainted value (avoids a spurious strict-equality finding).
        if (pending.newPublisher == address(0)) revert NoPendingChange();
        if (block.timestamp < pending.effectiveAt) revert TimelockNotExpired();

        publisher = pending.newPublisher;
        delete pendingPublisherChange;
        emit PublisherChangeApplied(pending.newPublisher);
    }

    /// @notice Owner can cancel a scheduled publisher change mid-window.
    function cancelPublisherChange() external onlyOwner {
        delete pendingPublisherChange;
        emit PublisherChangeCancelled();
    }

    /// @notice Owner-only instant revocation of the current publisher.
    ///         Sets publisher = address(0), making the contract un-publishable
    ///         until a new rotation completes via setPublisher + the 24h timelock.
    /// @dev   This is the emergency response to a compromised publisher key.
    ///         The Safe can call this immediately on compromise detection;
    ///         setPublisher + applyPublisherChange then re-establishes a fresh key.
    ///         While publisher == address(0), publishWeeklyRoot will revert because
    ///         onlyPublisher requires msg.sender == publisher.
    function revokePublisher() external onlyOwner {
        address oldPublisher = publisher;
        publisher = address(0);
        // Also clear any pending change to avoid a race where applyPublisherChange
        // re-installs a previously-scheduled (potentially attacker-influenced) key.
        delete pendingPublisherChange;
        emit PublisherRevoked(oldPublisher);
    }

    /// @notice Number of weeks with a published root.
    function publishedWeekCount() external view returns (uint256) {
        return publishedWeeks.length;
    }

    /// @notice Compute the canonical leaf hash for a depositor's record.
    /// @dev Off-chain Merkle builders must use this exact encoding.
    function computeLeaf(address depositor, uint256 weekId, uint256 consumedUsdMicro, uint256 requestCount)
        external
        pure
        returns (bytes32)
    {
        return keccak256(abi.encode(depositor, weekId, consumedUsdMicro, requestCount));
    }
}
