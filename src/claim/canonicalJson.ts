// Deterministic JSON for the manual-claim audit trail.
//
// Each record (intent / proof / payout) is OpenTimestamps-stamped, so its bytes
// must be stable and reproducible: the `.ots` proof commits to the file hash, and
// a verifier re-serializing the same object has to get the same file that was
// stamped. We achieve that by sorting object keys recursively and emitting
// compact JSON with a single trailing newline. Amounts are always decimal strings
// (never JS numbers or bigints) so there is no float/precision ambiguity.

import fs from "node:fs";

type Json = string | number | boolean | null | Json[] | { [key: string]: Json };

// Recursively sort object keys so the serialization is independent of insertion
// order. Rejects bigint/undefined/functions -- callers must pre-stringify
// amounts so the stamped bytes are unambiguous.
function sortValue(value: unknown): Json {
  if (value === null) return null;
  if (Array.isArray(value)) return value.map(sortValue);
  const t = typeof value;
  if (t === "bigint") {
    throw new Error("canonicalJson: bigint not allowed; stringify amounts first");
  }
  if (t === "number") {
    if (!Number.isFinite(value as number)) {
      throw new Error("canonicalJson: non-finite number");
    }
    return value as number;
  }
  if (t === "string" || t === "boolean") return value as string | boolean;
  if (t === "object") {
    const out: { [key: string]: Json } = {};
    for (const key of Object.keys(value as object).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v === undefined) continue; // drop undefined keys
      out[key] = sortValue(v);
    }
    return out;
  }
  throw new Error(`canonicalJson: unsupported value type ${t}`);
}

// Canonical string WITHOUT trailing newline (compact, sorted keys).
export function canonicalStringify(value: unknown): string {
  return JSON.stringify(sortValue(value));
}

// Write the canonical record to disk (canonical string + one trailing newline),
// so `sha256File` over the written file is reproducible by anyone.
export function writeCanonical(filePath: string, value: unknown): void {
  fs.writeFileSync(filePath, `${canonicalStringify(value)}\n`);
}
