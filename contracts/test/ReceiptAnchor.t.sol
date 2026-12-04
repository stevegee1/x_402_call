// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {ReceiptAnchor} from "../src/ReceiptAnchor.sol";

contract ReceiptAnchorTest is Test {
    ReceiptAnchor anchor;
    address publisher = address(0xA11CE);

    // Produced by @openzeppelin/merkle-tree 1.0.8 (the library the gateway uses):
    // StandardMerkleTree.of([[d0],[d1],[d2]], ["bytes32"]) with d_i = keccak256("receipt-<i+1>").
    // Cross-checked in apps/gateway/test/receipts/merkle.test.ts, so a drift on either side fails a test.
    bytes32 constant ROOT = 0x7cfa63c44a6aca5fe423a79c6d9ebf032fba0d0856e1a8fb5d8364fe71dee276;
    bytes32 constant D0 = 0x41c6d697e885e3291f4e9f2b339fe04aa399647a65ecad0432d7d87f8087d879;
    bytes32 constant D1 = 0xece8194c29abcf513f1ccf94e92bfd579d4dd7a31dc9659a447f02daf29fe2a4;
    bytes32 constant P1 = 0x5d62471f312993ae8c5df86a0b4d3b6f5b43eef68d3b8b1bdd64d3ba48aaf60e;

    event Anchored(bytes32 indexed root, uint256 count, uint64 fromTime, uint64 toTime);

    function setUp() public {
        anchor = new ReceiptAnchor(publisher);
    }

    function _proof1() internal pure returns (bytes32[] memory p) {
        p = new bytes32[](1);
        p[0] = P1;
    }

    function test_publisherAnchorsAndEmits() public {
        vm.warp(1_800_000_000);
        vm.expectEmit(true, false, false, true);
        emit Anchored(ROOT, 3, 100, 200);
        vm.prank(publisher);
        anchor.anchor(ROOT, 3, 100, 200);
        assertEq(anchor.anchoredAt(ROOT), 1_800_000_000);
    }

    function test_zeroPublisherRefused() public {
        vm.expectRevert(ReceiptAnchor.ZeroPublisher.selector);
        new ReceiptAnchor(address(0));
    }

    function test_onlyPublisher() public {
        vm.expectRevert(ReceiptAnchor.NotPublisher.selector);
        anchor.anchor(ROOT, 3, 100, 200);
    }

    function test_rejectsEmptyRepeatAndBackwardsRange() public {
        vm.startPrank(publisher);
        vm.expectRevert(ReceiptAnchor.EmptyRoot.selector);
        anchor.anchor(bytes32(0), 3, 100, 200);
        vm.expectRevert(ReceiptAnchor.EmptyRoot.selector);
        anchor.anchor(ROOT, 0, 100, 200);
        vm.expectRevert(ReceiptAnchor.BadRange.selector);
        anchor.anchor(ROOT, 3, 201, 200);
        anchor.anchor(ROOT, 3, 100, 200);
        vm.expectRevert(ReceiptAnchor.AlreadyAnchored.selector);
        anchor.anchor(ROOT, 3, 100, 200);
        vm.stopPrank();
    }

    function test_verifiesAnOpenZeppelinProof() public {
        assertFalse(anchor.verify(ROOT, D1, _proof1()), "not anchored yet");
        vm.prank(publisher);
        anchor.anchor(ROOT, 3, 100, 200);
        assertTrue(anchor.verify(ROOT, D1, _proof1()));
        assertFalse(anchor.verify(ROOT, D0, _proof1()), "wrong leaf");
        assertFalse(anchor.verify(ROOT, bytes32(uint256(D1) ^ 1), _proof1()), "tampered receipt");
    }

    function testFuzz_randomDigestNeverVerifies(bytes32 digest) public {
        vm.assume(digest != D1);
        vm.prank(publisher);
        anchor.anchor(ROOT, 3, 100, 200);
        assertFalse(anchor.verify(ROOT, digest, _proof1()));
    }
}
