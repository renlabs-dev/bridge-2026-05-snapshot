// Hermetic codehash check for the deployed TorusMigrationClaim contract.
//
// Compiles claim/contracts/TorusMigrationClaim.sol with a pinned solc 0.8.24
// (the official emscripten `soljson.js` build) under the exact deployed settings
// (optimizer 200, evmVersion paris -- TorusEVM has no PUSH0), then derives the
// metadata-stripped / immutables-masked runtime code-section and asserts its
// keccak256 equals a baked reference. No network, no svm, no foundry.
//
// This is the offline, hermetic counterpart to checkDeployment.ts (which reads
// the live chain and so cannot be a pure `nix flake check`). Because the
// comparable is the *code-section* (see bytecode.ts: metadata trailer stripped,
// immutable spans masked), the value is toolchain-stable: this emscripten solc
// reproduces the same code-section hash as the forge/svm build at the same solc
// version + optimizer + evmVersion, even though the raw deployed bytecode and
// the CBOR metadata trailer differ across front-ends.
//
// All inputs are paths so the Nix derivation can point at the pinned soljson and
// the vendored OpenZeppelin sources without network access. Defaults work from a
// checked-out repo with `node_modules` populated (the OZ source path).
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { ethers } from "ethers";
import { envString } from "../utils.ts";
import { runtimeCodeSection } from "./bytecode.ts";

// Settings the contract was deployed with (mirror claim/foundry.toml).
const OPTIMIZER_RUNS = 200;
const EVM_VERSION = "paris";
const CONTRACT_NAME = "TorusMigrationClaim";

// Baked reference: keccak256 of the metadata-stripped, immutables-masked runtime
// code-section produced by solc 0.8.24 (optimizer 200, paris) against
// OpenZeppelin 5.6.1. Verified to equal the forge/svm build's code-section, so a
// mismatch here means the pinned compiler, settings, or OZ sources drifted from
// what the deployed contract was built with. Bump only with a re-reviewed value.
const DEFAULT_EXPECTED_CODEHASH =
  "0xcbf3610d6b8335c3d63a09dcf76b4da3df0e18e76f965afc322696fca44e8749";

// Inputs (overridable for the hermetic Nix build).
const DEFAULT_CONTRACT_PATH = "claim/contracts/TorusMigrationClaim.sol";
const DEFAULT_SOLJSON_PATH = "node_modules/solc/soljson.js";
// Directory that holds `@openzeppelin/contracts/...` (i.e. an import root).
const DEFAULT_OZ_ROOT = "node_modules";

// The contract's single import prefix; sources under it are inlined recursively.
const IMPORT_PREFIX = "@openzeppelin/";

interface SolcOutput {
  errors?: { severity: string; formattedMessage?: string; message: string }[];
  contracts?: Record<
    string,
    Record<
      string,
      {
        evm: {
          deployedBytecode: {
            object: string;
            immutableReferences?: Record<string, { start: number; length: number }[]>;
          };
        };
      }
    >
  >;
}

// Minimal binding onto the pinned soljson module: solc >= 0.6 exposes a C ABI
// `solidity_compile(input, callbackPtr, contextPtr)`. We pass null callbacks and
// instead inline every import into the standard-JSON `sources` map ourselves, so
// the compile is a pure function of the JSON with no filesystem/network reads at
// solc's own level.
interface Soljson {
  cwrap(name: string, ret: string | null, args: string[]): (...a: unknown[]) => string;
}

function loadSoljson(soljsonPath: string): Soljson {
  const require = createRequire(import.meta.url);
  return require(path.resolve(soljsonPath)) as Soljson;
}

