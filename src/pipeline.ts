// The snapshot transform, parameterized over the provider so it runs two ways
// against the same code:
//   - snapshot.ts gives it a record-mode provider (real RPC + caching) and writes
//     the output.
//   - verify.ts gives it a replay-mode provider (offline cache only) and compares
//     the output against the pinned artifact.
// Reusing one pipeline is what makes "verify reproduces the snapshot" meaningful:
// there is no second implementation that could drift from the generator.
import { ethers } from "ethers";
import type { SnapshotConfig } from "./config.ts";
import { loadConfig } from "./config.ts";
import { ERC20_ABI } from "./constants.ts";
import { readTokenMetadata, reconstructTransfers, type TokenMetadata } from "./erc20.ts";
import { createLockTokenResolver } from "./lockTokenResolver.ts";
import { format, sumMap } from "./maps.ts";
import {
  type AddressAmount,
  applyTeamBurn,
  buildDirectCredits,
  productionRows,
} from "./migration.ts";
import type { SnapshotReport } from "./output.ts";
import { PINNED } from "./params.ts";
import { allocateConfiguredPools, setPoolProvider } from "./poolAllocation.ts";
import { resolveFinalRecipients } from "./recipientResolution.ts";
import { requireBaseMainnet, setProvider as setLogProvider } from "./snapshotLogs.ts";
import { trackAttackerTaint } from "./taint.ts";
import type { CustodyRow, Erc20Contract } from "./types.ts";

export interface PipelineResult {
  config: SnapshotConfig;
  token: TokenMetadata;
  fullRows: AddressAmount[];
  prodRows: AddressAmount[];
  custodyRows: CustodyRow[];
  custodyTotal: bigint;
  custodyTaintTotal: bigint;
  invariants: { name: string; ok: boolean }[];
  pools: SnapshotReport["pools"];
  totals: SnapshotReport["totals"];
}

