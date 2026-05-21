// Pinned reviewed parameters that DETERMINE the snapshot output -- and therefore
// the Merkle root deployed in TorusMigrationClaim. These are intentionally
// hardcoded here in tracked, reviewable, diffable code and are NOT read from
// .env: the reproducible build's inputs must not be silently changeable by a
// local (gitignored) environment.
//
// What is NOT here (stays in .env, because it does not change the output bytes):
//   - BASE_MAINNET_RPC_URL              (which provider serves the same chain data)
//   - SNAPSHOT_LOG_CHUNK / MIN / MAX    (chunking: the adaptive fetch converges to
//     SNAPSHOT_LOG_CONCURRENCY           the same complete, deterministically-sorted
//     SNAPSHOT_CONTRACT_CHECK_CONCURRENCY log set regardless of how the range is split)
//     SNAPSHOT_LOG_TIMEOUT_MS / RETRIES
//   - SNAPSHOT_LOG_CACHE / CACHE_DIR    (caching returns identical logs)
//   - SNAPSHOT_PROGRESS                 (stderr logging only)
//   - SNAPSHOT_OUTPUT_DIR / BASENAME    (where output is written, not its contents)
//
// To reproduce against a different snapshot block or address set, edit THIS file
// -- the change is then visible in the git diff and the review.

export interface PinnedParams {
  sourceToken: string;
  fromBlock: number;
  snapshotBlock: number;
  attacker: string;
  teamBurnWallet: string;
  univ3Pools: string[];
  dexPoolAddresses: string[];
  dexInfrastructureAddresses: string[];
  univ3PositionManager: string;
  univ4PoolManager: string;
  univ4PositionManager: string;
  univ4StateView: string;
  // Token-decimal strings, parsed at load time against the on-chain token decimals.
  infectedCleanDustThreshold: string;
  prodMigrationDustThreshold: string;
}

export const PINNED: PinnedParams = {
  sourceToken: "0x78ec15c5fd8efc5e924e9eebb9e549e29c785867",
  fromBlock: 24875963,
  snapshotBlock: 45385926,
  attacker: "0xe205c25a1475c8cc5f394174583f627f2d530de9",
  teamBurnWallet: "0x5353787C5557Aa40686Acbd4f072EC0DDda5c333",
  univ3Pools: [
    "0x0eB7fbE43045426938dDadc11dC41338E0907659",
    "0x2B4ef3592E6c72e2eBE2298267CA7E60d7782b50",
    "0x281A0F6Ce73D0D86279868587F2Bb1AaebDe97b2",
  ],
  dexPoolAddresses: [],
  dexInfrastructureAddresses: ["0x498581fF718922c3f8e6A244956aF099B2652b2b"],
  univ3PositionManager: "0x03a520b32C04BF3bEEf7BEb72E919cf822Ed34f1",
  univ4PoolManager: "0x498581fF718922c3f8e6A244956aF099B2652b2b",
  univ4PositionManager: "0x7C5f5A4bBd8fD63184577525326123B519429bDc",
  univ4StateView: "0xA3c0c9b65baD0b08107Aa264b0f3dB444b867A71",
  infectedCleanDustThreshold: "0.1",
  prodMigrationDustThreshold: "0.01",
};
