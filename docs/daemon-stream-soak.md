# Daemon dispatch stream memory check

Run `bun packages/daemon/scripts/daemon-stream-soak.ts` from the repository root in a fresh process after building the workspace. Record the Bun version, commit and final JSON line. Use a new process for each comparison. The [worker queue check](worker-event-soak.md) measures the worker separately.

The fixture starts the daemon HTTP handler on an ephemeral IPv4 loopback port with an in-memory database, a test embedder and a temporary storage root. It leaves background jobs and provider discovery off. Each batch opens five filtered event streams. One reader cancels early. The other four each receive a start and end event from one batch per handoff. The next batch waits for the event bus to release every subscriber.

Ten warm-up batches and a one-second settling period precede the baseline. The measured 200 batches exercise 1,000 subscriptions, 200 early cancellations and 1,600 delivered events. The fixture samples again after one second without forcing garbage collection.

| Setting | Default | Measurement |
| --- | ---: | --- |
| `PENUMBRA_MEMORY_BUDGET_DAEMON_RSS_MIB` | 1024 MiB | Final RSS |
| `PENUMBRA_MEMORY_BUDGET_DAEMON_HEAP_MIB` | 512 MiB | Final JS heap used |
| `PENUMBRA_MEMORY_BUDGET_SETTLED_GROWTH_MIB` | 64 MiB | Change in JS heap used |

Zero disables an individual comparison. Exit 0 means enabled checks passed. Exit 1 indicates a resource regression. Exit 2 means an enabled measurement was unavailable or the fixture failed, including incorrect delivery or subscribers that failed to drain.

RSS includes memory used by the in-process HTTP client and database. Heap and RSS overlap. This check covers dispatch stream lifecycle only. Physical footprint, child processes, production peak usage and accepted task throughput need separate measurements.
