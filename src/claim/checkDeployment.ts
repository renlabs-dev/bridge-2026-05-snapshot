// Deployed-vs-source equivalence check for the TorusMigrationClaim contract.
//
// This is what backs the public claim that "the on-chain contract is the source
// in this repo": it reads the live chain and asserts
//   1. chainId == 21000 (TorusEVM)
//   2. the address holds code
//   3. on-chain merkleRoot() == the baked CLAIM_EXPECTED_MERKLE_ROOT
//   4. EVERY on-chain `merkleRoot` immutable span holds that same root -- the
//      public getter AND both Merkle-proof verification sites. The getter alone
//      (3) is not enough: a malicious deploy could return the real root from the
//      getter while baking a different root at a verify site, and masking those
//      bytes away would hide it (the immutable is inlined at multiple offsets).
//   5. the on-chain runtime code-section == the locally forge-built runtime
//      code-section (metadata trailer stripped; immutable spans filled with the
//      verified root on both sides, not masked -- see bytecode.ts for why an
//      exact byte-match is impossible)
//   6. (best-effort) the deploy tx input == the local init code, if the RPC
//      still serves the deploy transaction
//
// Build the artifact first: `cd claim && forge build`. Run via `just check-deployed`
// or `nix run .#check-deployed`. Needs network (RPC), so it is a flake *app*, not
// a pure check.
import fs from "node:fs";
import { ethers } from "ethers";
import { envString } from "../utils.ts";
import type { ImmutableReferences } from "./bytecode.ts";
import { fillImmutables, readImmutables, strip0x, stripMetadata } from "./bytecode.ts";

// Deployed facts (defaults mirror flake.nix; override via env for fork/testnet).
const DEFAULT_CONTRACT = "0xBdB62c057E3Bae5f12296A1729BEBa9aEF0E8961";
const DEFAULT_ROOT = "0xd1ea2bfc2ea592008cbf4a2c34e509694da8f8bbe1bf39775268c876a01f4b3b";
const DEFAULT_RPC = "https://api.torus.network";
const EXPECTED_CHAIN_ID = 21000n;
const DEFAULT_ARTIFACT = "claim/out/TorusMigrationClaim.sol/TorusMigrationClaim.json";

const CLAIM_ABI = [
  "function merkleRoot() view returns (bytes32)",
  "function totalClaimed() view returns (uint256)",
];

interface ClaimContract {
  merkleRoot(): Promise<string>;
  totalClaimed(): Promise<bigint>;
}

interface ForgeArtifact {
  bytecode: { object: string };
  deployedBytecode: { object: string; immutableReferences?: ImmutableReferences };
}

interface CheckResult {
  ok: boolean;
  label: string;
  detail?: string;
  skip?: boolean;
}

function check(ok: boolean, label: string, detail?: string): CheckResult {
  return { ok, label, detail };
}

// A check that could not be run (e.g. the RPC didn't serve a needed input). It
// does not fail the run, but it is reported as SKIP -- not PASS -- so it is never
// mistaken for positive evidence.
function skipped(label: string, detail?: string): CheckResult {
  return { ok: true, skip: true, label, detail };
}

