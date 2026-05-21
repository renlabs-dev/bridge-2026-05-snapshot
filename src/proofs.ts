// Stage B: fan the claim tree out to per-address proof files + meta.json for the
// web app to serve from a CDN (Cloudflare R2). A pure transform of the pinned
// production migration JSON via the same Merkle builder, so the files are
// deterministic and reproducible: anyone re-runs this and diffs against what the
// app serves. The files are untrusted CDN content -- the contract verifies each
// proof against its frozen on-chain merkleRoot, so a wrong file just makes a
// claim revert; it cannot forge a valid claim.
import fs from "node:fs";
import path from "node:path";
import { buildClaimTree, hashPair, LEAF_ENCODING } from "./merkle.ts";
import { writeJson } from "./output.ts";
import { PINNED } from "./params.ts";
import { envString } from "./utils.ts";

const INPUT_PATH = envString(
  "CLAIM_INPUT_PATH",
  "pinned/output/torus-migration-snapshot.prod.migration.json",
);
const OUT_DIR = envString("CLAIM_PROOFS_DIR", "data/proofs");
// TorusEVM. chainId is 21000 on BOTH mainnet and testnet -- the app must select
// the RPC by environment, not by chainId.
const CHAIN_ID = 21000;
// Filled in once the claim contract is deployed; the app hard-fails if
// meta.merkleRoot != on-chain merkleRoot() regardless.
const CONTRACT = envString("CLAIM_CONTRACT_ADDRESS", "");
// Baked deployed root: if set, the build fails unless the recomputed root matches,
// so the proofs are provably tied to what is on-chain (CLAIM_EXPECTED_MERKLE_ROOT).
const EXPECTED_ROOT = envString("CLAIM_EXPECTED_MERKLE_ROOT", "");

function reduceProof(leaf: string, proof: string[]): string {
  return proof.reduce((acc, node) => hashPair(acc, node), leaf);
}

function main(): void {
  const rows = JSON.parse(fs.readFileSync(INPUT_PATH, "utf8"));
  const tree = buildClaimTree(rows);

  if (EXPECTED_ROOT && tree.merkleRoot.toLowerCase() !== EXPECTED_ROOT.toLowerCase()) {
    throw new Error(
      `Merkle root ${tree.merkleRoot} does not match pinned CLAIM_EXPECTED_MERKLE_ROOT ${EXPECTED_ROOT}`,
    );
  }

  const proofsDir = path.join(OUT_DIR, "proofs");
  fs.mkdirSync(proofsDir, { recursive: true });

  for (const claim of tree.claims) {
    // Defensive: every emitted proof must reduce to the root, or the file would
    // be unusable on-chain.
    if (reduceProof(claim.leaf, claim.proof) !== tree.merkleRoot) {
      throw new Error(`proof for ${claim.account} does not reduce to the Merkle root`);
    }
    writeJson(path.join(proofsDir, `${claim.account.toLowerCase()}.json`), {
      index: claim.index,
      account: claim.account,
      amount: claim.amount,
      amountRaw: claim.amountRaw,
      leaf: claim.leaf,
      proof: claim.proof,
    });
  }

  // Deterministic (no timestamp): re-runs are byte-stable so they diff cleanly
  // against the CDN copy.
  writeJson(path.join(OUT_DIR, "meta.json"), {
    merkleRoot: tree.merkleRoot,
    leafEncoding: LEAF_ENCODING,
    claimCount: tree.claims.length,
    totalAllocationRaw: tree.totalAllocation.toString(),
    snapshotBlock: PINNED.snapshotBlock,
    chainId: CHAIN_ID,
    contract: CONTRACT || null,
  });

  console.log(`Wrote ${tree.claims.length} proof files + meta.json to ${OUT_DIR}.`);
  console.log(`Merkle root: ${tree.merkleRoot}`);
}

main();
