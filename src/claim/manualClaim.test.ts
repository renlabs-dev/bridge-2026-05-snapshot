import { expect, test } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ethers } from "ethers";
import { PINNED } from "../params.ts";
import {
  cmdIntent,
  cmdPayout,
  cmdVerifyEntry,
  cmdVerifyProof,
  extractErc20Transfers,
  findCustody,
  findMatchingTransfer,
  generateChallenge,
} from "./manualClaim.ts";
import { isValidSs58 } from "./ss58.ts";

const WALLET = ethers.getAddress("0xE917e82D563566234d2060cc062a9cc9039a5d49");
const SS58 = "5Dr24SR8LCRsG3pGb4VjUE11yEjuvWhoHk4cLBmN85znWzp6";
const TOKEN = ethers.getAddress(PINNED.sourceToken);
const TRANSFER_EVENT = "event Transfer(address indexed from, address indexed to, uint256 value)";
const BLOCKHASH = `0x${"bb".repeat(32)}`;
const TX = `0x${"ab".repeat(32)}`;

// Deterministic rng for reproducible challenges in tests.
function fixedRng(byte: number): (n: number) => Uint8Array {
  return (n) => new Uint8Array(n).fill(byte);
}

function makeFixture(): { dir: string; custodyPath: string; manualDir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "manualclaim-"));
  const custodyPath = path.join(dir, "contract-custody.json");
  fs.writeFileSync(
    custodyPath,
    JSON.stringify({
      schema: "torus-base-migration-contract-custody-v1",
      snapshotBlock: PINNED.snapshotBlock,
      recipients: [
        {
          address: WALLET,
          amount: "1.0",
          amountRaw: "1000000000000000000",
          taintAmount: "0.0",
          taintAmountRaw: "0",
        },
      ],
    }),
  );
  return { dir, custodyPath, manualDir: path.join(dir, "manual-claims") };
}

// Simulate `ots stamp` by creating the .ots sidecar the tool requires before a
// stage can advance.
function stamp(filePath: string): void {
  fs.writeFileSync(`${filePath}.ots`, "ots");
}
function intentFile(manualDir: string): string {
  return path.join(manualDir, WALLET.toLowerCase(), "01-intent.json");
}
function proofFile(manualDir: string): string {
  return path.join(manualDir, WALLET.toLowerCase(), "02-proof.json");
}

function transferLog(token: string, from: string, to: string, value: bigint) {
  const iface = new ethers.Interface([TRANSFER_EVENT]);
  const enc = iface.encodeEventLog("Transfer", [from, to, value]);
  return { address: token, topics: enc.topics, data: enc.data };
}

function stubProvider(opts: {
  chainId?: number;
  receipt: { blockNumber: number; logs: ReturnType<typeof transferLog>[] } | null;
  blockTs?: number;
  tip?: number;
}) {
  const receipt = opts.receipt === null ? null : { blockHash: BLOCKHASH, ...opts.receipt };
  return {
    getNetwork: async () => ({ chainId: BigInt(opts.chainId ?? 8453) }),
    getBlockNumber: async () => opts.tip ?? (opts.receipt?.blockNumber ?? 0) + 1000,
    getTransactionReceipt: async () => receipt,
    getBlock: async () => ({ timestamp: opts.blockTs ?? 1_900_000_000 }),
  };
}

async function intentFor(custodyPath: string, manualDir: string) {
  return cmdIntent(WALLET, SS58, {
    custodyPath,
    manualDir,
    now: new Date("2026-05-25T00:00:00Z"),
    getTokenBalance: async () => 1_000_000n,
    rng: fixedRng(7),
  });
}

test("findCustody matches case-insensitively and misses unknown", () => {
  const custody = { recipients: [{ address: WALLET, amount: "1.0", amountRaw: "1" }] };
  expect(findCustody(custody, WALLET.toLowerCase())?.amountRaw).toBe("1");
  expect(findCustody(custody, "0x0000000000000000000000000000000000000001")).toBeNull();
});

test("generateChallenge yields an amount strictly below balance and is deterministic", () => {
  const balance = 1_000_000n;
  const a = generateChallenge(balance, fixedRng(7));
  const b = generateChallenge(balance, fixedRng(7));
  expect(a.destination).toBe(b.destination);
  expect(a.amountRaw).toBe(b.amountRaw);
  expect(a.amountRaw).toBeGreaterThanOrEqual(1n);
  expect(a.amountRaw).toBeLessThan(balance);
  expect(ethers.isAddress(a.destination)).toBe(true);
});

