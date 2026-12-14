/**
 * Core TaskChampion/Taskwarrior helpers for the Taskwarrior MCP server.
 *
 * The server invokes the local `task` binary, using the selected user's
 * Taskwarrior profile and sync configuration.
 *
 * Live-pool reality (verified 2026-10-07):
 * - No custom UDAs are defined on the shared pool. UDA-style writes such as
 *   `task <uuid> modify assigned_agent:X` are silently reinterpreted as
 *   description text, so this module refuses UDA writes by default.
 * - Lifecycle is tracked with tags + annotations (hyphenated, e.g.
 *   `ready-for-review`, `agent-created`). Hyphenated tags misbehave in CLI
 *   filter expressions, so tag filtering is done client-side after `export`.
 *
 * Plain JavaScript (no dependencies) so it can be unit-tested directly with
 * `node --test` and imported from the TypeScript MCP adapter.
 */

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { hostname as osHostname } from "node:os";
import { isIP } from "node:net";

export const DEFAULT_TASK_BIN = "/opt/homebrew/bin/task";
export const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export const TAG_RE = /^[A-Za-z0-9_-]+$/;
export const PRIORITIES = new Set(["H", "M", "L"]);
const TASK_OUTPUT_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Underscore-safe spellings (used by the Phase 6 MCP policy wrapper) mapped
 * to the hyphenated canonical tags stored in the live shared pool.
 */
export const TAG_CANONICAL = new Map([
  ["ready_for_review", "ready-for-review"],
  ["agent_created", "agent-created"],
  ["agent_owned", "agent-owned"],
  ["human_review", "human-review"],
  ["technical_debt", "technical-debt"],
  ["in_review", "in-review"],
  ["phase6_validation", "phase6-validation"],
]);

/** Homebrew path when it exists (macOS); otherwise `task` resolved from PATH. */
function defaultTaskBin() {
  return existsSync(DEFAULT_TASK_BIN) ? DEFAULT_TASK_BIN : "task";
}

/** Resolve the Taskwarrior executable and profile from options or environment. */
export function resolveConfig(options = {}) {
  const bin = options.taskBin ?? process.env.TASK_BIN ?? defaultTaskBin();
  const taskrc = options.taskrc ?? process.env.TASKRC ?? undefined;
  const autoSync = options.autoSync ?? (process.env.TASK_AUTO_SYNC !== "0");
  const allowUdas = options.allowUdas ?? (process.env.TASK_ALLOW_UDAS === "1");
  const writerHost = options.writerHost ?? process.env.TASK_WRITER_HOST ?? undefined;
  const allowedActorsRaw = options.allowedActors ?? process.env.TASK_ALLOWED_ACTORS ?? undefined;
  const requireActor = options.requireActor ?? (process.env.TASK_REQUIRE_ACTOR === "1");
  const globalMutationLock = options.globalMutationLock ?? (process.env.TASK_GLOBAL_MUTATION_LOCK !== "0");
  if (typeof bin !== "string" || !bin.trim()) {
    throw new Error("Invalid Taskwarrior MCP configuration: TASK_BIN must be a non-empty path");
  }
  if (taskrc !== undefined && (typeof taskrc !== "string" || !taskrc.trim())) {
    throw new Error("Invalid Taskwarrior MCP configuration: TASKRC must be a non-empty path");
  }
  if (typeof autoSync !== "boolean") {
    throw new Error("Invalid Taskwarrior MCP configuration: autoSync must be a boolean");
  }
  if (typeof allowUdas !== "boolean") {
    throw new Error("Invalid Taskwarrior MCP configuration: allowUdas must be a boolean");
  }
  if (writerHost !== undefined && (typeof writerHost !== "string" || !writerHost.trim())) {
    throw new Error("Invalid Taskwarrior MCP configuration: TASK_WRITER_HOST must be a non-empty hostname");
  }
  if (allowedActorsRaw !== undefined && typeof allowedActorsRaw !== "string") {
    throw new Error("Invalid Taskwarrior MCP configuration: TASK_ALLOWED_ACTORS must be a comma-separated string");
  }
  if (typeof requireActor !== "boolean") {
    throw new Error("Invalid Taskwarrior MCP configuration: requireActor must be a boolean");
  }
  if (typeof globalMutationLock !== "boolean") {
    throw new Error("Invalid Taskwarrior MCP configuration: globalMutationLock must be a boolean");
  }
  const allowedActors = typeof allowedActorsRaw === "string"
    ? allowedActorsRaw.split(",").map((s) => s.trim()).filter(Boolean)
    : [];
  return { bin, taskrc, autoSync, allowUdas, writerHost, allowedActors, requireActor, globalMutationLock };
}

function taskEnv(config) {
  if (!config.taskrc) return undefined;
  return { ...process.env, TASKRC: config.taskrc };
}

/** Run the task binary and return trimmed stdout. Rejects with stderr context. */
export function runTask(config, args, { signal } = {}) {
  return new Promise((resolve, reject) => {
    execFile(
      config.bin,
      args,
      {
        encoding: "utf8",
        env: taskEnv(config),
        signal,
        maxBuffer: TASK_OUTPUT_MAX_BUFFER,
      },
      (error, stdout, stderr) => {
        if (error) {
          const detail = error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
            ? `Taskwarrior output exceeded the ${TASK_OUTPUT_MAX_BUFFER / (1024 * 1024)} MiB limit; narrow the query or reduce exported data.`
            : (stderr || error.message || "").trim();
          reject(
            new Error(`Taskwarrior operation failed: ${detail}`),
          );
          return;
        }
        resolve((stdout || "").trim());
      },
    );
  });
}

