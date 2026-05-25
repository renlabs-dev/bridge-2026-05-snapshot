// Manual-claim audit-trail tooling (smart-contract-wallet custody path).
//
// The on-chain TorusMigrationClaim contract is EOA-only, so the smart-contract
// wallet holders in `contract-custody.json` are paid by hand as native TORUS on
// the Torus Substrate chain (SS58). Each payout is bound to a public,
// append-only OpenTimestamps audit trail: intent -> proof-of-control -> payout.
// See claim/MANUAL-CLAIM.md for the full runbook and the policy decisions.
//
// This CLI produces and checks the *data* records. Timestamping (`ots stamp` /
// `ots verify`) is done by the `manual-*` just recipes around each record file.
// Records are not individually signed -- integrity rests on the OTS timestamp
// plus the public on-chain facts each record references.
//
// Proof-of-control scheme: the operator issues a fresh challenge --
// a random burn destination + a random amount strictly below the wallet's
// current old-Base-TORUS balance -- committed in the timestamped intent
// BEFORE the holder acts. The holder then sends exactly that amount of old Base
// TORUS from the custody wallet to that destination; we verify the on-chain
// Transfer. It is non-replayable (the destination is freshly random, so no prior
// tx can match) and proves control (only the wallet can emit a Transfer with
// `from == custodyWallet`).
//
// Usage:
//   just manual-intent <baseWallet> <ss58Payout>      (needs BASE_MAINNET_RPC_URL)
//   just manual-verify-proof <baseWallet> <txhash>    (needs BASE_MAINNET_RPC_URL)
//   just manual-payout <baseWallet> <extrinsicHash> [blockHash]
//   just manual-verify <baseWallet>                    (offline data consistency)
//
// Env overrides: CLAIM_CUSTODY_PATH, CLAIM_MANUAL_DIR, CLAIM_OPERATOR,
//   CLAIM_BASE_CHAIN_ID (default 8453), CLAIM_MIN_CONFIRMATIONS (default 30).
//
// This is a manual, human-reviewed process: the operator coordinates each claim
// in person and the payout is a deliberate multisig transaction. Proof-of-control
// is an on-chain ERC20 Transfer match; its trust assumptions are reviewed
// per-claim by the operator.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ethers } from "ethers";
import { z } from "zod";
import { sha256File } from "../digest.ts";
import { PINNED } from "../params.ts";
import { envNumber, envString } from "../utils.ts";
import { writeCanonical } from "./canonicalJson.ts";
import { isValidSs58 } from "./ss58.ts";

// ---- defaults ----
const DEFAULT_CUSTODY = "pinned/output/torus-migration-snapshot.contract-custody.json";
const DEFAULT_MANUAL_DIR = "claim/manual-claims";
const BASE_CHAIN_ID = 8453; // Base mainnet
// Confirmation depth required before a proving tx is accepted, so a shallow Base
// reorg can't undo the proof after the irreversible Substrate payout. Tunable via
// CLAIM_MIN_CONFIRMATIONS; for large amounts the operator should also confirm the
// tx is finalized on Base before paying out.
const DEFAULT_MIN_CONFIRMATIONS = 30;
const TRANSFER_TOPIC = ethers.id("Transfer(address,address,uint256)");
const BALANCE_OF_ABI = ["function balanceOf(address owner) view returns (uint256)"];
// A proving tx mined more than this many seconds before the intent is nonsensical
// (the destination is freshly random, so it cannot predate the challenge); within
// the window we only warn, to tolerate operator/chain clock skew.
const PREDATE_TOLERANCE_SECONDS = 24 * 60 * 60;

// ---- record schemas (zod 4) ----
const addressString = z.string().refine((v) => ethers.isAddress(v), "not an EVM address");
const rawAmount = z.string().regex(/^\d+$/, "must be a base-10 wei string");
const ss58String = z.string().refine(isValidSs58, "invalid SS58 address (base58/length/checksum)");
const hex32 = z.string().regex(/^0x[0-9a-fA-F]{64}$/, "must be a 0x 32-byte hash");

