// REPRODUCIBILITY ARTIFACT -- THE CONTRACT IS ALREADY DEPLOYED; DO NOT RUN.
//
// TorusMigrationClaim is live on TorusEVM and adminless (no admin, no mutable
// root, no pause, no sweep). There is no reason to redeploy. This file is a
// hardhat-free port of the original deploy script kept for auditability: it shows
// exactly how the live deployment was produced from this repo's source. It is
// EXPLICITLY GUARDED -- it refuses to run unless CLAIM_ALLOW_DEPLOY=1 is set, so
// it cannot fire by accident.
//
// Hardhat -> ethers v6 mapping (see plans/write-side-port.md):
//   ethers.getContractFactory(...).getDeployTransaction(root) -> buildInitCode()
//       from deployArtifact.ts (creation code ++ abi.encode(["bytes32"],[root])).
//   Claim.deploy(root)                                        -> wallet.sendTransaction({data: initCode}).
//   ethers.provider.{getNetwork,getCode,getTransaction}       -> ethers.JsonRpcProvider.
//   ethers.getSigners()[0]                                    -> ethers.Wallet(DEPLOYER_PRIVATE_KEY, provider).
//
// CAVEAT (forge vs hardhat metadata): the creation/init code hashes in the proof
// are computed from the forge artifact and do NOT equal the original hardhat
// deploy-time values (CBOR metadata differs across front-ends). The trust anchor
// is the runtime code-section match in checkDeployment.ts, not these hashes.
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
import { sha256File } from "../digest.ts";
import { LEAF_ENCODING } from "../merkle.ts";
import { envString } from "../utils.ts";
import { strip0x } from "./bytecode.ts";
import { buildInitCode, readForgeArtifact, resolvePinnedArtifact } from "./deployArtifact.ts";

const DEFAULT_RPC = "https://api.torus.network";
const DEFAULT_ARTIFACT = "claim/out/TorusMigrationClaim.sol/TorusMigrationClaim.json";
const DEFAULT_CONTRACT_SOURCE = "claim/contracts/TorusMigrationClaim.sol";
const DEFAULT_OUTPUT = "data/claim/torus-migration-claim-proofs.json";
const EXPECTED_CHAIN_ID = 21000n;
const CLAIM_COMPILER = { version: "0.8.24", optimizer: { enabled: true, runs: 200 } };

function requireGuard(): void {
  if (process.env.CLAIM_ALLOW_DEPLOY !== "1") {
    throw new Error(
      "Refusing to deploy: TorusMigrationClaim is already deployed and adminless. " +
        "This script is a reproducibility artifact. If you really intend a fresh " +
        "deploy (e.g. a fork/testnet), set CLAIM_ALLOW_DEPLOY=1 explicitly.",
    );
  }
}

function requireDeployerKey(): string {
  const pk = process.env.DEPLOYER_PRIVATE_KEY;
  if (!pk) {
    throw new Error("Missing DEPLOYER_PRIVATE_KEY");
  }
  return pk;
}

