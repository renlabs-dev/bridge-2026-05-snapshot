import { expect, test } from "bun:test";
import {
  fillImmutables,
  maskImmutables,
  readImmutables,
  runtimeCodeSection,
  strip0x,
  stripMetadata,
} from "./bytecode.ts";

test("strip0x", () => {
  expect(strip0x("0xabcd")).toBe("abcd");
  expect(strip0x("abcd")).toBe("abcd");
});

test("stripMetadata removes the CBOR trailer by its 2-byte length", () => {
  // code = "6001" (PUSH1 1); metadata = 3 bytes "aabbcc"; trailer length = 0x0003
  const code = "6001";
  const meta = "aabbcc";
  const trailerLen = "0003";
  const full = `0x${code}${meta}${trailerLen}`;
  const out = stripMetadata(full);
  expect(out.code).toBe(code);
  expect(out.trailerBytes).toBe(3 + 2);
});

test("stripMetadata leaves code alone when the trailer is implausible", () => {
  // declared length 0xffff exceeds the buffer -> nothing stripped
  const full = "0x6001ffff";
  const out = stripMetadata(full);
  expect(out.code).toBe("6001ffff");
  expect(out.trailerBytes).toBe(0);
});

test("stripMetadata leaves code alone when the trailer would consume the whole buffer", () => {
  // 3-byte buffer, declared metaLen 1 -> trailer 3 == length: stripping would
  // leave an empty code section, so nothing is stripped (regression).
  const full = "0xa10001";
  const out = stripMetadata(full);
  expect(out.code).toBe("a10001");
  expect(out.trailerBytes).toBe(0);
});

test("stripMetadata leaves code alone when the trailer is not CBOR metadata", () => {
  // metaLen 1 -> trailer 3 leaves 2 code bytes, but the trailer's first byte
  // 0xff is not a CBOR map header (major type 5, high nibble 0xa) -> not stripped.
  const full = "0x6001ff0001";
  const out = stripMetadata(full);
  expect(out.code).toBe("6001ff0001");
  expect(out.trailerBytes).toBe(0);
});

test("maskImmutables zeroes the declared byte ranges", () => {
  // 8 bytes; mask bytes [2,4) and [6,7)
  const hex = "00112233445566778899".slice(0, 16); // "0011223344556677"
  const refs = { "1": [{ start: 2, length: 2 }], "2": [{ start: 6, length: 1 }] };
  const out = maskImmutables(`0x${hex}`, refs);
  expect(out).toBe("00110000445500" + "77");
});

test("maskImmutables throws on out-of-range spans", () => {
  expect(() => maskImmutables("0x0011", { "1": [{ start: 1, length: 5 }] })).toThrow();
});

test("runtimeCodeSection masks then strips (immutable inside code, metadata after)", () => {
  // code(6 bytes incl 1 immutable byte at offset 4) + meta(2 bytes) + len(0x0002)
  // raw: 60 01 60 02 [imm] 00  | aa bb | 0002
  const raw = "0x600160" + "02" + "ff" + "00" + "aabb" + "0002";
  const refs = { "1": [{ start: 4, length: 1 }] }; // the "ff" immutable
  const out = runtimeCodeSection(raw, refs);
  // masked: 600160 02 00 00 aabb 0002 -> strip 4-byte trailer (aabb+0002)
  expect(out).toBe("6001600200" + "00");
});

test("readImmutables returns the bytes at each span, grouped by id", () => {
  const refs = {
    "1": [
      { start: 0, length: 2 },
      { start: 4, length: 2 },
    ],
  };
  expect(readImmutables("0x00112233445566778899", refs)).toEqual({ "1": ["0011", "4455"] });
});

test("readImmutables surfaces a span that diverges from the others (the merkleRoot attack)", () => {
  // The same immutable (merkleRoot) is inlined at multiple offsets. A malicious
  // deploy could bake the real root at the getter site but a different root at a
  // verification site. Masking both away hides it; reading every span exposes it.
  const root = "aa".repeat(32);
  const evil = "bb".repeat(32);
  const code = `0x60${root}60${evil}`; // PUSH root, PUSH evil
  const refs = {
    "1841": [
      { start: 1, length: 32 },
      { start: 34, length: 32 },
    ],
  };
  const spans = readImmutables(code, refs)["1841"] ?? [];
  expect(spans).toEqual([root, evil]);
  // checkDeployment rejects unless EVERY span equals the verified root.
  expect(spans.every((s) => s === root)).toBe(false);
});

test("fillImmutables overwrites every span with the value (vs masking to zero)", () => {
  const refs = {
    "1": [
      { start: 2, length: 2 },
      { start: 6, length: 2 },
    ],
  };
  expect(fillImmutables("0x0000000000000000", refs, "abcd")).toBe("0000abcd0000abcd");
});

test("fillImmutables throws when the value length != span length", () => {
  const refs = { "1": [{ start: 0, length: 2 }] };
  expect(() => fillImmutables("0x00000000", refs, "abcd")).not.toThrow();
  expect(() => fillImmutables("0x00000000", refs, "ab")).toThrow();
});

test("fillImmutables throws on out-of-range spans", () => {
  expect(() => fillImmutables("0x0011", { "1": [{ start: 1, length: 2 }] }, "abcd")).toThrow();
});

test("fill-then-strip: zero placeholder and baked value reconcile to the same image", () => {
  // The deployment-check shape: local artifact has a zero immutable placeholder,
  // the deployed runtime has the baked root; filling both with the verified root
  // and stripping the (identical) metadata yields the same code section.
  const root = "cd".repeat(32);
  const refs = { "1": [{ start: 1, length: 32 }] };
  const local = `0x60${"00".repeat(32)}a1000002`; // 0x60 + placeholder + CBOR map + len 0x0002
  const deployed = `0x60${root}a1000002`;
  const lOut = stripMetadata(fillImmutables(local, refs, root)).code;
  const dOut = stripMetadata(fillImmutables(deployed, refs, root)).code;
  expect(lOut).toBe(dOut);
  expect(lOut).toBe(`60${root}`);
});
