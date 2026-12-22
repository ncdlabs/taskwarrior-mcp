/**
 * tools.ts: shared Taskwarrior tool definitions.
 *
 * createTools(config) returns the 30 task lifecycle tool descriptors.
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

const PRIORITY_SCHEMA = { type: "string", enum: ["H", "M", "L"], description: "Taskwarrior priority: H (high), M (medium), or L (low)." } as const;
const STATUS_SCHEMA = {
  type: "string",
  enum: ["pending", "completed", "deleted", "waiting", "recurring", "all"],
  default: "pending",
  description: "Task status filter (default pending); all spans every listed status.",
} as const;
const UUID_SCHEMA = {
  type: "string",
  pattern: "^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$",
  minLength: 36,
  maxLength: 36,
  description:
    "Full 36-character task UUID. Numeric IDs are replica-local; resolve them to UUIDs first (task_list/task_get).",
} as const;
const DEFAULT_ACTOR = "agent";
const ACTOR_SCHEMA = {
  type: "string",
  minLength: 1, maxLength: 80, description: "Actor name recorded in annotations (max 80 chars). Audit label only, not a credential; must satisfy TASK_ALLOWED_ACTORS/TASK_REQUIRE_ACTOR when configured.",
} as const;
const TAG_LIST_SCHEMA = {
  type: "array",
  items: { type: "string", pattern: "^[A-Za-z0-9_-]+$", minLength: 1, maxLength: 64 },
  maxItems: 50,
  description:
    "Tags (letters, digits, '-' or '_'). Underscore spellings (ready_for_review) are normalized to live-pool hyphenated tags.",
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

export interface ToolAnnotations {
  title: string;
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint: boolean;
  openWorldHint: boolean;
}

export interface ToolDef {
  name: string;
  title: string;
  description: string;
  /** JSON Schema for the tool input. */
  input: Record<string, any>;
  /** JSON Schema for the structured result (also returned as JSON text). */
  output: Record<string, any>;
  annotations: ToolAnnotations;
  execute: (input: any, context: ExecContext) => Promise<{ content: string }>;
}

const TASK_SCHEMA = {
  type: "object",
  description: "Full Taskwarrior task record (uuid, description, status, project, tags, dates, depends, annotations, and any UDAs).",
  additionalProperties: true,
} as const;
const TASK_RESULT_SCHEMA = {
  type: "object",
  properties: { task: TASK_SCHEMA },
  required: ["task"],
  additionalProperties: false,
} as const;
const TASK_LIST_RESULT_SCHEMA = {
  type: "object",
  properties: {
    tasks: { type: "array", items: TASK_SCHEMA },
    count: { type: "integer", description: "Tasks in this page." },
    total_matching: { type: "integer", description: "Tasks matching before limit/offset." },
    offset: { type: "integer" },
    limit: { type: "integer" },
  },
  required: ["tasks", "count", "total_matching"],
  additionalProperties: false,
} as const;
const STRING_LIST_RESULT = (key: string) => ({
  type: "object",
  properties: { [key]: { type: "array", items: { type: "string" } } },
  required: [key],
  additionalProperties: false,
});

/** MCP annotations + output schemas, keyed by tool name. Read tools are
 * read-only for task data; auto-sync may still refresh the local replica. */