test("generateChallenge refuses a too-low balance", () => {
  expect(() => generateChallenge(1n, fixedRng(7))).toThrow();
});

test("isValidSs58 accepts a good address and rejects bad checksum / junk", () => {
  expect(isValidSs58(SS58)).toBe(true);
  // flip the last base58 char -> checksum no longer matches
  expect(isValidSs58(`${SS58.slice(0, -1)}7`)).toBe(false);
  expect(isValidSs58("not-an-address")).toBe(false);
  expect(isValidSs58("")).toBe(false);
});

test("extractErc20Transfers + findMatchingTransfer pick the right transfer", () => {
  const dest = "0x0707070707070707070707070707070707070707";
  const logs = [
    transferLog(TOKEN, WALLET, dest, 42n),
    // a transfer of a different token must be ignored
    transferLog("0x1111111111111111111111111111111111111111", WALLET, dest, 42n),
  ];
  const transfers = extractErc20Transfers(logs, TOKEN);
  expect(transfers.length).toBe(1);
  expect(findMatchingTransfer(transfers, { from: WALLET, to: dest, value: 42n })).not.toBeNull();
  expect(findMatchingTransfer(transfers, { from: WALLET, to: dest, value: 43n })).toBeNull();
});

test("cmdIntent rejects a wallet absent from custody", async () => {
  const { custodyPath, manualDir } = makeFixture();
  await expect(
    cmdIntent("0x0000000000000000000000000000000000000009", SS58, {
      custodyPath,
      manualDir,
      getTokenBalance: async () => 1_000_000n,
      rng: fixedRng(7),
    }),
  ).rejects.toThrow();
});

test("cmdIntent rejects an invalid SS58 payout address", async () => {
  const { custodyPath, manualDir } = makeFixture();
  await expect(
    cmdIntent(WALLET, `${SS58.slice(0, -1)}7`, {
      custodyPath,
      manualDir,
      getTokenBalance: async () => 1_000_000n,
      rng: fixedRng(7),
    }),
  ).rejects.toThrow();
});

test("cmdIntent writes a gross-amount intent with a sub-balance challenge", async () => {
  const { custodyPath, manualDir } = makeFixture();
  const intent = await intentFor(custodyPath, manualDir);
  expect(intent.owedAmountRaw).toBe("1000000000000000000"); // gross
  expect(BigInt(intent.challenge.amountRaw)).toBeLessThan(1_000_000n);
  expect(intent.challenge.token).toBe(TOKEN);
  expect(fs.existsSync(intentFile(manualDir))).toBe(true);
});

test("full chain: intent -> verify-proof -> payout -> verify-entry is consistent", async () => {
  const { custodyPath, manualDir } = makeFixture();
  const intent = await intentFor(custodyPath, manualDir);
  stamp(intentFile(manualDir));

  const value = BigInt(intent.challenge.amountRaw);
  const receipt = {
    blockNumber: 99,
    logs: [transferLog(TOKEN, WALLET, intent.challenge.destination, value)],
  };
  const proof = await cmdVerifyProof(WALLET, TX, {
    manualDir,
    provider: stubProvider({ receipt, blockTs: 1_900_000_000 }),
    now: new Date("2026-05-25T01:00:00Z"),
  });
  expect(proof.provingTx.valueRaw).toBe(value.toString());
  expect(proof.provingTx.blockHash).toBe(BLOCKHASH);
  expect(proof.provingTx.confirmations).toBeGreaterThanOrEqual(30);
  stamp(proofFile(manualDir));

  const payout = await cmdPayout(WALLET, `0x${"cd".repeat(32)}`, null, {
    manualDir,
    now: new Date("2026-05-25T02:00:00Z"),
  });
  expect(payout.paidAmountRaw).toBe(intent.owedAmountRaw);

  const result = cmdVerifyEntry(WALLET, { custodyPath, manualDir });
  expect(result.problems).toEqual([]);
  expect(result.stages).toEqual({ intent: true, proof: true, payout: true });
});

