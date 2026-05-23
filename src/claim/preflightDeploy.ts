// Hardhat-free port of the original preflight deploy dry-run for
// TorusMigrationClaim. The contract is already deployed and adminless; this
// exists for reproducibility/auditability, NOT for a real redeploy. It sends no
// transaction.
//
// What the original hardhat preflight did and how each piece maps here
// (full mapping table: plans/write-side-port.md):
//   ethers.getContractFactory("TorusMigrationClaim")  -> read the forge artifact
//       (`claim/out/.../TorusMigrationClaim.json`); `.bytecode.object` is the
//       creation code, replacing factory.bytecode.
//   factory.getDeployTransaction(root)                -> creation code with the
//       ABI-encoded constructor arg (bytes32 root) appended = init code.
//   ethers.provider.{getNetwork,getBalance,estimateGas} -> a plain
//       ethers.JsonRpcProvider, exactly like checkDeployment.ts.
//   ethers.getSigners()[0] (DEPLOYER_PRIVATE_KEY)     -> ethers.Wallet from env,
//       used only for the from-address of the gas estimate and balance read.
//
// CAVEAT (forge vs hardhat metadata): the creation/init code hashes printed here
// are computed from the forge artifact and do NOT equal the original hardhat
// deploy-time values (the CBOR metadata trailer differs across compiler
// front-ends at the same solc version -- see deployArtifact.ts and bytecode.ts).
// They are internally consistent forge-build to forge-build but are not a
// cross-toolchain match. The trust anchor is checkDeployment.ts's metadata-
// stripped runtime code-section match, not these hashes.
//
// Build the artifact first: `cd claim && forge build`. Network is required (RPC),
// so this is a flake *app*, not a pure check. Run via `just preflight-deploy` or
// `nix run .#preflight-deploy`.
import { ethers } from "ethers";
import { sha256File } from "../digest.ts";
import { envString } from "../utils.ts";
import { buildInitCode, readForgeArtifact, resolvePinnedArtifact } from "./deployArtifact.ts";

// Defaults mirror flake.nix / the deployed facts; override via env for a fork.
const DEFAULT_RPC = "https://api.torus.network";
const DEFAULT_ARTIFACT = "claim/out/TorusMigrationClaim.sol/TorusMigrationClaim.json";
const DEFAULT_CONTRACT_SOURCE = "claim/contracts/TorusMigrationClaim.sol";
const EXPECTED_CHAIN_ID = 21000n;

async function main(): Promise<void> {
  const rpcUrl = envString("CLAIM_RPC_URL", DEFAULT_RPC);
  const artifactPath = envString("CLAIM_ARTIFACT_PATH", DEFAULT_ARTIFACT);
  const contractSource = envString("CLAIM_CONTRACT_SOURCE", DEFAULT_CONTRACT_SOURCE);
  const inputPath = process.env.CLAIM_MIGRATION_JSON_PATH;

  if (!inputPath) {
    throw new Error("Missing CLAIM_MIGRATION_JSON_PATH (the reviewed migration JSON)");
  }

  // Hard gate + recompute: require a reviewed pin (root and/or source sha256),
  // rebuild the artifact from the migration JSON, and assert it matches every
  // supplied pin (throws otherwise -- frozen at deploy, no recovery path).
  const { tree, sourceSha256, pins } = resolvePinnedArtifact(inputPath);

  const artifact = readForgeArtifact(artifactPath);
  const creationCode = artifact.bytecode.object;
  const initCode = buildInitCode(creationCode, tree.merkleRoot);
  const creationCodeHash = ethers.keccak256(creationCode);
  const initCodeHash = ethers.keccak256(initCode);

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const network = await provider.getNetwork();
  if (network.chainId !== EXPECTED_CHAIN_ID) {
    throw new Error(`chainId ${network.chainId} != expected ${EXPECTED_CHAIN_ID}`);
  }

  // The deployer key is optional in a dry run: with it we estimate gas + read
  // balance from the real deployer; without it we skip those (the hashes above
  // do not depend on a signer).
  const pk = process.env.DEPLOYER_PRIVATE_KEY;
  let from: string | null = null;
  let balance: bigint | null = null;
  let estimatedGas: bigint | null = null;
  if (pk) {
    const wallet = new ethers.Wallet(pk, provider);
    from = wallet.address;
    balance = await provider.getBalance(from);
    estimatedGas = await provider.estimateGas({ from, data: initCode });
  }

  console.log("Dry run only: no transaction was sent.");
  console.log("Network:", network.name, `chainId=${network.chainId}`);
  console.log("RPC:", rpcUrl);
  console.log("Source file:", inputPath);
  console.log("Source sha256:", sourceSha256);
  console.log(
    "Pins applied:",
    [pins.expectedRoot ? "merkleRoot" : null, pins.expectedSha ? "sourceSha256" : null]
      .filter(Boolean)
      .join(" + "),
  );
  console.log("Merkle root:", tree.merkleRoot);
  console.log("Total allocation raw:", tree.totalAllocation.toString());
  console.log("Claim count:", tree.claims.length);
  console.log("Contract source sha256:", sha256File(contractSource));
  console.log("Creation code hash (forge build, not the hardhat deploy value):", creationCodeHash);
  console.log("Init code hash (forge build, not the hardhat deploy value):", initCodeHash);
  if (from) {
    console.log("Deployer:", from);
    console.log("Deployer balance:", ethers.formatEther(balance ?? 0n), "TORUS");
    console.log("Estimated deployment gas:", estimatedGas?.toString());
    console.log("Deployment gas limit (120%):", (((estimatedGas ?? 0n) * 120n) / 100n).toString());
  } else {
    console.log("Deployer: (DEPLOYER_PRIVATE_KEY unset -- gas/balance skipped)");
  }
  console.log("No scanner verification is configured for TorusEVM.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
