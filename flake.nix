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
          outputHash = "sha256-5e0TXerS+43isQr7J83RtyGDQSUEoDRbNKbedLCdosU=";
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

        # Devshell-based apps: assume the repo is checked out and run with bun.
        runner = name: pkgs.writeShellApplication {
          inherit name;
          runtimeInputs = [ pkgs.bun ];
          text = ''
            bun install --frozen-lockfile
            exec bun run "src/${name}.ts" "$@"
          '';
        };
      in
      {
        devShells.default = pkgs.mkShell {
          buildInputs = [ pkgs.bun ];
          packages = [ pkgs.biome pkgs.just pkgs.git-lfs ];
        };

        packages = {
          inherit proofs;
          deps = bunDeps; # exposed so `nix build .#deps` prints the FOD hash
          default = proofs;
        };

        apps = {
          snapshot = { type = "app"; program = "${runner "snapshot"}/bin/snapshot"; };
          verify = { type = "app"; program = "${runner "verify"}/bin/verify"; };
          pin = { type = "app"; program = "${runner "pin"}/bin/pin"; };
          proofs = { type = "app"; program = "${runner "proofs"}/bin/proofs"; };
        };
      }
    );
}