const IntentSchema = z.object({
  schema: z.literal("torus-manual-claim-intent-v1"),
  baseWallet: addressString,
  ss58Payout: ss58String,
  owedAmountRaw: rawAmount,
  owedAmount: z.string(),
  custody: z.object({
    file: z.string(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    snapshotBlock: z.number().int(),
  }),
  challenge: z.object({
    token: addressString,
    destination: addressString,
    amountRaw: rawAmount,
    amount: z.string(),
  }),
  operator: z.string(),
  createdAt: z.string(),
});

const ProofSchema = z.object({
  schema: z.literal("torus-manual-claim-proof-v1"),
  baseWallet: addressString,
  intentSha256: z.string().regex(/^[0-9a-f]{64}$/),
  provingTx: z.object({
    chainId: z.number().int(),
    hash: hex32,
    from: addressString,
    to: addressString,
    valueRaw: rawAmount,
    blockNumber: z.number().int(),
    blockHash: hex32,
    confirmations: z.number().int(),
  }),
  verifiedAt: z.string(),
});

const PayoutSchema = z.object({
  schema: z.literal("torus-manual-claim-payout-v1"),
  baseWallet: addressString,
  ss58Payout: ss58String,
  paidAmountRaw: rawAmount,
  payout: z.object({
    chain: z.literal("torus-substrate"),
    extrinsicHash: hex32,
    blockHash: hex32.nullable(),
  }),
  paidAt: z.string(),
});

export type Intent = z.infer<typeof IntentSchema>;
export type Proof = z.infer<typeof ProofSchema>;
export type Payout = z.infer<typeof PayoutSchema>;

// ---- custody ----
interface CustodyRecipient {
  address: string;
  amount: string;
  amountRaw: string;
  taintAmount?: string;
  taintAmountRaw?: string;
}
interface CustodyFile {
  snapshotBlock?: number;
  recipients?: CustodyRecipient[];
}

export function findCustody(custody: CustodyFile, wallet: string): CustodyRecipient | null {
  const target = wallet.toLowerCase();
  for (const r of custody.recipients ?? []) {
    if (r.address?.toLowerCase() === target) return r;
  }
  return null;
}

// ---- formatting ----
// Exact 18-decimal TORUS string from wei (no float rounding).
export function fmtTorus(wei: bigint): string {
  const sign = wei < 0n ? "-" : "";
  const abs = wei < 0n ? -wei : wei;
  const whole = abs / 10n ** 18n;
  const frac = abs % 10n ** 18n;
  return `${sign}${whole}.${frac.toString().padStart(18, "0")}`;
}

// ---- challenge ----
export interface Challenge {
  destination: string;
  amountRaw: bigint;
}

function bytesToBigInt(buf: Uint8Array): bigint {
  return BigInt(`0x${Buffer.from(buf).toString("hex")}`);
}

// Random burn destination (20 random bytes -> checksummed; no private key exists)
// + random amount in [1, balance-1] (strictly below the current balance, so the
// holder can always afford the proving tx). `rng` is injectable for tests.
export function generateChallenge(
  balanceRaw: bigint,
  rng: (n: number) => Uint8Array = (n) => crypto.randomBytes(n),
): Challenge {
  if (balanceRaw < 2n) {
    throw new Error(
      `custody wallet balance ${balanceRaw} is too low to issue a proving challenge ` +
        "(need >= 2 wei of old Base TORUS)",
    );
  }
  const destination = ethers.getAddress(ethers.hexlify(rng(20)));
  const span = balanceRaw - 1n; // amount lands in [1, balanceRaw-1]
  const amountRaw = (bytesToBigInt(rng(32)) % span) + 1n;
  return { destination, amountRaw };
}

// ---- transfer extraction (pure) ----
export interface TransferEvent {
  from: string;
  to: string;
  value: bigint;
}
interface RawLog {
  address: string;
  topics: ReadonlyArray<string>;
  data: string;
}

// Decode the ERC20 Transfer events for `token` out of a tx's logs.
export function extractErc20Transfers(logs: ReadonlyArray<RawLog>, token: string): TransferEvent[] {
  const iface = new ethers.Interface([
    "event Transfer(address indexed from, address indexed to, uint256 value)",
  ]);
  const tokenLc = token.toLowerCase();
  const out: TransferEvent[] = [];
  for (const log of logs) {
    if (log.address.toLowerCase() !== tokenLc) continue;
    if (log.topics[0]?.toLowerCase() !== TRANSFER_TOPIC.toLowerCase()) continue;
    const parsed = iface.parseLog({ topics: [...log.topics], data: log.data });
    if (!parsed) continue;
    out.push({
      from: ethers.getAddress(parsed.args.from),
      to: ethers.getAddress(parsed.args.to),
      value: parsed.args.value as bigint,
    });
  }
  return out;
}

export function findMatchingTransfer(
  transfers: ReadonlyArray<TransferEvent>,
  want: { from: string; to: string; value: bigint },
): TransferEvent | null {
  const from = want.from.toLowerCase();
  const to = want.to.toLowerCase();
  for (const t of transfers) {
    if (t.from.toLowerCase() === from && t.to.toLowerCase() === to && t.value === want.value) {
      return t;
    }
  }
  return null;
}

// ---- paths + io ----
function entryDir(manualDir: string, wallet: string): string {
  return path.join(manualDir, wallet.toLowerCase());
}
function intentPath(manualDir: string, wallet: string): string {
  return path.join(entryDir(manualDir, wallet), "01-intent.json");
}
function proofPath(manualDir: string, wallet: string): string {
  return path.join(entryDir(manualDir, wallet), "02-proof.json");
}
function payoutPath(manualDir: string, wallet: string): string {
  return path.join(entryDir(manualDir, wallet), "03-payout.json");
}

function loadJson<T>(filePath: string, schema: z.ZodType<T>): T {
  return schema.parse(JSON.parse(fs.readFileSync(filePath, "utf8")));
}

// Append-only: stage records are never overwritten. There is no force bypass --
// a wrong record must be corrected in a follow-up the audit trail shows, not
// silently rewritten after the fact.
function refuseOverwrite(filePath: string): void {
  if (fs.existsSync(filePath)) {
    throw new Error(`${filePath} already exists (append-only); refusing to overwrite.`);
  }
}

// The OTS timestamp is the precommit anchor (records are not signed). Before a
// stage can advance, the prior stage must already be stamped, so its challenge /
// destination were committed before the next stage's evidence existed.
function requireStamped(filePath: string): void {
  if (!fs.existsSync(`${filePath}.ots`)) {
    throw new Error(
      `${filePath} is not timestamped yet -- run \`just manual-stamp ${filePath}\` first ` +
        "(the OTS stamp is the precommit anchor).",
    );
  }
}

function requireBaseRpc(): string {
  const url = process.env.BASE_MAINNET_RPC_URL;
  if (!url) throw new Error("Missing BASE_MAINNET_RPC_URL");
  return url;
}

// ---- default network deps (overridable for tests) ----
interface Erc20Balance {
  balanceOf(owner: string): Promise<bigint>;
}

async function defaultTokenBalance(token: string, wallet: string): Promise<bigint> {
  const provider = new ethers.JsonRpcProvider(requireBaseRpc());
  const c = new ethers.Contract(token, BALANCE_OF_ABI, provider) as unknown as Erc20Balance;
  return c.balanceOf(wallet);
}

interface BaseProvider {
  getNetwork(): Promise<{ chainId: bigint }>;
  getBlockNumber(): Promise<number>;
  getTransactionReceipt(
    hash: string,
  ): Promise<{ blockNumber: number; blockHash: string; logs: ReadonlyArray<RawLog> } | null>;
  getBlock(block: number): Promise<{ timestamp: number } | null>;
}

// ---- commands ----
export interface IntentOptions {
  custodyPath?: string;
  manualDir?: string;
  operator?: string;
  now?: Date;
  rng?: (n: number) => Uint8Array;
  getTokenBalance?: (token: string, wallet: string) => Promise<bigint>;
}

export async function cmdIntent(
  rawWallet: string,
  ss58Payout: string,
  opts: IntentOptions = {},
): Promise<Intent> {
  const wallet = ethers.getAddress(rawWallet);
  const custodyPath = opts.custodyPath ?? envString("CLAIM_CUSTODY_PATH", DEFAULT_CUSTODY);
  const manualDir = opts.manualDir ?? envString("CLAIM_MANUAL_DIR", DEFAULT_MANUAL_DIR);
  const operator = opts.operator ?? envString("CLAIM_OPERATOR", "");
  ss58String.parse(ss58Payout);

  const custody = JSON.parse(fs.readFileSync(custodyPath, "utf8")) as CustodyFile;
  const recipient = findCustody(custody, wallet);
  if (recipient === null) {
    throw new Error(
      `${wallet} is not in ${custodyPath}; not a recognized smart-contract-wallet custody recipient`,
    );
  }

  const out = intentPath(manualDir, wallet);
  refuseOverwrite(out);

  const token = ethers.getAddress(PINNED.sourceToken);
  const getBalance = opts.getTokenBalance ?? defaultTokenBalance;
  const balance = await getBalance(token, wallet);
  const challenge = generateChallenge(balance, opts.rng);

  const intent: Intent = {
    schema: "torus-manual-claim-intent-v1",
    baseWallet: wallet,
    ss58Payout,
    owedAmountRaw: recipient.amountRaw, // gross; taint paid in full (team decision)
    owedAmount: recipient.amount,
    custody: {
      file: path.basename(custodyPath),
      sha256: sha256File(custodyPath),
      snapshotBlock: custody.snapshotBlock ?? PINNED.snapshotBlock,
    },
    challenge: {
      token,
      destination: challenge.destination,
      amountRaw: challenge.amountRaw.toString(),
      amount: fmtTorus(challenge.amountRaw),
    },
    operator,
    createdAt: (opts.now ?? new Date()).toISOString(),
  };
  IntentSchema.parse(intent);

  fs.mkdirSync(entryDir(manualDir, wallet), { recursive: true });
  writeCanonical(out, intent);

  console.log(`intent written: ${out}`);
  console.log(`  owed:      ${intent.owedAmount} TORUS (${intent.owedAmountRaw} raw, gross)`);
  console.log(`  payout to: ${intent.ss58Payout} (Torus Substrate, SS58)`);
  console.log();
  console.log("Relay this challenge to the holder (they must send it FROM the custody wallet):");
  console.log(`  token:       ${token}  (old Base TORUS)`);
  console.log(
    `  send EXACTLY:${intent.challenge.amount} TORUS (${intent.challenge.amountRaw} raw)`,
  );
  console.log(`  to:          ${intent.challenge.destination}  (random burn address)`);
  console.log("  current wallet balance is above this amount; any other amount/dest is rejected.");
  console.log();
  console.log(`Next: stamp the intent, then \`just manual-verify-proof ${wallet} <txhash>\`.`);
  return intent;
}

export interface VerifyProofOptions {
  manualDir?: string;
  provider?: BaseProvider;
  expectedChainId?: number;
  minConfirmations?: number;
  now?: Date;
}

export async function cmdVerifyProof(
  rawWallet: string,
  txHash: string,
  opts: VerifyProofOptions = {},
): Promise<Proof> {
  const wallet = ethers.getAddress(rawWallet);
  const manualDir = opts.manualDir ?? envString("CLAIM_MANUAL_DIR", DEFAULT_MANUAL_DIR);
  const expectedChainId = opts.expectedChainId ?? envNumber("CLAIM_BASE_CHAIN_ID", BASE_CHAIN_ID);
  const minConfirmations =
    opts.minConfirmations ?? envNumber("CLAIM_MIN_CONFIRMATIONS", DEFAULT_MIN_CONFIRMATIONS);

  const inPath = intentPath(manualDir, wallet);
  const intent = loadJson(inPath, IntentSchema);
  requireStamped(inPath); // the intent must be precommitted (OTS) before a proof
  const out = proofPath(manualDir, wallet);
  refuseOverwrite(out);

  const provider = opts.provider ?? new ethers.JsonRpcProvider(requireBaseRpc());

  const network = await provider.getNetwork();
  if (Number(network.chainId) !== expectedChainId) {
    throw new Error(
      `RPC chainId ${network.chainId} != expected Base ${expectedChainId} ` +
        "(set CLAIM_BASE_CHAIN_ID to override)",
    );
  }

  const receipt = await provider.getTransactionReceipt(txHash);
  if (receipt === null) {
    throw new Error(`tx ${txHash} not found / not mined on chainId ${expectedChainId}`);
  }

  // Finality guard: require enough confirmations so a shallow reorg can't undo the
  // proof after the irreversible Substrate payout. blockHash is persisted so a
  // verifier can later detect a reorged-out proof.
  const tip = await provider.getBlockNumber();
  const confirmations = tip - receipt.blockNumber + 1;
  if (confirmations < minConfirmations) {
    throw new Error(
      `proving tx has ${confirmations} confirmation(s) (< ${minConfirmations}); ` +
        "wait for it to settle before recording the proof (CLAIM_MIN_CONFIRMATIONS to tune).",
    );
  }

  const wantValue = BigInt(intent.challenge.amountRaw);
  const transfers = extractErc20Transfers(receipt.logs, intent.challenge.token);
  const match = findMatchingTransfer(transfers, {
    from: wallet,
    to: intent.challenge.destination,
    value: wantValue,
  });
  if (match === null) {
    throw new Error(
      `no matching Transfer in ${txHash}: expected ${intent.challenge.token} ` +
        `from ${wallet} -> ${intent.challenge.destination} value ${wantValue}. ` +
        `found ${transfers.length} transfer(s) of that token.`,
    );
  }

  // Sanity guard: a legit proof postdates the challenge. The random destination
  // already makes predating impossible, so this only fails on an absurd skew.
  const block = await provider.getBlock(receipt.blockNumber);
  const intentTs = Math.floor(Date.parse(intent.createdAt) / 1000);
  if (block !== null && Number.isFinite(intentTs)) {
    if (block.timestamp + PREDATE_TOLERANCE_SECONDS < intentTs) {
      throw new Error(
        `proving tx block ${receipt.blockNumber} (ts ${block.timestamp}) predates the intent ` +
          `(ts ${intentTs}) by more than the tolerance; refusing`,
      );
    }
    if (block.timestamp < intentTs) {
      console.warn(
        `warning: proving tx block ts ${block.timestamp} is before intent ts ${intentTs} ` +
          "(within tolerance; likely clock skew)",
      );
    }
  }

  const proof: Proof = {
    schema: "torus-manual-claim-proof-v1",
    baseWallet: wallet,
    intentSha256: sha256File(inPath),
    provingTx: {
      chainId: expectedChainId,
      hash: txHash,
      from: match.from,
      to: match.to,
      valueRaw: match.value.toString(),
      blockNumber: receipt.blockNumber,
      blockHash: receipt.blockHash,
      confirmations,
    },
    verifiedAt: (opts.now ?? new Date()).toISOString(),
  };
  ProofSchema.parse(proof);
  writeCanonical(out, proof);

  console.log(`proof verified + written: ${out}`);
  console.log(`  tx ${txHash} @ block ${receipt.blockNumber}`);
  console.log(`  ${match.from} -> ${match.to}  ${fmtTorus(match.value)} TORUS`);
  console.log(`Next: stamp the proof, pay out, then \`just manual-payout ${wallet} <extrinsic>\`.`);
  return proof;
}

export interface PayoutOptions {
  manualDir?: string;
  now?: Date;
}

export async function cmdPayout(
  rawWallet: string,
  extrinsicHash: string,
  blockHash: string | null = null,
  opts: PayoutOptions = {},
): Promise<Payout> {
  const wallet = ethers.getAddress(rawWallet);
  const manualDir = opts.manualDir ?? envString("CLAIM_MANUAL_DIR", DEFAULT_MANUAL_DIR);

  const intent = loadJson(intentPath(manualDir, wallet), IntentSchema);
  // proof must exist + be stamped before payout (enforces intent -> proof ->
  // payout ordering, each stage precommitted via OTS before the next)
  const prPath = proofPath(manualDir, wallet);
  loadJson(prPath, ProofSchema);
  requireStamped(prPath);
  const out = payoutPath(manualDir, wallet);
  refuseOverwrite(out);

  const payout: Payout = {
    schema: "torus-manual-claim-payout-v1",
    baseWallet: wallet,
    ss58Payout: intent.ss58Payout,
    paidAmountRaw: intent.owedAmountRaw, // gross
    payout: {
      chain: "torus-substrate",
      extrinsicHash,
      blockHash,
    },
    paidAt: (opts.now ?? new Date()).toISOString(),
  };
  PayoutSchema.parse(payout);
  writeCanonical(out, payout);

  console.log(`payout recorded: ${out}`);
  console.log(`  ${fmtTorus(BigInt(payout.paidAmountRaw))} TORUS -> ${payout.ss58Payout}`);
  console.log(`  extrinsic ${extrinsicHash}`);
  console.log("Next: stamp the payout to close the entry.");
  return payout;
}

export interface VerifyEntryResult {
  baseWallet: string;
  stages: { intent: boolean; proof: boolean; payout: boolean };
  problems: string[];
}

export interface VerifyEntryOptions {
  custodyPath?: string;
  manualDir?: string;
}

// Offline data-consistency check of one entry. Complements (does not replace) the
// OTS verification done by the `manual-verify` just recipe.
export function cmdVerifyEntry(
  rawWallet: string,
  opts: VerifyEntryOptions = {},
): VerifyEntryResult {
  const wallet = ethers.getAddress(rawWallet);
  const custodyPath = opts.custodyPath ?? envString("CLAIM_CUSTODY_PATH", DEFAULT_CUSTODY);
  const manualDir = opts.manualDir ?? envString("CLAIM_MANUAL_DIR", DEFAULT_MANUAL_DIR);
  const problems: string[] = [];

  const custody = JSON.parse(fs.readFileSync(custodyPath, "utf8")) as CustodyFile;
  const recipient = findCustody(custody, wallet);
  if (recipient === null) {
    problems.push(`wallet not in custody file ${custodyPath}`);
  }

  const inPath = intentPath(manualDir, wallet);
  const prPath = proofPath(manualDir, wallet);
  const poPath = payoutPath(manualDir, wallet);
  const stages = {
    intent: fs.existsSync(inPath),
    proof: fs.existsSync(prPath),
    payout: fs.existsSync(poPath),
  };
  if (!stages.intent) {
    problems.push("no intent record");
    return { baseWallet: wallet, stages, problems };
  }

  const intent = loadJson(inPath, IntentSchema);
  if (ethers.getAddress(intent.baseWallet) !== wallet) problems.push("intent.baseWallet mismatch");
  if (recipient !== null) {
    if (intent.owedAmountRaw !== recipient.amountRaw) {
      problems.push(
        `intent.owedAmountRaw ${intent.owedAmountRaw} != custody amountRaw ${recipient.amountRaw}`,
      );
    }
    const custodySha = sha256File(custodyPath);
    if (intent.custody.sha256 !== custodySha) {
      problems.push(`intent.custody.sha256 ${intent.custody.sha256} != current ${custodySha}`);
    }
  }

  if (stages.proof) {
    const proof = loadJson(prPath, ProofSchema);
    if (ethers.getAddress(proof.baseWallet) !== wallet) problems.push("proof.baseWallet mismatch");
    const intentSha = sha256File(inPath);
    if (proof.intentSha256 !== intentSha) {
      problems.push(`proof.intentSha256 ${proof.intentSha256} != intent ${intentSha}`);
    }
    if (ethers.getAddress(proof.provingTx.from) !== wallet) {
      problems.push("proof.provingTx.from != baseWallet");
    }
    if (ethers.getAddress(proof.provingTx.to) !== ethers.getAddress(intent.challenge.destination)) {
      problems.push("proof.provingTx.to != challenge.destination");
    }
    if (proof.provingTx.valueRaw !== intent.challenge.amountRaw) {
      problems.push("proof.provingTx.valueRaw != challenge.amountRaw");
    }
  }

  if (stages.payout) {
    if (!stages.proof) problems.push("payout present without proof");
    const payout = loadJson(poPath, PayoutSchema);
    if (ethers.getAddress(payout.baseWallet) !== wallet)
      problems.push("payout.baseWallet mismatch");
    if (payout.paidAmountRaw !== intent.owedAmountRaw) {
      problems.push(`payout.paidAmountRaw ${payout.paidAmountRaw} != owed ${intent.owedAmountRaw}`);
    }
    if (payout.ss58Payout !== intent.ss58Payout) {
      problems.push("payout.ss58Payout != intent.ss58Payout");
    }
  }

  return { baseWallet: wallet, stages, problems };
}

// ---- dispatch ----
async function main(): Promise<void> {
  const [cmd, a, b, c] = process.argv.slice(2);
  switch (cmd) {
    case "intent": {
      if (!a || !b) throw new Error("usage: manualClaim.ts intent <baseWallet> <ss58Payout>");
      await cmdIntent(a, b);
      return;
    }
    case "verify-proof": {
      if (!a || !b) throw new Error("usage: manualClaim.ts verify-proof <baseWallet> <txhash>");
      await cmdVerifyProof(a, b);
      return;
    }
    case "payout": {
      if (!a || !b)
        throw new Error("usage: manualClaim.ts payout <baseWallet> <extrinsicHash> [blockHash]");
      await cmdPayout(a, b, c ?? null);
      return;
    }
    case "verify-entry": {
      if (!a) throw new Error("usage: manualClaim.ts verify-entry <baseWallet>");
      const result = cmdVerifyEntry(a);
      const present = Object.entries(result.stages)
        .filter(([, v]) => v)
        .map(([k]) => k)
        .join(" + ");
      console.log(`entry ${result.baseWallet}: stages = ${present || "none"}`);
      if (result.problems.length === 0) {
        console.log("OK: data consistent (run ots verify for the Bitcoin timestamps).");
      } else {
        console.log(`FAIL: ${result.problems.length} problem(s):`);
        for (const p of result.problems) console.log(`  - ${p}`);
        process.exitCode = 1;
      }
      return;
    }
    default:
      throw new Error(
        "usage: manualClaim.ts <intent|verify-proof|payout|verify-entry> ...  (see claim/MANUAL-CLAIM.md)",
      );
  }
}

// Run only when invoked directly (not when imported by tests).
if (import.meta.main) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
