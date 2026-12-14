import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import {
  UUID_RE,
  TAG_CANONICAL,
  applyTagFilter,
  applyTaskFilters,
  approveGuard,
  assertActionable,
  assertActor,
  assertAllowedActor,
  assertUuid,
  assertWriterHost,
  buildModifyArgs,
  buildSetArgs,
  claimGuard,
  checkSync,
  checkSyncConfig,
  checkTaskBinary,
  completeGuard,
  countTasks,
  doctor,
  exportTasks,
  formatAnnotation,
  generateSetupScript,
  getInstallInstructions,
  getTask,
  hasTag,
  isActionableTask,
  isDrainClaimed,
  lastClaimActor,
  normalizeTag,
  normalizeTags,
  parseListing,
  resolveConfig,
  runTask,
  sortTasks,
  startGuard,
  sync,
  withMutationLock,
  withTaskLock,
} from "../src/task.mjs";
import { createFakeTask } from "./helpers/fake-task.mjs";

const UUID_A = "27594f5a-7c89-4d88-8b08-f33b7ef33b6e";
const UUID_B = "675eb484-efe2-4e3f-9929-ff257db7c9c0";

function task(overrides = {}) {
  return { uuid: UUID_A, status: "pending", tags: [], ...overrides };
}

describe("resolveConfig", () => {
  it("defaults to the shared-pool task binary with no taskrc", () => {
    const config = resolveConfig({});
    // Homebrew path when it exists (macOS); otherwise `task` on PATH.
    assert.ok(
      ["/opt/homebrew/bin/task", "task"].includes(config.bin),
      `unexpected default bin: ${config.bin}`,
    );
    assert.equal(config.taskrc, undefined);
    assert.equal(config.autoSync, true);
  });

  it("prefers explicit options over environment", () => {
    const config = resolveConfig({ taskBin: "/custom/task", taskrc: "/custom/rc" });
    assert.equal(config.bin, "/custom/task");
    assert.equal(config.taskrc, "/custom/rc");
  });

  it("honors TASK_AUTO_SYNC=0", () => {
    const prev = process.env.TASK_AUTO_SYNC;
    process.env.TASK_AUTO_SYNC = "0";
    try {
      assert.equal(resolveConfig({}).autoSync, false);
    } finally {
      if (prev === undefined) delete process.env.TASK_AUTO_SYNC;
      else process.env.TASK_AUTO_SYNC = prev;
    }
  });
});

describe("assertUuid", () => {
  it("accepts full UUIDs", () => {
    assertUuid(UUID_A);
    assert.ok(UUID_RE.test(UUID_B));
  });

  it("rejects short numeric IDs (replica-local)", () => {
    assert.throws(() => assertUuid("381"), /full UUID/);
    assert.throws(() => assertUuid(""), /full UUID/);
    assert.throws(() => assertUuid(undefined), /full UUID/);
  });
});

describe("tags", () => {
  it("normalizes underscore-safe lifecycle tags to live-pool hyphens", () => {
    assert.equal(normalizeTag("ready_for_review"), "ready-for-review");
    assert.equal(normalizeTag("agent_created"), "agent-created");
    assert.equal(normalizeTag("human_review"), "human-review");
    for (const [, canonical] of TAG_CANONICAL) {
      assert.equal(normalizeTag(canonical), canonical);
    }
  });

  it("passes through unknown well-formed tags", () => {
    assert.equal(normalizeTag("drain-failed"), "drain-failed");
    assert.deepEqual(normalizeTags(["bug", "ready_for_review"]), [
      "bug",
      "ready-for-review",
    ]);
  });

  it("rejects malformed tags", () => {
    assert.throws(() => normalizeTag("has space"), /Invalid tag/);
    assert.throws(() => normalizeTag("semi;colon"), /Invalid tag/);
    assert.throws(() => normalizeTags("bug"), /must be an array/);
  });

  it("hasTag matches across underscore/hyphen spellings", () => {
    const t = task({ tags: ["ready-for-review"] });
    assert.equal(hasTag(t, "ready_for_review"), true);
    assert.equal(hasTag(t, "ready-for-review"), true);
    assert.equal(hasTag(t, "approved"), false);
  });

  it("assertActor requires a bounded non-empty actor", () => {
    assertActor("opencode");
    assert.throws(() => assertActor(""), /actor/);
    assert.throws(() => assertActor("x".repeat(81)), /actor/);
  });
});

