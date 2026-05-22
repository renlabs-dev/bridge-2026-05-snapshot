// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TorusMigrationClaim} from "../../contracts/TorusMigrationClaim.sol";
import {ClaimTestBase} from "../base/ClaimTestBase.sol";

/// @notice Property tests for the claimed-index bitmap.
/// The bitmap maps index -> (wordIndex = index >> 8, bit = index & 0xff).
/// Two distinct indexes must never collide; word-boundary indexes
/// (255/256/257, 511/512/513, ...) are the historically risky cases.
contract BitmapFuzzTest is ClaimTestBase {
    address internal claimant = makeAddr("claimant");

    /// @dev Builds a single-leaf tree at `index` for `claimant` and claims it.
    function _claimAt(uint256 index, uint256 amount) internal {
        bytes32 leaf = _leafHash(index, claimant, amount);
        // Single-leaf tree: root == leaf, proof is empty.
        TorusMigrationClaim c = _deployFunded(leaf, amount);
        bytes32[] memory proof = new bytes32[](0);

        assertFalse(c.isClaimed(index), "pre-claim isClaimed wrong");

        vm.prank(claimant);
        c.claimTo(index, claimant, payable(claimant), amount, proof, "");

        assertTrue(c.isClaimed(index), "post-claim isClaimed false");
    }

    function testFuzz_Bitmap_SingleIndex(uint256 index, uint128 amountSeed) public {
        uint256 amount = bound(uint256(amountSeed), 1, 1000 ether);
        _claimAt(index, amount);
    }

    function testFuzz_Bitmap_WordBoundaryIndexes(uint8 word, uint8 bitOffsetA, uint8 bitOffsetB)
        public
    {
        // Pick two indexes inside the same 256-bit word and assert no collision.
        uint256 base = uint256(word) << 8;
        uint256 indexA = base + bitOffsetA;
        uint256 indexB = base + bitOffsetB;
        vm.assume(indexA != indexB);

        bytes32 leafA = _leafHash(indexA, claimant, 1 ether);
        bytes32 leafB = _leafHash(indexB, claimant, 2 ether);
        bytes32[] memory leaves = new bytes32[](2);
        leaves[0] = leafA;
        leaves[1] = leafB;

        bytes32 root = _merkleRoot(leaves);
        TorusMigrationClaim c = _deployFunded(root, 10 ether);

        bytes32[] memory proofA = _merkleProof(leaves, 0);
        bytes32[] memory proofB = _merkleProof(leaves, 1);

        // Claim A; B must still be unclaimed even though they share the word.
        vm.prank(claimant);
        c.claimTo(indexA, claimant, payable(claimant), 1 ether, proofA, "");
        assertTrue(c.isClaimed(indexA), "A not claimed");
        assertFalse(c.isClaimed(indexB), "B unexpectedly claimed (intra-word collision)");

        // Claim B; both now claimed, no others.
        vm.prank(claimant);
        c.claimTo(indexB, claimant, payable(claimant), 2 ether, proofB, "");
        assertTrue(c.isClaimed(indexB), "B not claimed");
    }

    function testFuzz_Bitmap_CrossWordIsolation(uint16 wordIndexA, uint16 wordIndexB, uint8 bit)
        public
    {
        vm.assume(wordIndexA != wordIndexB);
        uint256 indexA = (uint256(wordIndexA) << 8) | bit;
        uint256 indexB = (uint256(wordIndexB) << 8) | bit;

        bytes32 leafA = _leafHash(indexA, claimant, 1 ether);
        bytes32 leafB = _leafHash(indexB, claimant, 2 ether);
        bytes32[] memory leaves = new bytes32[](2);
        leaves[0] = leafA;
        leaves[1] = leafB;

        bytes32 root = _merkleRoot(leaves);
        TorusMigrationClaim c = _deployFunded(root, 10 ether);

        bytes32[] memory proofA = _merkleProof(leaves, 0);

        // Claiming A in word X must leave word Y untouched even for the same bit.
        vm.prank(claimant);
        c.claimTo(indexA, claimant, payable(claimant), 1 ether, proofA, "");

        assertTrue(c.isClaimed(indexA), "A not claimed");
        assertFalse(c.isClaimed(indexB), "B unexpectedly claimed (cross-word collision)");
    }

    function testFuzz_Bitmap_NonClaimedReturnsFalse(uint256 claimedIndex, uint256 queryIndex)
        public
    {
        vm.assume(claimedIndex != queryIndex);

        bytes32 leaf = _leafHash(claimedIndex, claimant, 1 ether);
        TorusMigrationClaim c = _deployFunded(leaf, 1 ether);
        bytes32[] memory proof = new bytes32[](0);

        vm.prank(claimant);
        c.claimTo(claimedIndex, claimant, payable(claimant), 1 ether, proof, "");

        assertTrue(c.isClaimed(claimedIndex), "claimed not set");
        assertFalse(c.isClaimed(queryIndex), "unclaimed query returned true");
    }
}
