// Shared digest helpers for pin (writes the manifest) and verify (checks it),
// so both compute integrity hashes the same way.
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

export function sha256File(filePath: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

export interface DirDigest {
  count: number;
  bytes: number;
  sha256: string;
}

// One combined digest over a cache directory: detects any added, removed, or
// modified file. Per-file digests would bloat the manifest (the call cache is
// ~1800 files).
export function dirDigest(dir: string): DirDigest {
  const files = fs
    .readdirSync(dir)
    .filter((file) => file.endsWith(".json"))
    .sort();
  let bytes = 0;
  const combined = crypto.createHash("sha256");
  for (const file of files) {
    const data = fs.readFileSync(path.join(dir, file));
    bytes += data.length;
    combined.update(`${file}\0${crypto.createHash("sha256").update(data).digest("hex")}\n`);
  }
  return { count: files.length, bytes, sha256: combined.digest("hex") };
}