test("cmdVerifyProof refuses until the intent is timestamped", async () => {
  const { custodyPath, manualDir } = makeFixture();
  const intent = await intentFor(custodyPath, manualDir);
  const value = BigInt(intent.challenge.amountRaw);
  // no stamp() -> must refuse
  await expect(
    cmdVerifyProof(WALLET, TX, {
      manualDir,
      provider: stubProvider({
        receipt: {
          blockNumber: 99,
          logs: [transferLog(TOKEN, WALLET, intent.challenge.destination, value)],
        },
      }),
    }),
  ).rejects.toThrow();
});

test("cmdVerifyProof rejects a wrong destination / amount / sender", async () => {
  const { custodyPath, manualDir } = makeFixture();
  const intent = await intentFor(custodyPath, manualDir);
  stamp(intentFile(manualDir));
  const value = BigInt(intent.challenge.amountRaw);
  const other = "0x0202020202020202020202020202020202020202";

  await expect(
    cmdVerifyProof(WALLET, TX, {
      manualDir,
      provider: stubProvider({
        receipt: { blockNumber: 1, logs: [transferLog(TOKEN, WALLET, other, value)] },
      }),
    }),
  ).rejects.toThrow();

  await expect(
    cmdVerifyProof(WALLET, TX, {
      manualDir,
      provider: stubProvider({
        receipt: {
          blockNumber: 1,
          logs: [transferLog(TOKEN, WALLET, intent.challenge.destination, value + 1n)],
        },
      }),
    }),
  ).rejects.toThrow();

  await expect(
    cmdVerifyProof(WALLET, TX, {
      manualDir,
      provider: stubProvider({
        receipt: {
          blockNumber: 1,
          logs: [transferLog(TOKEN, other, intent.challenge.destination, value)],
        },
      }),
    }),
  ).rejects.toThrow();
});

test("cmdVerifyProof rejects unmined tx, wrong chainId, and too-few confirmations", async () => {
  const { custodyPath, manualDir } = makeFixture();
  const intent = await intentFor(custodyPath, manualDir);
  stamp(intentFile(manualDir));
  const value = BigInt(intent.challenge.amountRaw);
  const goodLog = transferLog(TOKEN, WALLET, intent.challenge.destination, value);

  // unmined
  await expect(
    cmdVerifyProof(WALLET, TX, { manualDir, provider: stubProvider({ receipt: null }) }),
  ).rejects.toThrow();

  // wrong chainId
  await expect(
    cmdVerifyProof(WALLET, TX, {
      manualDir,
      provider: stubProvider({ chainId: 1, receipt: { blockNumber: 1, logs: [] } }),
    }),
  ).rejects.toThrow();

  // too few confirmations (tip only 5 blocks ahead, min default 30)
  await expect(
    cmdVerifyProof(WALLET, TX, {
      manualDir,
      provider: stubProvider({ receipt: { blockNumber: 1000, logs: [goodLog] }, tip: 1005 }),
    }),
  ).rejects.toThrow();
});

test("cmdPayout refuses before a proof exists or is timestamped", async () => {
  const { custodyPath, manualDir } = makeFixture();
  const intent = await intentFor(custodyPath, manualDir);
  stamp(intentFile(manualDir));

  // no proof yet
  await expect(cmdPayout(WALLET, `0x${"cd".repeat(32)}`, null, { manualDir })).rejects.toThrow();

  // proof written but not stamped
  const value = BigInt(intent.challenge.amountRaw);
  await cmdVerifyProof(WALLET, TX, {
    manualDir,
    provider: stubProvider({
      receipt: {
        blockNumber: 99,
        logs: [transferLog(TOKEN, WALLET, intent.challenge.destination, value)],
      },
    }),
  });
  await expect(cmdPayout(WALLET, `0x${"cd".repeat(32)}`, null, { manualDir })).rejects.toThrow();
});

test("cmdVerifyEntry flags a tampered owed amount", async () => {
  const { custodyPath, manualDir } = makeFixture();
  await intentFor(custodyPath, manualDir);
  const inPath = intentFile(manualDir);
  const intent = JSON.parse(fs.readFileSync(inPath, "utf8"));
  intent.owedAmountRaw = "999"; // tamper
  fs.writeFileSync(inPath, JSON.stringify(intent));

  const result = cmdVerifyEntry(WALLET, { custodyPath, manualDir });
  expect(result.problems.some((p) => p.includes("owedAmountRaw"))).toBe(true);
});
