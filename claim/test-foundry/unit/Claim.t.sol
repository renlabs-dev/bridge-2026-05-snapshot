// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TorusMigrationClaim} from "../../contracts/TorusMigrationClaim.sol";
import {ClaimTestBase} from "../base/ClaimTestBase.sol";
import {RevertingRecipient} from "../mocks/RevertingRecipient.sol";

contract ClaimTest is ClaimTestBase {
    TorusMigrationClaim internal claim;
    Leaf[] internal entries;
    bytes32[] internal leaves;
    bytes32 internal root;

    uint256 internal constant FUNDING = 100 ether;

    event Claimed(
        uint256 indexed index, address indexed account, address indexed recipient, uint256 amount
    );

    function setUp() public {
        Leaf[] memory built = _defaultLeaves();
        for (uint256 i = 0; i < built.length; i++) {
            entries.push(built[i]);
        }
        leaves = _leavesFor(built);
        root = _merkleRoot(leaves);
        claim = _deployFunded(root, FUNDING);
    }

    // -------- happy path --------

    function test_ClaimTo_Self_TransfersNativeAndMarksClaimed() public {
        Leaf memory alice = entries[0];
        address payable recipient = payable(alice.account);
        bytes32[] memory proof = _merkleProof(leaves, 0);

        uint256 balanceBefore = recipient.balance;

        vm.prank(alice.account);
        claim.claimTo(alice.index, alice.account, recipient, alice.amount, proof, "");

        assertEq(recipient.balance - balanceBefore, alice.amount, "recipient delta != amount");
        assertTrue(claim.isClaimed(alice.index), "index not marked claimed");
        assertEq(claim.totalClaimed(), alice.amount, "totalClaimed not updated");
    }

    function test_ClaimTo_Self_EmitsClaimed() public {
        Leaf memory alice = entries[0];
        address payable recipient = payable(makeAddr("aliceRecipient"));
        bytes32[] memory proof = _merkleProof(leaves, 0);

        vm.expectEmit(true, true, true, true, address(claim));
        emit Claimed(alice.index, alice.account, recipient, alice.amount);

        vm.prank(alice.account);
        claim.claimTo(alice.index, alice.account, recipient, alice.amount, proof, "");
    }

    function test_ClaimTo_Self_RoutesToDifferentRecipient() public {
        Leaf memory bob = entries[1];
        address payable recipient = payable(makeAddr("bobRecipient"));
        bytes32[] memory proof = _merkleProof(leaves, 1);

        vm.prank(bob.account);
        claim.claimTo(bob.index, bob.account, recipient, bob.amount, proof, "");

        assertEq(recipient.balance, bob.amount, "recipient did not receive amount");
        assertEq(bob.account.balance, 0, "account unexpectedly funded");
    }

    function test_ClaimTo_AccumulatesTotalClaimedAcrossLeaves() public {
        for (uint256 i = 0; i < entries.length; i++) {
            Leaf memory e = entries[i];
            bytes32[] memory proof = _merkleProof(leaves, i);
            vm.prank(e.account);
            claim.claimTo(e.index, e.account, payable(e.account), e.amount, proof, "");
        }
        uint256 expected = entries[0].amount + entries[1].amount + entries[2].amount;
        assertEq(claim.totalClaimed(), expected, "totalClaimed != sum of amounts");
    }

    // -------- revert paths --------

    function test_RevertWhen_ClaimTo_AlreadyClaimed() public {
        Leaf memory alice = entries[0];
        bytes32[] memory proof = _merkleProof(leaves, 0);

        vm.prank(alice.account);
        claim.claimTo(alice.index, alice.account, payable(alice.account), alice.amount, proof, "");

        vm.expectRevert(
            abi.encodeWithSelector(TorusMigrationClaim.AlreadyClaimed.selector, alice.index)
        );
        vm.prank(alice.account);
        claim.claimTo(alice.index, alice.account, payable(alice.account), alice.amount, proof, "");
    }

    function test_RevertWhen_ClaimTo_InvalidProof_WrongAmount() public {
        Leaf memory alice = entries[0];
        bytes32[] memory proof = _merkleProof(leaves, 0);

        vm.expectRevert(TorusMigrationClaim.InvalidProof.selector);
        vm.prank(alice.account);
        claim.claimTo(
            alice.index, alice.account, payable(alice.account), alice.amount + 1, proof, ""
        );
    }

    function test_RevertWhen_ClaimTo_InvalidProof_WrongAccount() public {
        Leaf memory alice = entries[0];
        address wrongAccount = makeAddr("notAlice");
        bytes32[] memory proof = _merkleProof(leaves, 0);

        vm.expectRevert(TorusMigrationClaim.InvalidProof.selector);
        vm.prank(wrongAccount);
        claim.claimTo(alice.index, wrongAccount, payable(wrongAccount), alice.amount, proof, "");
    }

    function test_RevertWhen_ClaimTo_InvalidProof_WrongIndex() public {
        Leaf memory alice = entries[0];
        bytes32[] memory proof = _merkleProof(leaves, 0);

        vm.expectRevert(TorusMigrationClaim.InvalidProof.selector);
        vm.prank(alice.account);
        claim.claimTo(
            alice.index + 5, alice.account, payable(alice.account), alice.amount, proof, ""
        );
    }

    function test_RevertWhen_ClaimTo_InvalidProof_MutatedProof() public {
        Leaf memory alice = entries[0];
        bytes32[] memory proof = _merkleProof(leaves, 0);
        proof[0] = bytes32(uint256(proof[0]) ^ 1);

        vm.expectRevert(TorusMigrationClaim.InvalidProof.selector);
        vm.prank(alice.account);
        claim.claimTo(alice.index, alice.account, payable(alice.account), alice.amount, proof, "");
    }

    function test_RevertWhen_ClaimTo_ZeroAmount() public {
        Leaf memory alice = entries[0];
        bytes32[] memory proof = _merkleProof(leaves, 0);

        vm.expectRevert(TorusMigrationClaim.ZeroAmount.selector);
        vm.prank(alice.account);
        claim.claimTo(alice.index, alice.account, payable(alice.account), 0, proof, "");
    }

    function test_RevertWhen_ClaimTo_ZeroRecipient() public {
        Leaf memory alice = entries[0];
        bytes32[] memory proof = _merkleProof(leaves, 0);

        vm.expectRevert(TorusMigrationClaim.ZeroAddress.selector);
        vm.prank(alice.account);
        claim.claimTo(alice.index, alice.account, payable(address(0)), alice.amount, proof, "");
    }

    function test_RevertWhen_ClaimTo_ZeroAccount() public {
        // Sender must equal `account` to skip signature verification; with
        // account == address(0) the EOA pranked as address(0) reaches the
        // ZeroAddress check inside `_claim`.
        Leaf memory alice = entries[0];
        bytes32[] memory proof = _merkleProof(leaves, 0);

        vm.expectRevert(TorusMigrationClaim.ZeroAddress.selector);
        vm.prank(address(0));
        claim.claimTo(alice.index, address(0), payable(alice.account), alice.amount, proof, "");
    }

    function test_RevertWhen_ClaimTo_InsufficientContractBalance() public {
        // Deploy a separate, unfunded claim with the same root.
        TorusMigrationClaim emptyClaim = _deploy(root);
        Leaf memory alice = entries[0];
        bytes32[] memory proof = _merkleProof(leaves, 0);

        vm.expectRevert(
            abi.encodeWithSelector(
                TorusMigrationClaim.InsufficientContractBalance.selector, alice.amount, 0
            )
        );
        vm.prank(alice.account);
        emptyClaim.claimTo(
            alice.index, alice.account, payable(alice.account), alice.amount, proof, ""
        );
    }

    function test_RevertWhen_ClaimTo_NativeTransferFailed() public {
        RevertingRecipient bad = new RevertingRecipient();

        // Build a fresh tree where the recipient (== account in self-claim
        // mode) reverts on receive. We make `bad` the leaf account too.
        Leaf[] memory built = new Leaf[](2);
        built[0] = Leaf({index: 0, account: address(bad), amount: 1 ether});
        built[1] = Leaf({index: 1, account: makeAddr("other"), amount: 2 ether});
        bytes32[] memory ls = _leavesFor(built);
        bytes32 r = _merkleRoot(ls);
        TorusMigrationClaim c = _deployFunded(r, 5 ether);

        bytes32[] memory proof = _merkleProof(ls, 0);

        vm.expectRevert(
            abi.encodeWithSelector(
                TorusMigrationClaim.NativeTransferFailed.selector, address(bad), 1 ether
            )
        );
        vm.prank(address(bad));
        c.claimTo(0, address(bad), payable(address(bad)), 1 ether, proof, "");
    }
}
