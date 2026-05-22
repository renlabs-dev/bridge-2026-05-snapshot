// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TorusMigrationClaim} from "../../contracts/TorusMigrationClaim.sol";
import {ClaimTestBase} from "../base/ClaimTestBase.sol";

contract ConstructorTest is ClaimTestBase {
    bytes32 internal constant SAMPLE_ROOT = keccak256("sample-root");

    function test_Constructor_StoresImmutableRoot() public {
        TorusMigrationClaim claim = new TorusMigrationClaim(SAMPLE_ROOT);
        assertEq(claim.merkleRoot(), SAMPLE_ROOT, "merkleRoot mismatch");
    }

    function test_Constructor_InitialTotalClaimedIsZero() public {
        TorusMigrationClaim claim = new TorusMigrationClaim(SAMPLE_ROOT);
        assertEq(claim.totalClaimed(), 0, "totalClaimed not zero");
    }

    function test_Constructor_InitialClaimedBitmapIsEmpty() public {
        TorusMigrationClaim claim = new TorusMigrationClaim(SAMPLE_ROOT);
        assertFalse(claim.isClaimed(0), "index 0 unexpectedly claimed");
        assertFalse(claim.isClaimed(1), "index 1 unexpectedly claimed");
        assertFalse(claim.isClaimed(255), "index 255 unexpectedly claimed");
        assertFalse(claim.isClaimed(256), "index 256 unexpectedly claimed");
    }

    function test_RevertWhen_Constructor_ZeroRoot() public {
        vm.expectRevert(TorusMigrationClaim.ZeroMerkleRoot.selector);
        new TorusMigrationClaim(bytes32(0));
    }

    function test_Constructor_DomainSeparatorBindsChainIdAndAddress() public {
        TorusMigrationClaim claim = new TorusMigrationClaim(SAMPLE_ROOT);
        bytes32 expected = keccak256(
            abi.encode(
                keccak256(
                    "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
                ),
                keccak256("TorusMigrationClaim"),
                keccak256("1"),
                block.chainid,
                address(claim)
            )
        );
        assertEq(claim.domainSeparator(), expected, "domainSeparator mismatch");
    }
}
