# Project-scoped seats

The disabled example in this directory is the offline fixture. For the Mac mini production profile each of the six independent Pi processes has a private HOME. Use scoped-launch.sh in place of launch.sh and install scoped-preload.ts as loopback.ts next to it. Keep models.json and settings.json in profile. Supply a private projects.json map from canonical repository root to approved Penumbra project ID. Create separate relay credentials for model discovery and execution. The local probe file cannot perform inference. Never install a cloud API key here.

The worker checks project scope at claim and dispatch. The launcher records its physical working directory before switching to the isolated working directory. It accepts a project root or a worktree named in that root's Git inventory. Only the project ID is added to the internal request. The gateway removes the ID and replaces ambient Pi system content before provider execution. A fetch guard is not an OS sandbox. Do not enable extensions, shell, files, terminal, MCP servers, automatic retries, or a warm pool on this profile.

Use chain_start with an exact initial_agent such as agent:included-anthropic-executor-acp, an authorized project_id, task_class STANDARD, trust_mode config, max_hops 1 and use_worktree false for standalone text tasks. A separate registered worktree also works. OpenAI and Anthropic each have planner, executor and reviewer names following that convention. The executor additionally holds implementer. Shared capacity_group.max_in_flight is one per provider. Keep it at one while scoped seats use the group: the scoped queue rejects a group with any other limit and admits one running job per lane, so sibling seats add concurrency only for direct chain_start until the capacity-group queue change (PR #732) lands. Generic roles can choose other fleet resources. Inspect the resulting to_agent before attributing a result. Reject unavailable scoped routes. Never retry an ambiguous provider execution.

Use the ordinary fleet worker to apply and verify returned changes in isolation. Check the final output for truncation. Verify evidence against the acceptance criteria even when the handoff completed.

Run the transport fixture with Bun in the project root.

```sh
bun test docs/included-inference/scoped-preload.test.ts
```

## Apply and test a scoped implementation

On macOS, use `penumbra chain implement job.json` for a standalone TypeScript module. Only a trusted operator or trusted workflow should author the job. Use a registered project, pin its full HEAD, and supply exactly these fields. Replace the example base and choose a target in an existing directory.

```json
{
  "project_id": "penumbra",
  "agent": "included-executor",
  "base": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "target": "packages/cli/src/commands/remaining.ts",
  "source": null,
  "instruction": "Export function remaining(ceiling: bigint, held: bigint): bigint returning the difference floored at zero.",
  "acceptance": "import {test,expect} from 'bun:test';import {remaining} from './candidate';test('floor',()=>{expect(remaining(1n,2n)).toBe(0n);expect(remaining(9n,2n)).toBe(7n)})"
}
```

Set source to null for creation or supply the exact existing text for replacement. The model receives the target name, instruction and that text. Never include secrets or unapproved data. The acceptance suite stays local. The deployment sets PENUMBRA_IMPLEMENT_DAEMON_COMMIT to check the expected archive ID against the running daemon's health manifest. Update the pin only after verifying an upgrade.

The command uses one scoped handoff, checks its identity and final response, then runs caller-defined Bun tests under a macOS Seatbelt profile in a temporary directory with the candidate. Write access and network access are denied. The profile has no shell or package installation. This is a screening check with a shared test process, not a proof against hostile code. Keep the caller and tests trusted. Run independent repository gates before integration.

The detached Git worktree is under the daemon storage root's implementations directory. The JSON receipt names the candidate, content digest, handoff and base. A newly created file is untracked. Review git status and the exact file. Use git diff for existing tracked files. No auto-commit, push or merge occurs. On unsuccessful acceptance the command removes the clean disposable worktree. If a response is lost inspect the original handoff before considering another attempt. Clean up reviewed worktrees using git worktree remove only after preserving the intended changes.

## Output and retry limits

Use a Pi context window of 81920 on the scoped fast models. Pi estimates context before Sirius discards the system preamble. The profile accommodates both 96000-character blocks at Pi's current text estimate, with the fixed 4096-token margin and output headroom. Keep maxTokens at 4096 for planning and implementation or 8192 for a reviewer with the matching gateway policy. Changing local headroom grants no extra gateway authority.

A seat with allowed_project_ids runs a single explicit turn. The worker returns the first failure without sending the retry preamble. Keep the independent launch guard enabled. Diagnose failures against the original handoff and ledger before submitting any new work.

### Bounded implementation revisions

An operator can add `"revisions": 1` or `"revisions": 2` to an implementation job. Omission keeps the original single submission. Each additional candidate requires a completed answer and a local check that did not pass. Each is a new Penumbra handoff pinned to the same seat, with fresh gateway admission. The count bounds submissions, it does not reserve the whole job in advance. If capacity runs out the job stops. An ambiguous handoff, a refused request or a repeated candidate stops the run. A successful receipt lists handoff_ids in order. Inspect stderr for handoff IDs after an interrupted run.

With revisions enabled an optional checks array can contain up to four objects. Each has a public-to-the-project requirement string and a private acceptance suite in the same format as the final acceptance. List the most useful diagnostic checks first. Every candidate must pass the individual checks and the final suite. The earlier of a failed check or an unsuccessful sandbox run stops that round. An unsuccessful check may reflect an environment problem. The next handoff includes the previous candidate and the first failed requirement or a generic final-suite status. The test programs and output stay local.

This is a Penumbra-controlled loop across cold ACP turns. Pi still has no general shell, filesystem, repository search or provider-native tool access. Use the other authorized coding seats for wider tasks. Keep the same isolation and review requirements as for a single submission.

## Model-directed work in one Pi ACP session

Use `penumbra chain work job.json` on the host running the worker. This is an explicit workflow. Existing chain_start and chain implement calls retain their previous behavior. Only a trusted operator or trusted automation should author a work file. Each invocation creates one cold session with one approved project and an exact scoped seat. The CLI must remain alive to authorize every step. There is no automatic resume or provider fallback.

```json
{
  "project_id": "llamactl",
  "agent": "included-openai-reviewer-acp",
  "base": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "files": ["packages/core/src/routing/capabilities.ts"],
  "instruction": "Inspect the route capability schema and review when the client needs server-side session continuity. Return one counterexample and one test.",
  "maxTurns": 3
}
```

Replace base with the registered checkout's full HEAD. Named files authorize the committed contents at that revision. Review the files for sensitive information before authorizing them. Use up to 16 regular files of at most 96000 bytes each. Untracked files, committed symlinks and uncommitted changes are excluded. The CLI refuses traversal, hidden paths and unlisted extensions. A read returns at most 180 numbered lines or 12000 characters. Search returns up to 20 bounded lines. Providers receive the task, approved file names, previous decisions and requested excerpts through the scoped text route. Pi's native turn boundary and context hooks preserve one ACP session. The gateway stays stateless and provider-hosted tools remain disabled.

Planners and reviewers must inspect source before returning a summary. Executors additionally require target and acceptance fields in the same format as chain implement. For an existing target, include its path in files. Only a standalone TypeScript module is supported. The model chooses when to submit a complete candidate. The CLI runs a sandboxed strict TypeScript check and the local sandbox suite. The model can receive bounded compiler codes and line numbers or a generic test failure before submitting another candidate. Acceptance code and raw logs remain local. A passing candidate is checked again before placement in a detached Git worktree. Review its content independently. There is no automatic commit, push or merge.

Choose maxTurns from 2 to 12. Every read, search, test or finish consumes one model turn. The cap bounds the number of separately admitted calls under the active tariff, without reserving the whole task. Budget for a final answer. A provider error, an invalid action, a consumed permit or a lost CLI stops further work.

#### Caps

The caps are constants in the CLI and in work-session.ts; there is no config key for them. Change them in code, together, and keep the relationships below.

| Cap | Value | Where |
| --- | --- | --- |
| Model turns per job (`maxTurns`) | 2 to 12 | `chain-work.ts` refuses the work file; `work-session.ts` refuses the permit |
| Prompt permit horizon | 600 seconds | `work-session.ts` refuses a permit whose `until` is further out |
| Job deadline | 570 seconds from the start of the job | `chain-work.ts`, 30 seconds inside the permit horizon |
| Handoff polling horizon | 600 seconds per handoff | `chain-implement.ts`; past it the outcome is reported unknown and nothing is resent |
| Seat wall clock (`max_wall_clock_ms` in `seat.json`) | 660 seconds | must stay above the permit horizon plus a 30-second margin; a test asserts this |
| Output tokens (`maxTokens`) | 4096 | the review tier of the fast profiles; unchanged |
| Prompt length | 85,000 characters, nonce line included | `work-session.ts` |

The seat template's `max_wall_clock_ms` is an operator file once deployed. Raise the deployed seat profiles before running jobs that need the longer horizon; until then the deployed wall clock still ends a long session.

#### Per-handoff nonce

Every prompt permit carries the handoff nonce: the first 12 hex characters of sha256 of the handoff ID. The seat gate appends it to the user message as a final line of its own, `[handoff:<nonce>]`, and the exact-prompt check accepts that message with exactly this suffix and nothing else. The nonce is stable across retries of one handoff and differs between handoffs, so re-dispatching the same task text sends a different request body and the gateway's identical-body refusal does not block it. The CLI binds a job to the first handoff it observes and refuses a session that reports a different one.

#### Failure after admission

A provider error after the gateway admits a turn keeps the gateway's durable hold; nothing releases it automatically. A job that fails after admission can therefore leave a hold that the operator resolves at the gateway. The work loop never retries. A handoff that fails with `409 admission_refused` is reported as a gateway admission refusal for that handoff ID, and the CLI does not resend it. Inspect the gateway for a hold on that handoff before submitting new work.

#### Releases

The scoped runner executes the CLI from the daemon build. When the CLI changes, rebuild the scoped-runner release (the scoped launch units) from the same daemon commit, and install the matching work-session.ts and work-extension.ts in each scoped HOME. A CLI that writes nonce permits needs a gate that reads them: the new gate refuses permits without a nonce, so update both sides together. A completed daemon handoff alone does not prove that the workflow passed. Require a successful CLI exit and inspect the returned actions, handoff_id and summary or candidate digest. Capture stdout privately. Never automatically resubmit a failed job.

### Installation and recovery

Install work-session.ts next to the private loopback.ts from scoped-preload.ts. Install work-extension.ts as profile/extensions/work.ts in each scoped HOME. Keep all built-in tools and retries disabled. The seat directory basename must match the agent name. Link jobs under each scoped HOME to the host operator's mode 0700 ~/.local/share/penumbra/scoped-jobs. The CLI creates a private UUID directory there per dispatch. Each turn receives a separate short-lived prompt permit bound to the project and seat. Process-local checks require exactly that prompt followed by its handoff nonce line. Atomic exclusive claim files prevent replay. The coordinator checks the daemon identity and handoff destination before releasing content. Local channel privacy assumes a trusted account. Keep unrelated processes and untrusted work away from that account.

On failure, inspect the handoff, session, CLI receipt and ledger before deciding whether new work is warranted. The CLI removes its per-job directory on ordinary exit. After forced termination check for abandoned directories containing sensitive data. Verify no owner or handoff is active before removal. Roll back only after the affected sessions drain. Restore the prior CLI and loopback.ts first, then remove the dedicated extension, work-session.ts and jobs link. No provider, credential, grant or daemon migration is required.

## Unattended scoped intake

On the worker host, trusted operators and trusted local automation can submit the same scoped work file used by `chain work`. Review the file list, data classification and acceptance suite before submitting. Anyone able to author a job as the service user can spend authorized capacity. Never point the intake at a repository glob, a raw issue body or an unrestricted task feed.

```sh
penumbra chain submit /absolute/operator/job.json
penumbra chain work-status
penumbra chain work-status "$id"
penumbra chain work-alerts
penumbra chain withdraw "$id"
```

The first command returns an ID. Submitting the same JSON object with reordered keys returns the existing record. The list contains the latest 100 rows with no prompts or result bodies. Use detail on a trusted terminal to read the private receipt. Withdraw only affects pending jobs. The CLI writes project-scoped requests and receipts under the private storage root in scoped-work/jobs.sqlite. Protect this directory and its WAL like the source. The database holds no grant balances. The existing daemon owns handoffs and shared capacity. Sirius admits each inference turn separately.

Schedule `penumbra chain drain GROUP` as the worker user every 20 seconds, once for each configured capacity_group.id. Omit GROUP for a single runner serving all groups in parallel. The runner must have the same project registry, config, storage root, Pi profiles, private scoped-jobs directory and expected daemon build as the operator CLI. Idle drains do no discovery. The CLI entry answers an idle tick with two read-only queries on `jobs.sqlite` before loading the rest of the CLI, the agent config or any Pi profile, and prints `[]`: an indexed pending check for the group and a scan of running multi-slot claims, each verified with an owner liveness check. Only a dead multi-slot claim opens the queue for writing, for the recovery pass. A locked queue prints `{"deferred":"locked"}` and exits 0. A missing or unsafe queue, or any pending row for the group, takes the full path. Each invocation claims eligible jobs up to the group's remaining `capacity_group.max_in_flight` headroom, from one to sixteen, with SQLite BEGIN IMMEDIATE. The claim transaction counts running claims per group and decrements the remaining headroom per claim, so concurrent claimers in separate processes never exceed the limit. This fresh in-transaction count fences claimers whether or not the pool probe runs: the probe's snapshot can only deny a slot, never grant one on its own. The live config stays at one slot per group until the Sirius side is raised; a group without the setting keeps the single-claim behaviour. An occupied group can delay other roles in that group. Separate group runners avoid waiting on another group's checkout or a long model turn. Set `PENUMBRA_SCOPED_POOL_DEFER=1` on the drain and delivery runners to avoid first-turn `admission_refused` collisions. Before a claim, and before a delivery or correction review, the runner opens the daemon database under the storage root read-only. Work waits without a claim or handoff while the in-flight count of its provider capacity group reaches `max_in_flight`. For the drain, that count is the daemon-side hold alone: pending, approved, redirected or dispatched handoffs for any seat of the group, counting redirected_to, plus terminal handoffs the daemon still counts in flight because their worker dispatch is open, minus the handoffs owned by the queue's own running claims. The queue's running claims are deliberately absent from the probe: the claim transaction counts them per group and decrements the headroom per claim, so each is counted exactly once. The delivery idle check has no in-transaction count behind it and adds the queue's own running claims to the same daemon hold. The probe is a count, never a list: it reports the group full or not. Drain reports it as `deferred: "capacity"` and keeps it pending, except a cap-one group with a running job, which skips the pending row silently, as before. Delivery records `awaiting-review` or keeps the correction `staged`, with `deferred: "capacity"`. An unreadable daemon database or agent config defers. The runner needs read access to that database and its WAL. The switch is off by default. It never retries unconfirmed, uncertain or reviewing work.

Only exact scoped ACP seats in a capacity group of at most sixteen slots and a current project allowlist qualify. Recheck the pinned commit, project, role, scope and health at dispatch. Unavailable seats wait until a later poll. Pending work expires after 12 hours. A changed lane or revoked scope blocks the job. Gateway refusal or any failure after claim stops the job without replay. The source excerpt filter withholds credential-related lines, rejects private key markers and refuses incomplete edit targets. It cannot classify arbitrary data. The operator still owns source selection. Keep the gateway checks active. Scoped TypeScript candidates also undergo noUncheckedIndexedAccess checking. Run the project's own checks before integration.

The alerts command returns IDs for blocked and unconfirmed work, pending jobs older than 15 minutes and running jobs unchanged for five minutes, including clock anomalies. It also returns `conflicting-dispatch:SEAT` when one seat has more than two refused or unconfirmed jobs updated in the last 10 minutes. A clock anomaly counts inside the window. A completed ACP handoff alone cannot qualify a job. Require a completed local receipt, the expected actions, settled attempts and independent verification. An unconfirmed receipt may have a coarse failure category. Compare its handoff ID, dispatch events and gateway history before doing further work. A worker crash can leave a running claim. When the queue first opens after the upgrade that added the per-claim slot count and the dispatch marker, every running row from before the upgrade is fenced as unconfirmed, whether or not it holds a claim, because those claims cannot prove which side of an accepted dispatch they died on. After the upgrade a worker crash can still leave a running claim. A single-slot group deliberately fences it. A multi-slot group releases the dead claim on a later drain: work that neither linked a handoff nor committed the dispatch marker returns to pending, while work with a linked handoff or a committed dispatch marker becomes unconfirmed because the daemon may hold it, and live claims stay fenced. Stop the scoped runner, check the process and permit directory, inspect the daemon and ledger, preserve evidence and reconcile under operator supervision. Never clear a live claim, replay ambiguous work or change billing history.

For rollback, stop submissions, withdraw pending work and wait for running claims and permits to drain. Unload only the scoped launch agents and restore the previous CLI link. Check daemon identity and existing seat health. Preserve the intake database and detached outputs. No worker or gateway restart is required.

## Automatic pickup for approved source

The CLI reads the service user's private scoped-work/watches.json under the storage root. Keep the directory at 0700, the file at 0600 and both outside the checkout. Use one JSON array of rules. Each rule contains a unique stable name, canonical registered root, exact branch, work and optional source selection as described below. The work fields match chain submit with the base omitted. Pin exact files and a bounded question. For example, replace the illustrative paths and identifiers with the registered values.

```json
[
  {
    "name": "shutdown-drain",
    "root": "/absolute/registered/penumbra",
    "branch": "main",
    "trackMain": true,
    "work": {
      "project_id": "penumbra",
      "agent": "included-anthropic-reviewer-acp",
      "files": ["packages/agentchat/src/worker/shutdown.ts"],
      "instruction": "Check drain ordering, cite lines and specify one deterministic regression test.",
      "maxTurns": 4
    }
  }
]
```

Run `penumbra chain watch-preview` first. This reports eligibility, including already known work. Schedule `penumbra chain pickup` separately from the drains, for example every 180 seconds as the same service user. The first observation qualifies. A subsequent change to committed file contents can qualify again. Fingerprints are per rule and deduplicate a return to earlier contents. A new detached implementation target with a trusted test and explicit brief qualifies once per rule and target. Do not enable trackMain for implementations. Keep a stable rule name. Renaming a rule changes its deduplication boundary.

TrackMain allows a planner or reviewer on main to inspect the newer of HEAD and the locally stored refs/remotes/origin/main only on a common linear history. Missing refs or divergence exclude the rule. No network fetch, pull or checkout occurs. By default, other rules use the registered branch HEAD. Treat local ref age and synchronization as operational dependencies. The claim checks the policy, exact request and current base again. Modified source, credentials, fixture paths and untrusted task text must never be adopted as policy. The filters cannot certify data classification.

For a new implementation target, an operator may set `pinnedBase` on the watch itself to the exact 40-character commit of the local remote-tracking ref for the registered default branch. Use this when the registered checkout is behind. Check the canonical remote and update the tracking ref before selecting the pin. The registered root, origin, branch and project must match a validated delivery policy. Listing an empty delivery policy authorizes no publication. The checkout must be on that branch and its HEAD must equal or be an ancestor of the pin. A missing, moved or diverged ref stops the watch. The pin cannot be combined with `trackMain` or supplied by a handoff or a submitted job. The worker checks the ref before reading the source and again before requesting an implementation in a detached worktree. Changing a pin alone does not authorize another implementation of the same target. Keep previously deployed watches unchanged until both pickup and drains support pins.

At most three automatic jobs per project enter the queue in a rolling 24 hours. A busy rule waits. Blocked or unconfirmed jobs fence new fingerprints for that rule. Inspect work-alerts and the receipt before changing a policy. Preview does not predict funding. Each turn still requires independent admission. Stop pickup first for rollback. Drain or withdraw queued work, check both capacity groups idle and restore the previous CLI, rule file and runner definitions together. Preserve receipts and the pickup table.

Each turn includes a stable digest of the approved source after line filtering. An unrelated commit leaves this digest unchanged. Keep content-based duplicate protection enabled. After an operator verifies both a first-turn 409 admission_refused and the absence of any gateway intent for the exact handoff interval, `penumbra chain confirm-refusal ID` can mark that automatic job refused. This command records the operator decision. It cannot independently verify the provider or the gateway. It preserves the original failure receipt, handoff, fingerprint and daily count. It does not resubmit the work. A new fingerprint can then be considered. Never use this for an ambiguous send, timeout, missing usage, partial result or a handoff with a previous inference turn.

## Reusable source prefixes

For scheduled jobs, set `PENUMBRA_SCOPED_SEGMENTS=1` only in the environment of the selected `chain drain` processes after the gateway supports scoped context v1. The switch is off by default. The CLI keeps the snapshot and inspected records stable and moves changing controls to the end. A read-only job can indicate that all source was read even with turns left. Searches, truncated reads and executor revisions do not qualify for that hint. It never forces an early finish.

Verify with ordinary authorized work. Monitor cache writes, reads, settled usage and accepted outcomes by role. Preserve full reservations and never enqueue warming requests. For rollback, drain the workers and remove the flag before restoring an earlier gateway. This does not publish implementation candidates or change project scope.

## Opt-in delivery of completed queue jobs

Standalone work still stops at a receipt. On the worker host, schedule `penumbra chain deliver` separately from pickup and drain. Inspect `penumbra chain delivery-status` for IDs, digests, verdicts, commit, branch, draft and CI state. Treat output as private operational metadata. It omits prompts, code, review text and test logs. A passing draft awaits human action. The command never marks it ready or merges it.

Place an operator-owned `delivery.json` (0600) in the existing private `scoped-work` directory (0700). Start with empty job and rule lists. One example for a disposable registration follows.

```json
[
  {
    "project_id": "sample",
    "root": "/absolute/path/to/sample",
    "repo": "example/sample",
    "baseBranch": "main",
    "login": "example-maintainer",
    "requiredChecks": ["check"],
    "commands": [
      "/absolute/path/to/bun install --frozen-lockfile",
      "/absolute/path/to/bun run typecheck",
      "/absolute/path/to/bun test"
    ],
    "jobs": [],
    "rules": []
  }
]
```

Authorize only reviewed briefs by full queue ID or trusted watch name. A rule grants delivery for completed implementations associated with that watch, including earlier receipts. Prefer exact IDs for recovery. The policy admits at most seven explicit registrations. A registry entry alone cannot activate delivery. Require matching root, GitHub owner/name, fetch and push destinations, default branch and service login. Keep projects with special branch naming, required templates or integrator-only governance inactive until those requirements are met. An explicit reconcile-off registration is ineligible. Existing reconciliation modes remain unchanged.

Scheduled delivery takes the existing host-wide heavy-job lock after review and holds it through verification, commit and publication. Configure the same `PENUMBRA_JOB_HEAVY_LOCK` and lock backend as the worker. The default path is `~/.penumbra/locks/heavy-job.lock`. A one-second lock timeout, a local-only fallback, or a macOS memory pressure reading other than normal defers the job. The runner samples pressure before verification, each repository command, commit and publication. A deferred delivery retains its approval and last completed stage with `deferred: "capacity"` in `chain delivery-status`. The next scheduled tick rechecks the binding and resumes without another reviewer call. A partially completed verification restarts from the first gate. A command failure still stops delivery. This admission check cannot cap the memory of an individual running process. Keep any suite that can overwhelm the host inactive until qualified on a suitable runner.

Specify the complete ordered gates for the project, including every registered verification command in order. Commands use argv without a shell. The macOS gate profile uses a private temporary home for all three temporary-directory variables and a detached checkout. Test processes can signal their own children. Frozen installs that prepare hook shims use private Git configuration so the shared checkout stays read-only. A repository with tracked hooks must already have its hooks path configured. Use `.githooks` for direct Git hooks and `.husky/_` or `.husky` for Husky. The runner refuses conflicting hook directories. The runner checks the executable hooks after verification and before commit and push. It allows dependency downloads on HTTPS during recognized frozen installs and local fixtures during recognized test commands. A script listed under `verify.tests` in the project registry can use the same local fixtures when its entire command matches. A similar filename or an extra argument does not inherit this permission. Optional `testPorts` lists up to 16 fixed fixture ports below the ephemeral range. Qualify the full gate on the target host before activation. A missing dependency, blocked sandbox operation, hook rejection or failed gate stops delivery. Keep provider credentials outside repositories, Git metadata and all gate environments.

To use a project-specific Node distribution, supply the absolute path to its `bin/npm` for the initial `ci` command and every subsequent npm command. Use a trusted unpacked distribution outside the project, with a regular owner-executable `bin/node` and `bin/npm` pointing to `lib/node_modules/npm/bin/npm-cli.js`. The gate can read that npm package and node executable. This does not grant access to adjacent packages or other files in the distribution. Hooks use the first command's bin directory. Verify the distribution before activation and keep its path versioned. Bare `npm` and Homebrew npm retain their host profile.

List the exact required GitHub check names in `requiredChecks`. Match the case and include matrix suffixes. When the field is set, only the listed checks are judged: a failure or pending result in any other check is ignored. A missing required result stays pending even when another check has passed. An explicit failure of a required check stops delivery. Check runs concluded `SKIPPED` or `NEUTRAL` never fail a rollup, but they never satisfy a required check either, so a skipped required check stays pending. Registrations without this optional field judge the whole rollup as before, except that skipped and neutral checks are ignored; a rollup with no successful check stays pending. Keep projects requiring conditional CI triage inactive until their complete result policy can be checked.

For a trusted integration or regression test, an operator can add `<full-job-id>.json` beside the policy (0600). Supply a conventional `title` and a `files` array of up to three TypeScript files, each with a repo-relative `path`, exact `original` SHA-256 (null for a new file), and complete `content`. Keep files in the same directory as the candidate. For a candidate under `packages/<package>/src/`, a companion can also supply `*.test.ts` under that same package’s `test/` directory. These files cannot overwrite the candidate. Optional operator-authored `prBody` Markdown (up to 8,192 bytes) precedes the commit and review evidence. Use it for a reviewed repository template. Never include secrets, raw logs or unverified claims. All enter the same staged diff, independent review and final gates. Never construct the companion from untrusted tool output. Commit hooks must preserve that diff.

For a watch, an operator can instead add `companions/<rule>.json` in a private 0700 directory beside the policy (file 0600, owned by the delivery user, no symlinks or hard links). It has the same fields plus a required `target` equal to the job target. Delivery uses it only for a job picked up by that rule and only when no `<full-job-id>.json` exists. If the target differs or any `original` no longer matches the current remote-base blob (or a new file now exists), delivery records `companion-stale` and holds: no review, gates or push. Refresh the companion and the next tick retries. The companion contents are bound into the review like a job companion, so editing it after review invalidates that delivery.

The worker requires a completed job and matching on-disk receipt. It rechecks source blobs against the current remote base, screens the candidate, stages the exact change in a separate detached worktree, and asks the opposite provider to read the complete diff and relevant context. A review needs a digest-bound verdict and a citation to a changed line. Test claims have no authority. After approval the worker repeats acceptance, runs project gates and verifies the staged patch, parent and commit. The existing scoped dispatcher retains per-turn admission and provider capacity. Use the daemon identity pin and the qualified segmented prompt setting on the delivery runner. Keep both drain processes on a revision-aware build before enabling automatic revisions. A revision is limited to one child for a standalone brief that still fits the instruction budget. Any explicit companion, including title-only metadata, requires operator triage on disagreement.

### Recovery and rollback

The queue stores evidence in `deliveries` and revision links in `delivery_revisions`. A separate SQLite writer lock serializes delivery without holding the queue writer during external calls. Repeated ticks skip terminal outcomes and identical patches. An interrupted review remains fenced. Reconcile `reviewing` or `uncertain` with the original daemon handoff and grant ledger before considering new work. Never clear a reservation on a local timeout. Provider and handoff identity support accounting correlation when available. A delivery does not establish provider-side paid attribution.

A transient access failure before review is retried on a later tick. Approved or committed work can resume without replaying the reviewer. A crash after commit is recoverable only for an exact single-parent commit with the reviewed patch. Push uses a creation-only lease on a deterministic feature ref. The publisher rediscovers the open draft after a lost response and refuses collisions or closed PRs. Once the PR number is recorded, polls only observe that same PR. Passing drafts remain under observation for late check runs. A lost read yields `unavailable` until access returns. A moved head or changed identity becomes `changed` for triage. Closed and merged drafts stop observation. A missing observer leaves a pending draft untouched.

A failed check holds the draft for triage. The delivery state stays `failed` even if a maintainer reruns the checks and they pass. In `delivery-status`, `ciFailure.at` records the first observed failure in Unix milliseconds. `ciFailure.latest` tracks the latest check result or `unavailable` during a read failure. A closed, merged or changed draft retains the failure record and stops polling. Older failed rows use their saved update time for the first failure. No untrusted CI text is fed to an executor.

### Authorized CI correction

An operator can authorize at most one correction child for a failed draft. Place `corrections.json` (0600, single link, operator-owned, at most 64 KiB) beside `delivery.json`. Without the file, delivery behaves exactly as before and creates no tables. The file holds an array of up to seven entries. Each entry has exactly these keys:

```json
[
  {
    "branch": "feat/scoped-<32 hex>",
    "check": "check",
    "expires": 1765000000000,
    "failedCommit": "<40 hex>",
    "finding": "The exported parser rejects an empty header list.",
    "job": "<full original job id>",
    "nonce": "<32 hex, unique>",
    "number": 42,
    "project_id": "sample",
    "regression": "<trusted Bun test source>",
    "repo": "example/sample"
  }
]
```

The entry must match the held delivery's job, repository, project, PR number, branch and failed head. The named check must appear in the registration's `requiredChecks`. `expires` is Unix milliseconds no more than seven days ahead and is checked at every read. The `finding` is trusted operator text, never CI output: one line of 24 to 600 bytes with no markup, paths, URLs, secrets, log markers, or the words `approve` or `revise`. The `regression` suite runs only locally and must differ from the original acceptance. It must fail on the failed target while the original acceptance passes. Neither field is sent to GitHub. The finding reaches only the executor and the reviewer as JSON data.

The entry's SHA-256 digest is its identity. Any missing, edited, expired or unreadable entry counts as revoked at every recheck, including the drain claim and immediately before each push. A refusal records a row with no child and consumes only that entry. To retry, write a new entry with a new nonce. Refusal codes are `mismatch`, `flaky` (the check passed on a rerun), `edited`, `stale`, `ambiguous`, `unrelated`, `oversize` (the instruction exceeds 3,000 bytes), `environment`, `regression-invalid` and `duplicate`. Only required checks are classified: a failure in a check outside `requiredChecks` is not `unrelated`, because delivery ignores it too. The correction waits, writing no row, while another required check is pending or skipped, the checkout is not at the job base, or the project already has three automatic jobs in the rolling 24 hours. Once a child is submitted, the job can never receive another correction, even if the corrected CI fails again.

The child keeps the original request apart from its instruction and passes through the normal drain, lane and admission. After it completes, the worker stages only the target over the failed head, reruns acceptance and the regression suite, and obtains a fresh opposite-provider review of the whole branch diff. It then runs all gates and commits one child of the failed head. A `revise` verdict ends the correction. While a child is live, and permanently after any push attempt, the original delivery row is frozen and observation follows the child commit. A correction that ends before a push releases the original to normal failed-draft observation.

Publication fast-forwards the same branch with `--force-with-lease=refs/heads/<branch>:<failed head>` and a non-forcing refspec. It never creates a PR. The draft must still be open, a draft, unedited and the only PR for the branch. The worker records `pushing` before the push. After a lost response, a remote already at the child is recognized without another push. A remote still at the failed head is pushed again under the same lease only after every recheck passes. Any other head becomes `changed`. A remote at the child whose PR head lags is `syncing` and becomes `triage` after 30 minutes. Inspect evidence under the `correction` key in `chain delivery-status`, which appears only once a correction table exists.

To roll back, delete `corrections.json`. Pending work is then revoked at the next recheck. Retain the `delivery_corrections` and `delivery_correction_events` rows as the audit record. Do not downgrade drains while a correction child is pending, because an older drain would skip the claim check.

For rollback, stop new delivery scheduling at an idle boundary, restore the previous watch policy and previous runner definitions, and verify the active CLI, queue, daemon health and reservation status. Retain the SQLite files, worktrees, companions and release manifests. A delivery-only rollback needs no gateway swap. Do not downgrade drains while a revision or correction child is pending. To rehearse, bootstrap a runner with empty allowlists in a private test root, verify a second tick produces no deliveries, unload it, and compare the existing services and policy with the baseline.

## Tool-using agentic seats

The agentic profile keeps every isolation control of the scoped text seats and adds a bounded in-session tool loop. Sources in this directory: `agentic-preload.ts` (install as `loopback.ts`), `agentic-settings.json`, `agentic-seat.json`, `agentic-SYSTEM.md`, `anthropic-review.json`, `openai-review.json`, and the not-applied `agentic-seats.yaml` entry set. Use scoped-launch.sh. The seat directory basename must match the agent name.

The agentic preload resolves the launch root and injects the project exactly like the scoped preload, permits only `POST http://127.0.0.1:7947/included/v1/{messages[?beta=true],responses}`, refuses retry preambles, caller-supplied `project` fields and non-object bodies, and then replaces the one-POST permit with a hard budget. `PENUMBRA_AGENTIC_POST_CAP` (default 25, the agreed bound of the platform plan; the seat arguments pin the same value) bounds total POSTs per process, `PENUMBRA_AGENTIC_POST_WINDOW_MS` (default 1200000, 20 minutes) bounds the fetch window from process start, and a second POST while one is in flight is refused so the loop stays sequential — the in-flight slot is held until the response BODY terminates, errors, or is cancelled, not at response headers, so an open SSE stream still blocks the next POST. Both values must be positive integers in the seat's `env -i` arguments; a malformed value stops the seat at module load. There is no work-session permit layer on this profile. Each POST is still admitted separately by the gateway; the cap bounds calls, it does not reserve them. Because a provider error after reservation keeps the credit gateway's durable hold, the cap is also the worst-case number of durable holds one agentic process can leave behind: 25 per process per provider.

Cancellation holds the provider slot through the gateway's abandonment window. The preload gates only POST starts by the window, and `requestTimeoutMs: 85000` is a wire-inactivity watchdog, not a bound on how long the gateway keeps serving a call: an abandoned call keeps being served upstream until the relay cutoff (~100 s), so the worker does wait on agentic seats. When a `deny_sensitive_reads` dispatch is cancelled or its wire stalls, the stdio-acp adapter awaits the child's real exit, then holds the stream — and the `dispatch.end` that frees the provider slot — for `PENUMBRA_AGENTIC_CANCEL_GRACE_MS` (default 110000, past the relay cutoff), emitting an `acp.cancel_grace_held` lifecycle event; normal completions and non-agentic seats are never delayed. The `settle-before-kill` case in `included-agentic.test.ts` pins the seat arithmetic (window plus watchdog below the wall clock); the preload's cancellation test proves only that an aborted in-flight read settles with an error and sends no second request to the relay — it does not exercise the worker's cancel path. An optional nonce rides behind `PENUMBRA_AGENTIC_NONCE` (default off): when `1`, the preload stamps one random UUID as `x-penumbra-dispatch-nonce` on every POST the process makes. The nonce is per process, not per handoff: on this profile each dispatch is normally one cold process (`warm_pool: false`, `max_in_flight: 1`), so the value coincides with a per-handoff nonce, but a pooled or in-process-retried process would reuse one nonce across dispatches. A caller-supplied nonce header is refused like a caller-supplied project. Leave it off until the gateway consumes the header (sirius-gateway#54); the value is inert to a gateway that ignores it.

The seat uses the canary bridge path. `PENUMBRA_PI_CANARY=1` maps Pi's file tools onto the worker's delegated ACP handlers inside the dispatch worktree, `PENUMBRA_PI_FLEET_WRITE=1` permits `write` and `edit`, `PENUMBRA_PI_FLEET_SHELL=0` and `PENUMBRA_PI_FLEET_MCP=0` keep shell and MCP children off. The bridge refuses session setup unless the client advertises fs.readTextFile, and refuses edit/write tools unless it advertises fs.writeTextFile, so `fsReadTextFile` and `fsWriteTextFile` must stay `true`. `settings.json` restores `defaultTools` to `read`, `edit`, `write` and keeps retries, telemetry and the bundled extension set disabled. `allowed_tools: [fs.write_text_file]` fine-gates the delegated write beneath the daemon permission path; reads are permitted by the same session-level gate.

Terminal stays `false` on this profile. No existing mechanism confines shell *reads*: the SBPL profile renders only `deny file-write*` subpaths, and the permission callback cannot see what a read-only command's output returns to the model. A shell that can read the seat home, the daemon storage root or the network would bypass every other control here. Do not set `terminal: true`, `PENUMBRA_PI_FLEET_SHELL=1` or add `terminal.create` to `allowed_tools` until a read-confining mechanism exists and is qualified separately. Keep `mcpServers: []` — MCP children share the seat's bearer and are unaudited on an external-provider seat.

Confidentiality controls. `allowed_project_ids: [cell, llamactl, sirius, penumbra]` admits the four personal projects only; the worker gate refuses other projects before any spawn, scoped seats run explicit-only (no transcript, project context or recall enrichment), and in-worker retry is already off for scoped seats. The explicit `read_policy: deny_sensitive` field (decoupled from routing) flags `deny_sensitive_reads` on the dispatch input; the seat is refused at dispatch unless its adapter implements the gate and the worker build declared `agentic_enforcement` at registration, and a seat with the policy never runs under `trust_mode=all`. Under the policy, delegated fs/read_text_file denies credential-shaped paths and contents (`.npmrc`, `.netrc`, `.envrc`, `id_rsa`/`id_ed25519` keys, `.aws/`, docker config, `.pem`/`.p12`/`.tfvars`, private-key markers, provider key shapes like `glpat-`/`sk_live_`/`npm_`/JWTs, `secret_access_key`/`authToken` fields); content above the 4 MiB scan budget fails closed. The same policy fences agent writes to git metadata and hook automation with a `git_metadata_denied` error. The fence covers git metadata (`.git*`, `.githooks`, `.gitattributes`), pre-commit config, and every hook-runner config name: all lefthook spellings (`lefthook`, `.lefthook`, `lefthook-local`, `.lefthook-local` each with `.yml`/`.yaml`/`.json`/`.jsonc`/`.toml`, plus `.config/lefthook*` and the `.lefthook/` directory), husky (`.husky/`, `.huskyrc*`, `husky.config.*`), simple-git-hooks (`.simple-git-hooks*`, `simple-git-hooks.js`/`.cjs`/`.mjs`/`.json`/`.jsonc`/`.yaml`/`.yml`/`.toml`) and lint-staged (`.lintstagedrc*`, `lint-staged.config.*`). Names match case-insensitively, and a write resolving into the repository's configured `core.hooksPath` directory is refused too. Because hook configs embedded in `package.json` cannot be fenced by path, penumbra's own host-side git never runs repository hooks: every host-side git invocation (worktree and staging creation, dispatch landing, the autocommit at chain end, merge reconciliation, dispatch PR pushes and the operator CLI) goes through the shared hookless helper, which fences `core.hooksPath=/dev/null`. An agentic branch's own git operations — the autocommit at chain end, dispatch landing (squash and fast-forward merges and the landing commit) and plan-runtime fan-in merge staging — additionally pass `--no-verify` with an explicit `-c core.hooksPath=/dev/null` argv prefix when the branch's seat carries the policy. Landing is hookless for plain seats as well: the dispatch-landing runner fences every landing through the shared helper, agentic or plain alike, and the agentic argv prefix and `--no-verify` remain defense in depth. Because repository hooks are never an execution point in the landing or reconcile flow, CI checks and the reconcile typecheck/test gates remain the enforcement point for what those hooks would have verified. The claim response states the seat's required policy as `seat_read_policy`, so the worker enforces the daemon's decision rather than its own possibly stale local config, and a worker that does not declare the policy fails the dispatch closed instead of running the seat un-fenced. A denied read returns a tool error to the model; the turn continues. The seat's own `projects.json` must map only the four registered personal roots so an out-of-scope launch root fails the preload even if a dispatch were to reach it.

Timing. `requestTimeoutMs: 85000` is a wire-inactivity watchdog — it fires after 85 s without a `session/update` or inbound request and sits under the 90-second Sirius and 100-second relay cutoffs, but it does not bound total POST duration and does not stop the gateway from finishing an abandoned call. `PENUMBRA_AGENTIC_POST_WINDOW_MS` at 1200000 must stay below `max_wall_clock_ms: 1500000` (25 minutes) so fetch dies inside the seat's own wall clock; the worker's cancel grace (`PENUMBRA_AGENTIC_CANCEL_GRACE_MS`, default 110000) is what actually keeps the provider slot occupied through the relay's abandonment window. `max_in_flight: 1` and the shared provider `capacity_group` bound provider pressure to one in-flight call. `warm_pool: false` keeps each dispatch a cold `env -i` process. The named usage source for these seats is the worker CapturePort's t0 `usage-update` rows (`event_type: "usage-update"`, payload carrying `used`/`size` and cost when supplied); no dedicated reader under `packages/agentchat/src/adapters/` is required. The bridge emits ACP `session/update.usage_update` when the model reports usage, the stdio-acp adapter forwards it to the CapturePort, and the gated tool-loop test asserts the rows after a real dispatch; the optional `max_tokens` seat key bounds cumulative occupancy if a tighter ceiling is wanted later.

Slot visibility. While an agentic dispatch runs, it holds its provider's single slot in the daemon's in-flight quota snapshot, `GET /usage/provider_quotas` — the route answers `provider_quotas` and `seat_quotas`, the `daemon_reload_config` output carries both, and `penumbra status` parses the `provider_quotas` rows only. The seat's `seat_quotas` row reads `in_flight` 1 of `max_in_flight` 1 from the moment its handoff is claimed until the slot is released. A completed dispatch releases the slot immediately; a failed or cancelled dispatch releases it only once the worker has ended the dispatch — when the worker's own `dispatch.end` event lands — because while the claiming worker is still live without that event the terminal row still counts against the slot, bounded by worker-heartbeat staleness and the dispatch-age hard bound. On an agentic seat a cancelled or timed-out dispatch holds that event for the cancel grace described above, so the slot stays occupied while the gateway finishes the abandoned upstream call. The provider-wide row reads 1 of 1 only when the operator's quotas.yaml caps the seat's provider (for example `providers: [{ name: llamactl, max_in_flight: 1 }]`); while that slot is held, a second dispatch to any seat of the same provider is refused at claim with HTTP 429 `provider_concurrency_cap` — a free seat or capacity group on the same provider does not open a second slot — and the counts return to 0 once the slot is released. `packages/daemon/test/routes/usage-provider-quotas-agentic.test.ts` pins this lifecycle — occupancy, the 429 refusal, settle, and failed/cancelled release on worker end — against the shipped seat template rendered and loaded through the real agents-config loader, with fake workers and no provider, and asserts the reload response carries the same rows; `packages/cli/test/commands/status.test.ts` pins that `penumbra status` reports the provider row from that snapshot.

Model aliases. Provision `anthropic-review` and `openai-review` on the llamactl agent with `maxOutput` 4096 before staging. The shipped `maxTokens` 4096 must equal the alias policy; a review tier that later moves to 8192 needs a matching models.json and gateway policy in the same change, exactly as for the fast profiles.

Staging per seat: private directory mode 0700 containing `launch.sh`, `loopback.ts` (the agentic preload), `projects.json` (four personal roots only), `token` (execution bearer), `probe` (discovery-only bearer), `profile/{settings.json,SYSTEM.md,models.json}` and empty `work`, `sessions`. Add two relay.json client entries per seat (execution plus `discoveryOnly`) with tokens in the relay config directory — the relay needs no code change. Paste the two entries from `agentic-seats.yaml` into `agents.yaml` with real paths substituted, then `daemon_reload_config`. Both seats hold role `included-agent` only: nothing routes to them by role and they run only on exact `agent:` dispatch until separately qualified.

Qualification evidence before live use: `bun test docs/included-inference/agentic-preload.test.ts` covers the bound (the default 25 cap, window, concurrency, cancellation settling the in-flight read with no second request at the relay, the nonce flag, refusal shapes). `PENUMBRA_TEST_PI_ACP=/absolute/path/to/pi-acp bun test packages/agentchat/test/adapters/included-agentic.test.ts` renders the seat, runs a real adapter-plus-Pi four-turn tool loop against a fake relay, and asserts writes land only inside the dispatch worktree, a `.env` read returns a sensitive-file denial, every request is a pinned POST carrying the injected project id, and the loop finishes. The ungated cases assert the schema contract and that a non-allowed project is refused before any model call. Neither test certifies a gateway, a subscription, a real Sirius alias or a production handoff.
