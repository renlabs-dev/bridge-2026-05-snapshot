import { expect, test } from "bun:test";
import { ethers } from "ethers";
import { TRANSFER_TOPIC } from "./constants.ts";
import { trackAttackerTaint } from "./taint.ts";
import type { LogEntry } from "./types.ts";

const ZERO = ethers.ZeroAddress;
const addr = (h: string) => ethers.getAddress(ethers.zeroPadValue(`0x${h}`, 20));
const ATK = addr("a77a");
const ALICE = addr("a11c");
const BOB = addr("b0b0");
const POOL = addr("900d");

let seq = 0;
function transfer(from: string, to: string, value: bigint): LogEntry {
  seq += 1;
  return {
    address: "0x0000000000000000000000000000000000000123",
    blockNumber: seq,
    transactionHash: `0x${seq.toString(16).padStart(64, "0")}`,
    transactionIndex: 0,
    index: seq,
    data: ethers.AbiCoder.defaultAbiCoder().encode(["uint256"], [value]),
    topics: [TRANSFER_TOPIC, ethers.zeroPadValue(from, 32), ethers.zeroPadValue(to, 32)],
  };
}

test("taint: introduce at attacker, propagate (infect), burn, passthrough not infected", () => {
  const logs = [
    transfer(ZERO, ATK, 100n), // mint to attacker -> introduced 100
    transfer(ATK, ALICE, 60n), // attacker -> alice: moves 60 taint, infects alice
    transfer(ALICE, ZERO, 10n), // alice burns 10 (of tainted) -> burned 10
    transfer(ALICE, POOL, 5n), // alice -> pool (passthrough): moves taint but pool NOT infected
  ];
  const { taint, infected, introduced, burned, currentTaint } = trackAttackerTaint({
    transferLogs: logs,
    attacker: ATK,
    passthroughAddresses: new Set([POOL]),
  });

  expect(introduced).toBe(100n);
  expect(burned).toBe(10n);
  expect(infected.has(ATK)).toBe(true);
  expect(infected.has(ALICE)).toBe(true);
  expect(infected.has(POOL)).toBe(false); // passthrough excluded from infection
  // attacker kept 40, alice received 60, burned 10, moved 5 to pool -> alice 45, pool 5
  expect(taint.get(ATK)).toBe(40n);
  expect(taint.get(ALICE)).toBe(45n);
  expect(taint.get(POOL)).toBe(5n);
  expect(currentTaint).toBe(90n); // 100 introduced - 10 burned
});

test("taint: movedTaint is min(fromTaint, amount); clean funds carry no taint", () => {
  const logs = [
    transfer(ZERO, ALICE, 100n), // alice clean 100, not from attacker
    transfer(ALICE, BOB, 30n), // alice has 0 taint -> moves 0
  ];
  const { taint, infected, introduced } = trackAttackerTaint({
    transferLogs: logs,
    attacker: ATK,
    passthroughAddresses: new Set(),
  });
  expect(introduced).toBe(0n);
  expect(taint.size).toBe(0);
  expect(infected.has(BOB)).toBe(false);
});