/**
 * Sync with the TaskChampion server.
 * Per agent rules a sync failure must stop the operation, not retry in a loop.
 */
export async function sync(config, { signal } = {}) {
  try {
    const output = await runTask(config, ["sync"], { signal });
    return { ok: true, output };
  } catch (error) {
    throw new Error(
      `TaskChampion sync failed; report and stop, do not retry in a loop: ${error.message}`,
    );
  }
}

/**
 * Export tasks as parsed JSON. filterArgs are CLI-safe filters only.
 * Uses rc.json.array=off for NDJSON output — faster to parse for large lists.
 */
export async function exportTasks(config, filterArgs = [], { signal } = {}) {
  const output = await runTask(config, ["rc.json.array=off", ...filterArgs, "export"], { signal });
  if (!output) return [];
  const tasks = [];
  for (const line of output.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      tasks.push(JSON.parse(trimmed));
    } catch {
      throw new Error(`Failed to parse 'task export' NDJSON line: ${trimmed.slice(0, 120)}`);
    }
  }
  return tasks;
}

/** Fetch exactly one task by full UUID. */
export async function getTask(config, uuid, { signal } = {}) {
  assertUuid(uuid);
  const tasks = await exportTasks(config, [uuid], { signal });
  if (tasks.length !== 1) {
    throw new Error(`Expected one task for UUID ${uuid}, found ${tasks.length}`);
  }
  return tasks[0];
}

/** Count tasks matching CLI-safe filters. Much faster than export for counts. */
export async function countTasks(config, filterArgs = [], { signal } = {}) {
  const output = await runTask(config, [...filterArgs, "count"], { signal });
  const n = parseInt(output.trim(), 10);
  if (Number.isNaN(n)) {
    throw new Error(`Failed to parse 'task count' output: ${output}`);
  }
  return n;
}

export function assertUuid(uuid) {
  if (typeof uuid !== "string" || !UUID_RE.test(uuid)) {
    throw new Error(
      `Task operations require a full UUID (got ${JSON.stringify(uuid)}). Resolve short IDs to UUIDs first; numeric IDs are replica-local.`,
    );
  }
}

export function assertActor(actor) {
  if (typeof actor !== "string" || actor.trim().length < 1 || actor.length > 80) {
    throw new Error("actor must be a non-empty string (max 80 chars)");
  }
}

export function assertWriterHost(config = {}) {
  const expected = config.writerHost ?? process.env.TASK_WRITER_HOST;
  if (!expected) return;
  const actual = config.hostname ?? osHostname();
  if (!actual) return;
  if (String(actual).toLowerCase() !== String(expected).toLowerCase()) {
    throw new Error(`This command must run on the designated writer host (${expected}); current host is ${actual}. Set TASK_WRITER_HOST to override.`);
  }
}

export function assertAllowedActor(actor, config = {}) {
  const requireActor = config.requireActor ?? (process.env.TASK_REQUIRE_ACTOR === "1");
  const raw = config.allowedActors ?? process.env.TASK_ALLOWED_ACTORS;
  const allowed = Array.isArray(raw)
    ? raw.map((s) => String(s).trim()).filter(Boolean)
    : (typeof raw === "string" ? raw.split(",").map((s) => s.trim()).filter(Boolean) : []);
  if (actor === undefined || actor === null || (typeof actor === "string" && actor.trim() === "")) {
    if (requireActor) throw new Error("actor is required (TASK_REQUIRE_ACTOR=1)");
    if (actor === undefined || actor === null) return;
    throw new Error("actor must be a non-empty string (max 80 chars)");
  }
  assertActor(actor);
  const normalized = String(actor).trim().toLowerCase();
  if (requireActor && normalized === "agent") {
    throw new Error("An explicit actor is required by configuration (TASK_REQUIRE_ACTOR=1 / requireActor)");
  }
  if (allowed.length === 0) return;
  if (!allowed.some((a) => a.toLowerCase() === normalized)) {
    throw new Error(`Actor ${JSON.stringify(String(actor))} is not in TASK_ALLOWED_ACTORS`);
  }
}

/** Normalize underscore-safe lifecycle spellings to live-pool hyphenated tags. */
export function normalizeTag(tag) {
  if (typeof tag !== "string" || !TAG_RE.test(tag)) {
    throw new Error(
      `Invalid tag ${JSON.stringify(tag)}: use letters, digits, '-' or '_' only`,
    );
  }
  return TAG_CANONICAL.get(tag) ?? tag;
}

export function normalizeTags(tags = []) {
  if (!Array.isArray(tags)) throw new Error("tags must be an array");
  return tags.map(normalizeTag);
}

/** Structured audit annotation: `[actor] action: detail`. */
export function formatAnnotation(actor, action, detail) {
  assertActor(actor);
  if (typeof action !== "string" || action.trim().length === 0) {
    throw new Error("annotation action must be a non-empty string");
  }
  if (typeof detail !== "string" || detail.trim().length === 0) {
    throw new Error("annotation detail must be a non-empty string");
  }
  return `[${actor}] ${action}: ${detail}`;
}

