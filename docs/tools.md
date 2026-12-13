# Tool reference

The MCP server exposes 22 tools using the `task_` prefix. TaskWarrior UUIDs are required for task references because numeric IDs vary between replicas.

## Find and inspect

- `task_sync` synchronizes the local replica.
- `task_list` lists tasks with status, project, tag, exclusion, and result-limit filters.
- `task_get` returns one task and its annotations by UUID.
- `task_overview` reports queue counts and project/tag summaries.
- `task_agent_queue` lists actionable tasks associated with an actor.
- `task_review_queue` lists tasks awaiting review.
- `task_blocked_tasks` lists tasks carrying the stored `blocked` tag.

## Create and organize

- `task_add` creates a task. Search first to avoid duplicates.
- `task_modify` changes the description, project, priority, dates, or tags.
- `task_add_dependency` records a dependency between UUIDs.
- `task_record_decision` annotates an existing task or creates a `DECISION:` task.

## Claim and hand off

- `task_claim` claims a task before implementation.
- `task_start` and `task_stop` mark active work and pauses.
- `task_annotate` records a structured action and detail.
- `task_release` releases unfinished work for reassignment.

## Review and completion

- `task_submit_for_review` records evidence and moves worked tasks into the review queue. It does not complete the task.
- `task_approve` records approval.
- `task_complete` marks the approved task complete.

## Diagnosis and bootstrap

- `task_doctor` checks the Taskwarrior executable and sync health.
- `task_setup` generates a platform-specific Taskwarrior installation script; it does not run the script or provision a sync server.
- `task_auto` synchronizes, then finds and claims/starts the next eligible task, or creates and starts a task from a description.

## Sync and failure behavior

Unless `TASK_AUTO_SYNC=0`, data tools synchronize before reads and around writes. A failed sync fails the operation. If the local mutation already succeeded before a post-write sync failure, inspect state before retrying to avoid duplicate or conflicting work.

Tags such as `ready-for-review` are normalized from underscore spellings where needed. Tool guards reflect the shared pool's lifecycle conventions; they are not server-side authorization. See [security notes](../SECURITY.md).
