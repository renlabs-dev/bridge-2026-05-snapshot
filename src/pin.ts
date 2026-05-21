// Freeze the working data/ tree into the committed pinned/ artifact: the raw log
// cache + eth_call cache (so anyone can re-derive offline), the reference output,
// and a manifest of digests + Merkle roots that `verify` checks against. Run by
// the maintainer after a reviewed snapshot run.
import fs from "node:fs";
import path from "node:path";
import { dirDigest, sha256File } from "./digest.ts";
import { buildClaimTree } from "./merkle.ts";
import { writeJson } from "./output.ts";
import { PINNED } from "./params.ts";
import { envString } from "./utils.ts";

const LOG_CACHE_DIR = envString("SNAPSHOT_LOG_CACHE_DIR", "data/log-cache");
const CALL_CACHE_DIR = envString("SNAPSHOT_CALL_CACHE_DIR", "data/call-cache");
const OUTPUT_DIR = envString("SNAPSHOT_OUTPUT_DIR", "data/migration-snapshot");
const BASENAME = envString("SNAPSHOT_OUTPUT_BASENAME", "torus-migration-snapshot");
const PINNED_DIR = "pinned";

function copyJsonDir(src: string, dest: string): number {
  fs.mkdirSync(dest, { recursive: true });
  const files = fs.readdirSync(src).filter((f) => f.endsWith(".json"));
  for (const file of files) {
    fs.copyFileSync(path.join(src, file), path.join(dest, file));
  }
  return files.length;
}

function main(): void {
  const pinnedLogCache = path.join(PINNED_DIR, "log-cache");
  const pinnedCallCache = path.join(PINNED_DIR, "call-cache");
  const pinnedOutput = path.join(PINNED_DIR, "output");

  const logCount = copyJsonDir(LOG_CACHE_DIR, pinnedLogCache);
  const callCount = copyJsonDir(CALL_CACHE_DIR, pinnedCallCache);
  fs.mkdirSync(pinnedOutput, { recursive: true });

  const outputs: Record<string, string> = {};
  for (const suffix of ["migration.json", "prod.migration.json", "contract-custody.json"]) {
    const name = `${BASENAME}.${suffix}`;
    fs.copyFileSync(path.join(OUTPUT_DIR, name), path.join(pinnedOutput, name));
    outputs[name] = sha256File(path.join(pinnedOutput, name));
  }
  // Best-effort copy of the human report.
  const reportName = `${BASENAME}.report.md`;
  const reportSrc = path.join(OUTPUT_DIR, reportName);
  if (fs.existsSync(reportSrc)) {
    fs.copyFileSync(reportSrc, path.join(pinnedOutput, reportName));
  }

  const prodRows = JSON.parse(
    fs.readFileSync(path.join(pinnedOutput, `${BASENAME}.prod.migration.json`), "utf8"),
  );
  const fullRows = JSON.parse(
    fs.readFileSync(path.join(pinnedOutput, `${BASENAME}.migration.json`), "utf8"),
  );
  const prodTree = buildClaimTree(prodRows);
  const fullTree = buildClaimTree(fullRows);

  const manifest = {
    schema: "bridge-2026-05-snapshot-pin-v1",
    generatedAt: new Date().toISOString(),
    snapshotBlock: PINNED.snapshotBlock,
    fromBlock: PINNED.fromBlock,
    sourceToken: PINNED.sourceToken,
    logCache: dirDigest(pinnedLogCache),
    callCache: dirDigest(pinnedCallCache),
    output: outputs,
    merkle: {
      // The claim contract deploys against the production set (dust excluded).
      claim: {
        root: prodTree.merkleRoot,
        claimCount: prodTree.claims.length,
        totalAllocationRaw: prodTree.totalAllocation.toString(),
      },
      full: {
        root: fullTree.merkleRoot,
        claimCount: fullTree.claims.length,
        totalAllocationRaw: fullTree.totalAllocation.toString(),
      },
    },
  };

  writeJson(path.join(PINNED_DIR, "manifest.json"), manifest);

  console.log(`Pinned ${logCount} log-cache + ${callCount} call-cache files.`);
  console.log(
    `Claim Merkle root (prod): ${prodTree.merkleRoot} (${prodTree.claims.length} claims)`,
  );
  console.log(
    `Full Merkle root:         ${fullTree.merkleRoot} (${fullTree.claims.length} claims)`,
  );
  console.log(`Manifest: ${path.join(PINNED_DIR, "manifest.json")}`);
}

main();
