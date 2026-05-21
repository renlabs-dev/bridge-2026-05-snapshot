# TORUS Base Migration Snapshot Report

This report summarizes the generated migration files and the invariant checks enforced by the script.

## Invariants

| Check | Result |
| --- | --- |
| reconstructed supply == on-chain totalSupply | PASS |
| minted - burned == on-chain totalSupply | PASS |
| attacker-origin taint is conserved | PASS |
| attacker burn coverage exactly equals attacker-origin introduced | PASS |
| effective burn breakdown matches | PASS |
| production effective burn breakdown matches | PASS |

## Totals

| Metric | TORUS |
| --- | --- |
| Old totalSupply | 22250717.54352881151739444 |
| Attacker-origin introduced | 4317858.965544520894505055 |
| Infected taint excluded | 2700204.298870103894716759 |
| Team wallet burn top-up | 1617654.666674416999788296 |
| Team wallet before burn | 2376320.623896678195838827 |
| Team wallet after burn | 758665.957222261196050531 |
| Full claim supply | 17729470.026880648019072383 |
| Production claim supply | 17729469.396926929425124772 |
| Contract custody supply | 203388.551103635296307192 |
| Contract custody retained taint | 4529.624965318001482638 |
| Full migration obligation | 17932858.577984283315379575 |
| Production migration obligation | 17932857.948030564721431964 |
| Production dust excluded | 0.629953718593947611 |
| Production recipient count | 1118 |
| Contract custody recipient count | 345 |
| Current attacker-origin taint before team burn | 1617654.666674416999788296 |

## Pool Allocations

| Kind | Holder | Amount | Attacker-Origin Taint | Recipients |
| --- | --- | --- | --- | --- |
| uniswap-v3 | 0x0eB7fbE43045426938dDadc11dC41338E0907659 | 687060.61804097335193956 | 162.134554100941878823 | 7 |
| uniswap-v3 | 0x2B4ef3592E6c72e2eBE2298267CA7E60d7782b50 | 5896.920739291542367926 | 266.91235413195919255 | 3 |
| uniswap-v3 | 0x281A0F6Ce73D0D86279868587F2Bb1AaebDe97b2 | 4976.021468864817805295 | 0.0 | 2 |
| uniswap-v4 | 0x498581fF718922c3f8e6A244956aF099B2652b2b | 211312.237109560039670989 | 19657.222367233528860354 | 6 |

## Output

| File | Path |
| --- | --- |
| Full claim migration | data/migration-snapshot/torus-migration-snapshot.migration.json |
| Production claim migration | data/migration-snapshot/torus-migration-snapshot.prod.migration.json |
| Contract custody evidence | data/migration-snapshot/torus-migration-snapshot.contract-custody.json |
| Report | data/migration-snapshot/torus-migration-snapshot.report.md |