const IMPORT_RE = /^\s*import\s+(?:[^"']*\s+from\s+)?["']([^"']+)["']/gm;

function collectImports(content: string): string[] {
  const imports: string[] = [];
  for (const match of content.matchAll(IMPORT_RE)) {
    const spec = match[1];
    if (spec !== undefined) imports.push(spec);
  }
  return imports;
}

// Build a complete standard-JSON `sources` map by walking imports from the entry
// contract. Keys are the exact specifiers solc resolves: the bare
// `@openzeppelin/...` for package imports, and the normalized relative path for
// `./` / `../` imports (resolved against the importing file's key). Each key
// reads its file from `ozRoot`.
function buildSources(
  entryKey: string,
  entryContent: string,
  ozRoot: string,
): Record<string, { content: string }> {
  const sources: Record<string, { content: string }> = {};

  function add(key: string, content: string): void {
    if (sources[key]) return;
    sources[key] = { content };
    for (const spec of collectImports(content)) {
      if (spec.startsWith(IMPORT_PREFIX)) {
        const file = path.join(ozRoot, spec);
        add(spec, fs.readFileSync(file, "utf8"));
      } else if (spec.startsWith("./") || spec.startsWith("../")) {
        const normalized = path.posix.normalize(path.posix.join(path.posix.dirname(key), spec));
        const file = path.join(ozRoot, normalized);
        add(normalized, fs.readFileSync(file, "utf8"));
      } else {
        throw new Error(`unhandled import specifier "${spec}" in ${key}`);
      }
    }
  }

  add(entryKey, entryContent);
  return sources;
}

export interface CodehashResult {
  codehash: string;
  sectionBytes: number;
  sources: string[];
}

// Compile the entry contract with the pinned solc and return the metadata-
// stripped, immutables-masked runtime code-section hash.
export function computeCodehash(opts: {
  soljsonPath: string;
  contractPath: string;
  ozRoot: string;
}): CodehashResult {
  const soljson = loadSoljson(opts.soljsonPath);
  const compile = soljson.cwrap("solidity_compile", "string", ["string", "number", "number"]);

  const entryKey = path.basename(opts.contractPath);
  const entryContent = fs.readFileSync(opts.contractPath, "utf8");
  const sources = buildSources(entryKey, entryContent, opts.ozRoot);

  const input = {
    language: "Solidity",
    sources,
    settings: {
      optimizer: { enabled: true, runs: OPTIMIZER_RUNS },
      evmVersion: EVM_VERSION,
      outputSelection: {
        "*": {
          "*": ["evm.deployedBytecode.object", "evm.deployedBytecode.immutableReferences"],
        },
      },
    },
  };

  const output = JSON.parse(compile(JSON.stringify(input), 0, 0)) as SolcOutput;

  const fatal = (output.errors ?? []).filter((e) => e.severity === "error");
  if (fatal.length > 0) {
    const detail = fatal.map((e) => e.formattedMessage ?? e.message).join("\n");
    throw new Error(`solc reported errors:\n${detail}`);
  }

  const contract = output.contracts?.[entryKey]?.[CONTRACT_NAME];
  if (!contract) {
    throw new Error(`solc output missing ${entryKey}:${CONTRACT_NAME}`);
  }
  const deployed = contract.evm.deployedBytecode;
  const refs = deployed.immutableReferences ?? {};
  const section = runtimeCodeSection(deployed.object, refs);

  return {
    codehash: ethers.keccak256(`0x${section}`),
    sectionBytes: section.length / 2,
    sources: Object.keys(sources),
  };
}

function main(): void {
  const soljsonPath = envString("CLAIM_SOLJSON_PATH", DEFAULT_SOLJSON_PATH);
  const contractPath = envString("CLAIM_CONTRACT_SOURCE", DEFAULT_CONTRACT_PATH);
  const ozRoot = envString("CLAIM_OZ_ROOT", DEFAULT_OZ_ROOT);
  const expected = envString("CLAIM_EXPECTED_CODEHASH", DEFAULT_EXPECTED_CODEHASH).toLowerCase();

  const result = computeCodehash({ soljsonPath, contractPath, ozRoot });

  console.log(`TorusMigrationClaim hermetic codehash check`);
  console.log(`  solc:     0.8.24 (optimizer ${OPTIMIZER_RUNS}, evmVersion ${EVM_VERSION})`);
  console.log(`  sources:  ${result.sources.length} files`);
  console.log(`  section:  ${result.sectionBytes} bytes (metadata-stripped, immutables-masked)`);
  console.log(`  computed: ${result.codehash}`);
  console.log(`  expected: ${expected}`);

  if (result.codehash.toLowerCase() !== expected) {
    console.error("\nCODEHASH MISMATCH -- compiler, settings, or OZ sources drifted.");
    process.exitCode = 1;
    return;
  }
  console.log("\nCodehash matches. Hermetic build reproduces the deployed code-section.");
}

if (import.meta.main) {
  main();
}