const TOOL_META: Record<string, { title: string; annotations: Omit<ToolAnnotations, "title">; output: Record<string, any> }> = {
  sync: { title: "Sync Task Pool", annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }, output: { type: "object", properties: { ok: { type: "boolean" }, output: { type: "string" } }, required: ["ok", "output"], additionalProperties: false } },
  add: { title: "Create Task", annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }, output: TASK_SCHEMA },
  list: { title: "List Tasks", annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }, output: TASK_LIST_RESULT_SCHEMA },
  get: { title: "Get Task", annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }, output: TASK_RESULT_SCHEMA },
  modify: { title: "Modify Task", annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }, output: TASK_SCHEMA },
  annotate: { title: "Annotate Task", annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }, output: TASK_SCHEMA },
  add_dependency: { title: "Add Task Dependency", annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }, output: TASK_SCHEMA },
  remove_dependency: { title: "Remove Task Dependency", annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }, output: TASK_SCHEMA },
  claim: { title: "Claim Task", annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }, output: TASK_SCHEMA },
  release: { title: "Release Task", annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }, output: TASK_SCHEMA },
  start: { title: "Start Task", annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }, output: TASK_SCHEMA },
  stop: { title: "Stop Task", annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }, output: TASK_SCHEMA },
  submit_for_review: { title: "Submit Task for Review", annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }, output: TASK_SCHEMA },
  approve: { title: "Approve Task", annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }, output: TASK_SCHEMA },
  complete: { title: "Complete Task", annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }, output: TASK_SCHEMA },
  delete: { title: "Delete Task", annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }, output: { type: "object", properties: { uuid: { type: "string" }, status: { type: "string" }, already_deleted: { type: "boolean" } }, required: ["uuid", "status"], additionalProperties: false } },
  denotate: { title: "Remove Task Annotation", annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }, output: TASK_SCHEMA },
  agent_queue: { title: "My Claimed Tasks", annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }, output: TASK_LIST_RESULT_SCHEMA },
  review_queue: { title: "Review Queue", annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }, output: TASK_LIST_RESULT_SCHEMA },
  next: { title: "Next Actionable Tasks", annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }, output: TASK_LIST_RESULT_SCHEMA },
  blocked_tasks: { title: "Blocked Tasks", annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }, output: TASK_LIST_RESULT_SCHEMA },
  waiting: { title: "Waiting Tasks", annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }, output: TASK_LIST_RESULT_SCHEMA },
  projects: { title: "List Projects", annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }, output: STRING_LIST_RESULT("projects") },
  tags: { title: "List Tags", annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }, output: STRING_LIST_RESULT("tags") },
  count: { title: "Count Tasks", annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }, output: { type: "object", properties: { count: { type: "integer" }, filtered: { type: "boolean", description: "True when client-side filtering was applied." } }, required: ["count", "filtered"], additionalProperties: false } },
  record_decision: { title: "Record Decision", annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }, output: TASK_SCHEMA },
  overview: { title: "Board Overview", annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }, output: { type: "object", properties: { project: { type: ["string", "null"] }, pending: { type: "integer" }, blocked: { type: "integer" }, ready_for_review: { type: "integer" }, claimed: { type: "integer" }, projects: { type: "array", items: { type: "string" } }, tags: { type: "array", items: { type: "string" } } }, required: ["project", "pending", "blocked", "ready_for_review", "claimed", "projects", "tags"], additionalProperties: false } },
  doctor: { title: "Diagnose Taskwarrior Setup", annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true }, output: { type: "object", description: "Binary, sync config/connectivity, safety guards, issues, and install instructions.", additionalProperties: true } },
  setup: { title: "Generate Setup Script", annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false }, output: { type: "object", properties: { script: { type: "string" }, filename: { type: "string" }, ok: { type: "boolean" }, path: { type: "string" }, message: { type: "string" } }, additionalProperties: false } },
  auto: { title: "Auto Claim Next Task", annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }, output: { type: "object", properties: { task: { anyOf: [TASK_SCHEMA, { type: "null" }] }, action: { type: "string", enum: ["created_and_started", "claimed_and_started", "started", "none_found"] }, message: { type: "string" } }, required: ["task", "action"], additionalProperties: false } },
};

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


  type ToolDraft = Omit<ToolDef, "title" | "output" | "annotations"> & Partial<Pick<ToolDef, "title" | "output" | "annotations">>;
  const tools: ToolDraft[] = [];
    const actionableQueue = async (context: ExecContext, project?: string) => {
      const args = ["status:pending", "-BLOCKED"];
      if (project) args.push(`project:${project}`);
      const tasks = await exportTasks(config, args, { signal: context.signal }) as Task[];
      return sortTasks(tasks.filter((t) => isActionableTask(t)), "urgency", true);
    };



      tools.push({
        name: "sync",
        description:
          "Synchronize the configured Taskwarrior replica with its TaskChampion server and return {ok, output}. Use explicitly before/after external changes or to test connectivity; other tools already auto-sync unless TASK_AUTO_SYNC=0, so routine calls are unnecessary. No parameters, per-call auth, or rate limit: it uses the server process's TASKRC credentials and pool scope. Side effect: local replica and server exchange task history; no task fields are edited. Failure stops work\u2014report it instead of retrying in a loop.",
        input: objectSchema({}),
        execute: async (_input: any, context: any) =>
          text(await sync(config, { signal: context.signal })),
      });

      tools.push({
        name: "add",
        description:
          "Create one pending task in the configured TASKRC pool and return the full created task including its UUID. Use after task_list shows no duplicate; use task_auto instead to create, claim, and start in one step. Required description is the title; optional project, H/M/L priority, Taskwarrior date strings (due/scheduled/wait/until/recur), tags, blocking depends UUIDs, annotations, and actor (default agent) set initial state; udas require TASK_ALLOW_UDAS=1. Mutating and non-idempotent\u2014retries can duplicate\u2014and auto-syncs around the write; actor is an audit label, not authentication.",
        input: objectSchema(
          {
            description: { type: "string", description: "Task title." },
            project: { type: "string", description: "Exact Taskwarrior project name (dot hierarchy allowed, e.g. app.backend)." },
            priority: PRIORITY_SCHEMA,
            due: { type: "string", description: 'Due date, e.g. "tomorrow", "2026-10-15".' },
            scheduled: { type: "string", description: "Scheduled date/time in Taskwarrior syntax, e.g. tomorrow or 2026-10-15; future-scheduled tasks leave the actionable queue." },
            wait: { type: "string", description: "Wait date/time in Taskwarrior syntax; task stays hidden from actionable queues until then." },
            until: { type: "string", description: "Expiry date/time in Taskwarrior syntax; Taskwarrior deletes the task after it passes." },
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
          "List tasks from the configured TASKRC pool, returning {tasks, count, total_matching, offset, limit} with full task records. Use for filtered search/enumeration; use task_get for one known UUID, task_count for only a number, and queue tools for lifecycle subsets. Filters combine: status (default pending), exact project or project_prefix, all-tags/exclude_tags, case-insensitive search, priority, due bounds/overdue; sort defaults urgency descending, limit defaults 50 (1\u2013500), offset defaults 0. Read-only for task data, but auto-sync may refresh the local replica first; no per-call auth or rate limit.",
        input: objectSchema({
          status: STATUS_SCHEMA,
          project: { type: "string", description: "Exact Taskwarrior project name (dot hierarchy allowed, e.g. app.backend)." },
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
          sort: { type: "string", enum: ["urgency", "due", "entry", "modified", "start", "project", "description", "priority"], default: "urgency", description: "Sort field (default urgency)." },
          descending: { type: "boolean", description: "Sort direction (default depends on sort field)." },
          offset: { type: "integer", minimum: 0, description: "Result offset for pagination (default 0)." },
          limit: {
            type: "integer", minimum: 1, maximum: 500,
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
        description: "Get one full task record by UUID from the configured TASKRC pool, returning {task} with status, dates, tags, dependencies, UDAs if present, and all annotations. Use before modifying, claiming, reviewing, or completing a known task; use task_list to discover UUIDs or search. The required uuid must be the full 36-character UUID\u2014numeric IDs are replica-local and rejected\u2014and an unknown UUID errors rather than returning null. Read-only for task data, but auto-sync may refresh the local replica first; no per-call auth or rate limit.",
        input: objectSchema({ uuid: UUID_SCHEMA }, ["uuid"]),
        execute: async (input: any, context: any) =>
          text({ task: await readOne(input.uuid, context) }),
      });

      tools.push({
        name: "modify",
        description:
          "Modify one task by full UUID and return the updated full task. Use for field edits; use lifecycle tools (claim/start/submit/approve/complete/delete) for state transitions and task_annotate for notes alone. At least one change is required: description/project/priority/dates/recur, add_tags/remove_tags, depends/remove_depends UUIDs, clear fields, udas (only with TASK_ALLOW_UDAS=1; null clears), or an audit note with actor. Mutating, potentially destructive when clearing/removing values, and auto-synced; unknown UUIDs and empty changes error. Actor is an audit label, not authentication.",
        input: objectSchema(
          {
            uuid: UUID_SCHEMA,
            description: { type: "string", description: "Task title/description text." },
            project: { type: "string", description: "Exact Taskwarrior project name (dot hierarchy allowed, e.g. app.backend)." },
            priority: PRIORITY_SCHEMA,
            due: { type: "string", description: "Due date/time in Taskwarrior syntax, e.g. tomorrow or 2026-10-15." },
            scheduled: { type: "string", description: "Scheduled date/time in Taskwarrior syntax, e.g. tomorrow or 2026-10-15; future-scheduled tasks leave the actionable queue." },
            wait: { type: "string", description: "Wait date/time in Taskwarrior syntax; task stays hidden from actionable queues until then." },
            until: { type: "string", description: "Expiry date/time in Taskwarrior syntax; Taskwarrior deletes the task after it passes." },
            recur: { type: "string", description: "Recurrence period in Taskwarrior syntax, e.g. weekly or monthly; requires a due date to generate instances." },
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
        description: "Append a timestamped structured annotation '[actor] action: detail' to one task and return the updated full task. Use to record progress, blockers, evidence, or handoffs during work; use task_record_decision for decisions and task_denotate to remove a note. Required uuid is a full UUID; actor names who acted (max 80 chars, audit label not authentication), action is a short category such as progress/blocker, and detail is the free-text substance. Mutating and non-idempotent\u2014each call appends another annotation\u2014but it does not change status, tags, or queue placement; auto-syncs around the write.",
        input: objectSchema(
          {
            uuid: UUID_SCHEMA,
            actor: ACTOR_SCHEMA,
            action: { type: "string", description: "Short annotation category, e.g. progress, blocker, evidence, or handoff." },
            detail: { type: "string", description: "Free-text annotation substance recorded after '[actor] action:'." },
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
        description: "Mark one task blocked by another by adding a depends UUID, returning the updated blocked task. Use when work cannot proceed until the blocker finishes; use task_remove_dependency to undo and task_blocked_tasks to inspect blocked work. Required uuid is the blocked task; exactly one of depends_on (preferred) or legacy dependsOn is the blocking task, both full UUIDs. Mutating and idempotent for the same pair, with auto-sync; it can remove the task from actionable queues, and invalid/unknown UUIDs error. No actor, per-call auth, or rate limit.",
        input: objectSchema({ uuid: { ...UUID_SCHEMA, description: "Full UUID of the task that is blocked." }, depends_on: { ...UUID_SCHEMA, description: "Full UUID of the blocking task. Required unless legacy dependsOn is used." }, dependsOn: { ...UUID_SCHEMA, description: "Legacy alias for depends_on; pass only one of the two." } }, ["uuid"]),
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
        description: "Remove one blocking dependency from a task, returning the updated task. Use when the blocker no longer applies; use task_add_dependency to add one and task_get to verify current depends first. Required uuid is the blocked task; exactly one of depends_on (preferred) or legacy dependsOn is the blocker to remove, both full UUIDs. Mutating and idempotent if that dependency is already absent, with auto-sync; the task may become actionable again, but no status or annotation changes. Invalid/unknown UUIDs error; no actor, per-call auth, or rate limit.",
        input: objectSchema({ uuid: { ...UUID_SCHEMA, description: "Full UUID of the task that is blocked." }, depends_on: { ...UUID_SCHEMA, description: "Full UUID of the blocking task. Required unless legacy dependsOn is used." }, dependsOn: { ...UUID_SCHEMA, description: "Legacy alias for depends_on; pass only one of the two." } }, ["uuid"]),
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
          "Claim one pending task for an actor before starting work, returning the updated task with +claimed and a claim annotation. Use task_auto to pick/claim/start automatically and task_start only after claiming. Required full uuid and actor (audit label, optionally allowlisted, not authentication); force steals another actor's claim or bypasses review/non-pending guards. A drain-claimed task is never taken by force alone\u2014overrideDrainClaim:true plus a non-empty overrideReason is required and audited. Mutating, auto-synced, and same-actor re-claim appends another annotation; guard failures error without claiming.",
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
        description: "Release a claimed pending task for reassignment, returning the updated task. Use when you cannot finish; use task_stop to pause while keeping the claim, and task_submit_for_review when work is ready for review. Required full uuid and actor; optional reason is recorded in the release annotation (default 'released for reassignment'). Side effects: stops active work if started, removes +claimed, appends an audit annotation, and auto-syncs. Mutating and non-idempotent; non-pending tasks error. Actor is an audit label, not authentication, and no rate limit applies.",
        input: objectSchema(
          {
            uuid: UUID_SCHEMA,
            actor: ACTOR_SCHEMA,
            reason: { type: "string", description: "Reason recorded in the audit annotation." },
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
        description: "Mark a claimed pending task as actively being worked, returning the updated task with a start timestamp and annotation. Use immediately after task_claim (or task_auto for both); use task_stop to pause. Required full uuid and actor; force bypasses claimed/started/non-pending guards. An actively drain-claimed task requires overrideDrainClaim:true plus a non-empty overrideReason\u2014force alone is rejected\u2014and the override is audited. Mutating and auto-synced; already-started or unclaimed tasks error without force. Actor is an audit label, not authentication.",
        input: objectSchema(
          {
            uuid: UUID_SCHEMA,
            actor: ACTOR_SCHEMA,
            force: { type: "boolean", description: "Bypass the lifecycle guard for this transition; use only deliberately, as the bypass is annotated where the tool records one." },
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
        description: "Stop active work on a pending task without completing or releasing it, returning the updated task. Use for a pause/handoff checkpoint; use task_release to give up the claim and task_complete only for verified finished work. Required full uuid and actor; optional note explains the pause (default 'work paused'), and force allows stopping a non-pending or not-started task. Side effects: clears the start timestamp if present, keeps +claimed, appends an audit annotation, and auto-syncs. Mutating and non-idempotent; not-started tasks error without force.",
        input: objectSchema(
          {
            uuid: UUID_SCHEMA,
            actor: ACTOR_SCHEMA,
            note: { type: "string", description: "Optional note recorded as an audit annotation." },
            force: { type: "boolean", description: "Bypass the lifecycle guard for this transition; use only deliberately, as the bypass is annotated where the tool records one." },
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
          "Submit a worked pending task for review, returning the updated task tagged +ready-for-review. Use when implementation is done but approval should precede completion; use task_complete only after approval and task_release if abandoning unfinished work. Required full uuid, actor, and evidence (tests, PR, or acceptance proof); optional reviewer is recorded in the annotation only, not assigned or notified. Side effects: stops active work, removes +claimed, appends evidence, and auto-syncs; it does not complete the task. Mutating and non-idempotent; non-pending tasks error.",
        input: objectSchema(
          {
            uuid: UUID_SCHEMA,
            actor: ACTOR_SCHEMA,
            evidence: { type: "string", description: "Proof of completed work: tests run, PR/commit links, or acceptance results." },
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
        description: "Approve one pending ready-for-review task, returning the updated task tagged +approved. Use after reviewing the evidence from task_submit_for_review; use task_complete next to finish it, or task_annotate/task_claim to send it back for more work. Required full uuid and actor; optional note records the review outcome (default 'review passed'), and force approves without +ready-for-review or on a non-pending task. Side effects: removes review tags, adds +approved, appends an audit annotation, and auto-syncs. Mutating and non-idempotent; unsubmitted tasks error without force.",
        input: objectSchema(
          {
            uuid: UUID_SCHEMA,
            actor: ACTOR_SCHEMA,
            note: { type: "string", description: "Optional note recorded as an audit annotation." },
            force: { type: "boolean", description: "Bypass the lifecycle guard for this transition; use only deliberately, as the bypass is annotated where the tool records one." },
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
          "Complete one approved pending task (Taskwarrior done), returning the completed full task. Use only after work and acceptance checks are verified; use task_submit_for_review first when human review is required and task_delete for mistaken/obsolete tasks. Required full uuid and actor; optional note is recorded before completion. Without +approved it errors unless force:true is paired with a non-empty note explaining the bypass. Mutating, terminal for the pending lifecycle, non-idempotent, and auto-synced; actor is an audit label, not authentication.",
        input: objectSchema(
          {
            uuid: UUID_SCHEMA,
            actor: ACTOR_SCHEMA,
            note: { type: "string", description: "Optional note recorded as an audit annotation." },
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
          "Soft-delete one mistaken or obsolete task, returning {uuid, status:'deleted'} (already_deleted:true if repeated). Use instead of task_complete for work that should not count as done; there is no hard purge and no undelete tool. Required full uuid, actor, and non-empty reason, which is annotated before deletion for audit; force is required for statuses other than pending/waiting. Destructive and auto-synced, though Taskwarrior retains the deleted record; unknown UUIDs error. Actor is an audit label, not authentication, and no rate limit applies.",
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
          "Remove exactly one annotation from a task by its exact annotation text, returning the updated full task. Use to correct a mistaken note; use task_get first to copy the text verbatim and task_annotate to add notes. Required full uuid, actor, and annotation (exact, non-empty); optional note adds a separate audit annotation after removal. Destructive and auto-synced: zero matches or multiple identical matches error and remove nothing, so ambiguity must be resolved first. Actor is an audit label, not authentication.",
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
          "List pending tasks currently claimed by one actor, returning {tasks, count, total_matching} sorted as stored by the pool export. Use to resume your own claimed work; use task_next for unclaimed actionable tasks and task_review_queue for submitted work. Required actor must match the latest '[actor] claimed:' annotation (audit label, optionally allowlisted); limit defaults 50 and is clamped to 1\u2013500. Excludes ready-for-review/review/approved tasks. Read-only for task data, but auto-sync may refresh the local replica first; scope is the configured TASKRC pool.",
        input: objectSchema({
          actor: ACTOR_SCHEMA,
          limit: {
            type: "integer", minimum: 1, maximum: 500, description: "Max tasks (default 50, max 500)." },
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
        description: "List pending tasks awaiting review (+ready-for-review), returning {tasks, count, total_matching}. Use as a reviewer's inbox before task_get/task_approve; use task_agent_queue for claimed work and task_next for unclaimed actionable work. The only parameter, limit, defaults to 50 and is clamped to 1\u2013500; there is no project or reviewer filter, so filter the returned records client-side if needed. Read-only for task data, but auto-sync may refresh the local replica first; scope is the whole configured TASKRC pool, with no per-call auth or rate limit.",
        input: objectSchema({
          limit: {
            type: "integer", minimum: 1, maximum: 500, description: "Max tasks (default 50, max 500)." },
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
          "List the read-only actionable queue, returning {tasks, count, total_matching} sorted by urgency. Use to choose work without claiming it; use task_auto to claim/start the top task and task_list for arbitrary filters. Optional project restricts to one exact project; limit defaults 20 and is clamped to 1\u2013500. Includes only pending tasks that are unstarted, unblocked, not future scheduled/waiting, and not tagged noauto/drain-failed/drain-claimed/blocked/review/approved; claimed-by-others tasks can still appear, so check claim annotations. Auto-sync may refresh the replica first.",
        input: objectSchema({
          project: { type: "string", description: "Exact Taskwarrior project name (dot hierarchy allowed, e.g. app.backend)." },
          limit: {
            type: "integer", minimum: 1, maximum: 500, description: "Max tasks (default 20, max 500)." },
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
        description: "List pending blocked tasks, returning {tasks, count, total_matching}. Use to find work stalled on dependencies; use task_get to see each task's depends UUIDs and task_remove_dependency when a blocker clears. The only parameter, limit, defaults to 50 and is clamped to 1\u2013500; there is no project filter. Matches Taskwarrior's BLOCKED virtual tag or a literal blocked tag within the configured TASKRC pool. Read-only for task data, but auto-sync may refresh the local replica first; no per-call auth or rate limit applies.",
        input: objectSchema({
          limit: {
            type: "integer", minimum: 1, maximum: 500, description: "Max tasks (default 50, max 500)." },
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
        description: "List waiting tasks hidden until their wait date, returning {tasks, count, total_matching} sorted by wait date. Use to audit deferred work; use task_list with status waiting for richer filters and task_modify to change a wait date. Optional project restricts to one exact project; limit defaults 50 and is clamped to 1\u2013500. Scope is the configured TASKRC pool. Read-only for task data, but auto-sync may refresh the local replica first; waiting tasks are excluded from task_next/task_auto until due. No per-call auth or rate limit.",
        input: objectSchema({
          project: { type: "string", description: "Exact Taskwarrior project name (dot hierarchy allowed, e.g. app.backend)." },
          limit: {
            type: "integer", minimum: 1, maximum: 500, description: "Max tasks (default 50, max 500)." },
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
        description: "List project names present in the configured TASKRC pool, returning {projects:[...]}. Use to pick exact project values for task_list, task_add, task_next, or task_overview; use task_tags for tag names and task_count/task_list for per-project totals, which this tool does not return. No parameters, filters, per-call auth, or rate limit; scope is the server process's Taskwarrior profile, not a user/workspace argument. Read-only for task data, but auto-sync may refresh the local replica first, so newly synced projects can appear.",
        input: objectSchema({}),
        execute: async (_input: any, context: any) => {
          await maybeSyncBefore(context);
          const output = await runTask(config, ["projects"], { signal: context.signal });
          return text({ projects: parseListing(output) });
        },
      });

      tools.push({
        name: "tags",
        description: "List tag names present in the configured TASKRC pool, returning {tags:[...]}. Use to pick exact tags for task_list/task_count filters or task_add; use task_projects for project names. No parameters, counts, per-call auth, or rate limit; lifecycle tags use hyphenated spellings such as ready-for-review, though underscore inputs are normalized by tag-accepting tools. Scope is the server process's Taskwarrior profile, not a user/workspace argument. Read-only for task data, but auto-sync may refresh the local replica first.",
        input: objectSchema({}),
        execute: async (_input: any, context: any) => {
          await maybeSyncBefore(context);
          const output = await runTask(config, ["tags"], { signal: context.signal });
          return text({ tags: parseListing(output) });
        },
      });

      tools.push({
        name: "count",
        description: "Count tasks matching filters in the configured TASKRC pool, returning {count, filtered}. Use for totals without fetching records; use task_list when task bodies are needed and task_overview for the standard queue counts. Filters combine: status (default pending), exact project, all-tags/exclude_tags, case-insensitive search, priority, due bounds, and overdue; filtered:true means client-side filtering was needed for tag/search/priority/date criteria. Read-only for task data, but auto-sync may refresh the local replica first; no pagination, per-call auth, or rate limit.",
        input: objectSchema({
          status: STATUS_SCHEMA,
          project: { type: "string", description: "Exact Taskwarrior project name (dot hierarchy allowed, e.g. app.backend)." },
          tags: TAG_LIST_SCHEMA,
          exclude_tags: { type: "array", items: { type: "string", pattern: "^[A-Za-z0-9_-]+$", minLength: 1, maxLength: 64 }, maxItems: 50, description: "Exclude tasks carrying any of these tags." },
          search: { type: "string", description: "Case-insensitive substring match against description/annotations (client-side)." },
          priority: PRIORITY_SCHEMA,
          due_before: { type: "string", description: "Only tasks due on/before this Taskwarrior date/timestamp." },
          due_after: { type: "string", description: "Only tasks due on/after this Taskwarrior date/timestamp." },
          overdue: { type: "boolean", description: "Only pending tasks whose due date is in the past." },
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
          "Record a durable decision either as an annotation on an existing task or as a new open +decision task, returning the full task. Use for decisions future agents must find; use task_annotate for ordinary progress notes. Required non-empty decision text; pass taskUuid to annotate that task, or omit it and pass title (created as 'DECISION: <title>') with optional project/tags. Actor defaults to agent and is an audit label, not authentication. Mutating, non-idempotent, and auto-synced; missing both taskUuid and title errors.",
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
          project: { type: "string", description: "Exact Taskwarrior project name (dot hierarchy allowed, e.g. app.backend)." },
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
          "Return a board overview of the configured TASKRC pool: {project, pending, blocked, ready_for_review, claimed, projects, tags}. Use as the session-start orientation call; use task_list/task_count for filtered detail and queue tools to act on a category. Optional project scopes the four counts to one exact project, while projects/tags always list the whole pool; counts cover pending tasks only and are not per-user/workspace. Read-only for task data, but auto-sync may refresh the local replica first; no per-call auth or rate limit.",
        input: objectSchema({ project: { type: "string", description: "Optional exact project scoping the four counts; projects/tags listings remain pool-wide." } }),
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
          "Diagnose the local Taskwarrior setup, returning binary, sync-config/connectivity, safety-guard, issue, and install-instruction details. Use first when tools fail or on a new host; use task_setup to generate an install/config script and task_sync to test sync alone. Optional syncMode (none default, local, or remote) selects which setup instructions are included; it does not install or configure anything. Read-only for task data and files, but it runs the local task binary and may contact the configured sync server; secrets are checked for presence, not returned.",
        input: objectSchema({
          syncMode: { type: "string", enum: ["none", "local", "remote"], default: "none", description: "Include setup instructions for local or remote TaskChampion sync server." },
        }),
        execute: async (input: any, _context: any) =>
          text(await doctor(config, { syncMode: input.syncMode ?? "none" })),
      });

      tools.push({
        name: "setup",
        description:
          "Generate a platform-specific shell script to install Taskwarrior and optionally configure TaskChampion sync, returning {script, filename} or, with write:true, {ok, path, message}. Use for bootstrap; use task_doctor to diagnose an existing setup. syncMode none/local/remote (default none) controls sync setup; remote uses syncServerUrl, local uses syncPort/listenHost/dataDir/serviceName, and clientId/encryptionSecret are embedded only if supplied\u2014otherwise placeholders\u2014so treat output as sensitive. It never executes the script; write:true creates an executable file inside the current directory only, refusing overwrite unless overwrite:true.",
        input: objectSchema({
          syncMode: {
            type: "string",
            enum: ["none", "local", "remote"],
            default: "none",
            description: "TaskChampion sync setup mode: local installs/configures a local taskchampion-sync-server on this machine; remote configures taskrc for an existing remote server; none installs Taskwarrior only.",
          },
          syncServerUrl: { type: "string", description: "Remote TaskChampion sync server URL (remote mode). Example: http://127.0.0.1:10222 or https://sync.example.com" },
          syncPort: { type: "integer", minimum: 1, maximum: 65535, description: "Local sync server listen port (local mode, default 10222)." },
          listenHost: { type: "string", description: "Local sync server listen host (local mode, default 127.0.0.1)." },
          dataDir: { type: "string", description: "Local sync server data directory (local mode)." },
          clientId: { type: "string", description: "TaskChampion client_id to write into taskrc (optional; placeholder used if omitted)." },
          encryptionSecret: { type: "string", description: "TaskChampion encryption_secret to write into taskrc (optional; placeholder used if omitted). Treat as sensitive." },
          taskrcPath: { type: "string", description: "Taskrc path to configure (default $HOME/.taskrc in generated script)." },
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
          "Sync, then claim and start either the next actionable task or a newly created task, returning {task, action} (created_and_started, claimed_and_started, started, or none_found with task:null). Use for one-step session start; use task_next to preview without claiming and granular claim/start tools for a chosen UUID. Optional actor (default agent), project, priority, and tags apply to queue selection/creation; supplying description switches to create mode instead of picking from the queue, and force bypasses claim/start guards. Mutating and non-idempotent, with claim/start annotations and auto-sync; check action before assuming work was assigned.",
        input: objectSchema({
          actor: ACTOR_SCHEMA,
          description: {
            type: "string",
            description: "If provided, create a new task with this description instead of picking from queue.",
          },
          project: { type: "string", description: "Exact Taskwarrior project name (dot hierarchy allowed, e.g. app.backend)." },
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

  for (const tool of tools) {
    const meta = TOOL_META[tool.name];
    if (!meta) throw new Error(`Missing TOOL_META for ${tool.name}`);
    tool.title = meta.title;
    tool.output = meta.output;
    tool.annotations = { title: meta.title, ...meta.annotations };
  }
  const mutations = new Set(["add", "modify", "annotate", "add_dependency", "remove_dependency", "claim", "release", "start", "stop", "submit_for_review", "approve", "complete", "delete", "denotate", "record_decision", "auto"]);
  for (const tool of tools) {
    if (!mutations.has(tool.name)) continue;
    const execute = tool.execute;
    tool.execute = async (input, context) => {
      const id = input.uuid ?? input.taskUuid;
      if (id) assertUuid(id);
      return withTaskLock(config, id ?? "mcp-create", () => execute(input, context));
    };
  }
  return tools as ToolDef[];
}
