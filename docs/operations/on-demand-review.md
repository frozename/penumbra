# On-demand independent review (`PENUMBRA_ON_DEMAND_REVIEW`)

Runbook for `POST /reviews`: an independent, read-only review of one completed
implementer handoff, started when a client asks for it rather than when the
post-implementation review sweeper picks the handoff up. The reviewer runs
through the same post-implementation review path as the sweeper's, and its
lane is closed from the reviewer's structured verdict, never from agent text.
The route ships behind its own flag, off by default, and needs no schema
change.

## What it does

```http
POST /reviews
Authorization: Bearer <operator token>
Idempotency-Key: <required, 16 to 128 of A-Z a-z 0-9 _ ->
{
  "implementer_handoff": "<handoff id>",
  "target": { "base": "<40 or 64 hex>", "head": "<40 or 64 hex>" },
  "attribution": { ... },
  "isolation_requirement": "none" | "t1_required"
}
```

- The body is strict (`OnDemandReviewRequestSchema` in
  `packages/api-contract/src/reviews.ts`). The reviewed diff is
  `git diff <target.base> <target.head>` in the project's checkout, so
  `target.base` is the base of the patch the caller wants reviewed (for
  example its merge base), which need not be the dispatch baseline.
- `attribution` follows the start-route rules: read only from the shared
  token and only while `PENUMBRA_START_ATTRIBUTION` is on.
- `isolation_requirement` has the `POST /chains/start` semantics. The reviewer
  chain and its hops carry it; without the field the reviewer inherits the
  implementer handoff's requirement; a starter's `t1_required` ambient raises
  it; and a value that would lower the implementer's requirement is refused
  `400 isolation_requirement_lowering` before any other check.
- A worker credential is refused `403 shared_token_required`.

The daemon picks the reviewer seat: the project's `post_implementation_reviewer`
when it is set, else the first seat in `agents.yaml` order with the `reviewer`
role whose name differs from the implementer's seat, that may serve the
project and whose pricing kind is not `paid`. Either way the seat must be able
to enforce `review_readonly`. It then starts the reviewer with
`task_type: "review_adversarial"`, `permission_profile: "review_readonly"`,
`parent_handoff_id` set to the implementer handoff, no worktree and one hop,
links the reviewer to the implementer's open lane inside the start
transaction, and records `dispatch.review_target` (`{base, head}` of the
request) and `dispatch.review_request` (the chosen seat) on the reviewer
handoff. Both events are daemon-only: `POST /dispatch/events` refuses them.

The answer is `201`:

```json
{ "lane_id": "...", "reviewer_handoff": "...", "reviewer_agent": "...", "conversation_id": "..." }
```

The same key with the same body answers `200` with the same body plus
`"idempotent": true` and starts nothing; the same key with another body is
refused `409 idempotency_key_reuse`. The key is stored on the reviewer handoff
row, which the daemon never deletes, so a replay keeps working for as long as
the store does, the lane's whole open life included. A replay whose stored
answer was lost is rebuilt from the linked lane.

## Checks, in order

The first check that fails answers `409` with
`{"error": {"code": ..., "message": ...}}`:

| # | Check | Code |
| --- | --- | --- |
| 1 | The handoff exists, is a completed `implement_small` worktree handoff with a branch, in a registered project | `not_eligible` |
| 2 | No `review_adversarial` child of the handoff exists | `not_eligible` |
| 3 | No lane of the handoff was closed with no reviewer linked | `lane_closed`, with `detail: {lane_id, gate_status}` |
| 4 | The handoff has an open `STANDARD` lane with no reviewer | `not_eligible` |
| 5 | The lineage has fewer than two closed lane rounds | `round_limit` |
| 6 | The branch is at `target.head`, and so is the attested head when the implementer's completion recorded one | `target_moved` |
| 7 | `target.base` is reachable from the dispatch ref (`branch_base`, else the checkout's `HEAD`), is an ancestor of `target.head`, and the diff is not empty | `not_eligible` |
| 8 | No post-implementation review of the project is active | `review_active` |
| 9 | An eligible reviewer seat exists | `no_independent_reviewer` |

A refusal from the chain start itself (for example no live worker that
enforces `review_readonly` and reports completion evidence) is passed through
unchanged.

## How it differs from the sweeper

The route reuses the sweeper's helpers (`branchStillAtTarget`'s branch read,
`baseOnDispatchRef`, `hasActiveReview`, the diff reader, the review prompt and
the lane finalize). The sweeper itself is unchanged.

- No 2 h lookback: the sweeper bounds its scan of recent handoffs, while a
  request names its handoff. The bound is the open lane instead: the
  orphan-lane sweeper closes an unreviewed `STANDARD` lane `review_debt` about
  24 h after the implementer ended, and a later request answers `lane_closed`.
- The attested `{base, head}` is recorded only for projects with a configured
  reviewer. When it exists only its `head` is compared with the request;
  when it is absent only the branch and the dispatch ref are checked.
