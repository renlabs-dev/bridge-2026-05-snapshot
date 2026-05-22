// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {TorusMigrationClaim} from "../../contracts/TorusMigrationClaim.sol";

/// @notice Shared setUp + Merkle tree helpers for the claim Foundry suite.
/// Mirrors `claim/lib/merkle.js`:
///   - leafHash = keccak256(bytes.concat(keccak256(abi.encode(index, account, amount))))
///   - sorted pair hash (commutative)
///   - odd nodes propagate up unchanged
abstract contract ClaimTestBase is Test {
    struct Leaf {
        uint256 index;
        address account;
        uint256 amount;
    }

    address internal funder = makeAddr("funder");

    function _leafHash(uint256 index, address account, uint256 amount)
        internal
        pure
        returns (bytes32)
    {
        return keccak256(bytes.concat(keccak256(abi.encode(index, account, amount))));
    }

    function _hashPair(bytes32 a, bytes32 b) internal pure returns (bytes32) {
        return a < b ? keccak256(abi.encodePacked(a, b)) : keccak256(abi.encodePacked(b, a));
    }

    /// @dev Builds the Merkle root for a leaf array using the same odd-node
    /// propagation rule as `merkle.js::buildLevels`.
    function _merkleRoot(bytes32[] memory leaves) internal pure returns (bytes32) {
        require(leaves.length > 0, "ClaimTestBase: empty leaves");
        bytes32[] memory level = leaves;
        while (level.length > 1) {
            uint256 nextLen = (level.length + 1) / 2;
            bytes32[] memory next = new bytes32[](nextLen);
            for (uint256 i = 0; i < level.length; i += 2) {
                if (i + 1 == level.length) {
                    next[i / 2] = level[i];
                } else {
                    next[i / 2] = _hashPair(level[i], level[i + 1]);
                }
            }
            level = next;
        }
        return level[0];
    }

    /// @dev Returns the Merkle proof for `leafIndex` against `leaves`.
    function _merkleProof(bytes32[] memory leaves, uint256 leafIndex)
        internal
        pure
        returns (bytes32[] memory)
    {
        require(leafIndex < leaves.length, "ClaimTestBase: leafIndex OOB");

        // Determine proof length: ceil(log2) of leaf count, accounting for odd levels.
        uint256 capacity = 0;
        {
            uint256 len = leaves.length;
            while (len > 1) {
                capacity += 1;
                len = (len + 1) / 2;
            }
        }
        bytes32[] memory proof = new bytes32[](capacity);
        uint256 proofLen = 0;

        bytes32[] memory level = leaves;
        uint256 index = leafIndex;
        while (level.length > 1) {
            uint256 pairIndex = index ^ 1;
            if (pairIndex < level.length) {
                proof[proofLen++] = level[pairIndex];
            }
            uint256 nextLen = (level.length + 1) / 2;
            bytes32[] memory next = new bytes32[](nextLen);
            for (uint256 i = 0; i < level.length; i += 2) {
                if (i + 1 == level.length) {
                    next[i / 2] = level[i];
                } else {
                    next[i / 2] = _hashPair(level[i], level[i + 1]);
                }
            }
            level = next;
            index /= 2;
        }

        // Trim trailing zero slots that weren't filled (odd-level skip).
        bytes32[] memory trimmed = new bytes32[](proofLen);
        for (uint256 i = 0; i < proofLen; i++) {
            trimmed[i] = proof[i];
        }
        return trimmed;
    }

    function _leavesFor(Leaf[] memory entries) internal pure returns (bytes32[] memory) {
        bytes32[] memory leaves = new bytes32[](entries.length);
        for (uint256 i = 0; i < entries.length; i++) {
            leaves[i] = _leafHash(entries[i].index, entries[i].account, entries[i].amount);
        }
        return leaves;
    }

    /// @dev Three-leaf default fixture used across multiple test files.
    function _defaultLeaves() internal returns (Leaf[] memory entries) {
        entries = new Leaf[](3);
        entries[0] = Leaf({index: 0, account: makeAddr("alice"), amount: 1 ether});
        entries[1] = Leaf({index: 1, account: makeAddr("bob"), amount: 2.5 ether});
        entries[2] = Leaf({index: 2, account: makeAddr("carol"), amount: 0.75 ether});
    }

    function _deploy(bytes32 root) internal returns (TorusMigrationClaim) {
        return new TorusMigrationClaim(root);
    }

    function _deployFunded(bytes32 root, uint256 funding)
        internal
        returns (TorusMigrationClaim claim)
    {
        claim = _deploy(root);
        vm.deal(funder, funding);
        vm.prank(funder);
        (bool ok,) = address(claim).call{value: funding}("");
        require(ok, "ClaimTestBase: funding failed");
    }
}
