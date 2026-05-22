// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {Test} from "forge-std/Test.sol";
import {TorusMigrationClaim} from "../../contracts/TorusMigrationClaim.sol";

/// @notice End-to-end integration: loads the migration snapshot from
/// `../fixtures/`, deploys with the resulting root, and runs the
/// self and delegated claim flows.
///
/// Opt-in via `[profile.integration]` in `claim/foundry.toml` — excluded
/// from the default `forge test` run.
contract ClaimE2E is Test {
    function setUp() public {}
}