export async function runPipeline(provider: ethers.Provider): Promise<PipelineResult> {
  setLogProvider(provider);
  setPoolProvider(provider);
  await requireBaseMainnet();

  const earlyToken = new ethers.Contract(
    PINNED.sourceToken,
    ERC20_ABI,
    provider,
  ) as unknown as Erc20Contract;
  const decimals = Number(await earlyToken.decimals());
  const config = loadConfig({ decimals });
  const token = await readTokenMetadata({
    provider,
    tokenAddress: config.sourceToken,
    snapshotBlock: config.snapshotBlock,
  });

  const source = await reconstructTransfers({
    tokenAddress: config.sourceToken,
    fromBlock: config.fromBlock,
    snapshotBlock: config.snapshotBlock,
    scanOptions: config.scanOptions,
  });

  if (source.reconstructedSupply !== token.totalSupply) {
    throw new Error("Reconstructed supply does not match on-chain totalSupply");
  }
  if (source.minted - source.burned !== token.totalSupply) {
    throw new Error("Minted minus burned does not match on-chain totalSupply");
  }

  const ledger = trackAttackerTaint({
    transferLogs: source.logs,
    attacker: config.attacker,
    passthroughAddresses: config.passthroughAddresses,
  });
  if (ledger.introduced !== ledger.currentTaint + ledger.burned) {
    throw new Error("Attacker-origin taint conservation failed before migration policy");
  }

  const direct = buildDirectCredits({
    balances: source.balances,
    taint: ledger.taint,
    infected: ledger.infected,
    infectedCleanDustThreshold: config.infectedCleanDustThreshold,
  });

  const poolSummaries = await allocateConfiguredPools({
    directBalances: direct.credits,
    directTaint: direct.creditTaint,
    creditSources: direct.creditSources,
    sourceToken: config.sourceToken,
    snapshotBlock: config.snapshotBlock,
    fromBlock: config.fromBlock,
    scanOptions: config.scanOptions,
    progressEnabled: config.progressEnabled,
    univ3Pools: config.univ3Pools,
    univ3PositionManager: config.univ3PositionManager,
    univ4PoolManager: config.univ4PoolManager,
    univ4PositionManager: config.univ4PositionManager,
    univ4StateView: config.univ4StateView,
    callConcurrency: config.callConcurrency,
  });

  const team = applyTeamBurn({
    credits: direct.credits,
    creditTaint: direct.creditTaint,
    teamBurnWallet: config.teamBurnWallet,
  });

  // Resolve each credited recipient to its final on-chain form: EOAs/7702 stay as
  // claimants, lock contracts re-attribute to withdrawal addresses, and remaining
  // smart contracts move to the custody list (manual claim, out of the Merkle set).
  const resolved = await resolveFinalRecipients({
    credits: direct.credits,
    creditTaint: direct.creditTaint,
    creditSources: direct.creditSources,
    provider,
    snapshotBlock: config.snapshotBlock,
    decimals: token.decimals,
    callConcurrency: config.callConcurrency,
    contractResolvers: [
      createLockTokenResolver({
        provider,
        snapshotBlock: config.snapshotBlock,
        positionManagerAddress: config.univ3PositionManager,
        callConcurrency: config.callConcurrency,
      }),
    ],
  });

  const rows = productionRows({
    credits: resolved.claimCredits,
    decimals: token.decimals,
    dustThreshold: config.productionDustThreshold,
  });

  const attackerBurnCoverage = direct.infectedTaintExcluded + ledger.burned + team.teamBurn;
  const attackerCoverageMatches = attackerBurnCoverage === ledger.introduced;
  // Post-#51 the migration obligation splits into the Merkle claim set plus the
  // contract-custody set; both must be covered, so custody counts toward the
  // obligation when reconciling against the effective burn.
  const fullMigrationObligation = rows.fullTotal + resolved.custodyTotal;
  const productionMigrationObligation = rows.prodTotal + resolved.custodyTotal;
  const effectiveBurn = token.totalSupply - fullMigrationObligation;
  const effectiveBurnMatches =
    effectiveBurn === direct.infectedTaintExcluded + team.teamBurn + direct.cleanDustExcluded;
  const productionEffectiveBurn = token.totalSupply - productionMigrationObligation;
  const productionEffectiveBurnMatches =
    productionEffectiveBurn ===
    direct.infectedTaintExcluded + team.teamBurn + direct.cleanDustExcluded + rows.dustTotal;

  const invariants = [
    {
      name: "reconstructed supply == on-chain totalSupply",
      ok: source.reconstructedSupply === token.totalSupply,
    },
    {
      name: "minted - burned == on-chain totalSupply",
      ok: source.minted - source.burned === token.totalSupply,
    },
    {
      name: "attacker-origin taint is conserved",
      ok: ledger.introduced === ledger.currentTaint + ledger.burned,
    },
    {
      name: "attacker burn coverage exactly equals attacker-origin introduced",
      ok: attackerCoverageMatches,
    },
    { name: "effective burn breakdown matches", ok: effectiveBurnMatches },
    { name: "production effective burn breakdown matches", ok: productionEffectiveBurnMatches },
  ];

  const pools = poolSummaries.map((row) => ({
    ...row,
    amount: format(BigInt(row.amountRaw), token.decimals),
    taint: format(BigInt(row.taintRaw), token.decimals),
  }));

  const totals = [
    { name: "Old totalSupply", value: format(token.totalSupply, token.decimals) },
    { name: "Attacker-origin introduced", value: format(ledger.introduced, token.decimals) },
    {
      name: "Infected taint excluded",
      value: format(direct.infectedTaintExcluded, token.decimals),
    },
    { name: "Team wallet burn top-up", value: format(team.teamBurn, token.decimals) },
    { name: "Team wallet before burn", value: format(team.teamBalanceBefore, token.decimals) },
    { name: "Team wallet after burn", value: format(team.teamBalanceAfter, token.decimals) },
    { name: "Full claim supply", value: format(rows.fullTotal, token.decimals) },
    { name: "Production claim supply", value: format(rows.prodTotal, token.decimals) },
    { name: "Contract custody supply", value: format(resolved.custodyTotal, token.decimals) },
    {
      name: "Contract custody retained taint",
      value: format(resolved.custodyTaintTotal, token.decimals),
    },
    {
      name: "Full migration obligation",
      value: format(fullMigrationObligation, token.decimals),
    },
    {
      name: "Production migration obligation",
      value: format(productionMigrationObligation, token.decimals),
    },
    { name: "Production dust excluded", value: format(rows.dustTotal, token.decimals) },
    { name: "Production recipient count", value: rows.prodRows.length.toString() },
    { name: "Contract custody recipient count", value: resolved.custodyRows.length.toString() },
    {
      name: "Current attacker-origin taint before team burn",
      value: format(sumMap(direct.creditTaint), token.decimals),
    },
  ];

  return {
    config,
    token,
    fullRows: rows.fullRows,
    prodRows: rows.prodRows,
    custodyRows: resolved.custodyRows,
    custodyTotal: resolved.custodyTotal,
    custodyTaintTotal: resolved.custodyTaintTotal,
    invariants,
    pools,
    totals,
  };
}
