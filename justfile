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
