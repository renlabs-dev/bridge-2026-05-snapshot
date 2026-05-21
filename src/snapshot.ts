// Generate the migration snapshot from chain (record mode) and write the output.
// All accounting lives in pipeline.ts so verify.ts can replay the exact same
// transform offline.
import path from "node:path";
import { createCachingBaseProvider } from "./config.ts";
import { writeJson, writeReport } from "./output.ts";
import { runPipeline } from "./pipeline.ts";

async function main(): Promise<void> {
  const provider = createCachingBaseProvider();
  const result = await runPipeline(provider);
  const { config } = result;

  const migrationPath = path.join(config.outputDir, `${config.outputBasename}.migration.json`);
  const productionPath = path.join(
    config.outputDir,
    `${config.outputBasename}.prod.migration.json`,
  );
  const reportPath = path.join(config.outputDir, `${config.outputBasename}.report.md`);

  writeJson(migrationPath, result.fullRows);
  writeJson(productionPath, result.prodRows);
  writeReport(reportPath, {
    invariants: result.invariants,
    pools: result.pools,
    totals: result.totals,
    files: [
      { name: "Full migration", path: migrationPath },
      { name: "Production migration", path: productionPath },
      { name: "Report", path: reportPath },
    ],
  });

  console.log(`Production migration: ${productionPath}`);
  console.log(`Report: ${reportPath}`);

  if (result.invariants.some((row) => !row.ok)) {
    throw new Error("one or more migration snapshot invariants failed");
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