describe("formatAnnotation", () => {
  it("produces the structured audit form", () => {
    assert.equal(
      formatAnnotation("opencode", "claimed", "starting work"),
      "[opencode] claimed: starting work",
    );
  });

  it("rejects empty action/detail", () => {
    assert.throws(() => formatAnnotation("a", "", "d"), /action/);
    assert.throws(() => formatAnnotation("a", "act", "  "), /detail/);
  });
});

describe("applyTagFilter", () => {
  const tasks = [
    task({ uuid: UUID_A, tags: ["ready-for-review", "documentation"] }),
    task({ uuid: UUID_B, tags: ["bug"] }),
  ];

  it("filters hyphenated tags client-side", () => {
    const out = applyTagFilter(tasks, ["ready-for-review"]);
    assert.equal(out.length, 1);
    assert.equal(out[0].uuid, UUID_A);
  });

  it("accepts underscore spelling for hyphenated tags", () => {
    assert.equal(applyTagFilter(tasks, ["ready_for_review"]).length, 1);
  });

  it("supports exclusion", () => {
    assert.equal(applyTagFilter(tasks, [], ["bug"]).length, 1);
  });
});

describe("lastClaimActor", () => {
  it("returns the most recent claim annotation actor", () => {
    const t = task({
      annotations: [
        { description: "[alice] claimed: first" },
        { description: "unrelated note" },
        { description: "[bob] claimed: second" },
      ],
    });
    assert.equal(lastClaimActor(t), "bob");
  });

  it("returns undefined when nothing claimed", () => {
    assert.equal(lastClaimActor(task()), undefined);
  });
});

describe("guards", () => {
  it("claimGuard blocks review-stage tasks", () => {
    assert.throws(
      () => claimGuard(task({ tags: ["ready-for-review"] }), "opencode"),
      /already in review/,
    );
    assert.throws(
      () => claimGuard(task({ tags: ["review"] }), "opencode"),
      /already in review/,
    );
  });

  it("claimGuard blocks double-claims and names the holder", () => {
    const t = task({
      tags: ["claimed"],
      annotations: [{ description: "[alice] claimed: mine" }],
    });
    assert.throws(() => claimGuard(t, "bob"), /already claimed by alice/);
    claimGuard(t, "bob", { force: true });
    claimGuard(task({ tags: ["claimed"] }), "bob", { force: true });
  });

  it("claimGuard allows fresh tasks", () => {
    claimGuard(task(), "opencode");
  });

  it("claimGuard rejects drain-claimed takeover without explicit override", () => {
    const t = task({ tags: ["drain-claimed"] });
    assert.ok(isDrainClaimed(t));
    assert.throws(() => claimGuard(t, "bob"), /already in review/);
    assert.throws(() => claimGuard(t, "bob", { force: true }), /overrideDrainClaim/);
    assert.throws(
      () => claimGuard(t, "bob", { force: true, overrideDrainClaim: true }),
      /overrideReason/,
    );
    claimGuard(t, "admin", { force: true, overrideDrainClaim: true, overrideReason: "host retired" });
    claimGuard(t, "admin", { overrideDrainClaim: true, overrideReason: "host retired" });
  });

  it("startGuard rejects active drain claims without explicit override", () => {
    const t = task({ tags: ["drain-claimed"], start: "20261007T100000Z" });
    assert.throws(() => startGuard(t), /already started/);
    assert.throws(() => startGuard(t, { force: true }), /overrideDrainClaim/);
    startGuard(t, { force: true, overrideDrainClaim: true, overrideReason: "recovery" });
  });

  it("startGuard blocks already-started tasks", () => {
    assert.throws(
      () => startGuard(task({ tags: ["claimed"], start: "20261007T100000Z" })),
      /already started/,
    );
    startGuard(task({ tags: ["claimed"], start: "20261007T100000Z" }), { force: true });
    startGuard(task({ tags: ["claimed"] }));
  });

  it("startGuard requires claim before start", () => {
    assert.throws(() => startGuard(task({ tags: [] })), /must be claimed/);
    assert.doesNotThrow(() => startGuard(task({ tags: [] }), { force: true }));
  });

  it("completeGuard requires approval", () => {
    assert.throws(() => completeGuard(task()), /requires \+approved/);
    completeGuard(task({ tags: ["approved"] }));
    assert.throws(() => completeGuard(task({ tags: ["ready-for-review"] })), /requires \+approved/);
    completeGuard(task(), { force: true });
  });

  it("approveGuard requires the review stage", () => {
    assert.throws(() => approveGuard(task()), /ready-for-review/);
    approveGuard(task({ tags: ["ready_for_review"] }));
    approveGuard(task(), { force: true });
  });
});

