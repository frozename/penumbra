`exit-table.json` is vendored byte-identically from the cell contract `sandbox-v1` fixture and must stay byte-identical to it.

Current source: upstream commit `9371d1d4b2ec2aeaa033bf1267ac849413ca4729`, re-vendored 2026-12-09. That commit renames the `v1-defer-pool` row's DEFER reason `PoolExhausted` to `PoolMemoryExhausted`; the vendored copy keeps the new name exactly as the contract states.