/** Stored tags normalized to canonical form (defensive: accepts either spelling). */
function canonicalTags(task) {
  const tags = Array.isArray(task.tags) ? task.tags : [];
  return tags.map((t) => {
    try {
      return normalizeTag(t);
    } catch {
      return t;
    }
  });
}

export function hasTag(task, tag) {
  const canonical = normalizeTag(tag);
  return canonicalTags(task).includes(canonical);
}

/**
 * Client-side tag filtering. Required because hyphenated tags (e.g.
 * `+ready-for-review`) are mis-parsed in CLI filter expressions: the CLI
 * returned 262 tasks where only 44 actually carried the tag.
 */
export function applyTagFilter(tasks, includeTags = [], excludeTags = []) {
  const include = normalizeTags(includeTags);
  const exclude = normalizeTags(excludeTags);
  return tasks.filter((task) => {
    const tags = canonicalTags(task);
    if (!include.every((t) => tags.includes(t))) return false;
    if (exclude.some((t) => tags.includes(t))) return false;
    return true;
  });
}

function parseTwTimestamp(value) {
  if (typeof value !== "string" || !value) return undefined;
  // Taskwarrior export format: 20260410T120000Z
  const m = value.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
  if (!m) {
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? undefined : d;
  }
  return new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]));
}

function compareTwTimestamp(value, bound, direction) {
  const left = parseTwTimestamp(value);
  const right = parseTwTimestamp(bound) ?? (typeof bound === "string" ? new Date(bound) : undefined);
  if (!left || !right || Number.isNaN(right.getTime())) return true;
  return direction === "before" ? left <= right : left >= right;
}

/** Apply structured client-side filters that are awkward/unsafe as raw CLI filters. */
export function applyTaskFilters(tasks, input = {}) {
  let out = Array.isArray(tasks) ? tasks : [];
  if (input.status && input.status !== "all") out = out.filter((t) => t.status === input.status);
  out = applyTagFilter(out, input.tags ?? [], input.exclude_tags ?? []);
  if (input.project) out = out.filter((t) => t.project === input.project);
  if (input.search) {
    const needle = String(input.search).toLowerCase();
    out = out.filter((t) => String(t.description ?? "").toLowerCase().includes(needle) ||
      (Array.isArray(t.annotations) && t.annotations.some((a) => String(a?.description ?? "").toLowerCase().includes(needle))));
  }
  if (input.priority) out = out.filter((t) => t.priority === input.priority);
  if (input.project_prefix) out = out.filter((t) => String(t.project ?? "").startsWith(String(input.project_prefix)));
  if (input.due_before) out = out.filter((t) => t.due && compareTwTimestamp(t.due, input.due_before, "before"));
  if (input.due_after) out = out.filter((t) => t.due && compareTwTimestamp(t.due, input.due_after, "after"));
  if (input.overdue === true) {
    const now = new Date();
    out = out.filter((t) => {
      const due = parseTwTimestamp(t.due);
      return !!due && due < now && t.status === "pending";
    });
  }
  if (input.waiting === true) out = out.filter((t) => t.status === "waiting" || (!!t.wait && parseTwTimestamp(t.wait) > new Date()));
  return out;
}

export function sortTasks(tasks, sortBy = "urgency", descending) {
  const desc = descending ?? (sortBy === "urgency" || sortBy === "modified" || sortBy === "entry");
  const dir = desc ? -1 : 1;
  const key = (t) => {
    switch (sortBy) {
      case "urgency": return Number(t.urgency ?? 0);
      case "due": return parseTwTimestamp(t.due)?.getTime() ?? Number.MAX_SAFE_INTEGER;
      case "entry": return parseTwTimestamp(t.entry)?.getTime() ?? 0;
      case "modified": return parseTwTimestamp(t.modified)?.getTime() ?? 0;
      case "start": return parseTwTimestamp(t.start)?.getTime() ?? 0;
      case "project": return String(t.project ?? "");
      case "description": return String(t.description ?? "").toLowerCase();
      case "priority": return ({ H: 3, M: 2, L: 1 }[t.priority] ?? 0);
      default: return Number(t.urgency ?? 0);
    }
  };
  return [...tasks].sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    if (ka < kb) return -1 * dir;
    if (ka > kb) return 1 * dir;
    return String(a.uuid ?? "").localeCompare(String(b.uuid ?? ""));
  });
}

function isFutureTimestamp(value, now = new Date()) {
  const d = parseTwTimestamp(value);
  return !!d && d.getTime() > now.getTime();
}

export function isActionableTask(task, now = new Date()) {
  if (task.status !== "pending") return false;
  if (task.start) return false;
  if (Array.isArray(task.depends) && task.depends.length > 0) return false;
  if (task.scheduled && isFutureTimestamp(task.scheduled, now)) return false;
  if (task.wait && isFutureTimestamp(task.wait, now)) return false;
  const blocked = ["noauto", "drain-failed", "drain-claimed", "blocked", "ready-for-review", "review", "approved"];
  return !blocked.some((tag) => hasTag(task, tag));
}

/** Find the actor of the most recent `[actor] claimed:` annotation, if any. */
export function lastClaimActor(task) {
  const annotations = Array.isArray(task.annotations)
    ? task.annotations
    : [];
  for (let i = annotations.length - 1; i >= 0; i--) {
    const match = /^\[(.+?)\]\s+claimed:/.exec(
      annotations[i]?.description || "",
    );
    if (match) return match[1];
  }
  return undefined;
}

