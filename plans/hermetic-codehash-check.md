# Plan B -- Pure nix-hermetic codehash check

Status: IMPLEMENTED. Wired into `flake.nix` as `checks.<system>.codehash`,
`packages.codehash-check`, and `apps.codehash-check`. Driver:
`src/claim/codehash.ts`. `nix build .#checks.<system>.codehash`,
`nix run .#codehash-check`, and `nix flake check` all pass; the hermetic build
reproduces the baked code-section hash
`0xcbf3610d6b8335c3d63a09dcf76b4da3df0e18e76f965afc322696fca44e8749` (3346 B).
The history below kept for provenance; the "solc sha resolution" section records
how the original pinning blocker was settled.

## solc sha resolution (the original blocker)

The draft baked `eb1f4093942bd439a0f626e79c169a41ae8aaf2919973ab0c2e0d817b8894975`
as the solc 0.8.24 pin and noted it matched no enumerable distribution. That sha
was abandoned. Provenance hunt: it appears nowhere except this plan file (grep +
`git log -S` across this repo and the parent project found zero other hits; the
plan file itself is untracked, so it was never a recorded fetch hash -- it was an
unverified guess from the scoping pass). Confirmed real hashes by downloading the
official `ethereum/solidity` v0.8.24 release assets and hashing them:

| asset              | sha256 (real)                                                      |
| ------------------ | ------------------------------------------------------------------ |
| solc-static-linux  | `fb03a29a517452b9f12bcf459ef37d0a543765bb3bbc911e70a87d6a37c30d5f` |
| solc-macos         | `cc2d44c706905ccc382f484625dff61d741e0c24232d226f139a6835fc644f3f` |
| soljson.js         | `11b054b55273ec55f6ab3f445eb0eb2c83a23fed43d10079d34ac3eabe6ed8b1` |

The baked `eb1f4093...` matches none of these. (Note the GitHub release
`solc-static-linux` asset *is* the solc-bin linux-amd64 binary -- both hash to
`fb03a29a...` -- so the prior pass's three enumerated linux/macos/aarch64 hashes
were the real distributions and `eb1f4093...` was simply wrong.)

**Decision: pin `soljson.js`, not a native binary.** The official `soljson.js`
is the platform-independent emscripten build of solc 0.8.24. Pinning it (instead
of the linux-amd64 `solc-static-linux`) keeps the check system-independent: it
runs under `bun` on linux and darwin/aarch64 alike, with no `autoPatchelfHook`
and no per-arch binary set, which a single native linux binary would have forced
(this dev machine is aarch64-darwin and cannot run the linux binary in a
sandboxed nix build). solc's bytecode output is deterministic across front-ends
at a fixed version + settings, and we compare the metadata-stripped code-section,
so the emscripten build reproduces the forge/svm build's code-section
byte-for-byte. Verified: the soljson build yields exactly the same
`0xcbf3610d...` (3346 B) the existing forge artifact does.

The flake FOD pins it by SRI
`sha256-EbBUtVJz7FX2qz9EXrDrLIOiP+1D0QB500rD6r5u2LE=` (= the `11b054b5...` above).

## Why

Today the contract is built with **foundry inside a devshell** (`forge build`),
and foundry resolves solc 0.8.24 at runtime via svm (a network fetch into
`~/.svm`). That is reproducible-ish but not hermetic: the solc binary is fetched
outside Nix's control, the build needs a writable foundry cache, and `nix flake
check` cannot vouch for the compiler. Goal: a fully hermetic Nix derivation that

1. pins solc 0.8.24 by the baked sha256
   `eb1f4093942bd439a0f626e79c169a41ae8aaf2919973ab0c2e0d817b8894975`,
2. compiles `TorusMigrationClaim.sol` with the deployed settings (optimizer 200,
   evmVersion paris -- TorusEVM has no PUSH0),
3. computes the runtime **codehash** and asserts it equals a baked expected value,

exposed as `nix run .#codehash-check` (and ideally a pure `nix flake check`).

solc 0.8.24 is **not in nixpkgs** (nixpkgs ships 0.8.33), so it has to be a
pinned fixed-output fetch.

## What "codehash" means here

The deployed runtime and a local build never match byte-for-byte: the contract
has an immutable `merkleRoot` (zero in the build artifact, baked on-chain) and the
trailing CBOR metadata differs across compiler front-ends. `src/claim/bytecode.ts`
already defines the canonical comparable: **mask immutables, strip the metadata
trailer**, then hash. Using the repo's own helper on the current forge artifact:

```
runtime code-section: 3346 bytes
keccak256(code-section) = 0xcbf3610d6b8335c3d63a09dcf76b4da3df0e18e76f965afc322696fca44e8749
```

This is the value to bake as `expectedCodehash`. It is toolchain-stable (forge or
hermetic-solc, as long as solc version + optimizer + evmVersion match) precisely
because it is metadata-stripped. The raw `keccak256(deployedBytecode)` (currently
`0x98be8384...`) is **not** stable across front-ends, so do not bake that one.

