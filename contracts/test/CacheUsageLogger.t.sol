// SPDX-License-Identifier: MIT
pragma solidity ^0.8.26;

import {Test, console} from "forge-std/Test.sol";
import {Ownable} from "@openzeppelin/contracts/access/Ownable.sol";

import {CacheUsageLogger} from "../src/CacheUsageLogger.sol";

contract CacheUsageLoggerTest is Test {
    CacheUsageLogger internal logger;

    address internal owner = address(this);
    address internal publisher = makeAddr("publisher");
    address internal newPublisher = makeAddr("newPublisher");
    address internal stranger = makeAddr("stranger");

    uint256 internal constant WEEK = 2847;
    bytes32 internal constant ROOT = bytes32(uint256(0xabc123));
    string internal constant IPFS = "ipfs://bafyTestCid";

    // Mirror of the contract's events for expectEmit.
    event RootPublished(
        uint256 indexed weekId, bytes32 root, string ipfsPointer, uint64 publishedAt, address publishedBy
    );
    event PublisherChangeScheduled(address newPublisher, uint64 effectiveAt);
    event PublisherChangeCancelled();
    event PublisherChangeApplied(address newPublisher);
    event PublisherRevoked(address indexed oldPublisher);

    function setUp() public {
        logger = new CacheUsageLogger(publisher);
    }

    // ─────────────────────────────────────────────────────────────────────
    //                              CONSTRUCTOR
    // ─────────────────────────────────────────────────────────────────────

    function test_constructor_setsPublisher() public view {
        assertEq(logger.publisher(), publisher);
        assertEq(logger.owner(), owner);
        assertEq(logger.PUBLISHER_CHANGE_DELAY(), 24 hours);
    }

    function test_constructor_zeroPublisherReverts() public {
        vm.expectRevert(CacheUsageLogger.InvalidAddress.selector);
        new CacheUsageLogger(address(0));
    }

    // ─────────────────────────────────────────────────────────────────────
    //                            publishWeeklyRoot
    // ─────────────────────────────────────────────────────────────────────

    function test_publishWeeklyRoot_publisher_succeeds() public {
        vm.prank(publisher);
        logger.publishWeeklyRoot(WEEK, ROOT, IPFS);

        (bytes32 root, string memory ipfs, uint64 publishedAt, address publishedBy) = logger.weeklyRoots(WEEK);
        assertEq(root, ROOT);
        assertEq(ipfs, IPFS);
        assertEq(publishedAt, uint64(block.timestamp));
        assertEq(publishedBy, publisher);
    }

    function test_publishWeeklyRoot_nonPublisher_reverts() public {
        vm.prank(stranger);
        vm.expectRevert(CacheUsageLogger.NotPublisher.selector);
        logger.publishWeeklyRoot(WEEK, ROOT, IPFS);
    }

    function test_publishWeeklyRoot_ownerIsNotPublisher_reverts() public {
        // Owner has no publishing power unless it is also the publisher.
        vm.expectRevert(CacheUsageLogger.NotPublisher.selector);
        logger.publishWeeklyRoot(WEEK, ROOT, IPFS);
    }

    function test_publishWeeklyRoot_alreadyPublished_reverts() public {
        vm.startPrank(publisher);
        logger.publishWeeklyRoot(WEEK, ROOT, IPFS);
        vm.expectRevert(CacheUsageLogger.AlreadyPublished.selector);
        logger.publishWeeklyRoot(WEEK, bytes32(uint256(0xdef456)), "ipfs://other");
        vm.stopPrank();
    }

    function test_publishWeeklyRoot_zeroRoot_reverts() public {
        vm.prank(publisher);
        vm.expectRevert(CacheUsageLogger.InvalidRoot.selector);
        logger.publishWeeklyRoot(WEEK, bytes32(0), IPFS);
    }

    function test_publishWeeklyRoot_emptyIpfs_reverts() public {
        vm.prank(publisher);
        vm.expectRevert(CacheUsageLogger.InvalidIpfsPointer.selector);
        logger.publishWeeklyRoot(WEEK, ROOT, "");
    }

    function test_publishWeeklyRoot_emitsEvent() public {
        vm.expectEmit(true, false, false, true, address(logger));
        emit RootPublished(WEEK, ROOT, IPFS, uint64(block.timestamp), publisher);
        vm.prank(publisher);
        logger.publishWeeklyRoot(WEEK, ROOT, IPFS);
    }

    function test_publishWeeklyRoot_addsToPublishedWeeks() public {
        assertEq(logger.publishedWeekCount(), 0);

        vm.startPrank(publisher);
        logger.publishWeeklyRoot(WEEK, ROOT, IPFS);
        logger.publishWeeklyRoot(WEEK + 1, ROOT, IPFS);
        vm.stopPrank();

        assertEq(logger.publishedWeekCount(), 2);
        assertEq(logger.publishedWeeks(0), WEEK);
        assertEq(logger.publishedWeeks(1), WEEK + 1);
    }

    // ─────────────────────────────────────────────────────────────────────
    //                              computeLeaf
    // ─────────────────────────────────────────────────────────────────────

    /// @dev CRITICAL for Sprint 5 reproducibility. The expected literals below
    ///      are produced by the reference TypeScript implementation
    ///      `scripts/lib/usage-logger.ts::computeUsageLeaf` (viem
    ///      keccak256(encodeAbiParameters([address,uint256,uint256,uint256]))).
    ///      If this test ever fails, the contract and off-chain Merkle builder
    ///      have diverged — the on-chain attestation would be unverifiable.
    function test_computeLeaf_matchesReference() public view {
        // Case 1: typical record.
        assertEq(
            logger.computeLeaf(0x1111111111111111111111111111111111111111, 2847, 123456789, 4242),
            0xbf66eaff2b584d98f4cce937d2c2896929091ef770580f55042cc88d0a6e6b81,
            "leaf case 1 (typical) diverged from TS reference"
        );

        // Case 2: all-zero record (a depositor with no consumption).
        assertEq(
            logger.computeLeaf(0x000000000000000000000000000000000000dEaD, 0, 0, 0),
            0x177f700ef89f5aba3405a970fea6261d769a89589c7eadf346a904cdb1ada198,
            "leaf case 2 (all-zero) diverged from TS reference"
        );

        // Case 3: max-uint weekId boundary.
        assertEq(
            logger.computeLeaf(0xFFfFfFffFFfffFFfFFfFFFFFffFFFffffFfFFFfF, type(uint256).max, 999999999999, 1),
            0x4fd7b730b183cecebb126afe84a04b18730202d87b3cf5a78e330dbbc1aadb6d,
            "leaf case 3 (max-uint boundary) diverged from TS reference"
        );
    }

    function test_computeLeaf_matchesLocalAbiEncode() public {
        address depositor = makeAddr("depositor");
        uint256 weekId = 1234;
        uint256 consumed = 567890;
        uint256 count = 99;
        bytes32 expected = keccak256(abi.encode(depositor, weekId, consumed, count));
        assertEq(logger.computeLeaf(depositor, weekId, consumed, count), expected);
    }

    function test_computeLeaf_isInjectiveOnFields() public view {
        // Distinct inputs must not collide on any field permutation.
        bytes32 a = logger.computeLeaf(address(0x1), 1, 2, 3);
        bytes32 b = logger.computeLeaf(address(0x1), 1, 3, 2); // swap last two
        bytes32 c = logger.computeLeaf(address(0x2), 1, 2, 3); // different depositor
        assertTrue(a != b);
        assertTrue(a != c);
        assertTrue(b != c);
    }

    // ─────────────────────────────────────────────────────────────────────
    //                  setPublisher / apply / cancel (timelock)
    // ─────────────────────────────────────────────────────────────────────

    function test_setPublisher_owner_schedules() public {
        logger.setPublisher(newPublisher);
        (address pending, uint64 effectiveAt) = logger.pendingPublisherChange();
        assertEq(pending, newPublisher);
        assertEq(effectiveAt, uint64(block.timestamp + 24 hours));
        // Active publisher unchanged until applied.
        assertEq(logger.publisher(), publisher);
    }

    function test_setPublisher_emitsEvent() public {
        vm.expectEmit(false, false, false, true, address(logger));
        emit PublisherChangeScheduled(newPublisher, uint64(block.timestamp + 24 hours));
        logger.setPublisher(newPublisher);
    }

    function test_setPublisher_zeroAddress_reverts() public {
        vm.expectRevert(CacheUsageLogger.InvalidAddress.selector);
        logger.setPublisher(address(0));
    }

    function test_setPublisher_nonOwner_reverts() public {
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        logger.setPublisher(newPublisher);
    }

    function test_applyPublisherChange_noPending_reverts() public {
        vm.expectRevert(CacheUsageLogger.NoPendingChange.selector);
        logger.applyPublisherChange();
    }

    function test_applyPublisherChange_beforeTimelock_reverts() public {
        logger.setPublisher(newPublisher);
        vm.warp(block.timestamp + 24 hours - 1);
        vm.expectRevert(CacheUsageLogger.TimelockNotExpired.selector);
        logger.applyPublisherChange();
    }

    function test_applyPublisherChange_afterTimelock_succeeds() public {
        logger.setPublisher(newPublisher);
        vm.warp(block.timestamp + 24 hours);

        // Permissionless: even a stranger can apply once the window passes.
        vm.expectEmit(false, false, false, true, address(logger));
        emit PublisherChangeApplied(newPublisher);
        vm.prank(stranger);
        logger.applyPublisherChange();

        assertEq(logger.publisher(), newPublisher);
        // Pending cleared after apply.
        (address pending, uint64 effectiveAt) = logger.pendingPublisherChange();
        assertEq(pending, address(0));
        assertEq(effectiveAt, 0);
    }

    function test_applyPublisherChange_thenNewPublisherCanPublish() public {
        logger.setPublisher(newPublisher);
        vm.warp(block.timestamp + 24 hours);
        logger.applyPublisherChange();

        // Old publisher is now powerless.
        vm.prank(publisher);
        vm.expectRevert(CacheUsageLogger.NotPublisher.selector);
        logger.publishWeeklyRoot(WEEK, ROOT, IPFS);

        // New publisher works.
        vm.prank(newPublisher);
        logger.publishWeeklyRoot(WEEK, ROOT, IPFS);
        (,,, address publishedBy) = logger.weeklyRoots(WEEK);
        assertEq(publishedBy, newPublisher);
    }

    function test_cancelPublisherChange_owner_clears() public {
        logger.setPublisher(newPublisher);

        vm.expectEmit(false, false, false, false, address(logger));
        emit PublisherChangeCancelled();
        logger.cancelPublisherChange();

        (address pending, uint64 effectiveAt) = logger.pendingPublisherChange();
        assertEq(pending, address(0));
        assertEq(effectiveAt, 0);

        // After cancel there is nothing to apply.
        vm.warp(block.timestamp + 24 hours);
        vm.expectRevert(CacheUsageLogger.NoPendingChange.selector);
        logger.applyPublisherChange();

        // Active publisher untouched.
        assertEq(logger.publisher(), publisher);
    }

    function test_cancelPublisherChange_nonOwner_reverts() public {
        logger.setPublisher(newPublisher);
        vm.prank(stranger);
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        logger.cancelPublisherChange();
    }

    // ─────────────────────────────────────────────────────────────────────
    //                          revokePublisher (emergency)
    // ─────────────────────────────────────────────────────────────────────

    function test_revokePublisher_ownerOnly() public {
        vm.expectRevert(abi.encodeWithSelector(Ownable.OwnableUnauthorizedAccount.selector, stranger));
        vm.prank(stranger);
        logger.revokePublisher();
    }

    function test_revokePublisher_setsPublisherToZero() public {
        vm.prank(owner);
        logger.revokePublisher();
        assertEq(logger.publisher(), address(0));
    }

    function test_revokePublisher_clearsPendingChange() public {
        // Schedule a change first.
        vm.prank(owner);
        logger.setPublisher(newPublisher);

        // Revoke before timelock expires.
        vm.prank(owner);
        logger.revokePublisher();

        // Verify pending is cleared.
        (address pendingNew, uint64 pendingEffectiveAt) = logger.pendingPublisherChange();
        assertEq(pendingNew, address(0));
        assertEq(pendingEffectiveAt, 0);
    }

    function test_revokePublisher_blocksPublishWeeklyRoot() public {
        vm.prank(owner);
        logger.revokePublisher();

        // Now no one (including the original publisher) can publish.
        vm.expectRevert(CacheUsageLogger.NotPublisher.selector);
        vm.prank(publisher); // the ORIGINAL publisher address from setUp
        logger.publishWeeklyRoot(WEEK, ROOT, IPFS);
    }

    function test_revokePublisher_emitsEvent() public {
        address originalPublisher = logger.publisher();
        vm.expectEmit(true, false, false, false, address(logger));
        emit PublisherRevoked(originalPublisher);
        vm.prank(owner);
        logger.revokePublisher();
    }
}
