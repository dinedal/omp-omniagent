---
description: Farm out implementation in an isolated worktree. Push after review unless delivery=local or delivery=commit.
argument-hint: '<tasks or reference> [worker=AGENT[:EFFORT]] [parallel=N] [delivery=push|commit|local]'
---
Read `skill://farm` and follow it for this explicit `/farm` request. If the skill is unavailable, stop and report it. The user's delivery restrictions take precedence.

$ARGUMENTS
