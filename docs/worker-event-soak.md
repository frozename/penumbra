# Worker event queue memory check

Run `bun packages/agentchat/scripts/worker-event-soak.ts` from the repository root in a fresh process. Record the Bun version and commit alongside the JSON output. The fixture uses the worker's dispatch event queue and an in-memory sender. It never contacts a daemon or model.

The warm-up delivers 3,000 events, stops the queue and allows one second for settling before sampling. The measured run uses a fresh queue for 100 rounds of 100 simulated handoffs, each with three events. Rounds rotate among success, cancellation and failure. Every fifth round retries one failed send. The fixture checks delivery order and counts, closes the queue and waits one second before sampling again. It does not force garbage collection.

| Setting | Default | Comparison |
| --- | ---: | --- |
| `PENUMBRA_MEMORY_BUDGET_WORKER_RSS_MIB` | 384 MiB | Final process RSS |
| `PENUMBRA_MEMORY_BUDGET_WORKER_HEAP_MIB` | 192 MiB | Final JS heap used |
| `PENUMBRA_MEMORY_BUDGET_SETTLED_GROWTH_MIB` | 64 MiB | Final JS heap used minus baseline |

Zero disables the corresponding comparison. Exit 0 means the enabled checks passed. Exit 1 reports a resource regression. Exit 2 means the fixture failed or an enabled check could not be measured, unless another measurement already established a regression.

This measures the standalone fixture process. RSS and heap overlap. Do not add them together or use either as a physical footprint estimate. A passing run covers queue delivery and teardown only. Full dispatch, child processes, daemon memory and production throughput require separate measurements.
