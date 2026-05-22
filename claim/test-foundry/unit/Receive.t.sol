// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {TorusMigrationClaim} from "../../contracts/TorusMigrationClaim.sol";
import {ClaimTestBase} from "../base/ClaimTestBase.sol";

contract ReceiveTest is ClaimTestBase {
    TorusMigrationClaim internal claim;

    bytes32 internal constant SAMPLE_ROOT = keccak256("receive-root");

    event Funded(address indexed sender, uint256 amount);

    function setUp() public {
        claim = new TorusMigrationClaim(SAMPLE_ROOT);
        vm.deal(funder, 10 ether);
    }

    function test_Receive_AcceptsNativeAndUpdatesBalance() public {
        uint256 contractBefore = address(claim).balance;

        vm.prank(funder);
        (bool ok,) = address(claim).call{value: 1 ether}("");
        assertTrue(ok, "funding call failed");

        assertEq(address(claim).balance - contractBefore, 1 ether, "contract balance mismatch");
    }

    function test_Receive_EmitsFunded() public {
        vm.expectEmit(true, false, false, true, address(claim));
        emit Funded(funder, 2 ether);

        vm.prank(funder);
        (bool ok,) = address(claim).call{value: 2 ether}("");
        assertTrue(ok, "funding call failed");
    }

    function test_Receive_AcceptsZeroValue() public {
        // No explicit guard against zero-value sends; Funded event fires with amount=0.
        vm.expectEmit(true, false, false, true, address(claim));
        emit Funded(funder, 0);

        vm.prank(funder);
        (bool ok,) = address(claim).call{value: 0}("");
        assertTrue(ok, "zero-value call failed");
        assertEq(address(claim).balance, 0, "contract gained balance from zero send");
    }

    function test_Receive_AcceptsMultipleDeposits() public {
        vm.startPrank(funder);
        (bool ok1,) = address(claim).call{value: 1 ether}("");
        assertTrue(ok1, "first funding call failed");
        (bool ok2,) = address(claim).call{value: 2.5 ether}("");
        assertTrue(ok2, "second funding call failed");
        vm.stopPrank();

        assertEq(address(claim).balance, 3.5 ether, "balance != sum of deposits");
    }

    function test_Receive_DoesNotAffectTotalClaimed() public {
        vm.prank(funder);
        (bool ok,) = address(claim).call{value: 5 ether}("");
        assertTrue(ok, "funding call failed");
        assertEq(claim.totalClaimed(), 0, "totalClaimed mutated by receive");
    }
}
