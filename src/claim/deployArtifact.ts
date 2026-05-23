// Shared, network-free pieces for the write-side reproduction (preflight + the
// guarded deploy). The contract is already deployed and adminless; these helpers
// exist so the init code, the root pin gate, and the migration-JSON artifact can
// be re-derived from this repo's source and unit-tested without an RPC.
//
// Hardhat -> ethers v6 + forge-artifact mapping (see plans/write-side-port.md):
//   ethers.getContractFactory("TorusMigrationClaim").bytecode  -> read the forge
//       artifact JSON; `bytecode.object` is the creation code.
//   factory.getDeployTransaction(root).data                    -> creation code
//       with the ABI-encoded constructor arg (bytes32 root) appended = init code.
//
// CAVEAT (forge vs hardhat metadata): `creationCodeHash` / `initCodeHash`
// computed here from the forge artifact will NOT equal the values the original
// hardhat preflight printed at deploy time. The trailing CBOR metadata differs
// across compiler front-ends even at the same solc version -- this is exactly why
// bytecode.ts exists for the runtime comparison. These hashes are internally
// consistent (forge-build to forge-build) but are not a cross-toolchain match.
// For an auditor the load-bearing check is checkDeployment.ts's runtime
// code-section match (metadata-stripped); the hashes here are informational.
import fs from "node:fs";
import { ethers } from "ethers";
import { sha256File } from "../digest.ts";
import { buildClaimTree, type ClaimTree, DEFAULT_DECIMALS } from "../merkle.ts";
import { strip0x } from "./bytecode.ts";

// Artifact pins. The root is frozen at deploy with no admin recovery path, so the
// write-side refuses to act without a reviewed pin. Mirrors the original
// requireArtifactPin: CLAIM_EXPECTED_MERKLE_ROOT (0x + 64 hex) and/or
// CLAIM_EXPECTED_SOURCE_SHA256 (64 hex, optional 0x) -- at least one is required,
// any supplied must match.
export const ROOT_RE = /^0x[0-9a-fA-F]{64}$/;
export const SHA_RE = /^[0-9a-fA-F]{64}$/;

export interface ForgeArtifact {
  bytecode: { object: string };
}

export interface ArtifactPins {
  /** lowercased 0x + 64 hex, or null if unset */
  expectedRoot: string | null;
  /** lowercased 64 hex (no 0x), or null if unset */
  expectedSha: string | null;
}

/** Parse a non-negative integer env var (mirrors the original deployConfig.js
 * envInteger), falling back to `fallback` when unset/empty. */
export function envInteger(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const value = env[name];
  if (value === undefined || value === "") {
    return fallback;
  }
  if (!/^\d+$/.test(value)) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return Number(value);
}

/** Hard gate: read the artifact pins, requiring at least one of
 * CLAIM_EXPECTED_MERKLE_ROOT / CLAIM_EXPECTED_SOURCE_SHA256. Validates the shape
 * of any supplied pin; the value match happens in resolvePinnedArtifact. */
export function requireArtifactPin(env: NodeJS.ProcessEnv = process.env): ArtifactPins {
  const rawRoot = env.CLAIM_EXPECTED_MERKLE_ROOT;
  const rawSha = env.CLAIM_EXPECTED_SOURCE_SHA256;

  let expectedRoot: string | null = null;
  if (rawRoot) {
    if (!ROOT_RE.test(rawRoot)) {
      throw new Error("CLAIM_EXPECTED_MERKLE_ROOT must be exactly 0x + 64 hex");
    }
    expectedRoot = rawRoot.toLowerCase();
  }

  let expectedSha: string | null = null;
  if (rawSha) {
    const norm = strip0x(rawSha);
    if (!SHA_RE.test(norm)) {
      throw new Error("CLAIM_EXPECTED_SOURCE_SHA256 must be a 64-char hex SHA-256 digest");
    }
    expectedSha = norm.toLowerCase();
  }

  if (!expectedRoot && !expectedSha) {
    throw new Error(
      "Refusing to proceed without an artifact pin. Set CLAIM_EXPECTED_MERKLE_ROOT " +
        "and/or CLAIM_EXPECTED_SOURCE_SHA256 to the reviewed value(s) -- the root is " +
        "frozen at deploy with no recovery path.",
    );
  }

  return { expectedRoot, expectedSha };
}

/** init code = creation bytecode ++ abi.encode(["bytes32"], [root]). This is the
 * exact byte string the original `factory.getDeployTransaction(root).data`
 * produced (creation code with the constructor arg appended). */
export function buildInitCode(creationCode: string, root: string): string {
  const args = ethers.AbiCoder.defaultAbiCoder().encode(["bytes32"], [root]);
  return `0x${strip0x(creationCode)}${strip0x(args)}`;
}

export function readForgeArtifact(artifactPath: string): ForgeArtifact {
  if (!fs.existsSync(artifactPath)) {
    throw new Error(
      `Missing forge artifact ${artifactPath}. Run \`cd claim && forge build\` first.`,
    );
  }
  return JSON.parse(fs.readFileSync(artifactPath, "utf8")) as ForgeArtifact;
}

export interface PinnedArtifact {
  tree: ClaimTree;
  /** sha256 of the migration JSON file, lowercase hex (no 0x) */
  sourceSha256: string;
  pins: ArtifactPins;
  /** decimals used to build the tree (CLAIM_DECIMALS or the default) */
  decimals: number;
}

/** Read the reviewed migration JSON, verify it against whichever pins are set
 * (source sha256 and/or the rebuilt Merkle root), and return the tree + sha.
 * Throws on any supplied-pin mismatch -- a deploy or preflight must never proceed
 * against an artifact that disagrees with a reviewed pin. With only the sha pinned
 * the rebuilt root is trusted transitively (the input is the reviewed one), so the
 * tree must be built with the same CLAIM_DECIMALS the reviewed run used. */
export function resolvePinnedArtifact(
  migrationJsonPath: string,
  env: NodeJS.ProcessEnv = process.env,
): PinnedArtifact {
  const pins = requireArtifactPin(env);

  const sourceSha256 = sha256File(migrationJsonPath).toLowerCase();
  if (pins.expectedSha && sourceSha256 !== pins.expectedSha) {
    throw new Error(`Source SHA-256 mismatch: got ${sourceSha256}, expected ${pins.expectedSha}`);
  }

  const decimals = envInteger(env, "CLAIM_DECIMALS", DEFAULT_DECIMALS);
  const rows = JSON.parse(fs.readFileSync(migrationJsonPath, "utf8"));
  const tree = buildClaimTree(rows, decimals);
  if (pins.expectedRoot && tree.merkleRoot.toLowerCase() !== pins.expectedRoot) {
    throw new Error(`Merkle root mismatch: got ${tree.merkleRoot}, expected ${pins.expectedRoot}`);
  }

  return { tree, sourceSha256, pins, decimals };
}
