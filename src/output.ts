import fs from "node:fs";
import path from "node:path";

export function writeJson(filePath: string, payload: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(payload, null, 2)}\n`);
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
