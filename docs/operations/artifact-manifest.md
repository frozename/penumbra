# Attempt artifact manifest

Runbook for `PENUMBRA_ARTIFACT_MANIFEST`. With the flag on, the daemon records
which files an attempt left in its worktree when the worker reports the
attempt's end, and serves that list and the files' bytes to a client that
ingests them. With the flag off nothing is emitted, both routes answer
`409 {"error":{"code":"feature_disabled"}}`, and everything else behaves as
before.

## Emission

A manifest is emitted at every attempt end the worker reports:
`POST /handoffs/:id/complete` (`attempt_outcome: "completed"`) and
`POST /handoffs/:id/fail` (`"failed"`, or `"cancelled"` when a cancel was
requested for the handoff; a completion that lands after a cancel request is
`"cancelled"` too). An end the worker does not report (a stale sweep, an
expiry, an exhausted requeue, a worker that died) emits nothing, and the
manifest route answers `no_manifest`.

The report is applied and answered exactly as with the flag off: the workspace
scan is never on the report's path, so a large output cannot push the worker's
complete or fail call past its step timeout. Once the report has applied the
terminal transition, the daemon scans the attempt workspace in the background
and stores the manifest when the scan ends. Between the transition and that
point the manifest route answers `no_manifest` and the blob route
`blob_not_found`; a reader that sees the handoff ended and gets `no_manifest`
retries or waits for the `artifact.manifest` event. `attempt_outcome` is fixed
when the report is applied, so a later requeue does not change it. A report
that loses the transition (the handoff was already terminal) emits nothing. If
the workspace is torn down before the scan reads it, or the scan fails, no
manifest is stored and a warning is logged; a daemon that stops mid-scan stores
none either. Each emission records the
dispatch event `artifact.manifest {handoff_id, manifest_digest,
attempt_outcome, entries, truncated}` (`entries` is the count). Only the daemon
writes that event: with the flag on, `POST /dispatch/events` refuses it with
`403 artifact_manifest_forbidden`. With the flag off the kind is unknown to
the dispatch event routes, as before it existed: a posted batch naming it is
`400 invalid_payload` and a `?kind=artifact.manifest` stream filter `400
invalid_input`, with the same issues as for any other unknown kind.

### Which files are listed

The attempt workspace is the handoff's worktree. A dispatch that ran without a
worktree, or whose worktree the daemon cannot find, gets no manifest. The
listed files are the ones the attempt wrote or changed:

- every path that differs between the worktree and the merge base of `HEAD`
  with the branch the attempt started from (its `branch_base`, else `main`):
  committed, staged and unstaged changes, deletions left out;
- every untracked file Git does not ignore.

When neither the `branch_base` nor `main` resolves in the worktree, the first
list holds only the uncommitted changes against `HEAD`. When Git cannot list
the files at all, no manifest is emitted.

Penumbra's own per-worktree scratch (`.test-storage/`) and the mirrored
`node_modules` trees are never listed. Files the project ignores are not
listed. Entries are in path order.

Each file is then checked, in this order:

| Check | Result |
| --- | --- |
| The path is not a workspace-relative POSIX path (a leading `/`, an empty, `.` or `..` segment, a backslash, a C0 control character or U+007F), or longer than 512 characters | left out entirely: it is never named in the manifest |
| The path is a symbolic link | `excluded`, `symlink` |
| A directory on the way is a link that resolves outside the workspace | `excluded`, `outside_workspace` |
| A directory on the way is a link inside the workspace | `excluded`, `symlink` |
| Not a regular file (a directory, a submodule), or gone | left out |
| A regular file with more than one hard link (it may share its inode with a file outside the workspace) | `excluded`, `outside_workspace` |
| Its path matches the sensitive-path rule the delegated read tools apply (`isSensitiveReadPath`: `.env`, `.npmrc`, `.netrc`, `.aws/`, `*.pem`, `id_rsa*` and the like, and any path segment or name part `cred`, `credential`, `secret`, `token`, `key`, `env`, `log`, `dump`, `fixture`, `profile`, `vendor` or `generated`, singular or plural, so `run.log` and `fixtures/` are excluded too), whatever the file holds | `excluded`, `credential_content` (never read) |
| Larger than 64 MiB | `excluded`, `too_large` (never read) |
| Its bytes hold credential material, by the same structural secret shapes the delegated read gate uses (`hasSensitiveReadContent`: private key headers, provider token prefixes, JWTs and the like), scanned over the whole file | `excluded`, `credential_content` |
| Otherwise | an entry |

