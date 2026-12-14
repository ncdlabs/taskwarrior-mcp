/**
 * tools.ts: shared Taskwarrior tool definitions.
 *
 * createTools(config) returns the 22 task lifecycle tool descriptors.
 * The MCP server adapter (mcp-server.ts) consumes these tool definitions.
 */

/**
 * Taskwarrior MCP tools for agent clients.
 *
 * Exposes the shared-pool task lifecycle as namespaced tools (`task_sync`,
 * `task_add`, `task_claim`, ...) so any agent session can perform the
 * session duties from the global rules without shelling out to `task` by hand:
 * sync before/after operations, UUID-first references, claim -> work ->
 * review -> approve -> complete, and decision recording.
 *
 * Configuration (environment variables):
 * - taskBin: task binary (default $TASK_BIN or /opt/homebrew/bin/task)
 * - taskrc: taskrc profile path (default $TASKRC or the shared ~/.taskrc pool)
 * - autoSync: sync before reads and around writes (default true,
 *   $TASK_AUTO_SYNC=0 disables)
 */

import {
  approveGuard,
  applyTagFilter,
  applyTaskFilters,
  assertActionable,
  assertAllowedActor,
  assertUuid,
  assertWriterHost,
  buildModifyArgs,
  buildSetArgs,
  claimGuard,
  completeGuard,
  countTasks,
  doctor,
  exportTasks,
  formatAnnotation,
  generateSetupScript,
  getTask,
  hasTag,
  isActionableTask,
  isDrainClaimed,
  lastClaimActor,
  normalizeTags,
  parseListing,
  runTask,
  sortTasks,
  startGuard,
  sync,
  withMutationLock,
  withTaskLock,
} from "./task.mjs";

type Task = Record<string, any>;
type ExecContext = { signal?: AbortSignal };

function text(data: unknown) {
  return { content: JSON.stringify(data, null, 2) };
}

const PRIORITY_SCHEMA = { type: "string", enum: ["H", "M", "L"] } as const;
const STATUS_SCHEMA = {
  type: "string",
  enum: ["pending", "completed", "deleted", "waiting", "recurring", "all"],
  default: "pending",
} as const;
const UUID_SCHEMA = {
  type: "string",
  description:
    "Full task UUID. Numeric IDs are replica-local; resolve them to UUIDs first.",
} as const;
const DEFAULT_ACTOR = "agent";
const ACTOR_SCHEMA = {
  type: "string",
  description: "Agent or human actor name recorded in annotations.",
} as const;
const TAG_LIST_SCHEMA = {
  type: "array",
  items: { type: "string" },
  description:
    "Tags. Underscore spellings (ready_for_review) are normalized to live-pool hyphenated tags.",
} as const;

function objectSchema(
  properties: Record<string, unknown>,
  required: string[] = [],
) {
  return {
    type: "object",
    properties,
    required,
    additionalProperties: false,
  };
}


export interface TaskConfig {
  bin: string;
  taskrc?: string;
  autoSync: boolean;
  allowUdas?: boolean;
  lockRoot?: string;
  writerHost?: string;
  allowedActors?: string[];
  requireActor?: boolean;
  globalMutationLock?: boolean;
}

export interface ToolDef {
  name: string;
  description: string;
  /** JSON Schema for the tool input. */
  input: Record<string, any>;
  execute: (input: any, context: ExecContext) => Promise<{ content: string }>;
}

