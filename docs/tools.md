# Tool reference

The MCP server exposes 22 tools using the `task_` prefix. TaskWarrior UUIDs are required for task references because numeric IDs vary between replicas.

For multi-agent use, connect all MCP sessions to one designated writer host; see the [shared-writer setup](../README.md#codex-shared-writer-host). The local filesystem locks coordinate cooperating MCP processes on that host, not separate hosts or direct Taskwarrior commands.

## Find and inspect

- `task_sync` synchronizes the local replica.
- `task_list` lists tasks with status, project, tag, exclusion, and result-limit filters.
- `task_get` returns one task and its annotations by UUID.
- `task_overview` reports queue counts and project/tag summaries.
- `task_agent_queue` lists actionable tasks associated with an actor.
- `task_review_queue` lists tasks awaiting review.
- `task_blocked_tasks` lists pending tasks matching Taskwarrior's `BLOCKED` virtual tag or the lowercase `blocked` tag.

## Create and organize

- `task_add` creates a task. Search first to avoid duplicates.
- `task_modify` changes the description, project, priority, dates, or tags.
- `task_add_dependency` records a dependency between UUIDs.
- `task_record_decision` annotates an existing task or creates a `DECISION:` task.

## Claim and hand off

- `task_claim` claims a pending task before implementation. Existing claims by another actor and review-stage tasks are rejected unless `force` is set. A `drain-claimed` task always needs `overrideDrainClaim` and a non-empty `overrideReason`; force alone cannot override it.
- `task_start` and `task_stop` mark active work and pauses.
- `task_annotate` records a structured action and detail.
- `task_release` releases unfinished work for reassignment.

## Review and completion

- `task_submit_for_review` records evidence and moves worked tasks into the review queue. It does not complete the task.
- `task_approve` records approval.
- `task_complete` marks an approved task complete. `force` bypasses approval only when a non-empty note is also supplied.

## Diagnosis and bootstrap

- `task_doctor` checks the Taskwarrior executable and sync health.
- `task_setup` generates a platform-specific Taskwarrior installation script; it does not run the script or provision a sync server. With `write:true`, it writes inside the current working directory, refuses to overwrite by default, and requires `overwrite:true` to replace a file.
- `task_auto` synchronizes, then finds and claims/starts the next eligible task, or creates and starts a task from a description. It selects from the actionable queue, which excludes already-started, blocked, review-stage, and `noauto` tasks.

## Sync and failure behavior

Unless `TASK_AUTO_SYNC=0`, data tools synchronize before reads and around writes. A failed pre-operation sync stops the operation. If a mutation handler fails after it may have changed local state, the server attempts a recovery sync and returns an error directing the caller to inspect the task before retrying. The error distinguishes successful recovery sync from failed recovery sync. With `TASK_AUTO_SYNC=0`, no recovery sync is attempted. If a successful mutation's final sync fails, the mutation may already be applied; inspect state before retrying.

Tags such as `ready-for-review` are normalized from underscore spellings where needed. Tool guards reflect the shared pool's lifecycle conventions; they are not server-side authorization. See [security notes](../SECURITY.md).
