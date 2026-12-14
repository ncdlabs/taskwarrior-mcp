# Tool reference

The MCP server exposes 30 tools using the `task_` prefix. TaskWarrior UUIDs are required for task references because numeric IDs vary between replicas.

For multi-agent use, connect all MCP sessions to one designated writer host; see the [shared-writer setup](../README.md#codex-shared-writer-host). The local filesystem locks coordinate cooperating MCP processes on that host, not separate hosts or direct Taskwarrior commands.

## Find and inspect

- `task_sync` synchronizes the local replica.
- `task_list` lists tasks with status, project/project_prefix, tag, exclusion, search, priority, due/overdue, sort, offset, and result-limit filters.
- `task_get` returns one task and its annotations by UUID.
- `task_overview` reports queue counts and project/tag summaries.
- `task_next` shows the read-only actionable queue (same selection rules as `task_auto`).
- `task_agent_queue` lists pending tasks currently claimed by an actor (not in review/approved).
- `task_review_queue` lists tasks awaiting review.
- `task_blocked_tasks` lists pending tasks matching Taskwarrior's `BLOCKED` virtual tag or the lowercase `blocked` tag.
- `task_waiting` lists waiting tasks.
- `task_projects` lists projects.
- `task_tags` lists tags.
- `task_count` counts tasks matching filters.

## Create and organize

- `task_add` creates a task. Search first to avoid duplicates. Supports UDAs only when `TASK_ALLOW_UDAS=1` on a profile that defines them.
- `task_modify` changes description/project/priority/dates/tags/dependencies, clears fields, and can record a note. Supports UDAs only when `TASK_ALLOW_UDAS=1`.
- `task_add_dependency` / `task_remove_dependency` manage dependencies between UUIDs.
- `task_delete` soft-deletes a task (with required reason annotation).
- `task_denotate` removes an annotation by exact annotation text.
- `task_record_decision` annotates an existing task or creates a `DECISION:` task.

## Claim and hand off

- `task_claim` claims a pending task before implementation. Existing claims by another actor and review-stage tasks are rejected unless `force` is set. A `drain-claimed` task always needs `overrideDrainClaim` and a non-empty `overrideReason`; force alone cannot override it.
- `task_start` and `task_stop` mark active work and pauses. `task_start` requires the task to be claimed (unless `force`).
- `task_annotate` records a structured action and detail.
- `task_release` releases unfinished work for reassignment.

## Review and completion

- `task_submit_for_review` records evidence and moves worked tasks into the review queue. It does not complete the task.
- `task_approve` records approval.
- `task_complete` marks an approved task complete and returns the completed task. `force` bypasses approval only when a non-empty note is also supplied.

## Diagnosis and bootstrap

- `task_doctor` checks the Taskwarrior executable, TaskChampion sync config/connectivity, and shows platform-specific install/setup instructions. Pass `syncMode` (`local` or `remote`) to include the matching server setup instructions.
- `task_setup` generates a platform-specific setup script. Modes: `syncMode=none` installs Taskwarrior only; `syncMode=local` installs/configures a local `taskchampion-sync-server` on the machine (launchd on macOS, systemd user service on Linux) and writes local `taskrc` sync settings; `syncMode=remote` writes `taskrc` settings for an existing remote TaskChampion sync server. It does not run the script. With `write:true`, it writes inside the current working directory, refuses to overwrite by default, and requires `overwrite:true` to replace a file. Sensitive values (client id / encryption secret) should be provided intentionally; placeholders are used when omitted.
- `task_auto` synchronizes, then finds and claims/starts the next eligible task, or creates and starts a task from a description. It selects from the actionable queue, which excludes already-started, waiting, blocked, review-stage, and `noauto` tasks.

## Sync and failure behavior

Unless `TASK_AUTO_SYNC=0`, data tools synchronize before reads and around writes. A failed pre-operation sync stops the operation. If a mutation handler fails after it may have changed local state, the server attempts a recovery sync and returns an error directing the caller to inspect the task before retrying. The error distinguishes successful recovery sync from failed recovery sync. With `TASK_AUTO_SYNC=0`, no recovery sync is attempted. If a successful mutation's final sync fails, the mutation may already be applied; inspect state before retrying.

Tags such as `ready-for-review` are normalized from underscore spellings where needed. Tool guards reflect the shared pool's lifecycle conventions; they are not server-side authorization. See [security notes](../SECURITY.md).