## What solc needs as input (not just the one file)

The contract imports OpenZeppelin 5.6.1:

```
@openzeppelin/contracts/utils/cryptography/ECDSA.sol
@openzeppelin/contracts/utils/cryptography/MerkleProof.sol  -> imports ./Hashes.sol
@openzeppelin/contracts/utils/ReentrancyGuard.sol           -> imports ./StorageSlot.sol
```

So the hermetic build needs the OZ sources on the import path, remapped
`@openzeppelin/contracts/=.../@openzeppelin/contracts/`. forge-std is test-only
and not needed for the contract compile. The existing `bunDeps` FOD already
vendors `node_modules/@openzeppelin/contracts` pinned by hash -- **reuse it** as
the OZ source so we don't introduce a second OZ pin.

Cleanest input form: a **solc standard-JSON** input (sources + settings +
outputSelection). That fixes optimizer/runs/evmVersion/metadata deterministically
and is exactly what `foundry.toml` encodes today (solc 0.8.24, optimizer 200,
evm_version paris). The implemented driver builds this JSON in TS and feeds it to
the pinned `soljson.js` directly (no `solc --standard-json` subprocess, no native
binary), inlining every OZ import into the `sources` map so the compile is a pure
function of the JSON with no filesystem reads at solc's level.

## As-built design

The check is `src/claim/codehash.ts` (a bun driver) plus three flake additions:

- **`soljson_0_8_24`** -- a `pkgs.fetchurl` FOD pinning the official
  `soljson.js` v0.8.24 by SRI `sha256-EbBUtVJz7FX2qz9EXrDrLIOiP+1D0QB500rD6r5u2LE=`.
  Network only at fetch time; nothing fetched at build time.
- **`codehashCheck`** -- `pkgs.stdenv.mkDerivation` that copies the `bunDeps`
  `node_modules` (for the OZ 5.6.1 sources + ethers), exports
  `CLAIM_SOLJSON_PATH=${soljson_0_8_24}`, `CLAIM_OZ_ROOT=$PWD/node_modules`,
  `CLAIM_CONTRACT_SOURCE=claim/contracts/TorusMigrationClaim.sol`, and runs
  `bun run src/claim/codehash.ts`. The driver compiles, derives the
  code-section, compares to the baked hash, and exits non-zero on mismatch -- so
  the derivation only builds when the hashes match. Output: `codehash.log`.
- **`codehashCheckApp`** -- a `writeShellApplication` that cats the log, exposed
  as `apps.codehash-check` for `nix run .#codehash-check`.

`codehash.ts` reuses `runtimeCodeSection` from `bytecode.ts` and `envString`
from `utils.ts`; it bakes the expected hash as a default and accepts overrides
via the `CLAIM_*` env vars. The soljson binding is a one-liner
(`soljson.cwrap("solidity_compile", "string", ["string","number","number"])`)
with null callbacks -- imports are pre-resolved into the standard-JSON sources
map by walking the import graph (handles `@openzeppelin/` package imports and
`./` / `../` relative imports, keyed exactly as solc resolves them).

Exposed as:

```nix
        checks.codehash = codehashCheck;        # nix flake check covers it
        packages.codehash-check = codehashCheck; # nix build .#codehash-check
        apps.codehash-check = { type = "app"; program = "${codehashCheckApp}/bin/codehash-check"; };
```

## Original draft flake snippet (superseded -- kept for history)

Add inside the `let ... in` of `flake.nix` (alongside `bunDeps` / `proofs`):

```nix
        # ---- hermetic solc 0.8.24 (NOT in nixpkgs; pin by sha256) ----
        # Static linux binary from the official solidity release. Baked sha is the
        # reviewed value; bump only with a re-reviewed hash.
        solc_0_8_24 = pkgs.stdenv.mkDerivation {
          pname = "solc";
          version = "0.8.24";
          src = pkgs.fetchurl {
            # NOTE: confirm the URL whose artifact hashes to the baked sha before
            # trusting this (see "Blockers" -- the baked sha did not match the
            # solc-bin linux-amd64 copy at audit time).
            url = "https://github.com/ethereum/solidity/releases/download/v0.8.24/solc-static-linux";
            sha256 = "eb1f4093942bd439a0f626e79c169a41ae8aaf2919973ab0c2e0d817b8894975";
          };
          dontUnpack = true;
          nativeBuildInputs = [ pkgs.autoPatchelfHook pkgs.stdenv.cc.cc.lib ];
          installPhase = ''
            install -Dm755 $src $out/bin/solc
          '';
        };

        # ---- Stage C: hermetic contract codehash check ----
        # Compiles TorusMigrationClaim with pinned solc + deployed settings, derives
        # the metadata-stripped / immutables-masked runtime code-section, and asserts
        # its keccak256 equals the baked value. No network, no svm, no foundry.
        expectedCodehash = "0xcbf3610d6b8335c3d63a09dcf76b4da3df0e18e76f965afc322696fca44e8749";
        codehashCheck = pkgs.stdenv.mkDerivation {
          pname = "claim-codehash-check";
          version = "0.1.0";
          src = lib.fileset.toSource {
            root = ./.;
            fileset = lib.fileset.unions [
              ./claim/contracts
              ./src           # reuse bytecode.ts helpers via a tiny bun driver
              ./package.json
              ./bun.lock
              ./tsconfig.json
            ];
          };
          nativeBuildInputs = [ solc_0_8_24 pkgs.bun pkgs.jq ];
          buildPhase = ''
            export HOME="$TMPDIR"
            cp -R ${bunDeps}/node_modules ./node_modules
            chmod -R u+w node_modules
            # Build standard-json input: contract + OZ sources, deployed settings.
            # (Generated by a small script; see "input assembly" below.)
            bun run scripts/solc-input.ts > input.json   # TODO: add this driver
            solc --standard-json < input.json > out.json
            # Pull deployedBytecode.object + immutableReferences, run the repo's
            # runtimeCodeSection helper, hash it, compare to expectedCodehash.
            CODEHASH=$(bun run scripts/codehash.ts out.json)   # TODO: add this driver
            echo "computed: $CODEHASH"
            echo "expected: ${expectedCodehash}"
            test "$CODEHASH" = "${expectedCodehash}"
          '';
          installPhase = ''
            mkdir -p "$out"
            echo "${expectedCodehash}" > "$out/codehash.txt"
          '';
          dontFixup = true;
        };
```

