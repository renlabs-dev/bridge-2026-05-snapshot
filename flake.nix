{
  description = "Reproducible TORUS Base migration snapshot generator + verifier";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";
    flake-utils.url = "github:numtide/flake-utils";
  };

  outputs = { self, nixpkgs, flake-utils }:
    flake-utils.lib.eachDefaultSystem (system:
      let
        pkgs = nixpkgs.legacyPackages.${system};
        lib = pkgs.lib;

        # ---- deploy pins (baked into the proofs artifact) ----
        # Canonical claim Merkle root for the production set. The proofs build
        # asserts the recomputed root equals this, so it can never emit proofs that
        # disagree with it. Once the claim contract is deployed, confirm this equals
        # the deployed CLAIM_EXPECTED_MERKLE_ROOT / on-chain merkleRoot().
        claimMerkleRoot = "0xd1ea2bfc2ea592008cbf4a2c34e509694da8f8bbe1bf39775268c876a01f4b3b";
        # TorusEVM claim contract address. Empty until deployed -> meta.contract is
        # null; the app hard-fails on meta.merkleRoot != on-chain root regardless,
        # so this is informational, not a trust anchor.
        claimContract = "0xBdB62c057E3Bae5f12296A1729BEBa9aEF0E8961";

        # ---- hermetic JS deps (fixed-output derivation) ----
        # bun install is not sandbox-friendly, so resolve it once in an FOD pinned
        # by hash. Network is allowed only here and only to reproduce exactly what
        # bun.lock specifies. Bump outputHash whenever bun.lock changes -- the first
        # build prints the correct value (replace lib.fakeHash with it).
        bunDeps = pkgs.stdenv.mkDerivation {
          pname = "bridge-2026-05-snapshot-deps";
          version = "0.1.0";
          src = lib.fileset.toSource {
            root = ./.;
            fileset = lib.fileset.unions [ ./package.json ./bun.lock ];
          };
          nativeBuildInputs = [ pkgs.bun ];
          dontConfigure = true;
          buildPhase = ''
            export HOME="$TMPDIR"
            bun install --frozen-lockfile --no-progress
          '';
          installPhase = ''
            mkdir -p "$out"
            cp -R node_modules "$out/node_modules"
          '';
          dontFixup = true;
          outputHashMode = "recursive";
          outputHashAlgo = "sha256";
          outputHash = "sha256-O2AicGxooDmp7m1yBx6M96DQptgdegbnUCwq8IUzICg=";
        };

        # ---- hermetic solc 0.8.24 (NOT in nixpkgs; pinned by sha256) ----
        # nixpkgs ships solc 0.8.33, but the contract was compiled with 0.8.24, so
        # we pin the official `soljson.js` -- the platform-independent emscripten
        # build of solc 0.8.24 from the ethereum/solidity v0.8.24 release. Using
        # the JS build (not the native solc-static-linux binary) keeps the check
        # system-independent: it runs under bun on linux and darwin alike, no
        # autopatchelf and no per-arch binary set. The codehash compared is the
        # metadata-stripped code-section, which this emscripten solc reproduces
        # byte-identically to the forge/svm build at the same settings.
        #
        # sha256 of the release asset (sha256-... below = the SRI form of
        # 11b054b55273ec55f6ab3f445eb0eb2c83a23fed43d10079d34ac3eabe6ed8b1).
        # Network is allowed only here (a fixed-output fetch), never at build time.
        soljson_0_8_24 = pkgs.fetchurl {
          url = "https://github.com/ethereum/solidity/releases/download/v0.8.24/soljson.js";
          sha256 = "sha256-EbBUtVJz7FX2qz9EXrDrLIOiP+1D0QB500rD6r5u2LE=";
        };

        # ---- Stage B: pure proofs artifact ----
        # Deterministic transform of the committed reviewed migration JSON into the
        # per-address proof files + meta.json the web app serves from R2. No network,
        # no RPC; same inputs -> same store path. Regenerate-only (not committed):
        # `nix build .#proofs` and upload result/ to R2; anyone reproduces + diffs.
        proofs = pkgs.stdenv.mkDerivation {
          pname = "torus-migration-claim-proofs";
          version = "0.1.0";
          src = lib.fileset.toSource {
            root = ./.;
            fileset = lib.fileset.unions [
              ./src
              ./package.json
              ./bun.lock
              ./tsconfig.json
              ./pinned/output # the reviewed Stage-A migration JSON (must be git-tracked)
            ];
          };
          nativeBuildInputs = [ pkgs.bun ];
          dontConfigure = true;
          buildPhase = ''
            export HOME="$TMPDIR"
            cp -R ${bunDeps}/node_modules ./node_modules
            chmod -R u+w node_modules
            export CLAIM_PROOFS_DIR="$TMPDIR/out"
            export CLAIM_EXPECTED_MERKLE_ROOT="${claimMerkleRoot}"
            ${lib.optionalString (claimContract != "") ''export CLAIM_CONTRACT_ADDRESS="${claimContract}"''}
            bun run src/proofs.ts
          '';
          installPhase = ''
            mkdir -p "$out"
            cp -R "$TMPDIR/out/." "$out/"
          '';
          dontFixup = true;
        };

        # ---- Stage C: hermetic contract codehash check ----
        # Compiles TorusMigrationClaim.sol with the pinned solc 0.8.24 (soljson) at
        # the deployed settings (optimizer 200, evmVersion paris) against the OZ
        # 5.6.1 sources from `bunDeps`, derives the metadata-stripped /
        # immutables-masked runtime code-section, and asserts its keccak256 equals
        # the baked reference in src/claim/codehash.ts. No network, no svm, no
        # foundry -- so unlike check-deployed this is a real `checks.*` output that
        # `nix flake check` covers. A mismatch means the compiler version,
        # settings, or OZ sources drifted from what the deployed contract was built
        # with.
        codehashCheck = pkgs.stdenv.mkDerivation {
          pname = "claim-codehash-check";
          version = "0.1.0";
          src = lib.fileset.toSource {
            root = ./.;
            fileset = lib.fileset.unions [
              ./claim/contracts
              ./src
              ./package.json
              ./bun.lock
              ./tsconfig.json
            ];
          };
          nativeBuildInputs = [ pkgs.bun ];
          dontConfigure = true;
          buildPhase = ''
            export HOME="$TMPDIR"
            cp -R ${bunDeps}/node_modules ./node_modules
            chmod -R u+w node_modules
            # OZ sources come from the bunDeps node_modules (CLAIM_OZ_ROOT); solc is
            # the pinned soljson FOD; the expected hash is baked in codehash.ts.
            export CLAIM_SOLJSON_PATH="${soljson_0_8_24}"
            export CLAIM_OZ_ROOT="$PWD/node_modules"
            export CLAIM_CONTRACT_SOURCE="claim/contracts/TorusMigrationClaim.sol"
            bun run src/claim/codehash.ts | tee codehash.log
          '';
          installPhase = ''
            mkdir -p "$out"
            cp codehash.log "$out/codehash.log"
          '';
          dontFixup = true;
        };

        # Wrapper so `nix run .#codehash-check` runs the hermetic check and prints
        # its result (the build itself is the assertion; this surfaces the log).
        codehashCheckApp = pkgs.writeShellApplication {
          name = "codehash-check";
          text = ''
            cat ${codehashCheck}/codehash.log
          '';
        };

        # Devshell-based apps: assume the repo is checked out and run with bun.
        runner = name: pkgs.writeShellApplication {
          inherit name;
          runtimeInputs = [ pkgs.bun ];
          text = ''
            bun install --frozen-lockfile
            exec bun run "src/${name}.ts" "$@"
          '';
        };

        # foundry (forge/cast/anvil) comes from nix; forge resolves solc 0.8.24 via
        # svm at runtime (the deployed contract targets paris -- TorusEVM has no
        # PUSH0 -- which foundry.toml pins). These apps run against a checked-out
        # repo (forge-std submodule + OZ from bun), so they build then run.
        claimTest = pkgs.writeShellApplication {
          name = "claim-test";
          runtimeInputs = [ pkgs.foundry pkgs.bun ];
          text = ''
            bun install --frozen-lockfile
            cd claim
            exec forge test "$@"
          '';
        };
        # Deployed-vs-source equivalence: builds the contract, then reads the live
        # chain (RPC) and asserts on-chain merkleRoot/chainId/addr + runtime
        # code-section == this repo's forge build. Network at runtime, so it is an
        # app, not a pure check.
        checkDeployed = pkgs.writeShellApplication {
          name = "check-deployed";
          runtimeInputs = [ pkgs.foundry pkgs.bun ];
          text = ''
            bun install --frozen-lockfile
            ( cd claim && forge build )
            exec bun run src/claim/checkDeployment.ts "$@"
          '';
        };
        # Reproducibility dry-run: rebuild init code + creation/init hashes from
        # this source and (with DEPLOYER_PRIVATE_KEY) estimate gas/balance. Sends
        # nothing. Needs CLAIM_EXPECTED_MERKLE_ROOT + CLAIM_MIGRATION_JSON_PATH and
        # an RPC, so it is an app, not a pure check. The guarded deploy.ts is NOT
        # exposed as an app on purpose (the contract is already deployed and
        # adminless); run it via `just deploy` with CLAIM_ALLOW_DEPLOY=1 if ever
        # needed for a fork.
        preflightDeploy = pkgs.writeShellApplication {
          name = "preflight-deploy";
          runtimeInputs = [ pkgs.foundry pkgs.bun ];
          text = ''
            bun install --frozen-lockfile
            ( cd claim && forge build )
            exec bun run src/claim/preflightDeploy.ts "$@"
          '';
        };
      in
      {
        devShells.default = pkgs.mkShell {
          buildInputs = [ pkgs.bun ];
          # opentimestamps-client (`ots`) timestamps each manual-claim record;
          # see claim/MANUAL-CLAIM.md.
          packages = [
            pkgs.biome
            pkgs.just
            pkgs.git-lfs
            pkgs.foundry
            pkgs.opentimestamps-client
          ];
        };

        # Pure checks (no network) so `nix flake check` covers them.
        checks = {
          codehash = codehashCheck;
        };

        packages = {
          inherit proofs;
          deps = bunDeps; # exposed so `nix build .#deps` prints the FOD hash
          codehash-check = codehashCheck; # `nix build .#codehash-check`
          default = proofs;
        };

        apps = {
          snapshot = { type = "app"; program = "${runner "snapshot"}/bin/snapshot"; };
          verify = { type = "app"; program = "${runner "verify"}/bin/verify"; };
          pin = { type = "app"; program = "${runner "pin"}/bin/pin"; };
          proofs = { type = "app"; program = "${runner "proofs"}/bin/proofs"; };
          claim-test = { type = "app"; program = "${claimTest}/bin/claim-test"; };
          check-deployed = { type = "app"; program = "${checkDeployed}/bin/check-deployed"; };
          preflight-deploy = { type = "app"; program = "${preflightDeploy}/bin/preflight-deploy"; };
          codehash-check = { type = "app"; program = "${codehashCheckApp}/bin/codehash-check"; };
        };
      }
    );
}
