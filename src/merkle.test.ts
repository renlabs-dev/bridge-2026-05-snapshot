import { expect, test } from "bun:test";
import { ethers } from "ethers";
import { buildClaimTree, hashPair, leafHash, normalizeRows } from "./merkle.ts";

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const C = "0x3333333333333333333333333333333333333333";

// Reduce a leaf through its proof using the same commutative hash the contract
// uses; the result must equal the root.
function processProof(leaf: string, proof: string[]): string {
  return proof.reduce((acc, node) => hashPair(acc, node), leaf);
}

test("leafHash is the double-keccak of abi.encode(index, account, amount)", () => {
  const account = ethers.getAddress(A);
  const inner = ethers.keccak256(
    ethers.AbiCoder.defaultAbiCoder().encode(["uint256", "address", "uint256"], [0, account, 100n]),
  );
  expect(leafHash(0, account, 100n)).toBe(ethers.keccak256(inner));
});

test("normalizeRows sorts by lowercased account and indexes by position", () => {
  const rows = [
    { address: C, amountRaw: "3" },
    { address: A, amountRaw: "1" },
    { address: B, amountRaw: "2" },
  ];
  const norm = normalizeRows(rows);
  expect(norm.map((r) => r.account)).toEqual([
    ethers.getAddress(A),
    ethers.getAddress(B),
    ethers.getAddress(C),
  ]);
  expect(norm.map((r) => r.index)).toEqual([0, 1, 2]);
});

test("normalizeRows rejects zero address, duplicates, and bad amounts", () => {
  expect(() => normalizeRows([{ address: ethers.ZeroAddress, amountRaw: "1" }])).toThrow();
  expect(() =>
    normalizeRows([
      { address: A, amountRaw: "1" },
      { address: A.toUpperCase().replace("0X", "0x"), amountRaw: "2" },
    ]),
  ).toThrow("duplicate");
  expect(() => normalizeRows([{ address: "0x123", amountRaw: "1" }])).toThrow();
  expect(() => normalizeRows([{ address: A, amountRaw: "0" }])).toThrow("positive");
});

test("buildClaimTree is deterministic and every proof reduces to the root", () => {
  const rows = [
    { address: A, amountRaw: "100" },
    { address: B, amountRaw: "200" },
    { address: C, amountRaw: "300" },
  ];
  const t1 = buildClaimTree(rows);
  const t2 = buildClaimTree(rows);
  expect(t1.merkleRoot).toBe(t2.merkleRoot);
  expect(t1.merkleRoot).toMatch(/^0x[0-9a-f]{64}$/);
  expect(t1.totalAllocation).toBe(600n);
  for (const claim of t1.claims) {
    expect(processProof(claim.leaf, claim.proof)).toBe(t1.merkleRoot);
  }
});

test("amount (decimal string) and amountRaw (wei) produce the same root", () => {
  const viaAmount = buildClaimTree([
    { address: A, amount: "1.0" },
    { address: B, amount: "2.0" },
  ]);
  const viaRaw = buildClaimTree([
    { address: A, amountRaw: (10n ** 18n).toString() },
    { address: B, amountRaw: (2n * 10n ** 18n).toString() },
  ]);
  expect(viaAmount.merkleRoot).toBe(viaRaw.merkleRoot);
});