describe("assertActionable", () => {
  it("requires pending status for lifecycle transitions", () => {
    assertActionable(task());
    for (const status of ["completed", "deleted", "waiting"]) {
      assert.throws(
        () => assertActionable(task({ status })),
        /not pending/,
      );
    }
    assertActionable(task({ status: "completed" }), { force: true });
  });

  it("claimGuard blocks completed tasks", () => {
    assert.throws(
      () => claimGuard(task({ status: "completed" }), "opencode"),
      /not pending/,
    );
  });
});

describe("arg builders", () => {
  it("buildSetArgs maps structured fields to CLI mods", () => {
    assert.deepEqual(
      buildSetArgs({
        project: "ncdlabs",
        priority: "H",
        due: "tomorrow",
        tags: ["ready_for_review"],
        depends: [UUID_B],
      }),
      [
        "project:ncdlabs",
        "priority:H",
        "due:tomorrow",
        "+ready-for-review",
        `depends:${UUID_B}`,
      ],
    );
  });

  it("buildModifyArgs supports description and tag add/remove", () => {
    assert.deepEqual(
      buildModifyArgs({
        description: "new text",
        add_tags: ["approved"],
        remove_tags: ["ready_for_review"],
      }),
      ["new text", "+approved", "-ready-for-review"],
    );
  });

  it("rejects bad priority, bad dependency UUIDs, and UDAs", () => {
    assert.throws(() => buildSetArgs({ priority: "urgent" }), /priority/);
    assert.throws(() => buildSetArgs({ depends: ["381"] }), /full UUID/);
    assert.throws(() => buildSetArgs({ udas: { owner: "Lou" } }), /not defined/);
    assert.throws(() => buildSetArgs({ project: "" }), /project/);
    assert.throws(() => buildSetArgs({ due: "  " }), /due/);
  });
});

describe("parseListing", () => {
  it("splits project/tag listings and drops empty lines", () => {
    assert.deepEqual(parseListing("ncdlabs\nsol-foundation\n\n"), [
      "ncdlabs",
      "sol-foundation",
    ]);
    assert.deepEqual(parseListing(""), []);
  });
});

describe("runTask", () => {
  let fake;
  beforeEach(() => { fake = createFakeTask(); });
  afterEach(() => { fake.cleanup(); });

  it("returns trimmed stdout on success", async () => {
    fake.setResponses([{ match: "sync", stdout: "  Sync complete  \n" }]);
    const result = await runTask(fake.config, ["sync"]);
    assert.equal(result, "Sync complete");
  });

  it("accepts output larger than Node's default child-process buffer", async () => {
    const stdout = "x".repeat(2 * 1024 * 1024);
    fake.setResponses([{ match: "export", stdout }]);
    assert.equal((await runTask(fake.config, ["export"])).length, stdout.length);
  });

  it("rejects with stderr context on failure", async () => {
    fake.setResponses([{ match: "sync", stderr: "connection refused\n", exit: 1 }]);
    await assert.rejects(
      () => runTask(fake.config, ["sync"]),
      /connection refused/,
    );
  });

  it("reports operation failure without echoing arguments", async () => {
    fake.setResponses([{ match: "sync", stderr: "boom\n", exit: 1 }]);
    await assert.rejects(
      () => runTask(fake.config, ["sync"]),
      /Taskwarrior operation failed/,
    );
  });
});

describe("sync", () => {
  let fake;
  beforeEach(() => { fake = createFakeTask(); });
  afterEach(() => { fake.cleanup(); });

  it("returns ok with output on success", async () => {
    fake.setResponses([{ match: "sync", stdout: "Sync complete\n" }]);
    const result = await sync(fake.config);
    assert.equal(result.ok, true);
    assert.equal(result.output, "Sync complete");
  });

  it("wraps failure with stop-don't-retry message", async () => {
    fake.setResponses([{ match: "sync", stderr: "connection refused\n", exit: 1 }]);
    await assert.rejects(
      () => sync(fake.config),
      /report and stop, do not retry/,
    );
  });
});

