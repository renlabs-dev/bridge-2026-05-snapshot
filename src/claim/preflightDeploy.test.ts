// Unit tests for the network-free pieces of the write-side reproduction
// (preflight + the guarded deploy share deployArtifact.ts). These assert the
// root-pin gate, the init-code construction, and the root-mismatch guard without
// touching an RPC -- the gas/balance/tx paths are deliberately left out of the
// unit test (they need a live chain), matching how the repo treats check-deployed.
import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ethers } from "ethers";
import { sha256File } from "../digest.ts";
import { buildClaimTree } from "../merkle.ts";
import { strip0x } from "./bytecode.ts";
import {
  buildInitCode,
  type ForgeArtifact,
  readForgeArtifact,
  requireArtifactPin,
  resolvePinnedArtifact,
} from "./deployArtifact.ts";

// Fixture migration JSON (three rows) and the root it produces.
const ROWS = [
  { address: "0x1111111111111111111111111111111111111111", amountRaw: "100" },
  { address: "0x2222222222222222222222222222222222222222", amountRaw: "200" },
  { address: "0x3333333333333333333333333333333333333333", amountRaw: "300" },
];
const FIXTURE_ROOT = buildClaimTree(ROWS).merkleRoot;

// Fixture forge artifact: only the shape readForgeArtifact / buildInitCode use.
// `bytecode.object` is an arbitrary stand-in creation code -- the test asserts
// the init-code *construction*, not real bytecode.
const FIXTURE_ARTIFACT: ForgeArtifact = {
  bytecode: { object: "0x6080604052deadbeef" },
};

let tmpDir: string;
let migrationPath: string;
let artifactPath: string;
let savedRoot: string | undefined;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "preflight-test-"));
  migrationPath = path.join(tmpDir, "migration.json");
  artifactPath = path.join(tmpDir, "artifact.json");
  fs.writeFileSync(migrationPath, JSON.stringify(ROWS));
  fs.writeFileSync(artifactPath, JSON.stringify(FIXTURE_ARTIFACT));
  savedRoot = process.env.CLAIM_EXPECTED_MERKLE_ROOT;
  delete process.env.CLAIM_EXPECTED_MERKLE_ROOT;
});

afterEach(() => {
  if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  if (savedRoot === undefined) delete process.env.CLAIM_EXPECTED_MERKLE_ROOT;
  else process.env.CLAIM_EXPECTED_MERKLE_ROOT = savedRoot;
});

// (a) artifact-pin gate (root and/or source sha256)
test("requireArtifactPin throws without any pin", () => {
  expect(() => requireArtifactPin({})).toThrow(/artifact pin/);
});

test("requireArtifactPin throws on a malformed root pin", () => {
  expect(() => requireArtifactPin({ CLAIM_EXPECTED_MERKLE_ROOT: "0xdeadbeef" })).toThrow(
    /CLAIM_EXPECTED_MERKLE_ROOT/,
  );
});

test("requireArtifactPin throws on a malformed source-sha pin", () => {
  expect(() => requireArtifactPin({ CLAIM_EXPECTED_SOURCE_SHA256: "nothex" })).toThrow(
    /CLAIM_EXPECTED_SOURCE_SHA256/,
  );
});

test("requireArtifactPin accepts a root-only pin (lowercased)", () => {
  const upper = `0x${"AB".repeat(32)}`;
  expect(requireArtifactPin({ CLAIM_EXPECTED_MERKLE_ROOT: upper })).toEqual({
    expectedRoot: upper.toLowerCase(),
    expectedSha: null,
  });
});

test("requireArtifactPin accepts a sha-only pin (0x stripped, lowercased)", () => {
  const sha = "AB".repeat(32);
  expect(requireArtifactPin({ CLAIM_EXPECTED_SOURCE_SHA256: `0x${sha}` })).toEqual({
    expectedRoot: null,
    expectedSha: sha.toLowerCase(),
  });
});

