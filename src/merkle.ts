// Merkle claim tree -- a faithful 1:1 port of the claim contract's builder
// (migration/bridge-2026-05/claim/lib/merkle.js), kept byte-identical so the
// root `verify` recomputes equals the root the deploy pins (CLAIM_EXPECTED_
// MERKLE_ROOT) and the contract enforces. Per the #2 decision this is a separate
// implementation anchored by a test asserting recomputed == pinned root; any
// drift from the claim builder here would validate against a root nobody
// deployed, so this file must track claim/lib/merkle.js exactly.
//
// Leaf = keccak256(keccak256(abi.encode(uint256 index, address account,
// uint256 amount))) -- the OpenZeppelin double-hash; rows are sorted by
// lowercased account and indexed by position; levels use sorted (commutative)
// pairs with odd nodes promoted.

import { ethers } from "ethers";

export const DEFAULT_DECIMALS = 18;

export const LEAF_ENCODING =
  "keccak256(bytes.concat(keccak256(abi.encode(uint256 index,address account,uint256 amount))))";

export interface ClaimRowInput {
  address?: string;
  account?: string;
  amount?: string | number;
  amountRaw?: string;
}

export interface NormalizedClaim {
  index: number;
  account: string;
  amount: bigint;
}

export interface ClaimProof {
  index: number;
  account: string;
  amount: string;
  amountRaw: string;
  leaf: string;
  proof: string[];
}

export interface ClaimTree {
  merkleRoot: string;
  totalAllocation: bigint;
  claims: ClaimProof[];
}

function parseAmount(row: ClaimRowInput, decimals: number): bigint {
  if (row.amountRaw !== undefined) {
    const amount = BigInt(row.amountRaw);
    if (amount <= 0n) {
      throw new Error(`amountRaw must be positive for ${row.address || row.account}`);
    }
    return amount;
  }

  if (row.amount === undefined) {
    throw new Error(`missing amount for ${row.address || row.account}`);
  }

  const amount = ethers.parseUnits(String(row.amount), decimals);
  if (amount <= 0n) {
    throw new Error(`amount must be positive for ${row.address || row.account}`);
  }
  return amount;
}

export function normalizeRows(
  rows: ClaimRowInput[],
  decimals: number = DEFAULT_DECIMALS,
): NormalizedClaim[] {
  if (!Array.isArray(rows) || rows.length === 0) {
    throw new Error("migration JSON must be a non-empty array");
  }

  const seen = new Set<string>();
  const normalized = rows.map((row) => {
    const rawAddress = row.account || row.address;
    if (!rawAddress || !ethers.isAddress(rawAddress)) {
      throw new Error(`invalid account address: ${rawAddress}`);
    }

    const account = ethers.getAddress(rawAddress);
    if (account === ethers.ZeroAddress) {
      throw new Error("account must not be the zero address");
    }
    const key = account.toLowerCase();
    if (seen.has(key)) {
      throw new Error(`duplicate account: ${account}`);
    }
    seen.add(key);

    return { account, amount: parseAmount(row, decimals) };
  });

  normalized.sort((a, b) => a.account.toLowerCase().localeCompare(b.account.toLowerCase()));
  return normalized.map((row, index) => ({ index, account: row.account, amount: row.amount }));
}

export function leafHash(index: number, account: string, amount: bigint): string {
  const inner = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(
      ["uint256", "address", "uint256"],
      [index, account, amount],
    ),
  );
  return ethers.keccak256(ethers.solidityPacked(["bytes32"], [inner]));
}

export function hashPair(a: string, b: string): string {
  const left = a.toLowerCase() <= b.toLowerCase() ? a : b;
  const right = a.toLowerCase() <= b.toLowerCase() ? b : a;
  return ethers.keccak256(ethers.concat([left, right]));
}

function buildLevels(leaves: string[]): string[][] {
  if (leaves.length === 0) {
    throw new Error("cannot build a Merkle tree without leaves");
  }

  const levels: string[][] = [leaves];
  let current = leaves;
  while (current.length > 1) {
    const next: string[] = [];
    for (let i = 0; i < current.length; i += 2) {
      const a = current[i];
      const b = current[i + 1];
      if (a === undefined) {
        throw new Error("merkle level index out of range");
      }
      if (b === undefined) {
        next.push(a); // odd node promoted unchanged
      } else {
        next.push(hashPair(a, b));
      }
    }
    levels.push(next);
    current = next;
  }

  return levels;
}

function getProof(levels: string[][], leafIndex: number): string[] {
  const proof: string[] = [];
  let index = leafIndex;

  for (let levelIndex = 0; levelIndex < levels.length - 1; levelIndex += 1) {
    const level = levels[levelIndex];
    if (!level) {
      throw new Error("merkle level missing");
    }
    const pairIndex = index ^ 1;
    const sibling = level[pairIndex];
    if (pairIndex < level.length && sibling !== undefined) {
      proof.push(sibling);
    }
    index = Math.floor(index / 2);
  }

  return proof;
}

export function buildClaimTree(
  rows: ClaimRowInput[],
  decimals: number = DEFAULT_DECIMALS,
): ClaimTree {
  const claims = normalizeRows(rows, decimals);
  const leaves = claims.map((claim) => leafHash(claim.index, claim.account, claim.amount));
  const levels = buildLevels(leaves);
  const top = levels[levels.length - 1];
  if (!top || top.length !== 1 || top[0] === undefined) {
    throw new Error("merkle build did not converge to a single root");
  }
  const merkleRoot = top[0];
  const totalAllocation = claims.reduce((total, claim) => total + claim.amount, 0n);

  return {
    merkleRoot,
    totalAllocation,
    claims: claims.map((claim, position) => {
      const leaf = leaves[position];
      if (leaf === undefined) {
        throw new Error("missing leaf");
      }
      return {
        index: claim.index,
        account: claim.account,
        amount: ethers.formatUnits(claim.amount, decimals),
        amountRaw: claim.amount.toString(),
        leaf,
        proof: getProof(levels, position),
      };
    }),
  };
}
