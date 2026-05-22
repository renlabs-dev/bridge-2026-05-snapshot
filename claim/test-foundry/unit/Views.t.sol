// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TorusMigrationClaim} from "../../contracts/TorusMigrationClaim.sol";
import {ClaimTestBase} from "../base/ClaimTestBase.sol";

contract ViewsTest is ClaimTestBase {
    TorusMigrationClaim internal claim;
    Leaf[] internal entries;
    bytes32[] internal leaves;
    bytes32 internal root;

    uint256 internal constant FUNDING = 100 ether;

    function setUp() public {
        Leaf[] memory built = _defaultLeaves();
        for (uint256 i = 0; i < built.length; i++) {
            entries.push(built[i]);
        }
        leaves = _leavesFor(built);
        root = _merkleRoot(leaves);
        claim = _deployFunded(root, FUNDING);
    }

    // -------- leafHash --------

    function test_LeafHash_MatchesDoubleKeccakSpec() public {
        // The contract documents the leaf format as
        //   keccak256(bytes.concat(keccak256(abi.encode(index, account, amount))))
        // which is the standard OpenZeppelin double-hashed-leaf format.
        uint256 index = 7;
        address account = makeAddr("anAccount");
        uint256 amount = 3 ether;

        bytes32 expected = keccak256(bytes.concat(keccak256(abi.encode(index, account, amount))));
        assertEq(claim.leafHash(index, account, amount), expected, "leafHash mismatch");
    }

    // -------- isClaimed --------

    function test_IsClaimed_FalseBeforeClaim() public {
        assertFalse(claim.isClaimed(0), "fresh index 0 marked claimed");
        assertFalse(claim.isClaimed(255), "fresh index 255 marked claimed");
        assertFalse(claim.isClaimed(256), "fresh index 256 marked claimed");
        assertFalse(claim.isClaimed(type(uint256).max), "fresh max index marked claimed");
    }

    function test_IsClaimed_TrueAfterClaim() public {
        Leaf memory alice = entries[0];
        bytes32[] memory proof = _merkleProof(leaves, 0);
        vm.prank(alice.account);
        claim.claimTo(alice.index, alice.account, payable(alice.account), alice.amount, proof, "");

        assertTrue(claim.isClaimed(alice.index), "claimed index returned false");
    }

    // -------- claimable --------

    function test_Claimable_TrueForValidUnclaimedLeaf() public {
        Leaf memory alice = entries[0];
        bytes32[] memory proof = _merkleProof(leaves, 0);
        assertTrue(
            claim.claimable(alice.index, alice.account, alice.amount, proof),
            "valid leaf reported non-claimable"
        );
    }

    function test_Claimable_FalseAfterClaim() public {
        Leaf memory alice = entries[0];
        bytes32[] memory proof = _merkleProof(leaves, 0);

        vm.prank(alice.account);
        claim.claimTo(alice.index, alice.account, payable(alice.account), alice.amount, proof, "");

        assertFalse(
            claim.claimable(alice.index, alice.account, alice.amount, proof),
            "consumed index still reports claimable"
        );
    }

    function test_Claimable_FalseForInvalidProof() public {
        Leaf memory alice = entries[0];
        bytes32[] memory proof = _merkleProof(leaves, 0);
        // Wrong amount -> leaf doesn't match -> proof fails.
        assertFalse(
            claim.claimable(alice.index, alice.account, alice.amount + 1, proof),
            "wrong amount reported claimable"
        );
    }

    function test_Claimable_FalseForUnknownIndex() public {
        Leaf memory alice = entries[0];
        bytes32[] memory proof = _merkleProof(leaves, 0);
        assertFalse(
            claim.claimable(alice.index + 99, alice.account, alice.amount, proof),
            "unknown index reported claimable"
        );
    }

    // -------- claimDigest + domainSeparator --------

    function test_ClaimDigest_MatchesEIP712Spec() public {
        Leaf memory alice = entries[0];
        address recipient = makeAddr("aliceWithdrawal");

        bytes32 expected = keccak256(
            abi.encodePacked(
                "\x19\x01",
                claim.domainSeparator(),
                keccak256(
                    abi.encode(
                        claim.CLAIM_TYPEHASH(), alice.index, alice.account, recipient, alice.amount
                    )
                )
            )
        );

        assertEq(
            claim.claimDigest(alice.index, alice.account, recipient, alice.amount),
            expected,
            "claimDigest mismatch"
        );
    }

    function test_ClaimDigest_DiffersAcrossRecipients() public {
        Leaf memory alice = entries[0];
        address recipientA = makeAddr("recipientA");
        address recipientB = makeAddr("recipientB");
        assertTrue(
            claim.claimDigest(alice.index, alice.account, recipientA, alice.amount)
                != claim.claimDigest(alice.index, alice.account, recipientB, alice.amount),
            "digest collision across recipients"
        );
    }

    function test_DomainSeparator_BindsBlockChainId() public {
        bytes32 sepBefore = claim.domainSeparator();
        vm.chainId(block.chainid + 1);
        bytes32 sepAfter = claim.domainSeparator();
        assertTrue(sepBefore != sepAfter, "domainSeparator did not change with chainId");
    }

    function test_DomainSeparator_DiffersAcrossInstances() public {
        TorusMigrationClaim other = new TorusMigrationClaim(root);
        assertTrue(
            claim.domainSeparator() != other.domainSeparator(),
            "domainSeparator collision across instances"
        );
    }
}