describe("exportTasks", () => {
  let fake;
  beforeEach(() => { fake = createFakeTask(); });
  afterEach(() => { fake.cleanup(); });

  it("returns empty array for empty output", async () => {
    fake.setResponses([{ match: "export", stdout: "" }]);
    const result = await exportTasks(fake.config, ["status:pending"]);
    assert.deepEqual(result, []);
  });

  it("parses NDJSON lines into task objects", async () => {
    const t1 = { uuid: UUID_A, status: "pending" };
    const t2 = { uuid: UUID_B, status: "pending" };
    fake.setResponses([
      { match: "export", stdout: JSON.stringify(t1) + "\n" + JSON.stringify(t2) + "\n" },
    ]);
    const result = await exportTasks(fake.config, ["status:pending"]);
    assert.equal(result.length, 2);
    assert.equal(result[0].uuid, UUID_A);
    assert.equal(result[1].uuid, UUID_B);
  });

  it("skips blank lines", async () => {
    const t1 = { uuid: UUID_A, status: "pending" };
    fake.setResponses([
      { match: "export", stdout: "\n" + JSON.stringify(t1) + "\n\n" },
    ]);
    const result = await exportTasks(fake.config, []);
    assert.equal(result.length, 1);
  });

  it("throws on malformed JSON line", async () => {
    fake.setResponses([
      { match: "export", stdout: "not json\n" },
    ]);
    await assert.rejects(
      () => exportTasks(fake.config, []),
      /Failed to parse/,
    );
  });
});

describe("getTask", () => {
  let fake;
  beforeEach(() => { fake = createFakeTask(); });
  afterEach(() => { fake.cleanup(); });

  it("returns the single matching task", async () => {
    const t = { uuid: UUID_A, status: "pending" };
    fake.setResponses([{ match: "export", stdout: JSON.stringify(t) + "\n" }]);
    const result = await getTask(fake.config, UUID_A);
    assert.equal(result.uuid, UUID_A);
  });

  it("throws when zero tasks match", async () => {
    fake.setResponses([{ match: "export", stdout: "" }]);
    await assert.rejects(
      () => getTask(fake.config, UUID_A),
      /Expected one task/,
    );
  });

  it("throws when multiple tasks match", async () => {
    const t1 = { uuid: UUID_A, status: "pending" };
    const t2 = { uuid: UUID_A, status: "pending" };
    fake.setResponses([
      { match: "export", stdout: JSON.stringify(t1) + "\n" + JSON.stringify(t2) + "\n" },
    ]);
    await assert.rejects(
      () => getTask(fake.config, UUID_A),
      /Expected one task/,
    );
  });
});

describe("countTasks", () => {
  let fake;
  beforeEach(() => { fake = createFakeTask(); });
  afterEach(() => { fake.cleanup(); });

  it("returns the parsed count", async () => {
    fake.setResponses([{ match: "count", stdout: "42\n" }]);
    const result = await countTasks(fake.config, ["status:pending"]);
    assert.equal(result, 42);
  });

  it("throws on non-numeric output", async () => {
    fake.setResponses([{ match: "count", stdout: "unknown\n" }]);
    await assert.rejects(
      () => countTasks(fake.config, []),
      /Failed to parse/,
    );
  });
});

describe("checkTaskBinary and checkSync", () => {
  let fake;
  beforeEach(() => { fake = createFakeTask(); });
  afterEach(() => { fake.cleanup(); });

  it("checkTaskBinary returns ok with version", async () => {
    fake.setResponses([{ match: "--version", stdout: "Task 3.5.0\n" }]);
    const result = await checkTaskBinary(fake.config);
    assert.equal(result.ok, true);
    assert.equal(result.version, "Task 3.5.0");
  });

  it("checkTaskBinary returns error when binary missing", async () => {
    fake.setResponses([{ match: "--version", stderr: "not found\n", exit: 127 }]);
    const result = await checkTaskBinary(fake.config);
    assert.equal(result.ok, false);
    assert.ok(result.error);
  });

  it("checkSync returns ok on success", async () => {
    fake.setResponses([{ match: "sync", stdout: "Sync complete\n" }]);
    const result = await checkSync(fake.config);
    assert.equal(result.ok, true);
  });

  it("checkSync returns error on failure", async () => {
    fake.setResponses([{ match: "sync", stderr: "fail\n", exit: 1 }]);
    const result = await checkSync(fake.config);
    assert.equal(result.ok, false);
    assert.ok(result.error);
  });
});

