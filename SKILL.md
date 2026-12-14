---
name: taskwarrior
description: Use Taskwarrior MCP tools for durable work planning, ownership, progress, handoff, review, and completion.
---

# Taskwarrior Workflow

Use the Taskwarrior MCP tools for substantive work that should persist across sessions. Follow these rules for every task:

1. **Sync first.** Sync before reading the queue and after every mutation. If sync fails, stop and report the problem; do not continue against a potentially stale view.
2. **Search before creating.** Check the relevant project for an existing task so investigation and work are not duplicated.
3. **Claim before implementation.** Claim the task by full UUID, then mark it started.
4. **Annotate as work proceeds.** Record decisions, progress, blockers, handoffs, and verification evidence. Keep notes useful to the next agent.
5. **Release unfinished work.** Stop and release a task when handing it off; include the blocker or next action.
6. **Review before completion.** Submit finished work with evidence. Complete only after the required review and verification criteria pass.
7. **Use UUIDs.** Numeric task IDs are local to a replica and must not be used for cross-agent references.
8. **Respect owner decisions.** Do not make product, security, or public-facing decisions for the owner. Record what decision is needed and leave the work open.

## Shared-pool connection

For a pool used by multiple agents, connect every agent to the MCP server on one designated Taskwarrior writer host. Do not point independent MCP servers on different hosts at the same TaskChampion pool. The writer host's filesystem locks serialize cooperating MCP processes that use the same Unix account and Taskwarrior profile. Direct Taskwarrior commands and other writers bypass those locks.

The tools provide workflow checks, not authenticated authorization. Actor labels are supplied by callers. They do not prove identity or enforce authorization against a malicious client. TaskChampion sync replicates task history; it does not provide distributed task-claim locking.