function tagsOf(task) {
  return canonicalTags(task);
}

/** Lifecycle transitions only make sense on pending tasks. */
export function assertActionable(task, { force = false } = {}) {
  if (!force && task.status !== "pending") {
    throw new Error(
      `Task status is ${JSON.stringify(task.status)}, not pending; lifecycle transitions require a pending task (or retry with force:true)`,
    );
  }
}

/** True when a shell drain worker owns the task (host-local drain protocol). */
export function isDrainClaimed(task) {
  return hasTag(task, "drain-claimed");
}

/**
 * Require an explicit, auditable administrative override before touching a
 * task owned by an active drain worker. `force:true` alone is NOT enough:
 * callers must pass overrideDrainClaim:true plus a non-empty overrideReason
 * (recorded in an annotation by the tool layer). Throws otherwise.
 */
export function requireDrainOverride(task, { force = false, overrideDrainClaim = false, overrideReason = "" } = {}) {
  if (!isDrainClaimed(task)) return;
  if (overrideDrainClaim === true) {
    if (typeof overrideReason !== "string" || overrideReason.trim().length === 0) {
      throw new Error(
        "Overriding an active drain claim requires a non-empty overrideReason (recorded for audit).",
      );
    }
    return;
  }
  if (force === true) {
    throw new Error(
      "Task is owned by an active drain worker (drain-claimed); force:true cannot take it over. Retry with overrideDrainClaim:true plus an overrideReason for an auditable administrative recovery.",
    );
  }
  throw new Error("Task is already in review and cannot be claimed");
}

/** Guard for claim_task. Throws on violation unless force is set. */
export function claimGuard(task, actor, { force = false, overrideDrainClaim = false, overrideReason = "" } = {}) {
  assertActionable(task, { force });
  if (isDrainClaimed(task)) {
    requireDrainOverride(task, { force, overrideDrainClaim, overrideReason });
  } else if (!force && (hasTag(task, "ready-for-review") || hasTag(task, "review"))) {
    throw new Error("Task is already in review and cannot be claimed");
  }
  if (tagsOf(task).includes("claimed") && !force) {
    const holder = lastClaimActor(task);
    if (holder && holder !== actor) {
      throw new Error(`Task is already claimed by ${holder}; release it first or retry with force:true`);
    }
    // Same actor re-claiming is allowed (idempotent)
  }
}

/** Guard for start. Taskwarrior tracks active work via the `start` field. */
export function startGuard(task, { force = false, overrideDrainClaim = false, overrideReason = "" } = {}) {
  assertActionable(task, { force });
  if (!force && !hasTag(task, "claimed") && !isDrainClaimed(task)) {
    throw new Error("Task must be claimed before starting work (use task_claim first, or retry with force:true)");
  }
  if (isDrainClaimed(task) && task.start && !overrideDrainClaim) {
    if (force === true) {
      throw new Error(
        "Task is actively worked by a drain worker (drain-claimed + started); force:true cannot take it over. Retry with overrideDrainClaim:true plus an overrideReason for an auditable administrative recovery.",
      );
    }
    throw new Error("Task is already started; stop it first or retry with force:true");
  }
  if (task.start && !force) {
    throw new Error("Task is already started; stop it first or retry with force:true");
  }
}

/** Guard for complete_task. */
export function completeGuard(task, { force = false } = {}) {
  assertActionable(task, { force });
  if (!force && !hasTag(task, "approved")) {
    throw new Error(
      "Task completion requires +approved (use approve first); or retry with force:true and a note",
    );
  }
}

/** Guard for approve. */
export function approveGuard(task, { force = false } = {}) {
  assertActionable(task, { force });
  if (!force && !hasTag(task, "ready-for-review")) {
    throw new Error(
      "Only tasks tagged ready-for-review can be approved; submit for review first or retry with force:true",
    );
  }
}

const MUTABLE_DATE_FIELDS = new Set([
  "due",
  "scheduled",
  "wait",
  "until",
  "recur",
]);
const CLEARABLE_FIELDS = new Set(["project", "priority", "due", "scheduled", "wait", "until", "recur", "depends"]);
const UDA_KEY_RE = /^[A-Za-z][A-Za-z0-9_.-]*$/;