At most 256 entries and 256 exclusions are kept. Past either cap `truncated` is
`true`.

### Entry fields

- `bytes` and `sha256` are read from the file at emission.
- `media_type` comes from the extension through a fixed table (for example
  `.csv` `text/csv`, `.md` `text/markdown`, `.json` `application/json`,
  `.png` `image/png`): lower case, no parameters. Any other extension, or
  none, is `application/octet-stream`.
- `declared_type` and `produced_by_step` are `null`, and `title` and
  `declared_checks` are absent: no channel declares them yet.
- `source` is `"workspace"`. An entry is `"cell_export"` only when its path is
  in the attempt's export set and the file there is a regular file whose bytes
  and size are the exported ones. Penumbra keeps no export set yet, so the set
  is empty and every entry is `"workspace"`.
- `workspace_ref` is `{kind: "git", id: <worktree branch>, head_rev: <HEAD
  commit or null>}`; `attribution` is the handoff's stored envelope or `null`.
- `manifest_digest` is `sha256:` and the SHA-256 of the RFC 8785 (JCS)
  serialisation of `entries`, UTF-8, so a reader can recompute it.

The schema is `ArtifactManifestV1Schema` in
`packages/api-contract/src/artifact-manifest.ts`.

## Routes

`GET /handoffs/:id/artifact-manifest`:

| Answer | When |
| --- | --- |
| `200` the manifest | it was emitted |
| `404 {"error":{"code":"no_manifest"}}` | the handoff exists and its attempt ended without one |
| `404 {"error":{"code":"handoff_not_found"}}` | no such handoff |
| `409 {"error":{"code":"feature_disabled"}}` | the flag is off |

`GET /handoffs/:id/artifact-blob?sha256=<64 lower-case hex>` serves only a
digest listed in that handoff's manifest; no caller-chosen path is read:

| Answer | When |
| --- | --- |
| `200` the bytes, `Content-Type: application/octet-stream`, `Content-Length`, `X-Penumbra-Sha256: <hex>` | the listed file still holds the listed bytes |
| `404 {"error":{"code":"blob_not_found"}}` | no manifest, a digest it does not list, a malformed digest, or the workspace is gone |
| `409 {"error":{"code":"blob_changed"}}` | the file was changed, grown, removed, hard-linked or replaced by a link (or a directory on its path was) since emission; no file bytes are sent |
| `404 handoff_not_found`, `409 feature_disabled` | as above |

The daemon hashes the file before it sends the headers, and again while it
streams; the last chunk is held back until the digest is known, so a file
changed during the send ends the stream with an error and never arrives whole.
The file is opened without following a link in any path component, and only
below the workspace root recorded at emission. A listed file that has gained a
second hard link since emission answers `blob_changed`: the link count is
checked again on the opened file.

## Storage and retention

Each manifest is stored as one file under the storage root,
`<storage root>/artifact-manifests/<handoff id>.json`, never in the
workspace. A daemon restart serves it again. The record also holds the
workspace's real path, which is never served.

Penumbra keeps no copy of the files: blobs are read from the worktree. While
the flag is on, worktree GC keeps a terminal worktree until its manifest is at
least 24 h old (it reports the worktree as `deferred`), and then removes it on
its normal schedule. An explicit teardown (`dispatch_land`, `worktree_cleanup`)
still removes a worktree at once; its blobs then answer `blob_not_found`. Each
GC tick drops stored manifests older than 24 h whose workspace no longer
exists.

## Flag

| Value | Behaviour |
| --- | --- |
| `0` or unset (default) | No emission; both routes answer `409 feature_disabled`; `artifact.manifest` is an unknown dispatch event kind; worktree GC as before; `features.artifact_manifest: false`. |
| `1` | Emission, both routes, GC retention; `features.artifact_manifest: true` and, with `PENUMBRA_CONTRACT_HANDSHAKE=1`, `artifact_manifest` in `contract.features`. |

The daemon reads the flag when it starts, so a change needs a daemon restart.
Use exactly `0` or `1`; anything else is read as off and logged as
`invalid PENUMBRA_ARTIFACT_MANIFEST=<value>, using default`.

## Rollback

Set `PENUMBRA_ARTIFACT_MANIFEST=0` (or remove it) and restart the daemon.
Nothing more is emitted, both routes answer `feature_disabled`, and worktree GC
returns to its usual grace. Stored manifests stay under
`<storage root>/artifact-manifests/` and are served again if the flag returns;
removing that directory deletes them. There is no schema migration.
