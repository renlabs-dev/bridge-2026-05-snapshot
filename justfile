# bridge-2026-05-snapshot -- TORUS Base migration snapshot generator + verifier.
default: check

# All checks: lint + type-check + tests
check: lint type-check test

# Format + autofix
fmt:
    bunx biome check --write src/

# Lint
lint:
    bunx biome check src/

# Type-check
type-check:
    bunx tsc --noEmit

# Unit + golden tests
test:
    bun test

# ==== #

# Generate the snapshot (needs BASE_MAINNET_RPC_URL for an uncached run)
snapshot *args:
    bun run src/snapshot.ts {{ args }}

# Offline consistency check of pinned data
verify *args:
    bun run src/verify.ts {{ args }}

# Regenerate pinned/manifest.json from current cache + output (maintainer)
pin:
    bun run src/pin.ts

# Build per-address proof files + meta.json (for the app's R2 bucket)
proofs *args:
    bun run src/proofs.ts {{ args }}

# ==== claim contract (Foundry) ==== #

# Compile the claim contract (forge build)
claim-build:
    cd claim && forge build

# Full Solidity test suite (unit + fuzz + invariant; excludes integration)
claim-test:
    cd claim && forge test

# Integration tests (snapshot-fixture replay; opt-in)
claim-integration:
    cd claim && FOUNDRY_PROFILE=integration forge test

# Check the Solidity formatting
claim-fmt:
    cd claim && forge fmt --check

# Verify the deployed contract == this repo's source (RPC; needs network).
# On-chain merkleRoot/chainId/addr + runtime code-section vs the local forge build.
check-deployed *args:
    cd claim && forge build
    bun run src/claim/checkDeployment.ts {{ args }}

# Read-only eligibility check for an address (RPC; needs network + `just proofs`).
# Looks the address up in the proof artifact, then static-calls the live contract.
claim-eligibility address *args:
    bun run src/claim/checkEligibility.ts {{ address }} {{ args }}

# Reproducibility dry-run: rebuild the init code + creation/init hashes from this
# source and (with DEPLOYER_PRIVATE_KEY) estimate gas/balance. Sends nothing.
# Needs CLAIM_EXPECTED_MERKLE_ROOT + CLAIM_MIGRATION_JSON_PATH (RPC; needs network).
preflight-deploy *args:
    cd claim && forge build
    bun run src/claim/preflightDeploy.ts {{ args }}

# REPRODUCIBILITY ARTIFACT -- the contract is already deployed and adminless; DO
# NOT RUN. Guarded: refuses unless CLAIM_ALLOW_DEPLOY=1. Kept so the live deploy
# is re-derivable from this source. Needs CLAIM_EXPECTED_MERKLE_ROOT +
# CLAIM_MIGRATION_JSON_PATH + DEPLOYER_PRIVATE_KEY (RPC; needs network).
deploy *args:
    cd claim && forge build
    bun run src/claim/deploy.ts {{ args }}
