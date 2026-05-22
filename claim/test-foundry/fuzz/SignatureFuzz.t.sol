// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TorusMigrationClaim} from "../../contracts/TorusMigrationClaim.sol";
import {ClaimTestBase} from "../base/ClaimTestBase.sol";

/// @notice Property tests for the EIP-712 delegated path.
/// Round-trip a random tuple through signing -> recovery -> claim and
/// assert the contract accepts it. Also assert that randomly-perturbed
/// digests do not recover to the original signer.
contract SignatureFuzzTest is ClaimTestBase {
    address internal relayer = makeAddr("relayer");

    /// @dev secp256k1 group order minus a comfortable safety margin so
    /// the bounded key is always a valid non-zero private key.
    uint256 internal constant SAFE_PK_MAX =
        0xFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFEBAAEDCE6AF48A03BBFD25E8CD0364140 - 1;

    function _signClaim(
        uint256 pk,
        TorusMigrationClaim c,
        uint256 index,
        address account,
        address recipient,
        uint256 amount
    ) internal view returns (bytes memory) {
        bytes32 digest = c.claimDigest(index, account, payable(recipient), amount);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    function testFuzz_Signature_RoundTripsForArbitraryTuple(
        uint256 pkSeed,
        uint128 amountSeed,
        uint256 index,
        address recipientRaw
    ) public {
        uint256 pk = bound(pkSeed, 1, SAFE_PK_MAX);
        address account = vm.addr(pk);
        uint256 amount = bound(uint256(amountSeed), 1, 1000 ether);
        address recipient =
            recipientRaw == address(0) ? makeAddr("fallbackRecipient") : recipientRaw;
        // Exclude forge-internal addresses (console.log etc) + precompiles;
        // they revert on native receive and would mask a real claim failure.
        assumeNotForgeAddress(recipient);
        assumeNotPrecompile(recipient);
        vm.assume(recipient.code.length == 0);

        // Single-leaf tree: root == leaf, empty proof.
        TorusMigrationClaim c = _deployFunded(_leafHash(index, account, amount), amount);
        bytes memory sig = _signClaim(pk, c, index, account, recipient, amount);
        bytes32[] memory proof = new bytes32[](0);
        uint256 balanceBefore = recipient.balance;

        vm.prank(relayer);
        c.claimTo(index, account, payable(recipient), amount, proof, sig);

        assertEq(recipient.balance - balanceBefore, amount, "recipient delta != amount");
        assertTrue(c.isClaimed(index), "index not marked claimed");
    }

    function testFuzz_Signature_TamperedRecipientFailsRecovery(
        uint256 pkSeed,
        uint128 amountSeed,
        uint256 index,
        address signedRecipientRaw,
        address replayRecipientRaw
    ) public {
        uint256 pk = bound(pkSeed, 1, SAFE_PK_MAX);
        address account = vm.addr(pk);
        uint256 amount = bound(uint256(amountSeed), 1, 1000 ether);
        address signedRecipient =
            signedRecipientRaw == address(0) ? makeAddr("signed") : signedRecipientRaw;
        address replayRecipient =
            replayRecipientRaw == address(0) ? makeAddr("replay") : replayRecipientRaw;
        vm.assume(signedRecipient != replayRecipient);

        TorusMigrationClaim c = _deployFunded(_leafHash(index, account, amount), amount);
        bytes memory sig = _signClaim(pk, c, index, account, signedRecipient, amount);
        bytes32[] memory proof = new bytes32[](0);

        // Replay with a different recipient -> contract recomputes the
        // digest, recovers a different signer, reverts.
        vm.expectRevert(TorusMigrationClaim.InvalidSignature.selector);
        vm.prank(relayer);
        c.claimTo(index, account, payable(replayRecipient), amount, proof, sig);
    }

    function testFuzz_Signature_WrongSignerRecoversToDifferentAccount(
        uint256 leafPkSeed,
        uint256 attackerPkSeed,
        uint128 amountSeed,
        uint256 index,
        address recipientRaw
    ) public {
        uint256 leafPk = bound(leafPkSeed, 1, SAFE_PK_MAX);
        uint256 attackerPk = bound(attackerPkSeed, 1, SAFE_PK_MAX);
        vm.assume(leafPk != attackerPk);
        address leafAccount = vm.addr(leafPk);
        address attackerAccount = vm.addr(attackerPk);
        vm.assume(leafAccount != attackerAccount);

        uint256 amount = bound(uint256(amountSeed), 1, 1000 ether);
        address recipient = recipientRaw == address(0) ? makeAddr("recipient") : recipientRaw;

        TorusMigrationClaim c = _deployFunded(_leafHash(index, leafAccount, amount), amount);

        // Attacker signs the leaf-account's tuple.
        bytes memory sig = _signClaim(attackerPk, c, index, leafAccount, recipient, amount);
        bytes32[] memory proof = new bytes32[](0);

        vm.expectRevert(TorusMigrationClaim.InvalidSignature.selector);
        vm.prank(relayer);
        c.claimTo(index, leafAccount, payable(recipient), amount, proof, sig);
    }
}
