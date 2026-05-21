// Offline verification of the pinned snapshot artifact -- the trust claim of this
// repo. With zero network access it:
//   1. checks the committed log + call caches match the manifest digests,
//   2. re-runs the exact generator pipeline against those caches and confirms it
//      reproduces the pinned output byte-for-byte,
//   3. re-checks the accounting invariants,
//   4. recomputes the claim Merkle root and asserts it equals the pinned root
//      (which must in turn equal the deployed CLAIM_EXPECTED_MERKLE_ROOT).
// Any cache miss during the replay throws, so an incomplete cache fails loudly
// rather than silently reaching for an RPC.
import fs from "node:fs";
import path from "node:path";
import { CachingProvider } from "./callCache.ts";
import { dirDigest, sha256File } from "./digest.ts";
import { buildClaimTree } from "./merkle.ts";
import type { AddressAmount } from "./migration.ts";
import { buildCustodyPayload } from "./output.ts";
import { runPipeline } from "./pipeline.ts";
import { envString } from "./utils.ts";

const PINNED_DIR = "pinned";
const BASENAME = envString("SNAPSHOT_OUTPUT_BASENAME", "torus-migration-snapshot");

interface Manifest {
  logCache: { count: number; sha256: string };
  callCache: { count: number; sha256: string };
  output: Record<string, string>;
  merkle: {
    claim: { root: string };
    full: { root: string };
  };
}

async function main(): Promise<void> {
  // Point the pipeline's caches at pinned/ and silence progress before it loads.
  process.env.SNAPSHOT_LOG_CACHE_DIR = path.join(PINNED_DIR, "log-cache");
  process.env.SNAPSHOT_PROGRESS = "false";

  const manifest = JSON.parse(
    fs.readFileSync(path.join(PINNED_DIR, "manifest.json"), "utf8"),
  ) as Manifest;

  const failures: string[] = [];
  const check = (name: string, ok: boolean): void => {
    console.log(`  ${ok ? "PASS" : "FAIL"}  ${name}`);
    if (!ok) failures.push(name);
  };

  // 1. cache integrity
  const logDigest = dirDigest(path.join(PINNED_DIR, "log-cache"));
  check(
    "log-cache matches manifest digest",
    logDigest.sha256 === manifest.logCache.sha256 && logDigest.count === manifest.logCache.count,
  );
  const callDigest = dirDigest(path.join(PINNED_DIR, "call-cache"));
  check(
    "call-cache matches manifest digest",
    callDigest.sha256 === manifest.callCache.sha256 &&
      callDigest.count === manifest.callCache.count,
  );

  // 2. offline reproduction (replay-only provider: any miss throws)
  const provider = new CachingProvider(null, path.join(PINNED_DIR, "call-cache"));
  const result = await runPipeline(provider);

  const compares: { name: string; rows: AddressAmount[] }[] = [
    { name: `${BASENAME}.migration.json`, rows: result.fullRows },
    { name: `${BASENAME}.prod.migration.json`, rows: result.prodRows },
  ];
  for (const { name, rows } of compares) {
    const reproduced = `${JSON.stringify(rows, null, 2)}\n`;
    const pinned = fs.readFileSync(path.join(PINNED_DIR, "output", name), "utf8");
    check(`reproduces ${name} byte-for-byte`, reproduced === pinned);
    check(
      `${name} sha256 matches manifest`,
      sha256File(path.join(PINNED_DIR, "output", name)) === manifest.output[name],
    );
  }

  // Contract-custody output (full object, not a row array): rebuild the same
  // payload and compare verbatim against the pinned artifact.
  const custodyName = `${BASENAME}.contract-custody.json`;
  const custodyPayload = buildCustodyPayload({
    sourceToken: result.config.sourceToken,
    snapshotBlock: result.config.snapshotBlock,
    decimals: result.token.decimals,
    custodyRows: result.custodyRows,
    custodyTotal: result.custodyTotal,
    custodyTaintTotal: result.custodyTaintTotal,
  });
  const reproducedCustody = `${JSON.stringify(custodyPayload, null, 2)}\n`;
  const pinnedCustody = fs.readFileSync(path.join(PINNED_DIR, "output", custodyName), "utf8");
  check(`reproduces ${custodyName} byte-for-byte`, reproducedCustody === pinnedCustody);
  check(
    `${custodyName} sha256 matches manifest`,
    sha256File(path.join(PINNED_DIR, "output", custodyName)) === manifest.output[custodyName],
  );

  // 3. accounting invariants
  check(
    "all accounting invariants hold",
    result.invariants.every((invariant) => invariant.ok),
  );

  // 4. Merkle anchor
  const claimRoot = buildClaimTree(result.prodRows).merkleRoot;
  check(
    `claim Merkle root == manifest (${manifest.merkle.claim.root})`,
    claimRoot === manifest.merkle.claim.root,
  );
  const fullRoot = buildClaimTree(result.fullRows).merkleRoot;
  check("full Merkle root == manifest", fullRoot === manifest.merkle.full.root);

  if (failures.length > 0) {
    console.error(`\nVERIFY FAILED: ${failures.length} check(s) failed.`);
    process.exitCode = 1;
    return;
  }
  console.log(
    "\nVERIFY OK: offline replay reproduces the pinned output, invariants hold, and the Merkle roots match.",
  );
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