describe("doctor", () => {
  let fake;
  beforeEach(() => { fake = createFakeTask(); });
  afterEach(() => { fake.cleanup(); });

  it("returns all-pass summary when both checks succeed", async () => {
    fake.config.writerHost = (await import('node:os')).hostname();
    fake.setResponses([
      { match: "--version", stdout: "Task 3.5.0\n" },
      { match: "show", stdout: "sync.server.url                http://127.0.0.1:10222\nsync.server.client_id          11111111-1111-1111-1111-111111111111\nsync.encryption_secret         secret\n" },
      { match: "sync", stdout: "Sync complete\n" },
    ]);
    const result = await doctor(fake.config);
    assert.equal(result.summary, "All checks passed ✓");
  });

  it("returns issues summary when sync fails", async () => {
    fake.setResponses([
      { match: "--version", stdout: "Task 3.5.0\n" },
      { match: "sync", stderr: "fail\n", exit: 1 },
    ]);
    const result = await doctor(fake.config);
    assert.ok(result.summary.includes("Issues"));
  });
});

describe("getInstallInstructions", () => {
  it("returns platform and arch info", () => {
    const info = getInstallInstructions();
    assert.ok(info.platform);
    assert.ok(info.arch);
    assert.ok(Array.isArray(info.instructions));
    assert.ok(info.instructions.length > 0);
  });

  it("includes a command in each instruction", () => {
    const info = getInstallInstructions();
    for (const instr of info.instructions) {
      assert.ok(instr.command, `instruction missing command: ${instr.manager}`);
      assert.ok(instr.manager, "instruction missing manager");
    }
  });
});

describe("generateSetupScript", () => {
  it("generates a bash script with task install command", () => {
    const script = generateSetupScript({ includeVerify: true });
    assert.ok(script.includes("#!/usr/bin/env bash"));
    assert.ok(script.includes("task"));
  });

  it("includes verify section when includeVerify is true", () => {
    const script = generateSetupScript({ includeVerify: true });
    assert.ok(script.includes("# Verify installation"));
    assert.ok(script.includes("task --version"));
    assert.ok(script.includes("task sync"));
  });

  it("omits verify section when includeVerify is false", () => {
    const script = generateSetupScript({ includeVerify: false });
    assert.ok(!script.includes("# Verify installation"));
    assert.ok(!script.includes("task --version"));
  });
});

describe("production safety guards", () => {
  it("assertWriterHost allows when unset and rejects mismatches", async () => {
    assert.doesNotThrow(() => assertWriterHost({}));
    const { hostname } = await import('node:os');
    assert.doesNotThrow(() => assertWriterHost({ writerHost: hostname() }));
    assert.throws(() => assertWriterHost({ writerHost: 'definitely-not-this-host' }), /designated .*writer host/i);
  });

  it("assertAllowedActor enforces allowlist and requireActor", () => {
    assert.doesNotThrow(() => assertAllowedActor('alice', {}));
    assert.throws(() => assertAllowedActor('bob', { allowedActors: ['alice'] }), /TASK_ALLOWED_ACTORS/);
    assert.doesNotThrow(() => assertAllowedActor('alice', { allowedActors: ['alice'] }));
    assert.throws(() => assertAllowedActor('agent', { requireActor: true }), /explicit actor is required/);
  });
});

