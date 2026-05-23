# Plan A -- Hardhat-free write-side port (preflight + optional deploy)

Status: DRAFT / proposal. Not wired into `flake.nix` or `justfile` yet.

## Why

The original deploy/preflight scripts that produced the live `TorusMigrationClaim`
deployment were Hardhat-coupled and were never vendored into this repo. The
contract is already deployed, so this is for **reproducibility and auditability**
(re-deriving the init code, creation/init code hashes, and a dry-run gas/balance
preflight from this repo's source) -- not a real redeploy. Porting it makes the
"redeploy tooling can be re-derived from this source" claim in `claim/README.md`
concrete and testable.

## What the original did, and the API mapping

The original write-side was three scripts plus a shared lib, all on
`require("hardhat").ethers`:

- **preflight** (dry run): build the deploy tx, estimate gas, read deployer
  balance, print the artifact + creation/init code hashes. Sends nothing.
- **deploy**: actually send the tx, wait for code, write the deployment proof.
- **checkDeployment**: read-side equivalence check -- already ported to
  `src/claim/checkDeployment.ts`.

The shared lib computed the artifact (Merkle root, source sha256, total
allocation, claim count) and a `deploymentProof` object (creation/init/runtime
code hashes, deploy-tx-input match).

Hardhat APIs used and what they map to (the repo already uses ethers v6 +
`JsonRpcProvider` in `checkDeployment.ts`, so we match that stack -- no ethers
vs viem decision needed, ethers stays):

| Hardhat / hardhat-ethers API                | Replacement                                                                 |
| ------------------------------------------- | --------------------------------------------------------------------------- |
| `ethers.getContractFactory(name)`           | Read forge artifact JSON; `bytecode.object` is the creation code            |
| `factory.bytecode`                          | `artifact.bytecode.object` (already the shape `checkDeployment.ts` reads)    |
| `factory.getDeployTransaction(root).data`   | `creationCode ++ AbiCoder.encode(["bytes32"], [root])` = init code           |
| `ethers.getContractAt(name, addr)`          | `new ethers.Contract(addr, ABI, provider)` (already done in checkDeployment) |
| `ethers.provider.getNetwork/getCode/...`    | `new ethers.JsonRpcProvider(rpc)` then same methods                          |
| `ethers.getSigners()[0]` (DEPLOYER_PK)      | `new ethers.Wallet(DEPLOYER_PRIVATE_KEY, provider)`                          |
| `ethers.keccak256 / getAddress / isAddress` | identical -- top-level ethers v6 functions, no change                        |
| `ethers.formatUnits / formatEther`          | identical                                                                    |
| solc compile (hardhat toolbox)              | `forge build` (already the repo's compile path; foundry pins solc 0.8.24)    |

Everything the shared lib needed already exists in this repo's TS:
`buildClaimTree` / `LEAF_ENCODING` / `DEFAULT_DECIMALS` in `src/merkle.ts`,
`sha256File` in `src/digest.ts`, the env helpers in `src/utils.ts`, and the
bytecode helpers (`stripMetadata`, `runtimeCodeSection`) in `src/claim/bytecode.ts`.
So the port is mostly re-assembly, not new logic.

## The one non-obvious bit: creation code from forge vs hardhat

The original used `factory.bytecode` for the **creation code hash** and
`factory.getDeployTransaction().data` for the **init code hash**. With forge the
creation code is `artifact.bytecode.object`. Two caveats to surface honestly:

1. The CBOR metadata trailer differs between hardhat and forge builds even at the
   same solc version (this is exactly why `bytecode.ts` exists for the runtime
   comparison). So `creationCodeHash` / `initCodeHash` computed here from the
   forge artifact will **not** equal the values the original hardhat preflight
   printed at deploy time. They are internally consistent (forge-build to
   forge-build) but are not a cross-toolchain match. For an auditor the load-
   bearing check is `checkDeployment.ts`'s runtime code-section match, which is
   already metadata-stripped; the creation/init hashes here are informational.
2. If a future audit wants the init code to match the **on-chain deploy tx
   input** byte-for-byte, that requires the same compiler front-end that produced
   the deployment. `checkDeployment.ts` already does the right thing here: it
   compares the *code section* (`stripMetadata`) of the tx input, not the raw
   bytes. The ported preflight should reuse that approach if it grows a tx-input
   comparison.

## Step-by-step

1. **Port preflight (DONE as draft).** `src/claim/preflightDeploy.ts` -- reads the
   migration JSON, recomputes + pins the root, reads the forge artifact for
   creation/init code, estimates gas + reads deployer balance against the RPC,
   prints the dry-run report. Type-checks clean (`bunx tsc --noEmit`). No tx sent.
2. **Add a unit test.** `src/claim/preflightDeploy.test.ts`: given a fixture
   migration JSON and a fixture forge artifact, assert (a) the root pin gate
   throws without `CLAIM_EXPECTED_MERKLE_ROOT`, (b) init code = creation ++
   abi-encoded root, (c) a root mismatch throws. Network paths (gas/balance) stay
   untested or are gated behind an opt-in RPC env, matching how the repo treats
   `check-deployed`.
3. **Wire it.** Add a `just preflight-deploy` recipe and a `nix run
   .#preflight-deploy` app, both modeled exactly on the existing `check-deployed`
   wrapper in `flake.nix` (`forge build` then `bun run src/claim/...`).
4. **Decide on deploy.ts.** OPTIONAL. The contract is deployed and there is no
   reason to redeploy. If we port it for completeness, it should be **explicitly
   guarded** (refuse to run unless an env like `CLAIM_ALLOW_DEPLOY=1` is set) and
   documented as "do not run -- reproducibility artifact only". Recommendation:
   skip deploy.ts; port only the preflight. The preflight already reproduces every
   pre-send fact an auditor would want, with zero footgun.
5. **Doc.** Update `claim/README.md` to point at the ported preflight and clarify
   the creation/init-hash caveat (forge-build hashes, not the original hardhat
   values; runtime match is the trust anchor).

## Open questions / blockers

- **Cross-toolchain hash provenance.** If anyone expects the ported preflight to
  reproduce the *exact* creation/init code hashes from the original deploy, that
  fails (forge vs hardhat metadata). Need Kelvin's call on whether to (a) accept
  forge-internal hashes as the canonical going-forward value, or (b) additionally
  document the original hardhat hashes as historical facts in the README/proof.
- **`DEPLOYER_PRIVATE_KEY` in a public-repo app.** The draft makes the key
  optional (gas/balance skipped if unset) so the preflight runs with no secret.
  Confirm that's the desired ergonomics vs requiring it.
- **deploy.ts inclusion** -- recommend no; awaiting confirmation.