// (b) init code = creation ++ abi.encode(["bytes32"], [root])
test("buildInitCode appends abi.encode([bytes32], [root]) to the creation code", () => {
  const artifact = readForgeArtifact(artifactPath);
  const creationCode = artifact.bytecode.object;
  const initCode = buildInitCode(creationCode, FIXTURE_ROOT);

  const encodedRoot = ethers.AbiCoder.defaultAbiCoder().encode(["bytes32"], [FIXTURE_ROOT]);
  expect(initCode).toBe(`0x${strip0x(creationCode)}${strip0x(encodedRoot)}`);
  // The constructor arg is exactly one 32-byte word appended after the creation code.
  expect(strip0x(initCode).length).toBe(strip0x(creationCode).length + 64);
  expect(strip0x(encodedRoot)).toBe(strip0x(FIXTURE_ROOT));
});

// (c) pin-match guards on resolve
test("resolvePinnedArtifact throws when the recomputed root != the root pin", () => {
  const wrongRoot = `0x${"11".repeat(32)}`;
  expect(() =>
    resolvePinnedArtifact(migrationPath, { CLAIM_EXPECTED_MERKLE_ROOT: wrongRoot }),
  ).toThrow(/Merkle root mismatch/);
});

test("resolvePinnedArtifact returns the tree + sha when the root pin matches", () => {
  const { tree, sourceSha256 } = resolvePinnedArtifact(migrationPath, {
    CLAIM_EXPECTED_MERKLE_ROOT: FIXTURE_ROOT,
  });
  expect(tree.merkleRoot).toBe(FIXTURE_ROOT);
  expect(tree.totalAllocation).toBe(600n);
  expect(tree.claims.length).toBe(3);
  expect(sourceSha256).toBe(sha256File(migrationPath));
});

test("resolvePinnedArtifact throws when the source sha != the sha pin", () => {
  expect(() =>
    resolvePinnedArtifact(migrationPath, { CLAIM_EXPECTED_SOURCE_SHA256: "00".repeat(32) }),
  ).toThrow(/Source SHA-256 mismatch/);
});

test("resolvePinnedArtifact accepts a sha-only pin and trusts the rebuilt root", () => {
  const { tree } = resolvePinnedArtifact(migrationPath, {
    CLAIM_EXPECTED_SOURCE_SHA256: sha256File(migrationPath),
  });
  expect(tree.merkleRoot).toBe(FIXTURE_ROOT);
});

test("resolvePinnedArtifact accepts both pins when both match", () => {
  const { tree } = resolvePinnedArtifact(migrationPath, {
    CLAIM_EXPECTED_MERKLE_ROOT: FIXTURE_ROOT,
    CLAIM_EXPECTED_SOURCE_SHA256: sha256File(migrationPath),
  });
  expect(tree.merkleRoot).toBe(FIXTURE_ROOT);
});

test("resolvePinnedArtifact throws when both pins set but the root mismatches", () => {
  expect(() =>
    resolvePinnedArtifact(migrationPath, {
      CLAIM_EXPECTED_MERKLE_ROOT: `0x${"11".repeat(32)}`,
      CLAIM_EXPECTED_SOURCE_SHA256: sha256File(migrationPath),
    }),
  ).toThrow(/Merkle root mismatch/);
});

// CLAIM_DECIMALS must drive the rebuilt tree -- otherwise a sha-only pin on an
// `amount`-based JSON could pass while the root is computed at the wrong scale.
test("resolvePinnedArtifact honours CLAIM_DECIMALS for amount-based rows", () => {
  const amountRows = [{ address: "0x1111111111111111111111111111111111111111", amount: "1" }];
  const amountPath = path.join(tmpDir, "amount.json");
  fs.writeFileSync(amountPath, JSON.stringify(amountRows));
  const sha = sha256File(amountPath);

  const d6 = resolvePinnedArtifact(amountPath, {
    CLAIM_EXPECTED_SOURCE_SHA256: sha,
    CLAIM_DECIMALS: "6",
  });
  const d18 = resolvePinnedArtifact(amountPath, {
    CLAIM_EXPECTED_SOURCE_SHA256: sha,
    CLAIM_DECIMALS: "18",
  });

  expect(d6.decimals).toBe(6);
  expect(d6.tree.totalAllocation).toBe(10n ** 6n);
  expect(d18.tree.totalAllocation).toBe(10n ** 18n);
  expect(d6.tree.merkleRoot).not.toBe(d18.tree.merkleRoot);
});

test("readForgeArtifact throws when the artifact is missing", () => {
  expect(() => readForgeArtifact(path.join(tmpDir, "nope.json"))).toThrow(/Missing forge artifact/);
});
