// Resolve every credited recipient to its final on-chain form at the snapshot
// block, classified by bytecode:
//   - EOA (no code) or EIP-7702 delegated EOA  -> claimant (goes in the Merkle set)
//   - contract with a supported resolver       -> recurse into the real recipients
//     it unwraps to (amount + taint conserved), e.g. a liquidity-lock contract
//   - contract with no resolver                -> custody evidence (manual claim),
//     excluded from the Merkle set
// Provenance (creditSources) is carried onto custody rows so each custodied
// balance can be traced back to where it came from.
import { ethers } from "ethers";
import { type AmountMap, addToMap, format, sumMap } from "./maps.ts";
import type {
  Classification,
  CreditSources,
  CustodyRow,
  Resolver,
  ResolverContext,
  SourceRow,
} from "./types.ts";
import { mapWithConcurrency } from "./utils.ts";

interface CustodyAccumulator {
  address: string;
  amountRaw: bigint;
  taintRaw: bigint;
  codeHash: string | null;
  codeLength: number;
  sources: SourceRow[];
}

function isEip7702Delegation(code: string): boolean {
  return /^0xef0100[0-9a-fA-F]{40}$/.test(code);
}

function normalizeAmount(value: bigint | string | undefined, label: string): bigint {
  const amount = BigInt(value ?? 0);
  if (amount < 0n) throw new Error(`${label} must not be negative`);
  return amount;
}

function sortSources(sources: SourceRow[]): SourceRow[] {
  return [...sources].sort((a, b) => {
    const kind = String(a.kind || "").localeCompare(String(b.kind || ""));
    if (kind !== 0) return kind;
    const amountA = BigInt(a.amountRaw || "0");
    const amountB = BigInt(b.amountRaw || "0");
    if (amountA !== amountB) return amountA > amountB ? -1 : 1;
    return JSON.stringify(a).localeCompare(JSON.stringify(b));
  });
}

function sortedCustodyRows(
  custody: Map<string, CustodyAccumulator>,
  decimals: number,
): CustodyRow[] {
  return [...custody.values()]
    .sort((a, b) => {
      if (a.amountRaw !== b.amountRaw) return a.amountRaw > b.amountRaw ? -1 : 1;
      return a.address.toLowerCase().localeCompare(b.address.toLowerCase());
    })
    .map((row) => ({
      address: row.address,
      amount: format(row.amountRaw, decimals),
      amountRaw: row.amountRaw.toString(),
      taintAmount: format(row.taintRaw, decimals),
      taintAmountRaw: row.taintRaw.toString(),
      reason: "final recipient has Base contract bytecode and no supported resolver",
      codeHash: row.codeHash,
      codeLength: row.codeLength,
      sources: sortSources(row.sources),
    }));
}

function createClassifier({
  provider,
  snapshotBlock,
}: {
  provider: ethers.Provider;
  snapshotBlock: number;
}): (address: string) => Promise<Classification> {
  const cache = new Map<string, Classification>();
  return async function classify(address: string): Promise<Classification> {
    const normalized = ethers.getAddress(address);
    const key = normalized.toLowerCase();
    const cached = cache.get(key);
    if (cached !== undefined) return cached;

    const code = await provider.getCode(normalized, snapshotBlock);
    const result: Classification = {
      address: normalized,
      codeHash: code === "0x" ? null : ethers.keccak256(code),
      codeLength: code === "0x" ? 0 : (code.length - 2) / 2,
      isEip7702Delegation: isEip7702Delegation(code),
      isContract: code !== "0x" && !isEip7702Delegation(code),
    };
    cache.set(key, result);
    return result;
  };
}

export interface ResolveFinalRecipientsResult {
  claimCredits: AmountMap;
  claimTaint: AmountMap;
  custodyRows: CustodyRow[];
  custodyTotal: bigint;
  custodyTaintTotal: bigint;
}

