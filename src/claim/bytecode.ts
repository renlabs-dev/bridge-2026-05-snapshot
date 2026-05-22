// EVM bytecode helpers for comparing a locally-built contract against what is
// deployed on-chain. The two never match byte-for-byte because (a) the contract
// has immutables that are zero in the build artifact but baked into the deployed
// runtime, and (b) the trailing CBOR metadata hash differs across compiler
// front-ends (hardhat vs forge serialize settings/paths differently) even at the
// same solc version. So we compare the *executable code section*: strip the
// metadata trailer and reconcile the immutable byte ranges on both sides. That
// holds as long as solc version + optimizer + evmVersion match (here: 0.8.24 /
// 200 / paris -- TorusEVM has no PUSH0).
//
// Two ways to reconcile the immutable ranges:
//   - maskImmutables: zero them out -- treats their value as a don't-care. Only
//     safe when the value is verified through some *other* channel for *every*
//     reference site (not just one), otherwise a divergent site is hidden.
//   - fillImmutables: overwrite them with a known, separately-verified value, so
//     the immutable bytes are still part of the compared image. Pair with
//     readImmutables to assert every on-chain span actually holds that value.
// The deployed-vs-source check (checkDeployment.ts) uses the latter.

export interface ImmutableRef {
  start: number;
  length: number;
}

// Forge artifact shape: deployedBytecode.immutableReferences maps an AST id to a
// list of {start, length} byte offsets within the deployed bytecode.
export type ImmutableReferences = Record<string, ImmutableRef[]>;

export function strip0x(hex: string): string {
  return hex.startsWith("0x") ? hex.slice(2) : hex;
}

/**
 * Strip the trailing Solidity CBOR metadata. The last two bytes are the
 * big-endian byte length L of the CBOR blob; the metadata is those L bytes plus
 * the 2 length bytes. Returns the executable code section (no `0x`) and the
 * number of trailing bytes removed. If the trailer is implausible (would consume
 * the whole code), nothing is stripped.
 */
export function stripMetadata(hex: string): { code: string; trailerBytes: number } {
  const bytes = Buffer.from(strip0x(hex), "hex");
  if (bytes.length < 2) {
    return { code: bytes.toString("hex"), trailerBytes: 0 };
  }
  const metaLen = ((bytes.at(-2) ?? 0) << 8) | (bytes.at(-1) ?? 0);
  const trailer = metaLen + 2;
  // The trailer must leave a non-empty code section AND actually look like
  // Solidity CBOR metadata (a CBOR map -- major type 5, high nibble 0xa). A
  // length that would consume the whole buffer, a zero-length blob, or a tail
  // that is not a CBOR map is treated as "nothing to strip". This fails closed:
  // an unstripped tail makes the equivalence comparison *mismatch* rather than
  // silently dropping real executable bytes (which could hide a difference).
  if (trailer < 3 || trailer >= bytes.length) {
    return { code: bytes.toString("hex"), trailerBytes: 0 };
  }
  const cborStart = bytes.length - trailer;
  if (((bytes.at(cborStart) ?? 0) & 0xe0) !== 0xa0) {
    return { code: bytes.toString("hex"), trailerBytes: 0 };
  }
  return { code: bytes.subarray(0, cborStart).toString("hex"), trailerBytes: trailer };
}

/** Zero out the immutable byte ranges so a placeholder (build) and a baked value
 * (deployed) compare equal. Operates on the raw bytecode (immutable offsets are
 * relative to the full deployed bytecode, before metadata stripping). */
export function maskImmutables(hex: string, refs: ImmutableReferences): string {
  const bytes = Buffer.from(strip0x(hex), "hex");
  for (const spans of Object.values(refs)) {
    for (const { start, length } of spans) {
      if (start + length > bytes.length) {
        throw new Error(`immutable span ${start}+${length} out of range (len ${bytes.length})`);
      }
      bytes.fill(0, start, start + length);
    }
  }
  return bytes.toString("hex");
}

/** Canonical comparable runtime: mask immutables first (offsets are into the full
 * bytecode), then strip the metadata trailer. */
export function runtimeCodeSection(hex: string, refs: ImmutableReferences): string {
  return stripMetadata(maskImmutables(hex, refs)).code;
}

/** Read each immutable span out of `hex`, grouped by AST id, as lowercase hex.
 * Lets the caller assert the *value* baked at every reference site instead of
 * masking it away -- a deployment that put the expected value at one site (e.g.
 * the public getter) but a different value at another (e.g. a Merkle-proof
 * verification site) is only detectable by reading every span. */
export function readImmutables(hex: string, refs: ImmutableReferences): Record<string, string[]> {
  const bytes = Buffer.from(strip0x(hex), "hex");
  const out: Record<string, string[]> = {};
  for (const [id, spans] of Object.entries(refs)) {
    out[id] = spans.map(({ start, length }) => {
      if (start + length > bytes.length) {
        throw new Error(`immutable span ${start}+${length} out of range (len ${bytes.length})`);
      }
      return bytes.subarray(start, start + length).toString("hex");
    });
  }
  return out;
}

/** Overwrite every immutable span in `hex` with `valueHex` (no `0x`). Unlike
 * maskImmutables (which zeroes the spans, making the immutable bytes a don't-care
 * in any later comparison), this fills them with a *known, separately-verified*
 * value so those bytes are still compared. `valueHex`'s byte length must equal
 * every span's length -- a mismatch throws (fail closed) rather than silently
 * mis-filling. */
export function fillImmutables(hex: string, refs: ImmutableReferences, valueHex: string): string {
  const bytes = Buffer.from(strip0x(hex), "hex");
  const value = Buffer.from(strip0x(valueHex), "hex");
  for (const spans of Object.values(refs)) {
    for (const { start, length } of spans) {
      if (start + length > bytes.length) {
        throw new Error(`immutable span ${start}+${length} out of range (len ${bytes.length})`);
      }
      if (length !== value.length) {
        throw new Error(`immutable span length ${length} != fill value length ${value.length}`);
      }
      value.copy(bytes, start);
    }
  }
  return bytes.toString("hex");
}
