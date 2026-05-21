import { expect, test } from "bun:test";
import { ethers } from "ethers";
import type { AmountMap } from "./maps.ts";
import { resolveFinalRecipients } from "./recipientResolution.ts";
import type { CreditSources, Resolver, SourceRow } from "./types.ts";

const SNAPSHOT_BLOCK = 45385926;
const EOA = "0x1000000000000000000000000000000000000001";
const CONTRACT = "0x2000000000000000000000000000000000000002";
const WRAPPER = "0x3000000000000000000000000000000000000003";
const EIP7702 = "0x4000000000000000000000000000000000000004";
const INNER_CONTRACT = "0x5000000000000000000000000000000000000005";

function fakeProvider(codes: Map<string, string>): ethers.Provider {
  const normalized = new Map(
    [...codes.entries()].map(([address, code]) => [ethers.getAddress(address).toLowerCase(), code]),
  );
  return {
    async getCode(address: string, blockTag?: number): Promise<string> {
      expect(blockTag).toBe(SNAPSHOT_BLOCK);
      return normalized.get(ethers.getAddress(address).toLowerCase()) ?? "0x";
    },
  } as unknown as ethers.Provider;
}

async function resolve({
  credits,
  taint = new Map(),
  sources = new Map(),
  resolvers = new Map(),
}: {
  credits: AmountMap;
  taint?: AmountMap;
  sources?: CreditSources;
  resolvers?: Map<string, Resolver> | Resolver[];
}) {
  return resolveFinalRecipients({
    credits,
    creditTaint: taint,
    creditSources: sources,
    provider: fakeProvider(
      new Map([
        [CONTRACT, "0x6000"],
        [WRAPPER, "0x6001"],
        [INNER_CONTRACT, "0x6002"],
        [EIP7702, `0xef0100${"12".repeat(20)}`],
      ]),
    ),
    snapshotBlock: SNAPSHOT_BLOCK,
    decimals: 18,
    callConcurrency: 4,
    contractResolvers: resolvers,
  });
}

test("EOA recipient becomes claimable", async () => {
  const result = await resolve({ credits: new Map([[EOA, 10n]]) });

  expect(result.claimCredits.get(ethers.getAddress(EOA))).toBe(10n);
  expect(result.custodyRows.length).toBe(0);
});

test("EIP-7702 delegation recipient stays claimable", async () => {
  const result = await resolve({ credits: new Map([[EIP7702, 11n]]) });

  expect(result.claimCredits.get(ethers.getAddress(EIP7702))).toBe(11n);
  expect(result.custodyRows.length).toBe(0);
});

test("unsupported contract recipient becomes custody evidence", async () => {
  const result = await resolve({
    credits: new Map([[CONTRACT, 12n]]),
    taint: new Map([[CONTRACT, 3n]]),
  });

  expect(result.claimCredits.size).toBe(0);
  expect(result.custodyRows.length).toBe(1);
  expect(result.custodyRows[0]?.address).toBe(ethers.getAddress(CONTRACT));
  expect(result.custodyRows[0]?.amountRaw).toBe("12");
  expect(result.custodyRows[0]?.taintAmountRaw).toBe("3");
});

test("supported wrapper resolver conserves amount and recurses", async () => {
  const resolvers = new Map<string, Resolver>([
    [
      ethers.getAddress(WRAPPER).toLowerCase(),
      async () => [
        {
          recipient: EOA,
          amountRaw: "7",
          taintRaw: "1",
          source: { kind: "wrapper-share", amountRaw: "7" },
        },
        {
          recipient: INNER_CONTRACT,
          amountRaw: "5",
          taintRaw: "2",
          source: { kind: "wrapper-share", amountRaw: "5" },
        },
      ],
    ],
  ]);

  const result = await resolve({
    credits: new Map([[WRAPPER, 12n]]),
    taint: new Map([[WRAPPER, 3n]]),
    resolvers,
  });

  expect(result.claimCredits.get(ethers.getAddress(EOA))).toBe(7n);
  expect(result.claimTaint.get(ethers.getAddress(EOA))).toBe(1n);
  expect(result.custodyRows.length).toBe(1);
  expect(result.custodyRows[0]?.address).toBe(ethers.getAddress(INNER_CONTRACT));
  expect(result.custodyRows[0]?.amountRaw).toBe("5");
  expect(result.custodyRows[0]?.taintAmountRaw).toBe("2");
});

test("Uniswap V3 NFT owner contract is custody evidence with token trace", async () => {
  const sources: CreditSources = new Map([
    [
      ethers.getAddress(CONTRACT),
      [
        {
          kind: "uniswap-v3-position",
          recipient: ethers.getAddress(CONTRACT),
          pool: "0x0eB7fbE43045426938dDadc11dC41338E0907659",
          tokenId: "3317356",
          amountRaw: "586662973522761217563530",
        },
      ],
    ],
  ]);

  const result = await resolve({
    credits: new Map([[CONTRACT, 586662973522761217563530n]]),
    sources,
  });

  expect(result.claimCredits.size).toBe(0);
  expect(result.custodyRows.length).toBe(1);
  const firstSource = result.custodyRows[0]?.sources[0] as SourceRow;
  expect(firstSource.kind).toBe("uniswap-v3-position");
  expect(firstSource.tokenId).toBe("3317356");
});

test("supported lock resolver routes Uniswap V3 position to withdrawal address", async () => {
  const sources: CreditSources = new Map([
    [
      ethers.getAddress(CONTRACT),
      [
        {
          kind: "uniswap-v3-position",
          recipient: ethers.getAddress(CONTRACT),
          pool: "0x0eB7fbE43045426938dDadc11dC41338E0907659",
          tokenId: "3317356",
          amountRaw: "100",
        },
      ],
    ],
  ]);
  const result = await resolve({
    credits: new Map([[CONTRACT, 100n]]),
    taint: new Map([[CONTRACT, 7n]]),
    sources,
    resolvers: [
      async ({ sources: resolverSources }) => {
        if (!resolverSources.every((source) => source.kind === "uniswap-v3-position")) {
          return null;
        }
        return [
          {
            recipient: EOA,
            amountRaw: "100",
            taintRaw: "7",
            source: { kind: "lock-token-withdrawal", tokenId: "3317356", amountRaw: "100" },
          },
        ];
      },
    ],
  });

  expect(result.claimCredits.get(ethers.getAddress(EOA))).toBe(100n);
  expect(result.claimTaint.get(ethers.getAddress(EOA))).toBe(7n);
  expect(result.custodyRows.length).toBe(0);
});