describe("edge cases", () => {
  it("normalizeTag rejects non-string input", () => {
    assert.throws(() => normalizeTag(123), /Invalid tag/);
    assert.throws(() => normalizeTag(null), /Invalid tag/);
    assert.throws(() => normalizeTag(undefined), /Invalid tag/);
  });

  it("hasTag works on tasks with no tags field", () => {
    assert.equal(hasTag({}, "claimed"), false);
    assert.equal(hasTag({ tags: undefined }, "claimed"), false);
  });

  it("applyTagFilter handles both include and exclude", () => {
    const tasks = [
      { uuid: UUID_A, tags: ["bug", "ready-for-review"] },
      { uuid: UUID_B, tags: ["bug"] },
    ];
    const result = applyTagFilter(tasks, ["bug"], ["ready-for-review"]);
    assert.equal(result.length, 1);
    assert.equal(result[0].uuid, UUID_B);
  });

  it("applyTagFilter returns all tasks when no filters given", () => {
    const tasks = [
      { uuid: UUID_A, tags: ["bug"] },
      { uuid: UUID_B, tags: ["feature"] },
    ];
    assert.equal(applyTagFilter(tasks).length, 2);
  });

  it("lastClaimActor handles non-array annotations", () => {
    assert.equal(lastClaimActor({ annotations: "not-array" }), undefined);
    assert.equal(lastClaimActor({ annotations: null }), undefined);
    assert.equal(lastClaimActor({}), undefined);
  });

  it("assertActionable handles missing status field", () => {
    assert.throws(() => assertActionable({}), /not pending/);
    assert.throws(() => assertActionable({ status: null }), /not pending/);
  });

  it("buildSetArgs handles recur field", () => {
    const args = buildSetArgs({ recur: "weekly" });
    assert.ok(args.includes("recur:weekly"));
  });

  it("buildSetArgs handles depends as scalar string", () => {
    const args = buildSetArgs({ depends: UUID_B });
    assert.ok(args.includes(`depends:${UUID_B}`));
  });

  it("buildModifyArgs with no changes returns empty array", () => {
    assert.deepEqual(buildModifyArgs({}), []);
  });

  it("formatAnnotation accepts actor at exactly 80 chars", () => {
    const actor80 = "x".repeat(80);
    assert.doesNotThrow(() => formatAnnotation(actor80, "a", "d"));
  });
});


describe("applyTaskFilters", () => {
  const tasks = [
    { uuid: UUID_A, status: "pending", project: "alpha", description: "Fix Login Bug", priority: "H", tags: ["bug"] },
    { uuid: UUID_B, status: "waiting", project: "beta", description: "Write docs", priority: "L", tags: ["docs"] },
  ];

  it("filters by status, project, search, priority, and tags", () => {
    assert.equal(applyTaskFilters(tasks, { status: "pending" }).length, 1);
    assert.equal(applyTaskFilters(tasks, { status: "all" }).length, 2);
    assert.equal(applyTaskFilters(tasks, { project: "alpha" })[0].uuid, UUID_A);
    assert.equal(applyTaskFilters(tasks, { search: "login" })[0].uuid, UUID_A);
    assert.equal(applyTaskFilters(tasks, { priority: "L" })[0].uuid, UUID_B);
    assert.equal(applyTaskFilters(tasks, { tags: ["bug"] })[0].uuid, UUID_A);
    assert.equal(applyTaskFilters(tasks, { exclude_tags: ["bug"] })[0].uuid, UUID_B);
  });
});

describe("sortTasks", () => {
  it("sorts by urgency descending by default and handles missing values", () => {
    const sorted = sortTasks([
      { uuid: UUID_B, urgency: 1, description: "b" },
      { uuid: UUID_A, urgency: 5, description: "a" },
    ]);
    assert.deepEqual(sorted.map((t) => t.uuid), [UUID_A, UUID_B]);
  });

  it("sorts by due ascending with missing due last and by description", () => {
    const byDue = sortTasks([
      { uuid: UUID_B, due: "20261220T000000Z" },
      { uuid: UUID_A, due: "20261210T000000Z" },
      { uuid: "33333333-3333-4333-8333-333333333333" },
    ], "due", false);
    assert.deepEqual(byDue.map((t) => t.uuid), [UUID_A, UUID_B, "33333333-3333-4333-8333-333333333333"]);
    const byDesc = sortTasks([{ description: "z" }, { description: "a" }], "description", false);
    assert.deepEqual(byDesc.map((t) => t.description), ["a", "z"]);
  });
});

