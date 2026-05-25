// Real SS58 address validation (base58 decode + blake2b checksum), so a typo'd
// or wrong-network payout address can't be recorded and then paid irreversibly.
//
// SS58 layout: base58( prefix(1-2 bytes) || accountId(32 bytes) || checksum(2 bytes) ),
// checksum = blake2b-512("SS58PRE" || prefix || accountId)[0..2].
//
// blake2b comes from @noble/hashes (pinned transitively via ethers in bun.lock);
// base58 decoding from ethers. We validate the checksum (the typo guard) and the
// structural shape but do NOT hard-enforce a specific network prefix here;
// generic substrate addresses (prefix 42, "5...") pass.

import { blake2b } from "@noble/hashes/blake2b";
import { ethers } from "ethers";

const SS58PRE = new TextEncoder().encode("SS58PRE");

function base58ToBytes(address: string): Uint8Array {
  // ethers.decodeBase58 -> bigint, which drops leading zero bytes; re-pad them
  // from the count of leading '1' chars (base58 encodes a zero byte as '1').
  const value = ethers.decodeBase58(address);
  let hex = value.toString(16);
  if (hex.length % 2 === 1) hex = `0${hex}`;
  const body = ethers.getBytes(`0x${hex}`);
  let leadingZeros = 0;
  for (const ch of address) {
    if (ch === "1") leadingZeros += 1;
    else break;
  }
  if (leadingZeros === 0) return body;
  const out = new Uint8Array(leadingZeros + body.length);
  out.set(body, leadingZeros);
  return out;
}

// True iff `address` is a structurally valid SS58 string for a 32-byte account id
// with a correct blake2b checksum.
export function isValidSs58(address: string): boolean {
  let data: Uint8Array;
  try {
    data = base58ToBytes(address);
  } catch {
    return false;
  }
  // 32-byte account id with a 1- or 2-byte network prefix + 2-byte checksum.
  if (data.length !== 35 && data.length !== 36) return false;
  const body = data.subarray(0, data.length - 2);
  const checksum = data.subarray(data.length - 2);
  const payload = new Uint8Array(SS58PRE.length + body.length);
  payload.set(SS58PRE, 0);
  payload.set(body, SS58PRE.length);
  const hash = blake2b(payload, { dkLen: 64 });
  return hash[0] === checksum[0] && hash[1] === checksum[1];
}
