// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TorusMigrationClaim} from "../../contracts/TorusMigrationClaim.sol";
import {ClaimTestBase} from "../base/ClaimTestBase.sol";

/// @notice Covers the EIP-712 delegated path of `claimTo`:
///   - When `msg.sender != account`, the call must carry a signature by
///     `account` over `(index, account, recipient, amount)`.
///   - The digest includes the contract's domain separator, which binds
///     to `chainId` and `address(this)`.
/// This is the surface the frontend integrates against, so the tests
/// here also serve as a reference for the typed-data shape.
contract ClaimSignatureTest is ClaimTestBase {
    TorusMigrationClaim internal claim;
    Leaf[] internal entries;
    bytes32[] internal leaves;
    bytes32 internal root;

    uint256 internal constant FUNDING = 100 ether;

    // Hard-coded private keys so the same `account` address appears in both
    // the Merkle leaf and the signature recovery -- this is the central
    // contract under test for the delegated path.
    uint256 internal constant ALICE_PK = 0xA11CE;
    uint256 internal constant BOB_PK = 0xB0B;
    uint256 internal constant MALLORY_PK = 0xBAD;

    address internal aliceSigner;
    address internal bobSigner;
    address internal malloryAddr;
    address internal relayer = makeAddr("relayer");

    event Claimed(
        uint256 indexed index, address indexed account, address indexed recipient, uint256 amount
    );

    function setUp() public {
        aliceSigner = vm.addr(ALICE_PK);
        bobSigner = vm.addr(BOB_PK);
        malloryAddr = vm.addr(MALLORY_PK);

        Leaf[] memory built = new Leaf[](2);
        built[0] = Leaf({index: 0, account: aliceSigner, amount: 3 ether});
        built[1] = Leaf({index: 1, account: bobSigner, amount: 7 ether});
        for (uint256 i = 0; i < built.length; i++) {
            entries.push(built[i]);
        }
        leaves = _leavesFor(built);
        root = _merkleRoot(leaves);
        claim = _deployFunded(root, FUNDING);
    }

    function _sign(uint256 pk, uint256 index, address account, address recipient, uint256 amount)
        internal
        view
        returns (bytes memory)
    {
        bytes32 digest = claim.claimDigest(index, account, recipient, amount);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(pk, digest);
        return abi.encodePacked(r, s, v);
    }

    // -------- happy path --------

    function test_ClaimTo_Delegated_TransfersWhenRelayerSubmits() public {
        Leaf memory alice = entries[0];
        address payable recipient = payable(makeAddr("aliceWithdrawal"));
        bytes32[] memory proof = _merkleProof(leaves, 0);
        bytes memory sig = _sign(ALICE_PK, alice.index, alice.account, recipient, alice.amount);

        vm.prank(relayer);
        claim.claimTo(alice.index, alice.account, recipient, alice.amount, proof, sig);

        assertEq(recipient.balance, alice.amount, "recipient did not receive amount");
        assertTrue(claim.isClaimed(alice.index), "index not marked claimed");
    }

    function test_ClaimTo_Delegated_EmitsClaimed() public {
        Leaf memory alice = entries[0];
        address payable recipient = payable(makeAddr("aliceWithdrawal"));
        bytes32[] memory proof = _merkleProof(leaves, 0);
        bytes memory sig = _sign(ALICE_PK, alice.index, alice.account, recipient, alice.amount);

        vm.expectEmit(true, true, true, true, address(claim));
        emit Claimed(alice.index, alice.account, recipient, alice.amount);

        vm.prank(relayer);
        claim.claimTo(alice.index, alice.account, recipient, alice.amount, proof, sig);
    }

    function test_ClaimTo_Delegated_RelayerIsPermissionless() public {
        Leaf memory alice = entries[0];
        address payable recipient = payable(makeAddr("aliceWithdrawal"));
        bytes32[] memory proof = _merkleProof(leaves, 0);
        bytes memory sig = _sign(ALICE_PK, alice.index, alice.account, recipient, alice.amount);

        // Any address may submit the relayed claim -- the signature, not
        // msg.sender, authorizes the recipient.
        address randomRelayer = makeAddr("randomRelayer");
        vm.prank(randomRelayer);
        claim.claimTo(alice.index, alice.account, recipient, alice.amount, proof, sig);

        assertEq(recipient.balance, alice.amount, "recipient delta != amount");
    }

    // -------- signature rejection --------

    function test_RevertWhen_Delegated_SignedByWrongAccount() public {
        Leaf memory alice = entries[0];
        address payable recipient = payable(makeAddr("aliceWithdrawal"));
        bytes32[] memory proof = _merkleProof(leaves, 0);
        // Mallory signs over alice's tuple. Recovery yields mallory != alice.
        bytes memory sig = _sign(MALLORY_PK, alice.index, alice.account, recipient, alice.amount);

        vm.expectRevert(TorusMigrationClaim.InvalidSignature.selector);
        vm.prank(relayer);
        claim.claimTo(alice.index, alice.account, recipient, alice.amount, proof, sig);
    }

    function test_RevertWhen_Delegated_SignedByOtherLeafAccount() public {
        // Bob signs alice's tuple. Recovers to bob, not alice -> InvalidSignature.
        Leaf memory alice = entries[0];
        address payable recipient = payable(makeAddr("aliceWithdrawal"));
        bytes32[] memory proof = _merkleProof(leaves, 0);
        bytes memory sig = _sign(BOB_PK, alice.index, alice.account, recipient, alice.amount);

        vm.expectRevert(TorusMigrationClaim.InvalidSignature.selector);
        vm.prank(relayer);
        claim.claimTo(alice.index, alice.account, recipient, alice.amount, proof, sig);
    }

    function test_RevertWhen_Delegated_EmptySignature() public {
        Leaf memory alice = entries[0];
        address payable recipient = payable(makeAddr("aliceWithdrawal"));
        bytes32[] memory proof = _merkleProof(leaves, 0);

        // ECDSA.recover with an invalid-length signature reverts inside
        // OpenZeppelin with its own error, not our InvalidSignature. Any
        // revert is acceptable here -- the test just asserts the call fails.
        vm.expectRevert();
        vm.prank(relayer);
        claim.claimTo(alice.index, alice.account, recipient, alice.amount, proof, "");
    }

    // -------- replay rejection (digest binds every field) --------

    function test_RevertWhen_Delegated_ReplayAcrossRecipient() public {
        Leaf memory alice = entries[0];
        address payable signedRecipient = payable(makeAddr("aliceWithdrawal"));
        address payable replayRecipient = payable(makeAddr("attackerRecipient"));
        bytes32[] memory proof = _merkleProof(leaves, 0);

        bytes memory sig =
            _sign(ALICE_PK, alice.index, alice.account, signedRecipient, alice.amount);

        // Same sig, different recipient -> digest changes -> recover != alice.
        vm.expectRevert(TorusMigrationClaim.InvalidSignature.selector);
        vm.prank(relayer);
        claim.claimTo(alice.index, alice.account, replayRecipient, alice.amount, proof, sig);
    }

    function test_RevertWhen_Delegated_ReplayAcrossAmount() public {
        Leaf memory alice = entries[0];
        address payable recipient = payable(makeAddr("aliceWithdrawal"));
        bytes32[] memory proof = _merkleProof(leaves, 0);

        bytes memory sig = _sign(ALICE_PK, alice.index, alice.account, recipient, alice.amount);

        // Same sig, different amount -> digest changes. Note: the proof
        // would also fail, but the signature check fires first when
        // msg.sender != account.
        vm.expectRevert(TorusMigrationClaim.InvalidSignature.selector);
        vm.prank(relayer);
        claim.claimTo(alice.index, alice.account, recipient, alice.amount - 1, proof, sig);
    }

    function test_RevertWhen_Delegated_ReplayAcrossIndex() public {
        // Alice signs index=0, attacker re-submits the same sig with index=1
        // (bob's index). Both signature recovery and the Merkle proof would
        // fail -- signature fires first.
        Leaf memory alice = entries[0];
        address payable recipient = payable(makeAddr("aliceWithdrawal"));
        bytes32[] memory proof = _merkleProof(leaves, 0);
        bytes memory sig = _sign(ALICE_PK, alice.index, alice.account, recipient, alice.amount);

        vm.expectRevert(TorusMigrationClaim.InvalidSignature.selector);
        vm.prank(relayer);
        claim.claimTo(1, alice.account, recipient, alice.amount, proof, sig);
    }

    // -------- chain-id and verifying-contract binding --------

    function test_RevertWhen_Delegated_ReplayAcrossChainId() public {
        Leaf memory alice = entries[0];
        address payable recipient = payable(makeAddr("aliceWithdrawal"));
        bytes32[] memory proof = _merkleProof(leaves, 0);

        // Sign under the current chainId.
        bytes memory sig = _sign(ALICE_PK, alice.index, alice.account, recipient, alice.amount);

        // Move to a different chainId; the contract's domainSeparator()
        // now hashes a different chainId, so the digest -- and therefore
        // the recovered signer -- changes.
        vm.chainId(block.chainid + 1);

        vm.expectRevert(TorusMigrationClaim.InvalidSignature.selector);
        vm.prank(relayer);
        claim.claimTo(alice.index, alice.account, recipient, alice.amount, proof, sig);
    }

    function test_RevertWhen_Delegated_ReplayAcrossVerifyingContract() public {
        Leaf memory alice = entries[0];
        address payable recipient = payable(makeAddr("aliceWithdrawal"));
        bytes32[] memory proof = _merkleProof(leaves, 0);

        // Signature for the deployed `claim`.
        bytes memory sig = _sign(ALICE_PK, alice.index, alice.account, recipient, alice.amount);

        // A second instance with the same root -- different `address(this)`
        // gives a different domain separator -> same sig must not work.
        TorusMigrationClaim other = _deployFunded(root, FUNDING);

        vm.expectRevert(TorusMigrationClaim.InvalidSignature.selector);
        vm.prank(relayer);
        other.claimTo(alice.index, alice.account, recipient, alice.amount, proof, sig);
    }

    // -------- self-sender path skips signature check --------

    function test_ClaimTo_SelfSender_IgnoresSignature() public {
        // When msg.sender == account, the signature param is unused; even
        // a junk signature must not block the claim.
        Leaf memory alice = entries[0];
        address payable recipient = payable(makeAddr("aliceWithdrawal"));
        bytes32[] memory proof = _merkleProof(leaves, 0);
        bytes memory junkSig = abi.encodePacked(bytes32(uint256(1)), bytes32(uint256(2)), uint8(27));

        vm.prank(alice.account);
        claim.claimTo(alice.index, alice.account, recipient, alice.amount, proof, junkSig);

        assertEq(recipient.balance, alice.amount, "self-claim did not transfer");
    }
}
