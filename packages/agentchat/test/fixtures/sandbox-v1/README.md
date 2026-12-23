`exit-table.json` is vendored byte-identically from the cell contract `sandbox-v1` fixture and must stay byte-identical to it.

Current source: upstream commit `9371d1d4b2ec2aeaa033bf1267ac849413ca4729`, re-vendored 2026-12-09. That commit renames the `v1-defer-pool` row's DEFER reason `PoolExhausted` to `PoolMemoryExhausted`; the vendored copy keeps the new name exactly as the contract states.

`exit-table.json.sha256` pins the fixture's sha256, and `packages/agentchat/test/worker/sandbox-v1-exit-table-pin.test.ts` fails when the fixture no longer matches it, even by one byte. When re-vendoring, copy the upstream file unchanged, then regenerate the pin from this directory with `shasum -a 256 exit-table.json > exit-table.json.sha256`. The new digest must equal the upstream file's sha256.