export function createTools(config: TaskConfig): ToolDef[] {

    const maybeSyncBefore = async (context: ExecContext) => {
      if (config.autoSync) await sync(config, { signal: context.signal });
    };
    const maybeSyncAfter = async (context: ExecContext) => {
      if (config.autoSync) await sync(config, { signal: context.signal });
    };
    const readOne = async (uuid: string, context: ExecContext) => {
      await maybeSyncBefore(context);
      return (await getTask(config, uuid, {
        signal: context.signal,
      })) as Task;
    };
    const mutate = async <T>(
      fn: () => Promise<T>,
      context: ExecContext,
    ): Promise<T> => {
      assertWriterHost(config);
      return await withMutationLock(config, async () => {
        await maybeSyncBefore(context);
        let result: T;
        try {
          result = await fn();
        } catch (operationError) {
          if (!config.autoSync) {
            throw new Error(
              `Mutation failed; partial local changes may have occurred. Automatic sync is disabled, so inspect state before retrying. ${String(operationError)}`,
              { cause: operationError },
            );
          }
          try {
            // A handler may have completed one or more Taskwarrior commands
            // before a later command failed. Publish/reconcile those changes
            // before returning so another replica does not keep stale state.
            // Do not reuse an aborted request signal: recovery must still try
            // to reconcile any writes that completed before cancellation.
            await maybeSyncAfter({});
          } catch (syncError) {
            throw new Error(
              `Mutation failed and recovery sync failed; partial local changes may remain. Inspect task state before retrying. Operation: ${String(operationError)}; sync: ${String(syncError)}`,
              { cause: operationError },
            );
          }
          throw new Error(
            `Mutation failed; partial local changes may have occurred. Recovery sync succeeded; inspect task state before retrying. ${String(operationError)}`,
            { cause: operationError },
          );
        }
        try { await maybeSyncAfter(context); }
        catch (error) {
          throw new Error(`Local mutation applied but sync failed. Inspect state before retrying. Result: ${JSON.stringify(result)}; ${String(error)}`);
        }
        return result;
      });
    };


  const tools: ToolDef[] = [];
    const actionableQueue = async (context: ExecContext, project?: string) => {
      const args = ["status:pending", "-BLOCKED"];
      if (project) args.push(`project:${project}`);
      const tasks = await exportTasks(config, args, { signal: context.signal }) as Task[];
      return sortTasks(tasks.filter((t) => isActionableTask(t)), "urgency", true);
    };



      tools.push({
        name: "sync",
        description:
          "Synchronize the local replica with the TaskChampion sync server. Runs automatically around other tools unless autoSync is disabled.",
        input: objectSchema({}),
        execute: async (_input: any, context: any) =>
          text(await sync(config, { signal: context.signal })),
      });

      tools.push({
        name: "add",
        description:
          "Create a task. Check for duplicates with task_list (project filter) before creating.",
        input: objectSchema(
          {
            description: { type: "string", description: "Task title." },
            project: { type: "string" },
            priority: PRIORITY_SCHEMA,
            due: { type: "string", description: 'Due date, e.g. "tomorrow", "2026-10-15".' },
            scheduled: { type: "string" },
            wait: { type: "string" },
            until: { type: "string" },
            recur: { type: "string", description: 'Recurrence, e.g. "weekly".' },
            tags: TAG_LIST_SCHEMA,
            depends: {
              type: "array",
              items: UUID_SCHEMA,
              description: "Blocking task UUIDs.",
            },
            udas: {
              type: "object",
              description: "Custom UDA values (requires TASK_ALLOW_UDAS=1 on a profile that defines them). Use null to clear.",
              additionalProperties: { anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }, { type: "null" }] },
            },
            annotations: {
              type: "array",
              items: { type: "string" },
              description: "Initial notes, recorded as structured annotations.",
            },
            actor: ACTOR_SCHEMA,
          },
          ["description"],
        ),
        execute: async (input: any, context: any) =>
          text(
            await mutate(async () => {
              const actor = input.actor ?? DEFAULT_ACTOR;
              assertAllowedActor(actor, config);
              const setArgs = buildSetArgs(input, { allowUdas: config.allowUdas === true });
              const output = await runTask(
                config,
                ["rc.verbose=new-uuid", "add", input.description, ...setArgs],
                { signal: context.signal },
              );
              const uuid = output.match(
                /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i,
              )?.[0];
              if (!uuid) {
                throw new Error(
                  `Could not resolve created task UUID from: ${output}`,
                );
              }
              for (const note of input.annotations ?? []) {
                await runTask(
                  config,
                  [uuid, "annotate", formatAnnotation(actor, "note", note)],
                  { signal: context.signal },
                );
              }
              return await getTask(config, uuid, {
                signal: context.signal,
              });
            }, context),
          ),
      });

      tools.push({
        name: "list",
        description:
          "List tasks with structured filters. Supports text search, priority/date filters, sorting, and pagination. Hyphenated tags are filtered client-side for correctness.",
        input: objectSchema({
          status: STATUS_SCHEMA,
          project: { type: "string" },
          project_prefix: { type: "string", description: "Match projects starting with this prefix (client-side)." },
          tags: { ...TAG_LIST_SCHEMA, description: "Only tasks carrying all these tags." },
          exclude_tags: {
            type: "array",
            items: { type: "string" },
            description: "Exclude tasks carrying any of these tags.",
          },
          search: { type: "string", description: "Case-insensitive substring match against description/annotations (client-side)." },
          priority: PRIORITY_SCHEMA,
          due_before: { type: "string", description: "Only tasks due on/before this timestamp/date." },
          due_after: { type: "string", description: "Only tasks due on/after this timestamp/date." },
          overdue: { type: "boolean", description: "Only pending tasks whose due date is in the past." },
          sort: { type: "string", enum: ["urgency", "due", "entry", "modified", "start", "project", "description", "priority"], default: "urgency" },
          descending: { type: "boolean", description: "Sort direction (default depends on sort field)." },
          offset: { type: "number", description: "Result offset for pagination (default 0)." },
          limit: {
            type: "number",
            description: "Max tasks returned (default 50, max 500).",
          },
        }),
        execute: async (input: any, context: any) => {
          await maybeSyncBefore(context);
          const status = input.status ?? "pending";
          const filterArgs: string[] = [];
          const statusFilter: Record<string, string> = {
            pending: "status:pending",
            completed: "status:completed",
            deleted: "status:deleted",
            waiting: "status:waiting",
            recurring: "status:recurring",
            all: "status:pending,completed,deleted,waiting,recurring",
          };
          const filter = statusFilter[status];
          if (!filter) {
            throw new Error(`Unsupported status filter: ${status}`);
          }
          filterArgs.push(filter);
          if (input.project) filterArgs.push(`project:${input.project}`);
          const limit = Math.min(Math.max(input.limit ?? 50, 1), 500);
          const offset = Math.max(input.offset ?? 0, 0);
          let tasks = (await exportTasks(config, filterArgs, {
            signal: context.signal,
          })) as Task[];
          tasks = applyTaskFilters(tasks, input);
          tasks = sortTasks(tasks, input.sort ?? "urgency", input.descending);
          const sliced = tasks.slice(offset, offset + limit);
          return text({ tasks: sliced, count: sliced.length, total_matching: tasks.length, offset, limit });
        },
      });

      tools.push({
        name: "get",
        description: "Get one task by full UUID, including annotations and tags.",
        input: objectSchema({ uuid: UUID_SCHEMA }, ["uuid"]),
        execute: async (input: any, context: any) =>
          text({ task: await readOne(input.uuid, context) }),
      });

      tools.push({
        name: "modify",
        description:
          "Modify description, project, priority, dates, tags, dependencies, or UDAs (when enabled) of one task by UUID. Use clear to unset fields.",
        input: objectSchema(
          {
            uuid: UUID_SCHEMA,
            description: { type: "string" },
            project: { type: "string" },
            priority: PRIORITY_SCHEMA,
            due: { type: "string" },
            scheduled: { type: "string" },
            wait: { type: "string" },
            until: { type: "string" },
            recur: { type: "string" },
            add_tags: TAG_LIST_SCHEMA,
            remove_tags: TAG_LIST_SCHEMA,
            depends: { type: "array", items: UUID_SCHEMA, description: "Dependency UUIDs to add." },
            remove_depends: { type: "array", items: UUID_SCHEMA, description: "Dependency UUIDs to remove." },
            clear: {
              type: "array",
              items: { type: "string", enum: ["project", "priority", "due", "scheduled", "wait", "until", "recur", "depends"] },
              description: "Fields to clear.",
            },
            udas: {
              type: "object",
              description: "Custom UDA values (requires TASK_ALLOW_UDAS=1). Use null to clear.",
              additionalProperties: { anyOf: [{ type: "string" }, { type: "number" }, { type: "boolean" }, { type: "null" }] },
            },
            note: {
              type: "string",
              description: "Optional note recorded as an annotation.",
            },
            actor: ACTOR_SCHEMA,
          },
          ["uuid"],
        ),
        execute: async (input: any, context: any) =>
          text(
            await mutate(async () => {
              assertUuid(input.uuid);
              const args = buildModifyArgs(input, { allowUdas: config.allowUdas === true });
              if (args.length === 0 && !input.note) {
                throw new Error("Nothing to modify: pass a field, tag change, dependency change, clear, UDA, or note.");
              }
              if (args.length > 0) {
                await runTask(config, [input.uuid, "modify", ...args], {
                  signal: context.signal,
                });
              }
              if (input.note) {
                const actor = input.actor ?? DEFAULT_ACTOR;
                await runTask(
                  config,
                  [input.uuid, "annotate", formatAnnotation(actor, "note", input.note)],
                  { signal: context.signal },
                );
              }
              return await getTask(config, input.uuid, {
                signal: context.signal,
              });
            }, context),
          ),
      });

      tools.push({
        name: "annotate",
        description: "Add a structured [actor] action: detail annotation to a task.",
        input: objectSchema(
          {
            uuid: UUID_SCHEMA,
            actor: ACTOR_SCHEMA,
            action: { type: "string" },
            detail: { type: "string" },
          },
          ["uuid", "actor", "action", "detail"],
        ),
        execute: async (input: any, context: any) =>
          text(
            await mutate(async () => {
              assertUuid(input.uuid);
              await runTask(
                config,
                [
                  input.uuid,
                  "annotate",
                  formatAnnotation(input.actor, input.action, input.detail),
                ],
                { signal: context.signal },
              );
              return await getTask(config, input.uuid, {
                signal: context.signal,
              });
            }, context),
          ),
      });

      tools.push({
        name: "add_dependency",
        description: "Record that one task is blocked by another (depends).",
        input: objectSchema({ uuid: UUID_SCHEMA, depends_on: UUID_SCHEMA, dependsOn: UUID_SCHEMA }, ["uuid"]),
        execute: async (input: any, context: any) =>
          text(
            await mutate(async () => {
              const dep = input.depends_on ?? input.dependsOn;
              assertUuid(input.uuid);
              assertUuid(dep);
              await runTask(
                config,
                [input.uuid, "modify", `depends:${dep}`],
                { signal: context.signal },
              );
              return await getTask(config, input.uuid, {
                signal: context.signal,
              });
            }, context),
          ),
      });

      tools.push({
        name: "remove_dependency",
        description: "Remove a dependency from a task (depends:-UUID).",
        input: objectSchema({ uuid: UUID_SCHEMA, depends_on: UUID_SCHEMA, dependsOn: UUID_SCHEMA }, ["uuid"]),
        execute: async (input: any, context: any) =>
          text(
            await mutate(async () => {
              const dep = input.depends_on ?? input.dependsOn;
              assertUuid(input.uuid);
              assertUuid(dep);
              await runTask(
                config,
                [input.uuid, "modify", `depends:-${dep}`],
                { signal: context.signal },
              );
              return await getTask(config, input.uuid, {
                signal: context.signal,
              });
            }, context),
          ),
      });

      tools.push({
        name: "claim",
        description:
          "Claim a task for an actor before starting work. Fails if in review or already claimed by someone else (unless force). Tasks owned by an active drain worker (drain-claimed) are never taken over by force alone: pass overrideDrainClaim:true with an overrideReason for an auditable administrative recovery.",
        input: objectSchema(
          {
            uuid: UUID_SCHEMA,
            actor: ACTOR_SCHEMA,
            force: { type: "boolean", description: "Steal an existing claim." },
            overrideDrainClaim: { type: "boolean", description: "Explicit administrative override of an active drain-claimed task. Requires overrideReason." },
            overrideReason: { type: "string", description: "Auditable reason recorded when overriding a drain claim." },
          },
          ["uuid", "actor"],
        ),
        execute: async (input: any, context: any) =>
          text(
            await mutate(async () => {
              assertUuid(input.uuid);
              assertAllowedActor(input.actor, config);
              const task = (await getTask(config, input.uuid, {
                signal: context.signal,
              })) as Task;
              claimGuard(task, input.actor, { force: input.force === true, overrideDrainClaim: input.overrideDrainClaim === true, overrideReason: input.overrideReason ?? "" });
              const wasDrainClaimed = isDrainClaimed(task);
              await runTask(config, [input.uuid, "modify", "+claimed"], {
                signal: context.signal,
              });
              await runTask(
                config,
                [input.uuid, "annotate", formatAnnotation(input.actor, "claimed", "claimed for implementation")],
                { signal: context.signal },
              );
              if (wasDrainClaimed && input.overrideDrainClaim === true) {
                await runTask(
                  config,
                  [input.uuid, "annotate", formatAnnotation(input.actor, "drain-override", String(input.overrideReason))],
                  { signal: context.signal },
                );
              }
              return await getTask(config, input.uuid, {
                signal: context.signal,
              });
            }, context),
          ),
      });

      tools.push({
        name: "release",
        description: "Release a claimed task so it can be reassigned.",
        input: objectSchema(
          {
            uuid: UUID_SCHEMA,
            actor: ACTOR_SCHEMA,
            reason: { type: "string" },
          },
          ["uuid", "actor"],
        ),
        execute: async (input: any, context: any) =>
          text(
            await mutate(async () => {
              assertUuid(input.uuid);
              const task = (await getTask(config, input.uuid, {
                signal: context.signal,
              })) as Task;
              assertActionable(task);
              if (task.start) {
                await runTask(config, [input.uuid, "stop"], {
                  signal: context.signal,
                });
              }
              await runTask(config, [input.uuid, "modify", "-claimed"], {
                signal: context.signal,
              });
              await runTask(
                config,
                [
                  input.uuid,
                  "annotate",
                  formatAnnotation(input.actor, "released", input.reason ?? "released for reassignment"),
                ],
                { signal: context.signal },
              );
              return await getTask(config, input.uuid, {
                signal: context.signal,
              });
            }, context),
          ),
      });

      tools.push({
        name: "start",
        description: "Mark a claimed task as actively being worked (task start). Tasks actively worked by a drain worker require overrideDrainClaim:true with an overrideReason instead of force alone.",
        input: objectSchema(
          {
            uuid: UUID_SCHEMA,
            actor: ACTOR_SCHEMA,
            force: { type: "boolean" },
            overrideDrainClaim: { type: "boolean", description: "Explicit administrative override of an active drain-claimed task. Requires overrideReason." },
            overrideReason: { type: "string", description: "Auditable reason recorded when overriding a drain claim." },
          },
          ["uuid", "actor"],
        ),
        execute: async (input: any, context: any) =>
          text(
            await mutate(async () => {
              assertUuid(input.uuid);
              const task = (await getTask(config, input.uuid, {
                signal: context.signal,
              })) as Task;
              startGuard(task, { force: input.force === true, overrideDrainClaim: input.overrideDrainClaim === true, overrideReason: input.overrideReason ?? "" });
              const wasDrainClaimed = isDrainClaimed(task);
              await runTask(config, [input.uuid, "start"], {
                signal: context.signal,
              });
              await runTask(
                config,
                [input.uuid, "annotate", formatAnnotation(input.actor, "started", "implementation underway")],
                { signal: context.signal },
              );
              if (wasDrainClaimed && input.overrideDrainClaim === true) {
                await runTask(
                  config,
                  [input.uuid, "annotate", formatAnnotation(input.actor, "drain-override", String(input.overrideReason))],
                  { signal: context.signal },
                );
              }
              return await getTask(config, input.uuid, {
                signal: context.signal,
              });
            }, context),
          ),
      });

      tools.push({
        name: "stop",
        description: "Stop active work on a task without completing it.",
        input: objectSchema(
          {
            uuid: UUID_SCHEMA,
            actor: ACTOR_SCHEMA,
            note: { type: "string" },
            force: { type: "boolean" },
          },
          ["uuid", "actor"],
        ),
        execute: async (input: any, context: any) =>
          text(
            await mutate(async () => {
              assertUuid(input.uuid);
              const task = (await getTask(config, input.uuid, {
                signal: context.signal,
              })) as Task;
              assertActionable(task, { force: input.force === true });
              if (!task.start && input.force !== true) {
                throw new Error("Task is not started; nothing to stop.");
              }
              if (task.start) {
                await runTask(config, [input.uuid, "stop"], {
                  signal: context.signal,
                });
              }
              await runTask(
                config,
                [input.uuid, "annotate", formatAnnotation(input.actor, "stopped", input.note ?? "work paused")],
                { signal: context.signal },
              );
              return await getTask(config, input.uuid, {
                signal: context.signal,
              });
            }, context),
          ),
      });

      tools.push({
        name: "submit_for_review",
        description:
          "Move a worked task to ready-for-review with evidence. Does not complete it.",
        input: objectSchema(
          {
            uuid: UUID_SCHEMA,
            actor: ACTOR_SCHEMA,
            evidence: { type: "string" },
            reviewer: { type: "string", description: "Recorded in the annotation (no reviewer UDA on the shared pool)." },
          },
          ["uuid", "actor", "evidence"],
        ),
        execute: async (input: any, context: any) =>
          text(
            await mutate(async () => {
              assertUuid(input.uuid);
              const evidence = input.reviewer
                ? `${input.evidence} (reviewer: ${input.reviewer})`
                : input.evidence;
              const task = (await getTask(config, input.uuid, {
                signal: context.signal,
              })) as Task;
              assertActionable(task);
              if (task.start) {
                await runTask(config, [input.uuid, "stop"], {
                  signal: context.signal,
                });
              }
              await runTask(
                config,
                [input.uuid, "modify", "-claimed", "+ready-for-review"],
                { signal: context.signal },
              );
              await runTask(
                config,
                [input.uuid, "annotate", formatAnnotation(input.actor, "submitted-for-review", evidence)],
                { signal: context.signal },
              );
              return await getTask(config, input.uuid, {
                signal: context.signal,
              });
            }, context),
          ),
      });

      tools.push({
        name: "approve",
        description: "Approve a task that is ready for review.",
        input: objectSchema(
          {
            uuid: UUID_SCHEMA,
            actor: ACTOR_SCHEMA,
            note: { type: "string" },
            force: { type: "boolean" },
          },
          ["uuid", "actor"],
        ),
        execute: async (input: any, context: any) =>
          text(
            await mutate(async () => {
              assertUuid(input.uuid);
              const task = (await getTask(config, input.uuid, {
                signal: context.signal,
              })) as Task;
              approveGuard(task, { force: input.force === true });
              await runTask(
                config,
                [input.uuid, "modify", "-ready-for-review", "-review", "+approved"],
                { signal: context.signal },
              );
              await runTask(
                config,
                [input.uuid, "annotate", formatAnnotation(input.actor, "approved", input.note ?? "review passed")],
                { signal: context.signal },
              );
              return await getTask(config, input.uuid, {
                signal: context.signal,
              });
            }, context),
          ),
      });

      tools.push({
        name: "complete",
        description:
          "Complete a task (task done). Requires +approved unless force is set with a note.",
        input: objectSchema(
          {
            uuid: UUID_SCHEMA,
            actor: ACTOR_SCHEMA,
            note: { type: "string" },
            force: {
              type: "boolean",
              description: "Complete without the approval guard.",
            },
          },
          ["uuid", "actor"],
        ),
        execute: async (input: any, context: any) =>
          text(
            await mutate(async () => {
              assertUuid(input.uuid);
              const task = (await getTask(config, input.uuid, {
                signal: context.signal,
              })) as Task;
              if (input.force === true && !input.note?.trim()) throw new Error("Forced completion requires a note");
              completeGuard(task, { force: input.force === true });
              await runTask(
                config,
                [input.uuid, "annotate", formatAnnotation(input.actor, "completed", input.note ?? "work complete")],
                { signal: context.signal },
              );
              await runTask(config, [input.uuid, "done"], {
                signal: context.signal,
              });
              const completedTask = await getTask(config, input.uuid, {
                signal: context.signal,
              }) as Task;
              if (completedTask.status !== "completed") throw new Error(`Task ${input.uuid} did not reach completed status`);
              return completedTask;
            }, context),
          ),
      });

      tools.push({
        name: "delete",
        description:
          "Delete a task (soft delete). Use for mistaken/obsolete tasks. Requires a reason; use force for non-pending tasks where appropriate.",
        input: objectSchema(
          {
            uuid: UUID_SCHEMA,
            actor: ACTOR_SCHEMA,
            reason: { type: "string", description: "Why the task is being deleted." },
            force: { type: "boolean", description: "Allow deleting non-pending tasks." },
          },
          ["uuid", "actor", "reason"],
        ),
        execute: async (input: any, context: any) =>
          text(
            await mutate(async () => {
              assertUuid(input.uuid);
              assertAllowedActor(input.actor, config);
              if (!input.reason?.trim()) throw new Error("reason is required");
              const task = (await getTask(config, input.uuid, { signal: context.signal })) as Task;
              if (task.status === "deleted") return { uuid: input.uuid, status: "deleted", already_deleted: true };
              if (!input.force && task.status !== "pending" && task.status !== "waiting") {
                throw new Error(`Task status is ${JSON.stringify(task.status)}; pass force:true to delete non-pending/waiting tasks`);
              }
              await runTask(
                config,
                [input.uuid, "annotate", formatAnnotation(input.actor, "deleted", input.reason)],
                { signal: context.signal },
              );
              await runTask(config, ["rc.confirmation=off", input.uuid, "delete"], { signal: context.signal });
              const deleted = (await getTask(config, input.uuid, { signal: context.signal })) as Task;
              if (deleted.status !== "deleted") throw new Error(`Task ${input.uuid} did not reach deleted status`);
              return { uuid: input.uuid, status: deleted.status };
            }, context),
          ),
      });

      tools.push({
        name: "denotate",
        description:
          "Remove an annotation from a task by exact annotation description text. Use task_get first to copy the exact annotation text.",
        input: objectSchema(
          {
            uuid: UUID_SCHEMA,
            actor: ACTOR_SCHEMA,
            annotation: { type: "string", description: "Exact annotation description to remove." },
            note: { type: "string", description: "Optional audit note added after denotation." },
          },
          ["uuid", "actor", "annotation"],
        ),
        execute: async (input: any, context: any) =>
          text(
            await mutate(async () => {
              assertUuid(input.uuid);
              assertAllowedActor(input.actor, config);
              if (typeof input.annotation !== "string" || !input.annotation.trim()) {
                throw new Error("annotation must be a non-empty exact annotation description");
              }
              const before = (await getTask(config, input.uuid, { signal: context.signal })) as Task;
              const matches = (Array.isArray(before.annotations) ? before.annotations : []).filter((a: any) => a?.description === input.annotation);
              if (matches.length === 0) {
                throw new Error("No annotation matched the exact description; use task_get to copy the exact annotation text");
              }
              if (matches.length > 1) {
                throw new Error(`Annotation text is ambiguous (${matches.length} matches); add/remove a unique annotation or use task modify flows`);
              }
              await runTask(config, [input.uuid, "denotate", input.annotation], { signal: context.signal });
              if (input.note?.trim()) {
                await runTask(
                  config,
                  [input.uuid, "annotate", formatAnnotation(input.actor, "denoted", input.note)],
                  { signal: context.signal },
                );
              }
              return await getTask(config, input.uuid, { signal: context.signal });
            }, context),
          ),
      });

      tools.push({
        name: "agent_queue",
        description:
          "Pending tasks currently claimed by an actor (not in review/approved). Use task_next for unclaimed actionable work.",
        input: objectSchema({
          actor: ACTOR_SCHEMA,
          limit: { type: "number", description: "Max tasks (default 50, max 500)." },
        }),
        execute: async (input: any, context: any) => {
          await maybeSyncBefore(context);
          assertAllowedActor(input.actor, config);
          const limit = Math.min(Math.max(input.limit ?? 50, 1), 500);
          const tasks = (await exportTasks(config, ["status:pending"], {
            signal: context.signal,
          })) as Task[];
          const mine = tasks.filter((t) => {
            if (hasTag(t, "ready-for-review") || hasTag(t, "review") || hasTag(t, "approved")) {
              return false;
            }
            return hasTag(t, "claimed") && lastClaimActor(t) === input.actor;
          });
          const sliced = mine.slice(0, limit);
          return text({ tasks: sliced, count: sliced.length, total_matching: mine.length });
        },
      });

      tools.push({
        name: "review_queue",
        description: "Pending tasks waiting for review (ready-for-review).",
        input: objectSchema({
          limit: { type: "number", description: "Max tasks (default 50, max 500)." },
        }),
        execute: async (input: any, context: any) => {
          await maybeSyncBefore(context);
          const limit = Math.min(Math.max(input.limit ?? 50, 1), 500);
          const tasks = (await exportTasks(config, ["status:pending"], {
            signal: context.signal,
          })) as Task[];
          const queued = applyTagFilter(tasks, ["ready-for-review"]);
          const sliced = queued.slice(0, limit);
          return text({ tasks: sliced, count: sliced.length, total_matching: queued.length });
        },
      });

      tools.push({
        name: "next",
        description:
          "Read-only actionable queue (same selection rules as task_auto): pending, not started/waiting/blocked/review/noauto, sorted by urgency.",
        input: objectSchema({
          project: { type: "string" },
          limit: { type: "number", description: "Max tasks (default 20, max 500)." },
        }),
        execute: async (input: any, context: any) => {
          await maybeSyncBefore(context);
          const limit = Math.min(Math.max(input.limit ?? 20, 1), 500);
          const queue = await actionableQueue(context, input.project);
          const sliced = queue.slice(0, limit);
          return text({ tasks: sliced, count: sliced.length, total_matching: queue.length });
        },
      });

      tools.push({
        name: "blocked_tasks",
        description: "Pending blocked tasks.",
        input: objectSchema({
          limit: { type: "number", description: "Max tasks (default 50, max 500)." },
        }),
        execute: async (input: any, context: any) => {
          await maybeSyncBefore(context);
          const limit = Math.min(Math.max(input.limit ?? 50, 1), 500);
          const tasks = (await exportTasks(config, ["status:pending", "(+BLOCKED or +blocked)"], {
            signal: context.signal,
          })) as Task[];
          const blocked = tasks;
          const sliced = blocked.slice(0, limit);
          return text({ tasks: sliced, count: sliced.length, total_matching: blocked.length });
        },
      });

      tools.push({
        name: "waiting",
        description: "List waiting tasks (hidden until their wait date).",
        input: objectSchema({
          project: { type: "string" },
          limit: { type: "number", description: "Max tasks (default 50, max 500)." },
        }),
        execute: async (input: any, context: any) => {
          await maybeSyncBefore(context);
          const limit = Math.min(Math.max(input.limit ?? 50, 1), 500);
          const args = ["status:waiting"];
          if (input.project) args.push(`project:${input.project}`);
          const tasks = sortTasks((await exportTasks(config, args, { signal: context.signal })) as Task[], "wait", false);
          const sliced = tasks.slice(0, limit);
          return text({ tasks: sliced, count: sliced.length, total_matching: tasks.length });
        },
      });

      tools.push({
        name: "projects",
        description: "List Taskwarrior projects.",
        input: objectSchema({}),
        execute: async (_input: any, context: any) => {
          await maybeSyncBefore(context);
          const output = await runTask(config, ["projects"], { signal: context.signal });
          return text({ projects: parseListing(output) });
        },
      });

      tools.push({
        name: "tags",
        description: "List Taskwarrior tags.",
        input: objectSchema({}),
        execute: async (_input: any, context: any) => {
          await maybeSyncBefore(context);
          const output = await runTask(config, ["tags"], { signal: context.signal });
          return text({ tags: parseListing(output) });
        },
      });

      tools.push({
        name: "count",
        description: "Count tasks matching filters. Uses Taskwarrior count when possible; falls back to filtered export for tag/search filters.",
        input: objectSchema({
          status: STATUS_SCHEMA,
          project: { type: "string" },
          tags: TAG_LIST_SCHEMA,
          exclude_tags: { type: "array", items: { type: "string" } },
          search: { type: "string" },
          priority: PRIORITY_SCHEMA,
          due_before: { type: "string" },
          due_after: { type: "string" },
          overdue: { type: "boolean" },
        }),
        execute: async (input: any, context: any) => {
          await maybeSyncBefore(context);
          const status = input.status ?? "pending";
          const statusFilter: Record<string, string> = {
            pending: "status:pending",
            completed: "status:completed",
            deleted: "status:deleted",
            waiting: "status:waiting",
            recurring: "status:recurring",
            all: "status:pending,completed,deleted,waiting,recurring",
          };
          const filter = statusFilter[status];
          if (!filter) throw new Error(`Unsupported status filter: ${status}`);
          const filterArgs = [filter];
          if (input.project) filterArgs.push(`project:${input.project}`);
          const needsClientFilter = !!(input.tags?.length || input.exclude_tags?.length || input.search || input.priority || input.due_before || input.due_after || input.overdue);
          if (!needsClientFilter) {
            return text({ count: await countTasks(config, filterArgs, { signal: context.signal }), filtered: false });
          }
          let tasks = (await exportTasks(config, filterArgs, { signal: context.signal })) as Task[];
          tasks = applyTaskFilters(tasks, input);
          return text({ count: tasks.length, filtered: true });
        },
      });

      tools.push({
        name: "record_decision",
        description:
          "Record a decision as a task annotation, or as a new open +decision task titled DECISION: ....",
        input: objectSchema({
          actor: ACTOR_SCHEMA,
          decision: { type: "string", description: "The decision text." },
          taskUuid: {
            ...UUID_SCHEMA,
            description: "Annotate this existing task. Omit to create a +decision task instead.",
          },
          title: {
            type: "string",
            description: "Required when taskUuid is omitted: short decision title.",
          },
          project: { type: "string" },
          tags: TAG_LIST_SCHEMA,
        }),
        execute: async (input: any, context: any) =>
          text(
            await mutate(async () => {
              const actor = input.actor ?? DEFAULT_ACTOR;
              assertAllowedActor(actor, config);
              if (typeof input.decision !== "string" || input.decision.trim().length === 0) {
                throw new Error("decision must be a non-empty string");
              }
              if (input.taskUuid) {
                assertUuid(input.taskUuid);
                await runTask(
                  config,
                  [input.taskUuid, "annotate", formatAnnotation(actor, "decision", input.decision)],
                  { signal: context.signal },
                );
                return await getTask(config, input.taskUuid, {
                  signal: context.signal,
                });
              }
              if (!input.title) {
                throw new Error("Provide taskUuid to annotate, or title (+project) to create a +decision task.");
              }
              const tags = normalizeTags([...(input.tags ?? []), "decision"]);
              const setArgs = buildSetArgs({ project: input.project, tags });
              const output = await runTask(
                config,
                ["rc.verbose=new-uuid", "add", `DECISION: ${input.title}`, ...setArgs],
                { signal: context.signal },
              );
              const uuid = output.match(
                /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i,
              )?.[0];
              if (!uuid) {
                throw new Error(`Could not resolve created decision UUID from: ${output}`);
              }
              await runTask(
                config,
                [uuid, "annotate", formatAnnotation(actor, "decision", input.decision)],
                { signal: context.signal },
              );
              return await getTask(config, uuid, { signal: context.signal });
            }, context),
          ),
      });

      tools.push({
        name: "overview",
        description:
          "Board overview: pending/blocked/review/claimed counts plus project and tag listings. Good session-start call.",
        input: objectSchema({ project: { type: "string", description: "Optional project filter for counts." } }),
        execute: async (input: any, context: any) => {
          await maybeSyncBefore(context);
          const projectFilter = input.project ? [`project:${input.project}`] : [];
          const [projectsOut, tagsOut, pending, pendingTasks] = await Promise.all([
            runTask(config, ["projects"], { signal: context.signal }),
            runTask(config, ["tags"], { signal: context.signal }),
            countTasks(config, ["status:pending", ...projectFilter], { signal: context.signal }),
            exportTasks(config, ["status:pending", ...projectFilter], { signal: context.signal }),
          ]);
          // Tag counts are filtered client-side: hyphenated tags (e.g.
          // +ready-for-review) mis-parse in CLI filter expressions, so
          // `task count +ready-for-review` over-counts.
          const tasks = pendingTasks as Task[];
          return text({
            project: input.project ?? null,
            pending,
            blocked: applyTagFilter(tasks, ["blocked"]).length,
            ready_for_review: applyTagFilter(tasks, ["ready-for-review"]).length,
            claimed: applyTagFilter(tasks, ["claimed"]).length,
            projects: parseListing(projectsOut),
            tags: parseListing(tagsOut),
          });
        },
      });

      tools.push({
        name: "doctor",
        description:
          "Check task binary, TaskChampion sync config/connectivity, and show platform-specific install/setup instructions.",
        input: objectSchema({
          syncMode: { type: "string", enum: ["none", "local", "remote"], default: "none", description: "Include setup instructions for local or remote TaskChampion sync server." },
        }),
        execute: async (input: any, _context: any) =>
          text(await doctor(config, { syncMode: input.syncMode ?? "none" })),
      });

      tools.push({
        name: "setup",
        description:
          "Generate a platform-specific shell script to install Taskwarrior and configure TaskChampion sync. Supports local (on-machine) sync server or remote sync server configuration. Use write:true to save directly to a file.",
        input: objectSchema({
          syncMode: {
            type: "string",
            enum: ["none", "local", "remote"],
            default: "none",
            description: "TaskChampion sync setup mode: local installs/configures a local taskchampion-sync-server on this machine; remote configures taskrc for an existing remote server; none installs Taskwarrior only.",
          },
          syncServerUrl: { type: "string", description: "Remote TaskChampion sync server URL (remote mode). Example: http://127.0.0.1:10222 or https://sync.example.com" },
          syncPort: { type: "number", description: "Local sync server listen port (local mode, default 10222)." },
          listenHost: { type: "string", description: "Local sync server listen host (local mode, default 127.0.0.1)." },
          dataDir: { type: "string", description: "Local sync server data directory (local mode; TASKCHAMPION_DATA_DIR overrides it at script runtime)." },
          clientId: { type: "string", description: "TaskChampion client_id to write into taskrc (optional; placeholder used if omitted)." },
          encryptionSecret: { type: "string", description: "TaskChampion encryption_secret to write into taskrc (optional; placeholder used if omitted). Treat as sensitive." },
          taskrcPath: { type: "string", description: "Taskrc path to configure (TASKRC_PATH or TASKRC overrides it at script runtime; otherwise defaults to $HOME/.taskrc)." },
          serviceName: { type: "string", description: "Local service name (default taskchampion-sync-server)." },
          includeSyncService: {
            type: "boolean",
            default: true,
            description: "Deprecated compatibility flag; local service setup is controlled by syncMode=local.",
          },
          includeVerify: {
            type: "boolean",
            default: true,
            description: "Include verification steps (version checks, test sync).",
          },
          write: {
            type: "boolean",
            default: false,
            description: "Write the script to a file instead of returning it. File defaults to ./install-taskwarrior.sh.",
          },
          overwrite: { type: "boolean", default: false, description: "Explicitly replace an existing regular output file." },
          outputPath: {
            type: "string",
            description: "Custom output path when write is true (relative to cwd).",
          },
        }),
        execute: async (input: any, context: any) => {
          const script = generateSetupScript({
            includeSyncService: input.includeSyncService ?? true,
            includeVerify: input.includeVerify ?? true,
            syncMode: input.syncMode ?? "none",
            syncServerUrl: input.syncServerUrl,
            syncPort: input.syncPort,
            listenHost: input.listenHost,
            dataDir: input.dataDir,
            clientId: input.clientId,
            encryptionSecret: input.encryptionSecret,
            taskrcPath: input.taskrcPath,
            serviceName: input.serviceName,
          });
          if (input.write) {
            const fs = await import("node:fs/promises");
            const path = await import("node:path");
            const cwd = await fs.realpath(process.cwd());
            const outPath = input.outputPath
              ? path.resolve(input.outputPath)
              : path.resolve("install-taskwarrior.sh");
            // Restrict writes to the current working directory
            if (!outPath.startsWith(cwd + path.sep) && outPath !== cwd) {
              throw new Error(`outputPath must be within the current directory (${cwd}): ${outPath}`);
            }
            const parent = await fs.realpath(path.dirname(outPath));
            if (parent !== cwd && !parent.startsWith(cwd + path.sep)) throw new Error("outputPath parent escapes current directory");
            const constants = (await import("node:fs")).constants;
            const handle = await fs.open(outPath, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW |
              (input.overwrite === true ? constants.O_TRUNC : constants.O_EXCL), 0o755);
            try { await handle.writeFile(script); } finally { await handle.close(); }
            return text({ ok: true, path: outPath, message: `Script written to ${outPath} (executable)` });
          }
          return text({ script, filename: "install-taskwarrior.sh" });
        },
      });

      tools.push({
        name: "auto",
        description:
          "Automated workflow: sync, find/claim/start next task, or create+claim+start a new task from description. Returns the active task.",
        input: objectSchema({
          actor: ACTOR_SCHEMA,
          description: {
            type: "string",
            description: "If provided, create a new task with this description instead of picking from queue.",
          },
          project: { type: "string" },
          priority: PRIORITY_SCHEMA,
          tags: TAG_LIST_SCHEMA,
          force: { type: "boolean", description: "Force claim/start even if guards would block." },
        }),
        execute: async (input: any, context: any) => {
          const actor = input.actor ?? DEFAULT_ACTOR;
          assertAllowedActor(actor, config);

          await maybeSyncBefore(context);

          // If description provided, create new task
          if (input.description) {
            const task = await mutate(async () => {
              const setArgs = buildSetArgs({
                project: input.project,
                priority: input.priority,
                tags: input.tags,
              });
              const output = await runTask(
                config,
                ["rc.verbose=new-uuid", "add", input.description, ...setArgs],
                { signal: context.signal },
              );
              const uuid = output.match(
                /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i,
              )?.[0];
              if (!uuid) throw new Error(`Could not resolve created task UUID from: ${output}`);
              await runTask(config, [uuid, "modify", "+claimed"], { signal: context.signal });
              await runTask(
                config,
                [uuid, "annotate", formatAnnotation(actor, "claimed", "auto-claimed for implementation")],
                { signal: context.signal },
              );
              await runTask(config, [uuid, "start"], { signal: context.signal });
              await runTask(
                config,
                [uuid, "annotate", formatAnnotation(actor, "started", "auto-started implementation")],
                { signal: context.signal },
              );
              return await getTask(config, uuid, { signal: context.signal });
            }, context);
            return text({ task, action: "created_and_started" });
          }

          const queue = await actionableQueue(context, input.project);
          const mine = queue.filter(t => hasTag(t, "claimed") && lastClaimActor(t) === actor);
          const target = mine[0] ?? queue.find(t => !hasTag(t, "claimed"));

          if (!target) {
            return text({ task: null, action: "none_found", message: "No actionable tasks in queue." });
          }

          const uuid = target.uuid;
          const task = await withTaskLock(config, uuid, () => mutate(async () => {
            const current = await getTask(config, uuid, { signal: context.signal }) as Task;
            if (!hasTag(current, "claimed")) {
              claimGuard(current, actor, { force: input.force === true });
              await runTask(config, [uuid, "modify", "+claimed"], { signal: context.signal });
              await runTask(
                config,
                [uuid, "annotate", formatAnnotation(actor, "claimed", "auto-claimed from queue")],
                { signal: context.signal },
              );
            } else if (lastClaimActor(current) !== actor && input.force !== true) {
              throw new Error("Task is owned by another actor");
            }
            const refreshed = (await getTask(config, uuid, { signal: context.signal })) as Task;
            startGuard(refreshed, { force: input.force === true });
            if (!refreshed.start || input.force === true) {
              await runTask(config, [uuid, "start"], { signal: context.signal });
              await runTask(
                config,
                [uuid, "annotate", formatAnnotation(actor, "started", "auto-started implementation")],
                { signal: context.signal },
              );
            }
            return await getTask(config, uuid, { signal: context.signal });
          }, context));

          return text({ task, action: hasTag(target, "claimed") ? "started" : "claimed_and_started" });
        },
      });

  const mutations = new Set(["add", "modify", "annotate", "add_dependency", "remove_dependency", "claim", "release", "start", "stop", "submit_for_review", "approve", "complete", "delete", "denotate", "record_decision", "auto"]);
  for (const tool of tools) {
    if (Object.hasOwn(tool.input.properties ?? {}, "actor")) {
      const execute = tool.execute;
      tool.execute = async (input, context) => {
        const actorRequired = tool.input.required?.includes("actor") === true;
        const actorUsed = input.actor !== undefined || actorRequired || (tool.name === "modify" && input.note);
        if (actorUsed) assertAllowedActor(input.actor ?? DEFAULT_ACTOR, config);
        return execute(input, context);
      };
    }
    if (!mutations.has(tool.name)) continue;
    const execute = tool.execute;
    tool.execute = async (input, context) => {
      const id = input.uuid ?? input.taskUuid;
      if (id) assertUuid(id);
      return withTaskLock(config, id ?? "mcp-create", () => execute(input, context));
    };
  }
  return tools;
}