export async function resolveFinalRecipients({
  credits,
  creditTaint,
  creditSources,
  provider,
  snapshotBlock,
  decimals,
  callConcurrency,
  contractResolvers = new Map<string, Resolver>(),
  maxDepth = 8,
}: {
  credits: AmountMap;
  creditTaint: AmountMap;
  creditSources: CreditSources;
  provider: ethers.Provider;
  snapshotBlock: number;
  decimals: number;
  callConcurrency: number;
  contractResolvers?: Map<string, Resolver> | Resolver[];
  maxDepth?: number;
}): Promise<ResolveFinalRecipientsResult> {
  const classify = createClassifier({ provider, snapshotBlock });
  const claimCredits: AmountMap = new Map();
  const claimTaint: AmountMap = new Map();
  const custody = new Map<string, CustodyAccumulator>();

  function fallbackSources(address: string, amount: bigint, taint: bigint): SourceRow[] {
    return [
      {
        kind: "direct-token-holder",
        address,
        amountRaw: amount.toString(),
        taintRaw: taint.toString(),
      },
    ];
  }

  function addCustody(
    classification: Classification,
    amount: bigint,
    taint: bigint,
    sources: SourceRow[],
  ): void {
    const key = classification.address.toLowerCase();
    const row = custody.get(key) ?? {
      address: classification.address,
      amountRaw: 0n,
      taintRaw: 0n,
      codeHash: classification.codeHash,
      codeLength: classification.codeLength,
      sources: [],
    };
    row.amountRaw += amount;
    row.taintRaw += taint;
    row.sources.push(...sources);
    custody.set(key, row);
  }

  async function resolveContract(context: ResolverContext): Promise<Awaited<ReturnType<Resolver>>> {
    if (contractResolvers instanceof Map) {
      const resolver = contractResolvers.get(context.address.toLowerCase());
      return resolver ? resolver(context) : null;
    }

    for (const resolver of contractResolvers ?? []) {
      const resolved = await resolver(context);
      if (resolved) return resolved;
    }
    return null;
  }

  async function resolveOne(
    address: string,
    amount: bigint,
    taint: bigint,
    sources: SourceRow[],
    depth: number,
  ): Promise<void> {
    if (amount === 0n) return;
    if (taint > amount) throw new Error(`Taint exceeds amount for ${address}`);
    if (depth > maxDepth) throw new Error(`Recipient resolution exceeded max depth at ${address}`);

    const normalized = ethers.getAddress(address);
    const classification = await classify(normalized);
    if (!classification.isContract) {
      addToMap(claimCredits, normalized, amount);
      addToMap(claimTaint, normalized, taint);
      return;
    }

    const resolved = await resolveContract({
      address: normalized,
      amount,
      taint,
      sources,
      classification,
    });
    if (!resolved) {
      addCustody(classification, amount, taint, sources);
      return;
    }

    const resolvedRows = resolved.map((row) => ({
      recipient: ethers.getAddress(row.recipient),
      amount: normalizeAmount(row.amountRaw ?? row.amount, "resolver amount"),
      taint: normalizeAmount(row.taintRaw ?? row.taint, "resolver taint"),
      source: row.source,
    }));
    if (resolvedRows.reduce((total, row) => total + row.amount, 0n) !== amount) {
      throw new Error(`Resolver for ${normalized} did not conserve amount`);
    }
    if (resolvedRows.reduce((total, row) => total + row.taint, 0n) !== taint) {
      throw new Error(`Resolver for ${normalized} did not conserve taint`);
    }

    for (const row of resolvedRows) {
      await resolveOne(
        row.recipient,
        row.amount,
        row.taint,
        [...(row.source ? [row.source] : []), ...sources],
        depth + 1,
      );
    }
  }

  const entries = [...credits.entries()];
  await mapWithConcurrency(entries, callConcurrency, async ([address, amount]) => {
    const taint = creditTaint.get(address) ?? 0n;
    await resolveOne(
      address,
      amount,
      taint,
      creditSources.get(address) ?? fallbackSources(address, amount, taint),
      0,
    );
  });

  return {
    claimCredits,
    claimTaint,
    custodyRows: sortedCustodyRows(custody, decimals),
    custodyTotal: sumMap(new Map([...custody.values()].map((row) => [row.address, row.amountRaw]))),
    custodyTaintTotal: sumMap(
      new Map([...custody.values()].map((row) => [row.address, row.taintRaw])),
    ),
  };
}
