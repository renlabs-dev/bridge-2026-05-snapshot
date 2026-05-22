// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {TorusMigrationClaim} from "../../contracts/TorusMigrationClaim.sol";

/// @notice Action driver for the invariant runner. Guards every action
/// against the current state so no call reverts -- the invariant profile
/// uses `fail_on_revert = true`.
contract ClaimHandler is Test {
    struct Entry {
        uint256 pk;
        address account;
        uint256 index;
        uint256 amount;
    }

    TorusMigrationClaim public claim;
    Entry[] internal _entries;
    bytes32[][] internal _proofs;
    address[] internal _recipients;

    address public relayer;

    // Ghost state -- mirrors what the contract should have done.
    uint256 public ghostTotalPaid;
    uint256 public ghostTotalFunded;
    mapping(uint256 => bool) public ghostClaimed;
    mapping(uint256 => address) public ghostRecipient;

    constructor(
        TorusMigrationClaim claim_,
        Entry[] memory entries_,
        bytes32[][] memory proofs_,
        address[] memory recipients_
    ) {
        claim = claim_;
        relayer = makeAddr("invariantRelayer");

        for (uint256 i = 0; i < entries_.length; i++) {
            _entries.push(entries_[i]);
            _proofs.push(proofs_[i]);
        }
        for (uint256 i = 0; i < recipients_.length; i++) {
            _recipients.push(recipients_[i]);
        }
    }

    receive() external payable {}

    function entriesLength() external view returns (uint256) {
        return _entries.length;
    }

    function entryAt(uint256 i) external view returns (Entry memory) {
        return _entries[i];
    }

    function _pickLeaf(uint256 seed) internal view returns (uint256) {
        return seed % _entries.length;
    }

    function _pickRecipient(uint256 seed, address fallbackAcct) internal view returns (address) {
        if (_recipients.length == 0) return fallbackAcct;
        return _recipients[seed % _recipients.length];
    }

    function claimSelf(uint256 leafSeed) external {
        uint256 i = _pickLeaf(leafSeed);
        Entry memory e = _entries[i];
        if (ghostClaimed[e.index]) return;
        if (address(claim).balance < e.amount) return;

        vm.prank(e.account);
        claim.claimTo(e.index, e.account, payable(e.account), e.amount, _proofs[i], "");

        ghostClaimed[e.index] = true;
        ghostRecipient[e.index] = e.account;
        ghostTotalPaid += e.amount;
    }

    function claimDelegated(uint256 leafSeed, uint256 recipientSeed) external {
        uint256 i = _pickLeaf(leafSeed);
        Entry memory e = _entries[i];
        if (ghostClaimed[e.index]) return;
        if (address(claim).balance < e.amount) return;

        address recipient = _pickRecipient(recipientSeed, e.account);
        bytes32 digest = claim.claimDigest(e.index, e.account, recipient, e.amount);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(e.pk, digest);
        bytes memory sig = abi.encodePacked(r, s, v);

        vm.prank(relayer);
        claim.claimTo(e.index, e.account, payable(recipient), e.amount, _proofs[i], sig);

        ghostClaimed[e.index] = true;
        ghostRecipient[e.index] = recipient;
        ghostTotalPaid += e.amount;
    }

    function fund(uint96 amountSeed) external {
        uint256 amount = uint256(amountSeed);
        if (amount == 0) return;
        vm.deal(address(this), amount);
        (bool ok,) = address(claim).call{value: amount}("");
        if (!ok) return;
        ghostTotalFunded += amount;
    }
}