async function main(): Promise<void> {
  const rpcUrl = envString("CLAIM_RPC_URL", DEFAULT_RPC);
  const address = ethers.getAddress(envString("CLAIM_CONTRACT_ADDRESS", DEFAULT_CONTRACT));
  const expectedRoot = envString("CLAIM_EXPECTED_MERKLE_ROOT", DEFAULT_ROOT).toLowerCase();
  const artifactPath = envString("CLAIM_ARTIFACT_PATH", DEFAULT_ARTIFACT);
  const deployTxHash = process.env.CLAIM_DEPLOY_TX_HASH ?? null;

  if (!fs.existsSync(artifactPath)) {
    throw new Error(
      `Missing forge artifact ${artifactPath}. Run \`cd claim && forge build\` first.`,
    );
  }
  const artifact = JSON.parse(fs.readFileSync(artifactPath, "utf8")) as ForgeArtifact;
  const immutableRefs = artifact.deployedBytecode.immutableReferences ?? {};

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const results: CheckResult[] = [];

  // 1. chain
  const network = await provider.getNetwork();
  results.push(
    check(
      network.chainId === EXPECTED_CHAIN_ID,
      `chainId == ${EXPECTED_CHAIN_ID}`,
      `got ${network.chainId}`,
    ),
  );

  // 2. code present
  const onchainCode = await provider.getCode(address);
  results.push(check(onchainCode !== "0x", "contract has code on-chain", `${address}`));

  // 3. on-chain merkleRoot() == baked
  const contract = new ethers.Contract(address, CLAIM_ABI, provider) as unknown as ClaimContract;
  const onchainRoot = (await contract.merkleRoot()).toLowerCase();
  results.push(
    check(
      onchainRoot === expectedRoot,
      "on-chain merkleRoot() == baked CLAIM_EXPECTED_MERKLE_ROOT",
      onchainRoot === expectedRoot ? expectedRoot : `chain=${onchainRoot} baked=${expectedRoot}`,
    ),
  );

  // 4. every on-chain merkleRoot immutable span == the verified root. The sole
  //    immutable in this contract is `merkleRoot`, inlined at the public getter
  //    and at both MerkleProof.verifyCalldata sites; all spans must equal
  //    expectedRoot. (3) only proves the getter -- reading every span is what
  //    catches a deploy that diverges at a verify site. If a future contract
  //    version adds another immutable, this fails closed and must be revisited.
  const rootHex = strip0x(expectedRoot);
  const onchainSpans = Object.values(readImmutables(onchainCode, immutableRefs)).flat();
  const badSpans = onchainSpans.filter((v) => v.toLowerCase() !== rootHex);
  results.push(
    check(
      onchainSpans.length > 0 && badSpans.length === 0,
      "every on-chain immutable span == merkleRoot (getter + both verify sites)",
      onchainSpans.length === 0
        ? "no immutable spans found in artifact"
        : badSpans.length === 0
          ? `${onchainSpans.length} spans all == ${expectedRoot}`
          : `${badSpans.length}/${onchainSpans.length} diverge: ${badSpans.map((v) => `0x${v}`).join(", ")}`,
    ),
  );

  // 5. runtime code-section equivalence (forge build vs on-chain). Fill the
  //    immutable spans with the verified root on both sides so those bytes are
  //    compared, not masked into a don't-care, then strip the metadata trailer.
  const localRuntime = stripMetadata(
    fillImmutables(artifact.deployedBytecode.object, immutableRefs, rootHex),
  ).code;
  const onchainRuntime = stripMetadata(fillImmutables(onchainCode, immutableRefs, rootHex)).code;
  results.push(
    check(
      localRuntime === onchainRuntime,
      "runtime code-section == local forge build (metadata-stripped, immutables filled with verified root)",
      `local ${localRuntime.length / 2}B vs on-chain ${onchainRuntime.length / 2}B`,
    ),
  );

  // 6. (best-effort) init code == deploy tx input
  if (deployTxHash) {
    const tx = await provider.getTransaction(deployTxHash);
    if (!tx) {
      results.push(skipped(`deploy tx ${deployTxHash} not served by RPC`, "not security evidence"));
    } else {
      // init code = creation bytecode (code section) + appended constructor args.
      // Compare the leading code section; constructor arg is the baked root.
      const localInit = stripMetadata(artifact.bytecode.object).code;
      const txInput = strip0x(tx.data);
      results.push(
        check(
          txInput.startsWith(localInit),
          "deploy tx input starts with local init code section",
          `tx ${txInput.length / 2}B, init ${localInit.length / 2}B`,
        ),
      );
    }
  }

  // informational
  const totalClaimed = await contract.totalClaimed();
  const balance = await provider.getBalance(address);

  console.log(`TorusMigrationClaim @ ${address}  (rpc ${rpcUrl})`);
  for (const r of results) {
    const tag = r.skip ? "SKIP" : r.ok ? "PASS" : "FAIL";
    console.log(`  [${tag}] ${r.label}${r.detail ? `  -- ${r.detail}` : ""}`);
  }
  console.log(`  totalClaimed = ${ethers.formatEther(totalClaimed)} TORUS`);
  console.log(`  balance      = ${ethers.formatEther(balance)} TORUS`);

  if (results.some((r) => !r.ok)) {
    console.error("\nDEPLOYMENT CHECK FAILED");
    process.exitCode = 1;
    return;
  }
  console.log("\nAll equivalence checks passed.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