and expose it:

```nix
        checks.codehash = codehashCheck;        # makes `nix flake check` cover it
        packages.codehash-check = codehashCheck; # `nix build .#codehash-check`
        # for `nix run .#codehash-check`, wrap in writeShellApplication that cats result.
```

The two `scripts/*.ts` drivers are thin: one emits the standard-JSON input
(reading the contract source + OZ remapping into solc's `sources` map with
`settings.optimizer.runs = 200`, `settings.evmVersion = "paris"`,
`outputSelection ... ["evm.deployedBytecode.object","evm.deployedBytecode.immutableReferences"]`),
the other reads solc's output JSON and reuses `runtimeCodeSection` from
`src/claim/bytecode.ts` + `ethers.keccak256`. No new crypto logic.

## Step-by-step (done)

1. **Resolve the solc sha (DONE).** `eb1f4093...` was an unverified guess, not a
   real distribution hash -- abandoned. Pinned the official `soljson.js` v0.8.24
   instead (sha256 `11b054b5...`). See "solc sha resolution" above.
2. **Add the soljson FOD (DONE).** `soljson_0_8_24 = pkgs.fetchurl { ... }` by SRI.
   No autopatchelf needed (it is JS, run under bun).
3. **Add the driver (DONE).** Single `src/claim/codehash.ts` (not two scripts):
   builds the standard-JSON input, runs soljson, reuses `runtimeCodeSection` from
   `bytecode.ts`, hashes, compares. Verified it reproduces `0xcbf3610d...` against
   both the existing forge artifact and a fresh soljson compile.
4. **Add `codehashCheck` + `checks.codehash` + `packages.codehash-check` + app (DONE).**
5. **Cross-check vs forge (DONE).** soljson code-section hash == forge artifact
   code-section hash == `0xcbf3610d...` (3346 B). Settings aligned.
6. **Build (DONE).** `nix build .#checks.<system>.codehash`,
   `nix run .#codehash-check`, and `nix flake check` all green.

Doc note for whoever owns `claim/README.md`: `nix run .#codehash-check` is the
offline, hermetic counterpart to `nix run .#check-deployed` (the latter needs
RPC; this one needs nothing and is covered by `nix flake check`). Not written
here -- another agent owns the README.

## Resolved blockers / notes

- **BLOCKER (RESOLVED) -- baked sha provenance.** `eb1f4093...` matched nothing
  because it was never a real fetch hash (unverified guess; appears only in this
  plan). Resolved by pinning `soljson.js` v0.8.24 (`11b054b5...`). See top.
- **Platform (RESOLVED).** Pinning `soljson.js` (emscripten, JS) instead of a
  native binary makes the check system-independent -- it runs under bun on
  linux and darwin/aarch64 alike. `nix flake check` passes on aarch64-darwin.
- **metadata determinism.** solc embeds an absolute-pathless metadata hash only if
  `settings.metadata.bytecodeHash` and source paths are normalized. Because we
  strip the metadata trailer anyway, this does not affect the baked code-section
  hash -- but the standard-json `sources` keys should use stable relative paths so
  the build is path-independent.
- **OZ source reuse.** Reusing `bunDeps` for OZ couples the codehash check to the
  bun FOD hash. That is fine (same OZ 5.6.1 the contract was built against) but
  means a bun.lock bump that touches OZ would change the codehash -- which is
  correct behaviour (different deps -> different bytecode -> check should notice).
- **Pure vs app.** Because it needs no network, this can be a real `checks.*`
  output (unlike `check-deployed`). That is the win: `nix flake check` gains a
  compiler-pinned bytecode guarantee.
