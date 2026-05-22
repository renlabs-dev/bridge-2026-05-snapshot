// SPDX-License-Identifier: MIT
pragma solidity ^0.8.24;

import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {MerkleProof} from "@openzeppelin/contracts/utils/cryptography/MerkleProof.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";

/**
 * @title TorusMigrationClaim
 * @notice Native TORUS Merkle claim contract for the TorusEVM migration path.
 *
 * The reviewed migration JSON is committed off-chain as a Merkle root. Each
 * claimant proves `(index, account, amount)`, then receives native TORUS from
 * this contract. The contract has no admin, no mutable root, no pause, and
 * no sweep path.
 */
contract TorusMigrationClaim is ReentrancyGuard {
    bytes32 private constant EIP712_DOMAIN_TYPEHASH = keccak256(
        "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
    );
    bytes32 private constant NAME_HASH = keccak256("TorusMigrationClaim");
    bytes32 private constant VERSION_HASH = keccak256("1");

    bytes32 public constant CLAIM_TYPEHASH =
        keccak256("Claim(uint256 index,address account,address recipient,uint256 amount)");

    bytes32 public immutable merkleRoot;

    uint256 public totalClaimed;

    mapping(uint256 wordIndex => uint256 claimedWord) private claimedBitMap;

    event Claimed(
        uint256 indexed index, address indexed account, address indexed recipient, uint256 amount
    );
    event Funded(address indexed sender, uint256 amount);

    error ZeroMerkleRoot();
    error ZeroAddress();
    error ZeroAmount();
    error AlreadyClaimed(uint256 index);
    error InvalidProof();
    error InvalidSignature();
    error InsufficientContractBalance(uint256 requestedAmount, uint256 contractBalance);
    error NativeTransferFailed(address recipient, uint256 amount);

    constructor(bytes32 merkleRoot_) {
        if (merkleRoot_ == bytes32(0)) {
            revert ZeroMerkleRoot();
        }

        merkleRoot = merkleRoot_;
    }

    receive() external payable {
        emit Funded(msg.sender, msg.value);
    }

    /**
     * @notice Claims native TORUS for `account` and sends it to `recipient`.
     * @dev If `msg.sender != account`, `signature` must be an EIP-712
     * authorization by `account` over `(index, account, recipient, amount)`.
     */
    function claimTo(
        uint256 index,
        address account,
        address payable recipient,
        uint256 amount,
        bytes32[] calldata proof,
        bytes calldata signature
    ) external {
        if (msg.sender != account) {
            bytes32 digest = claimDigest(index, account, recipient, amount);
            if (ECDSA.recover(digest, signature) != account) {
                revert InvalidSignature();
            }
        }

        _claim(index, account, recipient, amount, proof);
    }

    function isClaimed(uint256 index) public view returns (bool) {
        uint256 wordIndex = index >> 8;
        uint256 bitIndex = index & 0xff;
        uint256 word = claimedBitMap[wordIndex];
        uint256 mask = 1 << bitIndex;
        return word & mask == mask;
    }

    function claimable(uint256 index, address account, uint256 amount, bytes32[] calldata proof)
        external
        view
        returns (bool)
    {
        return !isClaimed(index)
            && MerkleProof.verifyCalldata(proof, merkleRoot, leafHash(index, account, amount));
    }

    function claimDigest(uint256 index, address account, address recipient, uint256 amount)
        public
        view
        returns (bytes32)
    {
        return keccak256(
            abi.encodePacked(
                "\x19\x01",
                domainSeparator(),
                keccak256(abi.encode(CLAIM_TYPEHASH, index, account, recipient, amount))
            )
        );
    }

    function domainSeparator() public view returns (bytes32) {
        return keccak256(
            abi.encode(
                EIP712_DOMAIN_TYPEHASH, NAME_HASH, VERSION_HASH, block.chainid, address(this)
            )
        );
    }

    function leafHash(uint256 index, address account, uint256 amount)
        public
        pure
        returns (bytes32)
    {
        return keccak256(bytes.concat(keccak256(abi.encode(index, account, amount))));
    }

    function _claim(
        uint256 index,
        address account,
        address payable recipient,
        uint256 amount,
        bytes32[] calldata proof
    ) private nonReentrant {
        if (account == address(0) || recipient == address(0)) {
            revert ZeroAddress();
        }
        if (amount == 0) {
            revert ZeroAmount();
        }
        if (isClaimed(index)) {
            revert AlreadyClaimed(index);
        }
        if (!MerkleProof.verifyCalldata(proof, merkleRoot, leafHash(index, account, amount))) {
            revert InvalidProof();
        }

        uint256 contractBalance = address(this).balance;
        if (contractBalance < amount) {
            revert InsufficientContractBalance(amount, contractBalance);
        }

        _setClaimed(index);
        totalClaimed += amount;

        (bool success,) = recipient.call{value: amount}("");
        if (!success) {
            revert NativeTransferFailed(recipient, amount);
        }

        emit Claimed(index, account, recipient, amount);
    }

    function _setClaimed(uint256 index) private {
        uint256 wordIndex = index >> 8;
        uint256 bitIndex = index & 0xff;
        claimedBitMap[wordIndex] = claimedBitMap[wordIndex] | (1 << bitIndex);
    }
}
