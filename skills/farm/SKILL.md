---
name: farm
description: Farm out parallel implementation tasks in isolated worktrees. Return review fixes to the original authors, use fresh conflict resolvers, and commit and push reviewed work by default on explicit /farm runs. Not for read-only reviews.
argument-hint: '<tasks or reference> [worker=AGENT[:EFFORT]] [parallel=N] [resolver=AGENT[:EFFORT]] [batch=combined|each] [delivery=push|commit|local]'
---

# Farm

The coordinator owns integration, review and delivery. One author owns each task through review. Work in a dedicated candidate, never in the user's checkout.

```text
/farm the changes above worker=omni-claude parallel=4 delivery=local
/farm issues #14 #16 #21 worker=omni-agy resolver=omni-opus56:medium
```

## Resolve the run

- Accept a list, authorized selection or reference to prior work. Give each task an ID, original requirement, acceptance cases, scope, dependencies and shared interfaces. Assign overlapping files, generated output and wiring to one owner. Show the mapping, base and delivery destination.
- `worker` selects the implementation role and optional effort, not the reviewer. Honor task overrides and configured implementation defaults. If neither specifies a role, use `omni-auto` when available or the sole available default (`omni-agy` or `omni-claude`). A resolver inherits the worker role and effort unless specified, never the session. Ask before substituting for a requested role. Give workers the requested project instructions and skills.
- Dispatch all ready independent tasks immediately, with per-worker notifications. `parallel=N` caps all active authors, fixes and resolvers together. Only real dependencies, user limits and runtime capacity constrain concurrency. Refill slots as results arrive; no fixed waves.
- `batch=combined` reviews the integrated result once. `batch=each` reviews each delivery unit on top of accepted work; isolate its exact diff from unrelated pending edits. Neither limits implementation concurrency. Let active returns settle before advancing the candidate's HEAD. Resolve project checks and review requirements, including review-bot where configured.
- **An explicit user invocation of `/farm` or `/skill:farm` defaults to `delivery=push`**: commit and push after approval. `delivery=commit` or “don't push” stops after a local commit. `delivery=local` or “don't commit” keeps the candidate uncommitted. Automatic skill selection, an earlier run, artifact comments or review approval alone grant no publication authority. Honor user restrictions and stricter project rules. For push, resolve the requested remote and branch or the source branch's upstream before dispatch. Announce destination and known deployment effects. Ask if ambiguous or further authorization is required. Continue independent work. No separate deploy or waiver is implied.
- For approved `/cut` work, read `~/.agents/skills/cut/IMPLEMENT.md` before dispatch. Include its implementation prompt and correction instructions. Apply the Simplification gate after integration and before every delivery. Measure cuts separately; return unresolved growth to its author and hold delivery. Ordinary feature work has no reduction requirement.

## Select one integration worktree

For Omni authors or resolvers, run **`omni_target --action create`** once from the original OMP session. To start from a specific local commit add `--baseSha <full-sha>`. The JSON tool equivalent is `omni_target({action:"create"})`. For an existing dedicated clean detached worktree use `omni_target --action set --path <absolute-path>` instead.

Check `active`, `baseSha` and `path`. A repeated create resumes the existing target; confirm it belongs to this run. Use the returned path for integration, checks, review and delivery. The dirty source checkout is not copied. Put only intended extra inputs in the candidate: edits, deletions and nonignored new files there go to subsequent workers. Keep secrets, logs and scratch files elsewhere. If selection fails, stop affected dispatch rather than falling back to ordinary HEAD delegation.

For non-Omni workers require equivalent isolated input and delta transport. If no Omni workers participate, create a dedicated integration worktree yourself: `mktemp -d /tmp/omp-farm.XXXXXXXXXX`, then `git worktree add --detach <directory>/repo <full-commit-id>` in a separate command. Verify the base. Direct returns only to the candidate.

## Delegate and integrate

Use normal OMP `task` calls with unique names, `wake: "each"` and `agent: "omni-<role>[:effort]"`. The active target freezes a private baseline per dispatch and applies each successful delta there **uncommitted**. No `@ref`, `omni_snapshot`, HEAD assertions, transcript lookup or manual patch application in the normal flow. Use repository-relative paths, never Mac checkout paths or pasted patches. For required Claude dependencies `omni_image --action build` uses the current candidate's supported root manifests.

> Implement {ID}: {original requirement}. Acceptance: {observable cases}. Scope: {owned paths}. Shared contracts: {interfaces}. Apply {instructions and skills}. Work only in your existing private checkout. Update affected callers and tests; report changed paths, focused checks and gaps. No worktrees, delegation, commit, push or central review.

Use `wait`. Confirm the launch receipt says **Integration target**. Treat “Applied to integration target” as ready for review, not approval. Inspect the candidate and release dependents when their inputs are present. A no-change result needs evidence that the requirement was already met. Keep the task ID, author name, requested and observed route when available, check results, findings and disposition. Retain authors until delivery.

### Exceptions only

- **Conflict:** the entire conflicting return is held separately. Start a fresh named resolver per cluster. Copy the reported `Omni-Resolve: <work-id>` line into its task on a line by itself; space-separate IDs for one cluster. The resolver gets the current candidate plus `.omni-conflicts/<work-id>.patch` for each conflicting return. Ask it to reconcile both behaviors, tests and unrelated edits, leaving evidence untouched. Verify both sides in the result. Escalate incompatible outcomes, not mechanical conflicts.
- **Missing or uncertain result:** `omni_target --action status` lists the run. Inspect `omni_transcript --agent Name` for an exception; never relaunch an active assignment or replay unconfirmed input. A `retainedPatch` belongs to an earlier turn. For a confirmed interruption inspect first, then use `omni_resume --agent Name` before one new instruction. Native approval needs the user.

## Review and deliver

Run focused checks and required review against the complete candidate including new files. A reviewer execution failure is not approval. Send each finding to the **original idle author** with one `write` to `agent://Name`. Its checkout refreshes automatically before the next turn; an in-flight message is steering, not a refresh.

> Continue {ID}. Re-read the current files. Fix {finding} using {reproduction or failed check}, preserving {accepted behavior}. Report focused verification and any incompatible requirements. No unrelated changes, waivers, commit or push.

Wait, check the integrated result and repeat review to closure. If continuity is impossible, disclose it; obtain direction when required, otherwise give an identified replacement the full task record. Honor only explicitly authorized waivers permitted by project rules. Recheck acceptance for every ID.

Deliver only the reviewed changes from the candidate. In OMP use `commit.draft(repo=path)` and explicitly take the reviewed worker changes that Git applied. For push, send the approved commit to the resolved destination and verify the remote contains its SHA. Never force-push. If stale or uncertain, check whether it arrived first; integrate upstream changes, resolve overlaps and renew checks and review before retrying.

After the final worker settles, **`omni_target --action clear`** restores ordinary delegation without deleting files. Preserve and report the path for local delivery, unpublished commits or blocked work. Remove only disposable worktrees created for this run once delivery is safe. Report per-ID outcomes, checks, unresolved issues, waivers, commits, push, exact-commit CI and deployment separately. A timeout means unknown, not success or failure.
