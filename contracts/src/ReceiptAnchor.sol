// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/**
 * @title ReceiptAnchor
 * @notice Public, append-only record of Merkle roots over AIRivets purchase receipts.
 *
 * Every paid API response carries an EIP-712 receipt signed by the seller's ERC-8004 agent wallet.
 * Once an hour the gateway builds an OpenZeppelin StandardMerkleTree over the receipts' EIP-712
 * digests and anchors the root here. Anyone holding a receipt can then prove, with only this
 * contract and the proof from GET /v1/receipts/{id}, that the receipt existed at anchor time and has
 * not been changed since.
 *
 * Leaves are StandardMerkleTree leaves of type bytes32: keccak256(bytes.concat(keccak256(abi.encode(digest)))).
 * Pairs are hashed sorted (commutative), exactly as OpenZeppelin MerkleProof.verify.
 */
contract ReceiptAnchor {
    /// @notice The only address that may anchor: the gateway's receipt signer.
    address public immutable publisher;

    /// @notice Block timestamp at which a root was anchored; 0 if never.
    mapping(bytes32 => uint256) public anchoredAt;

    event Anchored(bytes32 indexed root, uint256 count, uint64 fromTime, uint64 toTime);

    error NotPublisher();
    error EmptyRoot();
    error AlreadyAnchored();
    error BadRange();
    error ZeroPublisher();

    constructor(address publisher_) {
        if (publisher_ == address(0)) revert ZeroPublisher();
        publisher = publisher_;
    }

    /**
     * @param root  StandardMerkleTree root over `count` receipt digests.
     * @param count Number of receipts in the batch.
     * @param fromTime Issue time (unix seconds) of the batch's first receipt.
     * @param toTime   Issue time of its last receipt.
     */
    function anchor(bytes32 root, uint256 count, uint64 fromTime, uint64 toTime) external {
        if (msg.sender != publisher) revert NotPublisher();
        if (root == bytes32(0) || count == 0) revert EmptyRoot();
        if (fromTime > toTime) revert BadRange();
        if (anchoredAt[root] != 0) revert AlreadyAnchored();
        anchoredAt[root] = block.timestamp;
        emit Anchored(root, count, fromTime, toTime);
    }

    /// @notice True if `digest` (a receipt's EIP-712 digest) is in an anchored batch with this proof.
    function verify(bytes32 root, bytes32 digest, bytes32[] calldata proof) external view returns (bool) {
        if (anchoredAt[root] == 0) return false;
        bytes32 h = keccak256(bytes.concat(keccak256(abi.encode(digest))));
        for (uint256 i = 0; i < proof.length; i++) {
            bytes32 p = proof[i];
            h = h < p ? keccak256(abi.encode(h, p)) : keccak256(abi.encode(p, h));
        }
        return h == root;
    }
}