async function waitForCode(
  provider: ethers.JsonRpcProvider,
  address: string,
  attempts = 30,
  delayMs = 2_000,
): Promise<string> {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    const code = await provider.getCode(address);
    if (code !== "0x") {
      return code;
    }
    if (attempt < attempts) {
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw new Error(`No code observed at ${address} after waiting`);
}

function writeJson(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`);
}

async function main(): Promise<void> {
  requireGuard();

  const rpcUrl = envString("CLAIM_RPC_URL", DEFAULT_RPC);
  const artifactPath = envString("CLAIM_ARTIFACT_PATH", DEFAULT_ARTIFACT);
  const contractSource = envString("CLAIM_CONTRACT_SOURCE", DEFAULT_CONTRACT_SOURCE);
  const outputPath = envString("CLAIM_OUTPUT_PATH", DEFAULT_OUTPUT);
  const inputPath = process.env.CLAIM_MIGRATION_JSON_PATH;

  if (!inputPath) {
    throw new Error("Missing CLAIM_MIGRATION_JSON_PATH (the reviewed migration JSON)");
  }
  const pk = requireDeployerKey();

  // Hard gate + recompute: require a reviewed pin (root and/or source sha256) and
  // assert the rebuilt artifact matches every supplied pin (throws otherwise).
  const { tree, sourceSha256, decimals } = resolvePinnedArtifact(inputPath);

  const artifact = readForgeArtifact(artifactPath);
  const creationCode = artifact.bytecode.object;
  const initCode = buildInitCode(creationCode, tree.merkleRoot);

  const provider = new ethers.JsonRpcProvider(rpcUrl);
  const network = await provider.getNetwork();
  if (network.chainId !== EXPECTED_CHAIN_ID) {
    throw new Error(`chainId ${network.chainId} != expected ${EXPECTED_CHAIN_ID}`);
  }
  const wallet = new ethers.Wallet(pk, provider);

  console.log("Network:", network.name, `chainId=${network.chainId}`);
  console.log("RPC:", rpcUrl);
  console.log("Deployer:", wallet.address);
  console.log("Source file:", inputPath);
  console.log("Source sha256:", sourceSha256);
  console.log("Merkle root:", tree.merkleRoot);
  console.log("Total allocation raw:", tree.totalAllocation.toString());
  console.log("Claim count:", tree.claims.length);

  // Send the deploy tx (init code as calldata, no `to`). Equivalent to
  // Claim.deploy(root) in the original hardhat script.
  const sent = await wallet.sendTransaction({ data: initCode });
  console.log("Deploy tx:", sent.hash);
  const receipt = await sent.wait();
  if (!receipt || receipt.status !== 1) {
    throw new Error("Deployment transaction failed");
  }
  const claimAddress = receipt.contractAddress;
  if (!claimAddress) {
    throw new Error("Deployment receipt has no contractAddress");
  }
  const code = await waitForCode(provider, claimAddress);

  // On-chain deploy-tx input must match the computed init code. Fail closed: if
  // the RPC won't serve the tx we just sent, we cannot prove the constructor arg
  // (the immutable root) was deployed as computed, so abort rather than write an
  // unverified proof.
  const onchainTx = await provider.getTransaction(sent.hash);
  if (!onchainTx) {
    throw new Error(`Could not fetch deploy tx ${sent.hash} to verify its input`);
  }
  if (onchainTx.data.toLowerCase() !== initCode.toLowerCase()) {
    throw new Error("On-chain deploy transaction input does not match computed init code");
  }

  const deploymentProof = {
    contract: "TorusMigrationClaim",
    source: contractSource,
    sourceSha256: sha256File(contractSource),
    compiler: CLAIM_COMPILER,
    constructorAbi: ["bytes32 merkleRoot"],
    constructorArguments: [tree.merkleRoot],
    // Forge-build hashes (NOT the original hardhat deploy values -- metadata
    // differs). Informational; the runtime match in checkDeployment.ts is canonical.
    creationCodeHash: ethers.keccak256(creationCode),
    initCodeHash: ethers.keccak256(initCode),
    deployedAddress: ethers.getAddress(claimAddress),
    runtimeCodeHash: ethers.keccak256(code),
    runtimeCodeLength: strip0x(code).length / 2,
    deployTxHash: sent.hash,
    deployTxInputHash: ethers.keccak256(onchainTx.data),
    deployTxInputMatchesInitCode: onchainTx.data.toLowerCase() === initCode.toLowerCase(),
  };

  const payload = {
    schema: "torus-migration-claim-v1",
    sourceFile: inputPath,
    sourceSha256,
    decimals,
    leafEncoding: LEAF_ENCODING,
    merkleRoot: tree.merkleRoot,
    totalAllocation: ethers.formatUnits(tree.totalAllocation, decimals),
    totalAllocationRaw: tree.totalAllocation.toString(),
    claimCount: tree.claims.length,
    claims: tree.claims,
    deployment: {
      network: { chainId: network.chainId.toString(), name: network.name },
      contract: "TorusMigrationClaim",
      address: ethers.getAddress(claimAddress),
      deployer: wallet.address,
      transactionHash: sent.hash,
      blockNumber: receipt.blockNumber,
      constructorArguments: [tree.merkleRoot],
      verified: false,
      explorer: null,
      proof: deploymentProof,
    },
  };

  writeJson(outputPath, payload);

  console.log("Claim contract:", ethers.getAddress(claimAddress));
  console.log("Deployment block:", receipt.blockNumber);
  console.log("Contract source sha256:", deploymentProof.sourceSha256);
  console.log("Creation code hash (forge build):", deploymentProof.creationCodeHash);
  console.log("Init code hash (forge build):", deploymentProof.initCodeHash);
  console.log("Runtime code hash:", deploymentProof.runtimeCodeHash);
  console.log("Proof/deployment artifact:", outputPath);
  console.log("No scanner verification was attempted.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
