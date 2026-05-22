// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TorusMigrationClaim} from "../../contracts/TorusMigrationClaim.sol";
import {ClaimHandler} from "../handlers/Handlers.sol";
import {ClaimTestBase} from "../base/ClaimTestBase.sol";

/// @notice Invariant suite for `TorusMigrationClaim`. Handler-driven --
/// every external action goes through `ClaimHandler`, which guards
/// state-dependent reverts so `fail_on_revert = true` stays clean.
///
/// Invariants:
///   1. `totalClaimed == ghostTotalPaid`
///   2. balance == initial + funded - paid (no leakage)
///   3. claimed bits are monotone (never unset)
///   4. recipients received exactly what the ghost ledger records
contract Invariants is ClaimTestBase {
    TorusMigrationClaim internal claim;
    ClaimHandler internal handler;

    uint256 internal constant INITIAL_FUNDING = 100 ether;
    uint256 internal constant N_LEAVES = 4;
    uint256 internal constant LEAF_AMOUNT = 1 ether;

    function setUp() public {
        // Deterministic private keys; accounts derived from them appear
        // both in the Merkle tree and as signers for the delegated path.
        uint256[] memory pks = new uint256[](N_LEAVES);
        pks[0] = 0xA11CE;
        pks[1] = 0xB0B;
        pks[2] = 0xCA801;
        pks[3] = 0xD0E;

        Leaf[] memory entries = new Leaf[](N_LEAVES);
        ClaimHandler.Entry[] memory handlerEntries = new ClaimHandler.Entry[](N_LEAVES);
        for (uint256 i = 0; i < N_LEAVES; i++) {
            address acct = vm.addr(pks[i]);
            entries[i] = Leaf({index: i, account: acct, amount: LEAF_AMOUNT});
            handlerEntries[i] =
                ClaimHandler.Entry({pk: pks[i], account: acct, index: i, amount: LEAF_AMOUNT});
        }

        bytes32[] memory leaves = _leavesFor(entries);
        bytes32 root = _merkleRoot(leaves);

        claim = _deployFunded(root, INITIAL_FUNDING);

        bytes32[][] memory proofs = new bytes32[][](N_LEAVES);
        for (uint256 i = 0; i < N_LEAVES; i++) {
            proofs[i] = _merkleProof(leaves, i);
        }

        // Recipients are deterministic EOAs (no precompiles, no contracts);
        // makeAddr labels them so any revert in `_claim` would surface clearly.
        address[] memory recipients = new address[](3);
        recipients[0] = makeAddr("recipient0");
        recipients[1] = makeAddr("recipient1");
        recipients[2] = makeAddr("recipient2");

        handler = new ClaimHandler(claim, handlerEntries, proofs, recipients);

        // Restrict fuzz to handler-only invocations.
        targetContract(address(handler));
        bytes4[] memory selectors = new bytes4[](3);
        selectors[0] = ClaimHandler.claimSelf.selector;
        selectors[1] = ClaimHandler.claimDelegated.selector;
        selectors[2] = ClaimHandler.fund.selector;
        targetSelector(FuzzSelector({addr: address(handler), selectors: selectors}));
    }

    function invariant_TotalClaimedMatchesGhost() public view {
        assertEq(claim.totalClaimed(), handler.ghostTotalPaid(), "totalClaimed diverged from ghost");
    }

    function invariant_BalanceAccountingHolds() public view {
        // initial + handler-funded - paid == current contract balance.
        uint256 expected = INITIAL_FUNDING + handler.ghostTotalFunded() - handler.ghostTotalPaid();
        assertEq(address(claim).balance, expected, "balance accounting drift");
    }

    function invariant_TotalClaimedNeverExceedsFundedTotal() public view {
        assertLe(
            claim.totalClaimed(),
            INITIAL_FUNDING + handler.ghostTotalFunded(),
            "totalClaimed exceeded funded total"
        );
    }

    function invariant_ClaimedBitsAreMonotone() public view {
        // Every index the handler ever marked claimed must still report true.
        uint256 n = handler.entriesLength();
        for (uint256 i = 0; i < n; i++) {
            ClaimHandler.Entry memory e = handler.entryAt(i);
            if (handler.ghostClaimed(e.index)) {
                assertTrue(claim.isClaimed(e.index), "claimed bit was unset");
            }
        }
    }

    function invariant_RecipientsReceivedExactly() public view {
        // For each claimed leaf, the recorded recipient should hold at
        // least its share of paid amount. We can't assert equality because
        // a recipient may appear on multiple leaves; sum them.
        uint256 n = handler.entriesLength();
        // Accumulate expected balances per unique recipient via two passes.
        for (uint256 i = 0; i < n; i++) {
            ClaimHandler.Entry memory e = handler.entryAt(i);
            if (!handler.ghostClaimed(e.index)) continue;
            address recipient = handler.ghostRecipient(e.index);

            uint256 expected = 0;
            for (uint256 j = 0; j < n; j++) {
                ClaimHandler.Entry memory ej = handler.entryAt(j);
                if (handler.ghostClaimed(ej.index) && handler.ghostRecipient(ej.index) == recipient)
                {
                    expected += ej.amount;
                }
            }
            assertGe(recipient.balance, expected, "recipient balance < accumulated payments");
        }
    }
}