describe("isActionableTask", () => {
  const now = new Date("2026-12-14T00:00:00Z");
  it("accepts plain pending tasks", () => {
    assert.equal(isActionableTask({ status: "pending", tags: [] }, now), true);
  });
  it("rejects non-pending, blocked, waiting, scheduled-future, started, and review/approved", () => {
    for (const t of [
      { status: "waiting" },
      { status: "pending", tags: ["blocked"] },
      { status: "pending", tags: ["drain-claimed"] },
      { status: "pending", tags: ["drain-failed"] },
      { status: "pending", wait: "2999-01-01T00:00:00Z" },
      { status: "pending", scheduled: "2999-01-01T00:00:00Z" },
      { status: "pending", start: "20261213T000000Z" },
      { status: "pending", tags: ["ready-for-review"] },
      { status: "pending", tags: ["approved"] },
      { status: "pending", tags: ["noauto"] },
    ]) {
      assert.equal(isActionableTask(t, now), false, JSON.stringify(t));
    }
  });
  it("allows past scheduled/wait", () => {
    assert.equal(isActionableTask({ status: "pending", scheduled: "2020-01-01T00:00:00Z", tags: [] }, now), true);
    assert.equal(isActionableTask({ status: "pending", wait: "2020-01-01T00:00:00Z", tags: [] }, now), true);
  });
});

describe("assertActionable force", () => {
  it("force allows non-pending but still rejects missing uuid-shaped objects? no-op on status when forced", () => {
    assert.doesNotThrow(() => assertActionable({ status: "completed" }, { force: true }));
  });
});

describe("assertWriterHost", () => {
  it("allows when no writer host configured", () => {
    assert.doesNotThrow(() => assertWriterHost({}));
  });
  it("rejects when hostname does not match", () => {
    assert.throws(() => assertWriterHost({ writerHost: "definitely-not-this-host" }), /writer|TASK_WRITER_HOST/i);
  });
});

describe("assertAllowedActor", () => {
  it("allows when no allowlist configured", () => {
    assert.doesNotThrow(() => assertAllowedActor("anyone", {}));
  });
  it("rejects empty actor when requireActor is set", () => {
    assert.throws(() => assertAllowedActor(undefined, { requireActor: true }), /actor/);
    assert.throws(() => assertAllowedActor("   ", { requireActor: true }), /actor/);
  });
  it("enforces allowlist case-insensitively", () => {
    const cfg = { allowedActors: ["OpenCode", "Agent-1"] };
    assert.doesNotThrow(() => assertAllowedActor("opencode", cfg));
    assert.doesNotThrow(() => assertAllowedActor("AGENT-1", cfg));
    assert.throws(() => assertAllowedActor("intruder", cfg), /not in TASK_ALLOWED_ACTORS/);
  });
});

describe("buildSetArgs / buildModifyArgs", () => {
  it("builds basic field args and normalizes tags", () => {
    const args = buildSetArgs({ project: "p", priority: "H", due: "tomorrow", tags: ["ready_for_review"] });
    assert.deepEqual(args, ["project:p", "priority:H", "due:tomorrow", "+ready-for-review"]);
  });

  it("supports clearing fields", () => {
    const args = buildSetArgs({ clear: ["project", "priority", "due", "depends"] });
    assert.deepEqual(args, ["project:", "priority:", "due:", "depends:"]);
  });

  it("validates inputs", () => {
    assert.throws(() => buildSetArgs({ priority: "X" }), /priority must be one of/);
    assert.throws(() => buildSetArgs({ due: "" }), /due must be a non-empty/);
    assert.throws(() => buildSetArgs({ project: "" }), /project must be a non-empty/);
    assert.throws(() => buildSetArgs({ clear: ["description"] }), /Cannot clear/);
    assert.throws(() => buildSetArgs({ depends: ["not-a-uuid"] }), /full UUID/);
    assert.throws(() => buildSetArgs({ remove_depends: "123" }), /full UUID/);
  });

  it("rejects UDAs by default and allows when configured", () => {
    assert.throws(() => buildSetArgs({ udas: { foo: "bar" } }), /Custom UDAs are not defined/);
    assert.deepEqual(buildSetArgs({ udas: { foo: "bar", n: 2, b: true, gone: null } }, { allowUdas: true }), [
      "foo:bar", "n:2", "b:true", "gone:",
    ]);
  });

  it("rejects bad UDA shapes/keys/values when enabled", () => {
    assert.throws(() => buildSetArgs({ udas: [] }, { allowUdas: true }), /must be an object/);
    assert.throws(() => buildSetArgs({ udas: { "bad key": "x" } }, { allowUdas: true }), /Invalid UDA key/);
    assert.throws(() => buildSetArgs({ udas: { ok: { nested: true } } }, { allowUdas: true }), /string, number, boolean, or null/);
    assert.throws(() => buildSetArgs({ udas: { ok: "" } }, { allowUdas: true }), /must not be empty/);
  });

  it("buildModifyArgs includes description, set args, add/remove tags", () => {
    const args = buildModifyArgs({ description: "New", project: "p", add_tags: ["ready_for_review"], remove_tags: ["blocked"] });
    assert.deepEqual(args, ["New", "project:p", "+ready-for-review", "-blocked"]);
  });

  it("buildModifyArgs rejects empty description but allows no-op args", () => {
    assert.throws(() => buildModifyArgs({ description: "" }), /description must be a non-empty/);
    assert.deepEqual(buildModifyArgs({}), []);
  });
});

