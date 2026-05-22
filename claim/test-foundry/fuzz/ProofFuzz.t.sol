// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TorusMigrationClaim} from "../../contracts/TorusMigrationClaim.sol";
import {ClaimTestBase} from "../base/ClaimTestBase.sol";

/// @notice Property tests for the Merkle proof path.
/// Builds random N-leaf trees and asserts:
///   - every leaf can be proven and claimed,
///   - mutating any proof byte breaks the proof,
///   - mutating any tuple field breaks the proof.
contract ProofFuzzTest is ClaimTestBase {
    uint256 internal constant MIN_LEAVES = 2;
    uint256 internal constant MAX_LEAVES = 16;
    uint256 internal constant LEAF_AMOUNT = 1 ether;

    /// @dev Builds a deterministic N-leaf tree from `seed`. Each leaf gets
    /// a unique account (so the same address never appears twice -- not a
    /// contract requirement but matches the snapshot invariant).
    function _buildRandomTree(uint256 seed, uint256 n)
        internal
        pure
        returns (Leaf[] memory entries, bytes32[] memory leaves, bytes32 root)
    {
        entries = new Leaf[](n);
        leaves = new bytes32[](n);
        for (uint256 i = 0; i < n; i++) {
            address account = address(uint160(uint256(keccak256(abi.encode(seed, i, "account")))));
            // Avoid the zero address since _claim rejects it.
            if (account == address(0)) account = address(uint160(i + 1));
            entries[i] = Leaf({index: i, account: account, amount: LEAF_AMOUNT});
            leaves[i] = _leafHash(i, account, LEAF_AMOUNT);
        }
        root = _merkleRoot(leaves);
    }

    function testFuzz_Proof_EveryLeafIsProvable(uint256 seed, uint8 nRaw) public {
        uint256 n = bound(uint256(nRaw), MIN_LEAVES, MAX_LEAVES);
        (Leaf[] memory entries, bytes32[] memory leaves, bytes32 root) = _buildRandomTree(seed, n);

        TorusMigrationClaim c = _deployFunded(root, n * LEAF_AMOUNT);

        for (uint256 i = 0; i < n; i++) {
            bytes32[] memory proof = _merkleProof(leaves, i);
            vm.prank(entries[i].account);
            c.claimTo(
                entries[i].index,
                entries[i].account,
                payable(entries[i].account),
                entries[i].amount,
                proof,
                ""
            );
            assertTrue(c.isClaimed(entries[i].index), "leaf not claimed");
        }
        assertEq(c.totalClaimed(), n * LEAF_AMOUNT, "totalClaimed != sum of leaf amounts");
    }

    function testFuzz_Proof_MutatedProofReverts(uint256 seed, uint8 nRaw, uint8 leafIdxRaw) public {
        uint256 n = bound(uint256(nRaw), MIN_LEAVES, MAX_LEAVES);
        (Leaf[] memory entries, bytes32[] memory leaves, bytes32 root) = _buildRandomTree(seed, n);
        uint256 leafIdx = bound(uint256(leafIdxRaw), 0, n - 1);

        TorusMigrationClaim c = _deployFunded(root, n * LEAF_AMOUNT);

        bytes32[] memory proof = _merkleProof(leaves, leafIdx);
        // Single-leaf trees have an empty proof; skip those iterations.
        if (proof.length == 0) return;

        // Flip a bit in proof[0]; the recomputed root will no longer match.
        proof[0] = bytes32(uint256(proof[0]) ^ 1);

        vm.expectRevert(TorusMigrationClaim.InvalidProof.selector);
        vm.prank(entries[leafIdx].account);
        c.claimTo(
            entries[leafIdx].index,
            entries[leafIdx].account,
            payable(entries[leafIdx].account),
            entries[leafIdx].amount,
            proof,
            ""
        );
    }

    function testFuzz_Proof_MutatedAmountReverts(uint256 seed, uint8 nRaw, uint8 leafIdxRaw)
        public
    {
        uint256 n = bound(uint256(nRaw), MIN_LEAVES, MAX_LEAVES);
        (Leaf[] memory entries, bytes32[] memory leaves, bytes32 root) = _buildRandomTree(seed, n);
        uint256 leafIdx = bound(uint256(leafIdxRaw), 0, n - 1);

        TorusMigrationClaim c = _deployFunded(root, n * LEAF_AMOUNT);
        bytes32[] memory proof = _merkleProof(leaves, leafIdx);

        vm.expectRevert(TorusMigrationClaim.InvalidProof.selector);
        vm.prank(entries[leafIdx].account);
        c.claimTo(
            entries[leafIdx].index,
            entries[leafIdx].account,
            payable(entries[leafIdx].account),
            entries[leafIdx].amount + 1, // mutated
            proof,
            ""
        );
    }

    function testFuzz_Proof_MutatedIndexReverts(uint256 seed, uint8 nRaw, uint8 leafIdxRaw) public {
        uint256 n = bound(uint256(nRaw), MIN_LEAVES, MAX_LEAVES);
        (Leaf[] memory entries, bytes32[] memory leaves, bytes32 root) = _buildRandomTree(seed, n);
        uint256 leafIdx = bound(uint256(leafIdxRaw), 0, n - 1);

        TorusMigrationClaim c = _deployFunded(root, n * LEAF_AMOUNT);
        bytes32[] memory proof = _merkleProof(leaves, leafIdx);
        uint256 wrongIndex = entries[leafIdx].index + n + 1; // outside the tree's index range

        vm.expectRevert(TorusMigrationClaim.InvalidProof.selector);
        vm.prank(entries[leafIdx].account);
        c.claimTo(
            wrongIndex,
            entries[leafIdx].account,
            payable(entries[leafIdx].account),
            entries[leafIdx].amount,
            proof,
            ""
        );
    }

    function testFuzz_Proof_MutatedAccountReverts(uint256 seed, uint8 nRaw, uint8 leafIdxRaw)
        public
    {
        uint256 n = bound(uint256(nRaw), MIN_LEAVES, MAX_LEAVES);
        (Leaf[] memory entries, bytes32[] memory leaves, bytes32 root) = _buildRandomTree(seed, n);
        uint256 leafIdx = bound(uint256(leafIdxRaw), 0, n - 1);

        TorusMigrationClaim c = _deployFunded(root, n * LEAF_AMOUNT);
        bytes32[] memory proof = _merkleProof(leaves, leafIdx);
        address wrongAccount =
            address(uint160(uint256(keccak256(abi.encode("wrong", seed, leafIdx)))));
        vm.assume(wrongAccount != entries[leafIdx].account && wrongAccount != address(0));

        vm.expectRevert(TorusMigrationClaim.InvalidProof.selector);
        vm.prank(wrongAccount);
        c.claimTo(
            entries[leafIdx].index,
            wrongAccount, // mutated
            payable(wrongAccount),
            entries[leafIdx].amount,
            proof,
            ""
        );
    }
}
