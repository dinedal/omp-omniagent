# omp-omniagent

Keep [Oh My Pi](https://omp.sh) as the orchestrator. Delegate ordinary named OMP tasks to Antigravity (`agy`) or Claude Code through [Omnigent](https://github.com/omnigent-ai/omnigent). Workers use native CLI subscriptions, not an Anthropic or Gemini API key. Each task runs in a private Git checkout. Claude runs only in an Apple Container; AGY runs on the Mac and **is not filesystem-sandboxed**.

## Install

For Apple silicon Macs. Tested with macOS 26, OMP 19.9, Bun 1.3, Omnigent 0.27.0 and Apple Container 1.4. You need Git, Bun, uv and at least one native CLI. Use a trusted Git repository with a commit and a branch. No changes to `AGENTS.md`, OMP settings or user agent files are required.

```sh
uv tool install --python 3.12 'omnigent==0.27.0'
omp plugin install github:dinedal/omp-omniagent
```

Use the standard CLI locations (`~/.local/bin`, `/opt/homebrew/bin` or `/usr/local/bin`) and include them in `PATH`. Set up the harnesses you want:

- **Antigravity:** install `agy` and `tmux`, then run `agy login` and `agy models`. Run `omni setup` to select subscription authentication if needed, then `omni start --server '' --no-open` for the local host on `127.0.0.1:6767`. Do not configure an API or gateway override.
- **Claude Code:** use the default Mac Claude Code login (`claude auth login`, `claude auth status`), not a custom `CLAUDE_CONFIG_DIR`. Install [Apple Container](https://github.com/apple/container/releases) at `/usr/local/bin/container`, run `container system start`, then run **`/omni setup` inside OMP**. This builds the bundled Linux image locally, including Claude Code, uv and reverse-engineering tools. The first build is a large download. No Docker or source checkout is needed. The guest uses an inference relay, not a copy of your Mac login.

Start a new OMP session in the project. Use `/omni doctor` to check each harness and `/omni models` to see the available workers. If only one harness is installed, the other can report unavailable.

## Delegate

Ask your usual OMP model:

> Use the task tool with agent `omni-claude:medium`, named `Writer`, to implement the fix and run its tests. Wait for Writer and report the result.

Use `omni-agy` for Gemini Neon Medium, `omni-claude` for Opus 5.6 Medium, or `omni-auto` to choose Claude **before dispatch** only when Gemini quota is confirmed exhausted. No submitted work is retried. The defaults are offered only when their target models exist. `/omni <model>` changes the current session's model; it does **not** delegate.

In OMP's shell, run `omni_transcript` with **no arguments** to list roles and launch examples, or `omni_transcript --agent Writer` for one worker. The JSON tool equivalents are `omni_transcript({})` and `omni_transcript({agent:"Writer"})`. Put the role and effort together in `tasks[].agent`, e.g. `omni-carbon:high`, not in separate model or effort fields. Use the task tool and `wait`, not a nested `omp -p`. A fresh worker sees **committed HEAD by default**. Use repository-relative paths. A Linux worker cannot see a Mac integration checkout.

**Parallel work:** give each task a unique `name`. Wait for its result, then write a follow-up to `agent://Writer`. Do not launch a replacement for a running assignment. Use `omni_transcript --agent Writer` when the result is unclear. If an older session lists a name twice, match its work ID to `history://Writer?detail=full` before sending a follow-up.

**Effort limits:** OMP defaults to `task.capEffortAtParent: true`. With a medium parent, `omni-carbon:high` and `omni-fable:high` are rejected before the batch starts, not run at medium. Set `/effort high` on the parent **before spawning** for high workers. Existing workers keep their launch ceiling, including on `agent://Name/effort` and `agent://Name/model` writes. `/omni models` and `omni_transcript({})` list the levels available for new tasks. The plugin never changes your OMP policy.

AGY defaults to native `--mode auto`: AGY approves edits and commands it considers safe. It can still ask for review; this is not a permission bypass. Prompt wording never changes the mode. Only an explicitly read-only OMP agent definition, `/btw` or compaction uses `plan`. Idle sessions with the old plugin default switch to `auto` when resumed; running jobs aren't interrupted.

**Approvals:** An approval wakes the parent out of `wait` with the worker name, action summary and review link. Only the user decides. A message to the worker cannot grant approval. Keep task inputs in ordinary project files, not `.git`, which can trigger review even in auto mode. There is no plugin-wide 30-minute limit on active work or approvals.

**Interrupted work:** inspect `omni_transcript({agent:"Writer"})` or `/omni transcript Writer`. OMP stopping does not prove the CLI stopped. If the Omnigent feed is stale and AGY finished, read its answer with `omni_transcript({agent:"Writer",nativeOffset:0})` or `/omni transcript Writer native`, then follow the returned offsets. A later dashboard answer is not treated as an OMP completion.

For a confirmed interruption, use `omni_resume({agent:"Writer"})` or `/omni resume Writer`, then send **one new instruction** to `agent://Writer`. The first step only reopens the original checkout for a follow-up. It does not send input, start another worker or merge. The original conversation must be idle before the new instruction goes through. If dispatch is **unconfirmed**, do not resend, detach or discard; inspect the linked terminal and `/omni status`.

If a follow-up shows **interrupted · no prompt sent**, startup failed before dispatch. Fix the startup error, then use the recovery steps above. **Native input acknowledged; completion unconfirmed** means the native session accepted the request but OMP cannot establish the result. Never replay it. For a pinned Claude follow-up, `retainedPatch` identifies an earlier export for separate review, not a successful result from this turn.

- **Discovery:** the plugin reads `agy models` and Claude Code's native picker, including older selectable versions. It creates `omni-<family>` and Claude version pins such as `omni-opus55` or `omni-opus56` with the advertised efforts. Only Gemini coding models use AGY; its third-party models and orchestrator modes are excluded. A picker listing is not a guarantee of access: subscription and routing checks still apply at launch.
- **AGY hooks:** model and quota checks use macOS `sandbox-exec` to hide `hooks.json` and block hook commands while retaining Keychain access. If the guard is unavailable, probes fail rather than running hooks. Actual delegated AGY sessions keep their usual hooks.
- **Refresh:** models are checked on startup and at the next main turn after the 15-minute cache expires. `/omni refresh` forces a scan now. A successful list removes retired entries. A failed probe preserves that CLI's last known list. Generated roles live in the plugin's own `agents/` directory. Put personal overrides in your normal OMP agents directory, not the installed package.
- **Observe:** `/omni status`, `/omni transcript Writer`, `/omni usage`. The orchestrator can call `omni_transcript` or read `history://Writer?detail=full`. To change a worker between turns, have OMP write `omni-sonnet:high` to `agent://Writer/model` or `medium` to `agent://Writer/effort`, then send the follow-up to `agent://Writer`.
- **Review first:** `/omni policy manual` before delegating, then `/omni diff <work-id>` and `/omni merge <work-id>`. The default `verified` policy can merge automatically after checks. `/omni scope <dir>` narrows the writable project path for Claude. The rest of the committed repository is readable and outbound internet is allowed. `/omni image build` prepares project dependencies, distinct from `/omni setup`.
- **Disk usage:** After a successful Claude turn with no pending patch, OMP saves the guest home (including the native conversation) privately and deletes that worker’s VM disk. Follow-ups restore it automatically. `/omni status` shows saved checkpoints. Interrupted or unconfirmed turns, pending changes and failed or oversized checkpoints (over 64 MiB compressed) keep the original disk. Use `/omni gc --dry-run` to preview existing work across projects. Automatic GC still requires a pristine checkout, no live owner and seven days of inactivity. Avoid global container pruning: stopped VMs may contain the only copy of an interrupted session.

## Review a batch away from your branch

The bundled **farm** skill creates a dedicated integration worktree and coordinates authors, corrections and review. Run `/farm` or the full `/skill:farm` invocation:

```text
/farm implement the three changes above worker=omni-claude resolver=omni-agy delivery=local
```

`delivery=local` leaves the candidate uncommitted. `delivery=commit` stops after a reviewed local commit. **An explicit farm invocation defaults to commit and push** to the resolved destination after review, subject to your instructions and project rules. Selecting a target alone never commits or pushes.

For the same isolation without the skill, run `/omni target create` in OMP, or have the coordinator run `omni_target --action create` once. Then use ordinary `task`, `wait` and `write agent://Name` calls. No manual refs, patches, refreshes or transcript polling.

- The result gives the detached worktree `path` and `baseSha`. Default: committed HEAD. For another local commit use `/omni target create <full-sha>`. To use an existing **clean detached linked worktree** of this repository, use `/omni target set <absolute-path>` or `omni_target --action set --path <absolute-path>`. It must be outside the source checkout. Each target belongs to one OMP session. Repeating create reuses it.
- Dirty source files stay private. Put intended inputs in the candidate **before** dispatch. Workers see the candidate's current files including nonignored new files and deletions, not the coordinator's index or a live mount. Keep secrets and scratch files elsewhere. `omni_image --action build` uses the candidate's dependency manifests while selected.
- Each successful return is reconciled against the latest candidate, without committing or staging it. Review and run checks there, including new files. Send a correction to the idle original author; it sees a fresh candidate in the same native conversation. A message during a turn is steering, not a checkout replacement.
- On a conflict, none of that return is applied. Give a **fresh** resolver the reported `Omni-Resolve: <work-id>` on its own task line. Space-separate IDs for one cluster. Only that worker gets the retained deltas as `.omni-conflicts/<work-id>.patch`; evidence is not delivered. Verify both sides. `omni_target --action status` lists the run and any held results.
- `/omni target clear` or `omni_target --action clear` ends the selection without deleting the worktree or worker evidence. New tasks return to normal HEAD and merge policy. Keep the candidate path until delivery is safe; then remove that worktree with `git worktree remove <path>`. Never remove a worktree with undelivered work.

The target affects Omni **tasks**, not the parent model or unrelated sessions. `/omni scope` still restricts writes and policy `never` prevents integration. Manual snapshot pins cannot be mixed with an active target. A missing or replaced target blocks the assignment rather than falling back to your branch.

## Delegate a pinned candidate manually

Call `omni_snapshot({baseSha:"<full local commit SHA>"})` to pin a commit. To include edits and new files, supply `snapshotPatch` too. A plain path is relative to **the Git root where OMP runs**, not a separate integration checkout. For no working-tree changes, use the private `git-dir:` form below. It also works when `.git` is a file.

From the OMP project, set `candidate` to the coordinator's checkout and `base` to the shared commit SHA. Use an explicit list of changed, deleted and new paths, including dependencies. Don't include secrets. This uses a temporary index, not either checkout's real index.

```sh
gitdir=$(git rev-parse --absolute-git-dir)
mkdir -p "$gitdir/omp-omniagent"
scratch=$(mktemp -d "$gitdir/omp-omniagent/run.XXXXXXXX")
(
  set -e
  export GIT_INDEX_FILE="$scratch/index"
  git -C "$candidate" read-tree "$base"
  git -C "$candidate" add -A -- src tests requirements.txt
  git -C "$candidate" diff --cached --binary --full-index --no-renames --no-ext-diff --no-textconv "$base" -- >"$scratch/candidate.patch"
  git -C "$candidate" write-tree
  printf 'git-dir:omp-omniagent/%s/candidate.patch\n' "${scratch##*/}"
)
```

1. Call `omni_snapshot({baseSha, snapshotPatch, treeSha})` with the printed path and tree SHA. `treeSha` and `patchSha256` are optional integrity checks. With just a patch, the base is HEAD at registration. For an empty diff use `baseSha` alone. Missing commits, unsafe paths, noncanonical diffs and mismatches fail before launch. After success remove only this scratch directory (`rm -r -- "$scratch"`). The returned ref is frozen for this OMP session.
2. If Claude needs packages and the receipt offers an automatic build, use `omni_image({action:"build", ref})`. This uses only the snapshot's root dependency manifests and selects the image for matching snapshots, not ordinary HEAD tasks. Otherwise skip the build or provide a custom `setup`.
3. Use `tasks[].agent = "omni-claude:medium@<ref>"` or `"omni-agy@<ref>"`. For one shared baseline put `Omni-Snapshot: <ref>` on its own line in `context` instead. Never put patch text or a host checkout path in the task. A patched tree has a private `headSha` on top of `baseSha`; `treeSha` identifies the exact files.
4. Check the task receipt for the **requested** ref. OMP may show a bare agent kind after dispatch. `omni_transcript` shows the **actual** checkout, including unpinned HEAD. Wait for the named worker rather than relaunching it. A second call with the same pinned assignment and role while it is running is refused. Give independent workers distinct tasks.
5. After completion use `omni_transcript --agent Writer` for the full baseline and `workerPatch` path. Pinned work never auto-merges. On the coordinator, review and run `git -C "$candidate" apply --check "$workerPatch"` then `git -C "$candidate" apply "$workerPatch"` against the matching candidate. Only worker changes are exported, including edits to supplied files.
6. To correct the result, register the updated candidate, call `omni_refresh({agent:"Writer", ref})` after completion, then send **one new instruction** to `agent://Writer`. This also pins an unpinned worker that stopped without changes and has no outstanding batch. Refresh archives the previous checkout and export, keeps the native conversation and sends no prompt. For a fresh resolver (or a different Claude image), start a new named task with `@<ref>`. When finished, `/omni discard <work-id>` removes that worker and its archives.

For farm tasks, the exact paired assertions `git rev-parse HEAD` equals `headSha` and `git rev-parse HEAD^{tree}` equals `treeSha` can also identify a registered snapshot. Unknown refs, missing matches and contradictory checks reject the call before launch. A commit mentioned in ordinary prose does not select a snapshot.

For other controls run `/omni help`. To update, repeat `omp plugin install github:dinedal/omp-omniagent` and restart OMP. If the required Claude image changed, run `/omni setup` again. `omp plugin uninstall omp-omniagent` removes the plugin, not your retained work or container images.

The plugin source is MIT licensed. Third-party CLIs, services and tools have their own terms and subscription limits.