describe("parseListing", () => {
  it("returns trimmed non-empty lines and filters noise", () => {
    assert.deepEqual(parseListing("alpha\n\n beta \nNo projects\nA configuration override\n"), ["alpha", "beta"]);
  });
});

describe("getInstallInstructions / generateSetupScript", () => {
  it("returns platform-appropriate instructions", () => {
    const out = getInstallInstructions({ syncMode: "local" });
    assert.equal(out.syncMode, "local");
    assert.ok(Array.isArray(out.instructions));
    assert.ok(out.instructions.length > 0);
    assert.ok(out.syncServer.some((s) => /taskchampion-sync-server/.test(s.command)));
  });

  it("remote mode omits local server install and includes note", () => {
    const out = getInstallInstructions({ syncMode: "remote" });
    assert.equal(out.syncServer.length, 1);
    assert.match(out.syncServer[0].command, /No local server install needed/);
  });

  it("generateSetupScript renders local and remote sync configuration", () => {
    const local = generateSetupScript({
      syncMode: "local",
      syncPort: 10222,
      listenHost: "192.168.1.10",
      serviceName: "taskchampion_local",
      dataDir: "/tmp/task data",
      taskrcPath: "/tmp/task rc",
    });
    assert.match(local, /taskchampion-sync-server/);
    assert.match(local, /192\.168\.1\.10:10222/);
    assert.match(local, /sync\.server\.url=/);
    assert.match(local, /DATA_DIR='\/tmp\/task data'/);
    assert.match(local, /TASKRC_PATH='\/tmp\/task rc'/);
    assert.match(local, /export TASKRC="\$TASKRC_PATH"/);
    assert.match(local, /taskchampion_local\.(?:service|plist)/);

    const ipv6 = generateSetupScript({ syncMode: "local", listenHost: "::1" });
    assert.match(ipv6, /http:\/\/\[::1\]:10222/);
    assert.match(ipv6, /\[::1\]:10222/);

    const remote = generateSetupScript({ syncMode: "remote", syncServerUrl: "https://sync.example.com" });
    assert.match(remote, /sync\.server\.url=https:\/\/sync\.example\.com/);
    assert.match(remote, /__TASKCHAMPION_CLIENT_ID__/);
  });

  it("rejects shell metacharacters in serviceName and listenHost", () => {
    assert.throws(
      () => generateSetupScript({ syncMode: "local", serviceName: "safe; touch /tmp/pwned" }),
      /serviceName/,
    );
    assert.throws(
      () => generateSetupScript({ syncMode: "local", listenHost: "127.0.0.1; touch /tmp/pwned" }),
      /listenHost/,
    );
    assert.throws(
      () => generateSetupScript({ syncMode: "remote", syncServerUrl: "https://sync.example.com\nmalicious=value" }),
      /syncServerUrl/,
    );
  });

  it("generateSetupScript rejects invalid sync mode or port", () => {
    assert.throws(() => generateSetupScript({ syncMode: "bogus" }), /syncMode/);
    assert.throws(() => generateSetupScript({ syncMode: "local", syncPort: 99999 }), /syncPort/);
  });
});

describe("resolveConfig config/env parsing", () => {
  it("parses writerHost/allowedActors/requireActor/globalMutationLock/allowUdas", () => {
    const config = resolveConfig({
      writerHost: "myhost",
      allowedActors: "Alice, bob",
      requireActor: true,
      globalMutationLock: false,
      allowUdas: true,
      taskBin: "/bin/task",
      taskrc: "/tmp/taskrc",
    });
    assert.equal(config.writerHost, "myhost");
    assert.deepEqual(config.allowedActors, ["Alice", "bob"]);
    assert.equal(config.requireActor, true);
    assert.equal(config.globalMutationLock, false);
    assert.equal(config.allowUdas, true);
  });
});
