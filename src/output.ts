import fs from "node:fs";
import path from "node:path";
import { format } from "./maps.ts";
import type { CustodyRow } from "./types.ts";

export function writeJson(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`);
}

// The contract-custody output: smart-contract recipients that must claim manually
// (excluded from the Merkle set). Built in one place so the record path
// (snapshot.ts) and the offline replay path (verify.ts) serialize byte-identically.
// Key order is significant -- it is compared verbatim against the pinned artifact.
export interface CustodyPayload {
  schema: string;
  sourceToken: string;
  snapshotBlock: number;
  custodyRecipientCount: number;
  custodyTotal: string;
  custodyTotalRaw: string;
  custodyTaintTotal: string;
  custodyTaintTotalRaw: string;
  recipients: CustodyRow[];
}

export function buildCustodyPayload({
  sourceToken,
  snapshotBlock,
  decimals,
  custodyRows,
  custodyTotal,
  custodyTaintTotal,
}: {
  sourceToken: string;
  snapshotBlock: number;
  decimals: number;
  custodyRows: CustodyRow[];
  custodyTotal: bigint;
  custodyTaintTotal: bigint;
}): CustodyPayload {
  return {
    schema: "torus-base-migration-contract-custody-v1",
    sourceToken,
    snapshotBlock,
    custodyRecipientCount: custodyRows.length,
    custodyTotal: format(custodyTotal, decimals),
    custodyTotalRaw: custodyTotal.toString(),
    custodyTaintTotal: format(custodyTaintTotal, decimals),
    custodyTaintTotalRaw: custodyTaintTotal.toString(),
    recipients: custodyRows,
  };
}

export interface SnapshotReport {
  invariants: { name: string; ok: boolean }[];
  totals: { name: string; value: string }[];
  pools: {
    kind: string;
    address: string;
    amount: string;
    taint: string;
    recipientCount: number;
  }[];
  files: { name: string; path: string }[];
}

export function writeReport(filePath: string, report: SnapshotReport): void {
  const lines = [
    "# TORUS Base Migration Snapshot Report",
    "",
    "This report summarizes the generated migration files and the invariant checks enforced by the script.",
    "",
    "## Invariants",
    "",
    "| Check | Result |",
    "| --- | --- |",
    ...report.invariants.map((row) => `| ${row.name} | ${row.ok ? "PASS" : "FAIL"} |`),
    "",
    "## Totals",
    "",
    "| Metric | TORUS |",
    "| --- | --- |",
    ...report.totals.map((row) => `| ${row.name} | ${row.value} |`),
    "",
    "## Pool Allocations",
    "",
    "| Kind | Holder | Amount | Attacker-Origin Taint | Recipients |",
    "| --- | --- | --- | --- | --- |",
    ...report.pools.map(
      (row) =>
        `| ${row.kind} | ${row.address} | ${row.amount} | ${row.taint} | ${row.recipientCount} |`,
    ),
    "",
    "## Output",
    "",
    "| File | Path |",
    "| --- | --- |",
    ...report.files.map((row) => `| ${row.name} | ${row.path} |`),
    "",
  ];
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, lines.join("\n"));
}
