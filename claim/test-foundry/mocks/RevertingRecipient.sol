// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

/// @notice Recipient whose receive() reverts. Used to exercise
/// `NativeTransferFailed` in `TorusMigrationClaim._claim`.
contract RevertingRecipient {
    error RecipientRevert();

    receive() external payable {
        revert RecipientRevert();
    }
}
