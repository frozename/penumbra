# Platform subset fixtures

The daemon routes an outside client (the platform adapter) depends on, the
response fields it reads from each, and one example response per route. The
source of truth is `PLATFORM_SUBSET` in `src/platform-subset.ts`.

- `manifest.json` lists each route: method, path template, expected status, the
  contract features it needs (`/health` `contract.features`), its fixture, and
  a `$ref` into `$defs`, which holds one JSON Schema (2020-12) per route and the
  shared `Attribution` envelope. It also records `contract_version`, the
  `API_CONTRACT_VERSION` the subset belongs to.
- Every other `.json` file is a fixture: a response body as the daemon sends
  it with `PENUMBRA_CONTRACT_HANDSHAKE=1`, `PENUMBRA_START_ATTRIBUTION=1`,
  `PENUMBRA_START_IDEMPOTENCY=on`, `PENUMBRA_CHAIN_CONTINUE_ENABLED=1`,
  `PENUMBRA_ON_DEMAND_REVIEW=1`, `PENUMBRA_ARTIFACT_MANIFEST=1` and `PENUMBRA_CONTENT_REVIEW=1`, cut down to the subset fields. The daemon adds fields a client must ignore.

Every subset field is required. Penumbra CI checks that each fixture parses
through its subset schema unchanged and shows every subset field, that the
manifest matches the subset, and that the real route handlers still answer in
the subset shape (`packages/daemon/test/routes/platform-subset.test.ts`).

Changing the subset changes the manifest. Bump `API_CONTRACT_VERSION` in
`src/index.ts`, update the fixtures, then regenerate the manifest:

```bash
bun packages/api-contract/bin/write-platform-manifest.ts
```

A client vendors this directory for one contract version and replays the
fixtures against its own parsers. A daemon whose `/health` has no `contract`
block has an unknown contract version.