function assertDateField(name, value) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${name} must be a non-empty date string (e.g. "tomorrow", "2026-10-15")`);
  }
}

function normalizeClearFields(clear = []) {
  if (!Array.isArray(clear)) throw new Error("clear must be an array of field names");
  for (const field of clear) {
    if (!CLEARABLE_FIELDS.has(field)) {
      throw new Error(`Cannot clear ${JSON.stringify(field)}; allowed: ${[...CLEARABLE_FIELDS].join(", ")}`);
    }
  }
  return clear;
}

/**
 * Build `task add`/`task modify` set args from structured input.
 * Rejects UDA-style fields by default: the shared pool defines no custom UDAs
 * and the CLI would silently rewrite the description instead of failing.
 */
export function buildSetArgs(input = {}, { allowUdas = false } = {}) {
  const args = [];
  const clear = normalizeClearFields(input.clear || []);
  const clearSet = new Set(clear);

  if (input.project !== undefined) {
    if (typeof input.project !== "string" || input.project.length === 0) {
      throw new Error("project must be a non-empty string");
    }
    args.push(`project:${input.project}`);
  } else if (clearSet.has("project")) {
    args.push("project:");
  }

  if (input.priority !== undefined) {
    if (!PRIORITIES.has(input.priority)) {
      throw new Error('priority must be one of "H", "M", "L"');
    }
    args.push(`priority:${input.priority}`);
  } else if (clearSet.has("priority")) {
    args.push("priority:");
  }

  for (const field of MUTABLE_DATE_FIELDS) {
    if (input[field] !== undefined) {
      assertDateField(field, input[field]);
      args.push(`${field}:${input[field]}`);
    } else if (clearSet.has(field)) {
      args.push(`${field}:`);
    }
  }

  for (const tag of normalizeTags(input.tags || [])) args.push(`+${tag}`);

  if (input.depends !== undefined) {
    const deps = Array.isArray(input.depends) ? input.depends : [input.depends];
    for (const dep of deps) {
      assertUuid(dep);
      args.push(`depends:${dep}`);
    }
  }
  if (input.remove_depends !== undefined) {
    const deps = Array.isArray(input.remove_depends) ? input.remove_depends : [input.remove_depends];
    for (const dep of deps) {
      assertUuid(dep);
      args.push(`depends:-${dep}`);
    }
  }
  if (clearSet.has("depends")) {
    args.push("depends:");
  }

  if (input.udas !== undefined) {
    if (!allowUdas) {
      throw new Error(
        "Custom UDAs are not defined on the shared TaskChampion pool and CLI writes would corrupt the description. " +
          "Omit `udas`, or point the server at a profile that defines them (TASKRC) with TASK_ALLOW_UDAS=1.",
      );
    }
    if (!input.udas || typeof input.udas !== "object" || Array.isArray(input.udas)) {
      throw new Error("udas must be an object mapping UDA names to scalar values");
    }
    for (const [key, value] of Object.entries(input.udas)) {
      if (!UDA_KEY_RE.test(key)) throw new Error(`Invalid UDA key ${JSON.stringify(key)}`);
      if (value === null || value === undefined) {
        args.push(`${key}:`);
      } else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
        const rendered = String(value);
        if (rendered.length === 0) throw new Error(`UDA ${key} value must not be empty; use null to clear`);
        args.push(`${key}:${rendered}`);
      } else {
        throw new Error(`UDA ${key} value must be a string, number, boolean, or null`);
      }
    }
  }
  return args;
}

/** Build `task <uuid> modify` args from structured input. */
export function buildModifyArgs(input = {}, options = {}) {
  const args = [];
  if (input.description !== undefined) {
    if (typeof input.description !== "string" || input.description.length === 0) {
      throw new Error("description must be a non-empty string");
    }
    args.push(input.description);
  }
  args.push(...buildSetArgs(input, options));
  for (const tag of normalizeTags(input.add_tags || [])) args.push(`+${tag}`);
  for (const tag of normalizeTags(input.remove_tags || [])) args.push(`-${tag}`);
  return args;
}

/** Parse `task projects` / `task tags` listings into string arrays. */
export function parseListing(output) {
  return output
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !/^No |^A configuration/i.test(line));
}

/** Detect OS and return install instructions for Taskwarrior and TaskChampion sync server. */
export function getInstallInstructions(options = {}) {
  const platform = process.platform;
  const arch = process.arch;
  const isMac = platform === "darwin";
  const isLinux = platform === "linux";
  const isWin = platform === "win32";
  const syncMode = options.syncMode ?? "none"; // none | local | remote

  const instructions = [];
  const syncServer = [];

  if (isMac) {
    instructions.push({
      manager: "Homebrew",
      command: "brew install task",
      note: "Taskwarrior 3.x includes TaskChampion sync client support.",
    });
    instructions.push({
      manager: "MacPorts (alternative)",
      command: "sudo port install task",
    });
  } else if (isLinux) {
    instructions.push({
      manager: "Debian/Ubuntu",
      command: "sudo apt update && sudo apt install taskwarrior",
    });
    instructions.push({
      manager: "Fedora/RHEL",
      command: "sudo dnf install task",
    });
    instructions.push({
      manager: "Arch/Manjaro",
      command: "sudo pacman -S task",
    });
    instructions.push({
      manager: "openSUSE",
      command: "sudo zypper install taskwarrior",
    });
    instructions.push({
      manager: "NixOS",
      command: "nix-env -iA nixos.taskwarrior",
    });
  } else if (isWin) {
    instructions.push({
      manager: "Scoop",
      command: "scoop install taskwarrior",
    });
    instructions.push({
      manager: "Chocolatey",
      command: "choco install taskwarrior",
    });
    instructions.push({
      manager: "Winget",
      command: "winget install Taskwarrior.Taskwarrior",
    });
  } else {
    instructions.push({
      manager: "Unknown platform",
      command: "See https://taskwarrior.org/download/",
    });
  }

  if (syncMode === "local") {
    syncServer.push({
      manager: "Cargo (recommended)",
      command: "cargo install taskchampion-sync-server",
      note: "Installs the TaskChampion sync server binary locally. Requires Rust toolchain (https://rustup.rs).",
    });
    if (isMac) {
      syncServer.push({
        manager: "Homebrew (if available)",
        command: "brew install taskchampion-sync-server",
        note: "Use if a formula is available in your Homebrew setup; otherwise use cargo install.",
      });
    }
  } else if (syncMode === "remote") {
    syncServer.push({
      manager: "Remote server",
      command: "# No local server install needed; configure taskrc to point at the remote TaskChampion sync server URL.",
      note: "Obtain sync.server.origin (or URL), client_id, and encryption_secret from the server administrator.",
    });
  }

  return { platform, arch, syncMode, instructions, syncServer };
}

/** Check if `task` binary exists and is executable. */
export async function checkTaskBinary(config) {
  try {
    const output = await runTask(config, ["--version"], {});
    return { ok: true, version: output.trim() };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

/** Check TaskChampion sync connectivity. */
export async function checkSync(config) {
  try {
    const result = await sync(config, {});
    return { ok: true, output: result.output };
  } catch (error) {
    return { ok: false, error: error.message };
  }
}

/** Read taskrc sync-related settings (best-effort, redacts secrets). */
export async function checkSyncConfig(config) {
  try {
    const output = await runTask(config, ["rc.color=off", "show"], {});
    const lines = output.split("\n");
    const keys = ["sync.server.origin", "sync.server.url", "sync.server.client_id", "sync.encryption_secret", "data.location"];
    const found = {};
    for (const line of lines) {
      for (const key of keys) {
        if (line.startsWith(key)) {
          const value = line.split(/\s+/).slice(1).join(" ").trim();
          if (key === "sync.encryption_secret") {
            found[key] = value ? "[configured]" : "[missing]";
          } else if (key === "sync.server.client_id") {
            // client_id is sensitive-ish; show only presence/length
            found[key] = value ? `[configured:${value.length} chars]` : "[missing]";
          } else {
            found[key] = value || "[empty]";
          }
        }
      }
    }
    return { ok: true, settings: found };
  } catch (error) {
    return { ok: false, error: error.message, settings: {} };
  }
}

/** Full environment doctor check. */
export async function doctor(config, options = {}) {
  const binary = await checkTaskBinary(config);
  const syncCheck = binary.ok ? await checkSync(config) : { ok: false, error: "Skipped: task binary unavailable" };
  const syncConfig = binary.ok ? await checkSyncConfig(config) : { ok: false, error: "Skipped: task binary unavailable", settings: {} };
  const install = getInstallInstructions({ syncMode: options.syncMode ?? "none" });

  const issues = [];
  if (!binary.ok) issues.push("Taskwarrior binary not available");
  if (binary.ok && !syncCheck.ok) issues.push("TaskChampion sync check failed");
  if (binary.ok && !syncConfig.settings?.["sync.server.origin"] && !syncConfig.settings?.["sync.server.url"]) {
    issues.push("No sync server configured in taskrc (sync.server.origin/url)");
  }
  if (binary.ok && !syncConfig.settings?.["sync.server.client_id"]) {
    issues.push("No sync.client_id configured in taskrc");
  }
  if (binary.ok && !syncConfig.settings?.["sync.encryption_secret"]) {
    issues.push("No sync.encryption_secret configured in taskrc");
  }

  const host = osHostname();
  const writerHost = config.writerHost;
  if (writerHost && writerHost !== host) {
    issues.push(`Writer-host guard mismatch: configured ${writerHost}, actual ${host}`);
  }

  const safety = {
    writer_host: writerHost ?? null,
    actual_host: host,
    writer_host_enforced: !!writerHost,
    actor_allowlist: Array.isArray(config.allowedActors) ? config.allowedActors : [],
    require_actor: config.requireActor === true,
    global_mutation_lock: config.globalMutationLock !== false,
  };

  if (!writerHost) {
    issues.push("Writer-host guard not configured (TASK_WRITER_HOST) — set it on the designated writer host for production");
  }

  return {
    task_binary: binary,
    taskchampion_sync: syncCheck,
    sync_config: syncConfig,
    safety,
    platform: install.platform,
    arch: install.arch,
    sync_mode: install.syncMode,
    install_instructions: install.instructions,
    sync_server_instructions: install.syncServer,
    issues,
    summary: issues.length === 0 ? "All checks passed ✓" : `Issues detected: ${issues.join("; ")}`,
  };
}

function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

function taskrcConfigLines(options = {}) {
  const url = options.syncServerUrl || "__TASKCHAMPION_SYNC_URL__";
  const clientId = options.clientId || "__TASKCHAMPION_CLIENT_ID__";
  const encryptionSecret = options.encryptionSecret || "__TASKCHAMPION_ENCRYPTION_SECRET__";
  return [
    `sync.server.url=${url}`,
    `sync.server.client_id=${clientId}`,
    `sync.encryption_secret=${encryptionSecret}`,
  ];
}

function assertSingleLine(value, name) {
  if (typeof value !== "string" || /[\r\n\0]/.test(value)) {
    throw new Error(`${name} must be a single-line string`);
  }
  return value;
}

function normalizeListenHost(value) {
  const host = assertSingleLine(value, "listenHost").trim();
  if (!host) throw new Error("listenHost must not be empty");

  const unwrapped = host.startsWith("[") && host.endsWith("]")
    ? host.slice(1, -1)
    : host;
  const ipVersion = isIP(unwrapped);
  if (ipVersion === 6) return { address: `[${unwrapped}]`, urlHost: `[${unwrapped}]` };
  if (ipVersion === 4) return { address: unwrapped, urlHost: unwrapped };

  const labels = unwrapped.split(".");
  const validHostname = labels.every((label) =>
    label.length > 0 && label.length <= 63 &&
    /^[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?$/.test(label),
  );
  if (!validHostname || unwrapped.length > 253) {
    throw new Error("listenHost must be a hostname or IP address");
  }
  return { address: unwrapped, urlHost: unwrapped };
}

function normalizeServiceName(value) {
  const name = assertSingleLine(value, "serviceName");
  if (!/^[A-Za-z0-9][A-Za-z0-9_-]{0,62}$/.test(name)) {
    throw new Error("serviceName must start with a letter or digit and contain only letters, digits, '-' or '_' (max 63 chars)");
  }
  return name;
}

/** Generate a platform-specific shell script to install taskwarrior and optionally configure TaskChampion sync. */
export function generateSetupScript(options = {}) {
  // includeSyncService accepted for compatibility.
  const {
    includeVerify = true,
    syncMode = "none", // none | local | remote
    syncServerUrl = "",
    syncPort = 10222,
    listenHost = "127.0.0.1",
    dataDir = "",
    clientId = "",
    encryptionSecret = "",
    taskrcPath = "",
    serviceName = "taskchampion-sync-server",
  } = options;

  if (!["none", "local", "remote"].includes(syncMode)) {
    throw new Error("syncMode must be one of: none, local, remote");
  }
  const portNum = Number(syncPort);
  if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
    throw new Error("syncPort must be an integer between 1 and 65535");
  }
  const listenAddress = normalizeListenHost(listenHost);
  const safeServiceName = normalizeServiceName(serviceName);
  const configuredDataDir = dataDir ? assertSingleLine(dataDir, "dataDir") : "";
  const configuredTaskrcPath = taskrcPath ? assertSingleLine(taskrcPath, "taskrcPath") : "";
  for (const [name, value] of Object.entries({ syncServerUrl, clientId, encryptionSecret })) {
    if (value) assertSingleLine(value, name);
  }

  const install = getInstallInstructions({ syncMode });
  const localUrl = `http://${listenAddress.urlHost}:${portNum}`;
  const effectiveUrl = syncMode === "local" ? localUrl : (syncServerUrl || "__TASKCHAMPION_SYNC_URL__");
  const lines = [
    "#!/usr/bin/env bash",
    "# Generated by taskwarrior-mcp — Taskwarrior/TaskChampion (taskchampion) setup",
    `# Platform: ${install.platform} (${install.arch})`,
    `# Sync mode: ${syncMode}`,
    `# Date: ${new Date().toISOString()}`,
    "",
    "set -euo pipefail",
    "",
    "echo \"Installing Taskwarrior (TaskChampion sync client)...\"",
    "",
  ];

  const primary = install.instructions[0];
  if (primary) {
    lines.push(`# ${primary.manager}`);
    lines.push(primary.command);
    lines.push("");
  }

  if (syncMode === "local") {
    lines.push("# --- Local TaskChampion sync server ---");
    lines.push("echo \"Installing TaskChampion sync server locally...\"");
    lines.push("if ! command -v taskchampion-sync-server >/dev/null 2>&1; then");
    lines.push("  if command -v cargo >/dev/null 2>&1; then");
    lines.push("    cargo install taskchampion-sync-server");
    lines.push("  else");
    lines.push("    echo \"taskchampion-sync-server not found and cargo is not installed.\"");
    lines.push("    echo \"Install Rust from https://rustup.rs then re-run, or install taskchampion-sync-server manually.\"");
    lines.push("    exit 1");
    lines.push("  fi");
    lines.push("fi");
    lines.push("");
    lines.push('DATA_DIR="${TASKCHAMPION_DATA_DIR:-}"');
    lines.push(configuredDataDir
      ? `if [[ -z "$DATA_DIR" ]]; then DATA_DIR=${shellQuote(configuredDataDir)}; fi`
      : 'if [[ -z "$DATA_DIR" ]]; then DATA_DIR="$HOME/.local/share/taskchampion-sync-server"; fi');
    lines.push('mkdir -p "$DATA_DIR"');
    lines.push("");
    if (install.platform === "darwin") {
      lines.push("# Install a user LaunchAgent for the local TaskChampion sync server");
      lines.push('PLIST_DIR="$HOME/Library/LaunchAgents"');
      lines.push(`PLIST="$PLIST_DIR/${safeServiceName}.plist"`);
      lines.push('mkdir -p "$PLIST_DIR" "$HOME/Library/Logs"');
      lines.push('BIN="$(command -v taskchampion-sync-server)"');
      lines.push('cat > "$PLIST" <<PLIST');
      lines.push('<?xml version="1.0" encoding="UTF-8"?>');
      lines.push('<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">');
      lines.push('<plist version="1.0"><dict>');
      lines.push(`  <key>Label</key><string>${safeServiceName}</string>`);
      lines.push('  <key>ProgramArguments</key><array>');
      lines.push('    <string>__BIN__</string>');
      lines.push(`    <string>--listen</string><string>${listenAddress.address}:${portNum}</string>`);
      lines.push('    <string>--data-dir</string><string>__DATA_DIR__</string>');
      lines.push('  </array>');
      lines.push('  <key>RunAtLoad</key><true/>');
      lines.push('  <key>KeepAlive</key><true/>');
      lines.push('  <key>StandardOutPath</key><string>__HOME__/Library/Logs/taskchampion-sync-server.out.log</string>');
      lines.push('  <key>StandardErrorPath</key><string>__HOME__/Library/Logs/taskchampion-sync-server.err.log</string>');
      lines.push('</dict></plist>');
      lines.push('PLIST');
      lines.push("sed -i '' \"s|__BIN__|$BIN|g; s|__DATA_DIR__|$DATA_DIR|g; s|__HOME__|$HOME|g\" \"$PLIST\"");
      lines.push('launchctl unload "$PLIST" >/dev/null 2>&1 || true');
      lines.push('launchctl load "$PLIST"');
      lines.push('echo "LaunchAgent installed: $PLIST"');
    } else if (install.platform === "linux") {
      lines.push("# Install a user systemd service for the local TaskChampion sync server");
      lines.push('SERVICE_DIR="$HOME/.config/systemd/user"');
      lines.push('mkdir -p "$SERVICE_DIR"');
      lines.push('BIN="$(command -v taskchampion-sync-server)"');
      lines.push(`cat > "$SERVICE_DIR/${safeServiceName}.service" <<SERVICE`);
      lines.push("[Unit]");
      lines.push("Description=TaskChampion Sync Server");
      lines.push("After=network.target");
      lines.push("");
      lines.push("[Service]");
      lines.push("Type=simple");
      lines.push(`ExecStart=\${BIN} --listen ${listenAddress.address}:${portNum} --data-dir \${DATA_DIR}`);
      lines.push("Restart=on-failure");
      lines.push("");
      lines.push("[Install]");
      lines.push("WantedBy=default.target");
      lines.push("SERVICE");
      lines.push("systemctl --user daemon-reload");
      lines.push(`systemctl --user enable --now ${safeServiceName}.service`);
    } else {
      lines.push("# Start the local sync server manually (no service manager template for this platform):");
      lines.push(`echo \"Run: taskchampion-sync-server --listen ${listenAddress.address}:${portNum} --data-dir \\$DATA_DIR\"`);
    }
    lines.push("");
  }

  if (syncMode === "local" || syncMode === "remote") {
    lines.push(`# --- Configure Taskwarrior (${syncMode} TaskChampion sync server) ---`);
    lines.push('TASKRC_PATH="${TASKRC_PATH:-${TASKRC:-}}"');
    lines.push(configuredTaskrcPath
      ? `if [[ -z "$TASKRC_PATH" ]]; then TASKRC_PATH=${shellQuote(configuredTaskrcPath)}; fi`
      : 'if [[ -z "$TASKRC_PATH" ]]; then TASKRC_PATH="$HOME/.taskrc"; fi');
    lines.push('touch "$TASKRC_PATH"');
    lines.push('export TASKRC="$TASKRC_PATH"');
    for (const line of taskrcConfigLines({ syncServerUrl: effectiveUrl, clientId, encryptionSecret })) {
      const key = line.split("=")[0];
      lines.push(`if grep -q '^${key}=' "$TASKRC_PATH"; then echo "Keeping existing $key in $TASKRC_PATH"; else echo ${shellQuote(line)} >> "$TASKRC_PATH"; fi`);
    }
    if (!clientId || !encryptionSecret || (!syncServerUrl && syncMode === "remote")) {
      lines.push('echo "NOTE: Replace __TASKCHAMPION_*__ placeholders in $TASKRC_PATH with real values before syncing."');
      lines.push('echo "Generate a client id with: uuidgen (or python3 -c \\"import uuid; print(uuid.uuid4())\\")"');
      lines.push('echo "Generate an encryption secret with: openssl rand -hex 32"');
    }
    lines.push("");
  }

  if (includeVerify) {
    lines.push("# Verify installation");
    lines.push("task --version");
    lines.push("");
    lines.push("# Test sync (requires a configured taskrc with a reachable sync server and valid credentials)");
    lines.push("task sync || echo \"Sync failed — check taskrc configuration, server reachability, and credentials\"");
    lines.push("");
  }

  lines.push("echo \"Setup complete.\"");
  return lines.join("\n");
}