- The link admits the seat the request chose, not only the project's
  configured reviewer.
- The finalize admits the reviewer the link recorded
  (`dispatch.review_request`), not only the configured reviewer. It still
  needs the post-implementation resolver, `review_readonly`, a seat other than
  the implementer's, a structured verdict for the pinned head, and the branch
  still at that head. It runs on the orphan-lane sweeper's tick, after the
  post-implementation review sweep, and only while the flag is on.

On a project with a configured reviewer the sweeper may start its own review
first; a later request then answers `not_eligible` at step 2.

## Content target (`PENUMBRA_CONTENT_REVIEW`)

While `PENUMBRA_ON_DEMAND_REVIEW=1`, `PENUMBRA_ARTIFACT_MANIFEST=1` and
`PENUMBRA_CONTENT_REVIEW=1` are all set, `POST /reviews` also takes one file
an attempt produced as its target, named by the sha256 the implementer
handoff's stored artifact manifest lists for it
(`docs/operations/artifact-manifest.md`):

```http
POST /reviews
Idempotency-Key: <required>
{
  "implementer_handoff": "<handoff id>",
  "target": { "kind": "content", "sha256": "<64 lower-case hex>" },
  "attribution": { ... },
  "inference_scope": "local_only",
  "isolation_requirement": "t1_required"
}
```

The body is strict (`OnDemandContentReviewRequestSchema`). `attribution`,
`inference_scope` and `isolation_requirement` behave exactly as for the patch
target, and so do the key, the replay and the answer. With any of the three
flags off, a content target is refused `400 validation_error` like any other
body the patch schema does not take (and `404` with the route off), and every
other request is answered as without the flag.

Checks, in order; the first that fails answers:

| # | Check | Code |
| --- | --- | --- |
| 1 | The handoff exists, is completed, in a registered project (any task type, with or without a worktree) | `409 not_eligible` |
| 2-5 | The lane checks 2 to 5 of the patch target | as there |
| 6 | The stored manifest lists `target.sha256` | `409 content_not_in_manifest` |
| 7 | The listed file is at most 24 KiB (24576 bytes) | `409 content_too_large` |
| 8 | The file is read as `GET /handoffs/:id/artifact-blob` reads it (listed digest only, no link below the workspace, never leaving it) and hashes to `target.sha256` | `409 blob_changed` |
| 9 | No post-implementation review of the project is active | `409 review_active` |
| 10 | An eligible reviewer seat with no tool surface exists | `409 no_independent_reviewer`, or the `local_only` refusals |

The reviewer is chosen as for the patch target, and the seat must also have
no tools: its adapter is one with no tool surface (`openai-compat-http`), and
the start asserts `tool_free`. It runs `review_adversarial` under
`review_readonly` with no worktree and one hop. Its prompt is the
adversarial-review workflow's content-mode persona preamble (shared from
`@penumbra/workflows`), the verdict format, and then the bytes between
`<<<BEGIN UNTRUSTED CONTENT sha256=…>>>` and `<<<END UNTRUSTED CONTENT
sha256=…>>>` markers that carry the file's own digest, so the bytes cannot
close their own block. The workflow itself is not run.

The link records `dispatch.review_target` as `{kind: "content", sha256}` and
`dispatch.review_request` as for the patch target. The on-demand finalize
closes the lane `passed` or `failed` from the reviewer's structured verdict
when its `head` is the pinned sha256, with the same reviewer, resolver,
profile and seat checks as for a patch; no branch is read. A reply that
follows instructions inside the content (another verdict word, another
digest, prose) is not a structured verdict and closes nothing: the lane is
closed `review_debt` by the orphan-lane sweeper as for any review without a
verdict. The content finalize runs only while all three flags are on.

Rollback: set `PENUMBRA_CONTENT_REVIEW=0` and restart the daemon. Content
targets are refused again, the content finalize stops, and a lane left open
by a content reviewer is closed `review_debt` by the orphan-lane sweeper.

## Flag

| Value | Behaviour |
| --- | --- |
| `0` or unset (default) | `POST /reviews` answers `404`; the on-demand finalize does nothing; `/health` reports `features.on_demand_review: false` and `features.on_demand_review_isolation: false`. |
| `1` | The route is served, the finalize runs, both features are `true` and the contract handshake lists both names. |

Use exactly `0` or `1`; anything else is read as off and logged as
`invalid PENUMBRA_ON_DEMAND_REVIEW=<value>, using default`. The daemon reads
the flag when it starts, so a change needs a daemon restart.

## Rollback

Set `PENUMBRA_ON_DEMAND_REVIEW=0` (or remove it) and restart the daemon. The
route answers `404` again and the on-demand finalize stops. A reviewer already
started keeps its lane open while it runs; once it ends, a lane it did not get
to close is closed `review_debt` by the orphan-lane sweeper as before (on a
project with a configured reviewer, the sweeper's own finalize still closes
it from the verdict). Nothing else is stored apart from the reviewer handoff
rows and their dispatch events.