async function acquireDirLock(lockPath, label) {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  await fs.mkdir(path.dirname(lockPath), { recursive: true });
  try { await fs.mkdir(lockPath); } catch { throw new Error(`${label} busy; inspect ${lockPath} before retrying`); }
  try {
    await fs.writeFile(path.join(lockPath, 'pid'), String(process.pid));
  } catch (error) {
    await fs.rm(lockPath, { recursive: true, force: true }).catch(() => {});
    throw error;
  }
  return async () => { await fs.rm(lockPath, { recursive: true, force: true }); };
}

/** Serialize cooperating processes on this host; no distributed-lock guarantee. */
export async function withTaskLock(config, id, operation) {
  const path = await import('node:path');
  const os = await import('node:os');
  const root = config.lockRoot ?? path.join(os.homedir(), '.task-drain', 'locks');
  const lock = path.join(root, id);
  const release = await acquireDirLock(lock, 'Task operation');
  try {
    return await operation();
  } finally { await release(); }
}

/** Serialize all MCP mutations on this host to reduce local race windows. */
export async function withMutationLock(config, operation) {
  if (config.globalMutationLock === false) return await operation();
  const path = await import('node:path');
  const os = await import('node:os');
  const root = config.lockRoot ?? path.join(os.homedir(), '.task-drain', 'locks');
  const lock = path.join(root, '_mcp-mutation');
  const release = await acquireDirLock(lock, 'Task mutation lock');
  try {
    return await operation();
  } finally { await release(); }
}
