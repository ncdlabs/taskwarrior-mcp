#!/usr/bin/env node
/**
 * taskwarrior-mcp: Model Context Protocol server for Taskwarrior/TaskChampion.
 *
 * Exposes Taskwarrior lifecycle tools over MCP stdio for Codex, OpenCode,
 * and other MCP clients.
 *
 * Configuration via environment:
 * - TASK_BIN: task binary (default /opt/homebrew/bin/task, falls back to PATH)
 * - TASKRC: taskrc profile path
 * - TASK_AUTO_SYNC=0: disable automatic sync around tool calls
 * - TASK_ALLOW_UDAS=1: allow custom UDA writes (only for profiles that define them)
 *
 * Run:  npx --yes ncdlabs-taskwarrior-mcp
 *   or: node dist/mcp-server.js
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { resolveConfig } from "./task.mjs";
import { createTools } from "./tools.js";
import { SERVER_VERSION } from "./version.js";

const INSTRUCTIONS = `Taskwarrior shared-pool lifecycle. Follow these rules on every task you touch:

1. SYNC FIRST. The tools sync automatically before reads and around writes (unless TASK_AUTO_SYNC=0). If a sync fails, stop -- never work offline. For a shared pool, all agent sessions must use one designated writer host; TaskChampion sync is not a distributed claim lock.
2. CLAIM BEFORE YOU START. Call task_claim on a task before doing any work on it, then task_start when active work begins. task_auto does sync -> find -> claim -> start in one call.
3. ANNOTATE AS YOU GO. Record progress, blockers, and decisions with task_annotate. Reference tasks by full UUID, never short numeric IDs (they are replica-local).
4. COMPLETE ONLY WHEN VERIFIED. Call task_complete after the build/tests/acceptance criteria pass. Never mark complete on partial work. Use task_submit_for_review when human review should come first.
5. IF YOU CAN'T FINISH, RELEASE IT. Call task_stop and task_release with the blocker annotated. Never leave tasks claimed that you are not actively working.
6. CHECK DUPLICATES. Search with task_list before creating tasks with task_add.
7. DECISIONS BELONG TO THE OWNER. Design, security, product, and public-facing decisions are never yours to make -- annotate what is needed and release the task. Record durable project decisions in the project's established decision document when one exists.
8. INSPECT FAILED MUTATIONS. A lifecycle operation may run several Taskwarrior commands. If it returns an error, inspect the task before retrying; partial local changes may have occurred. The server attempts a recovery sync when automatic sync is enabled.`;

const server = new Server(
  { name: "taskwarrior-mcp", version: SERVER_VERSION },
  { capabilities: { tools: {} }, instructions: INSTRUCTIONS },
);

const config = resolveConfig({});
const tools = createTools(config);

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: tools.map((t) => ({
    name: `task_${t.name}`,
    title: t.title,
    description: t.description,
    inputSchema: t.input,
    outputSchema: t.output,
    annotations: t.annotations,
  })),
}));

server.setRequestHandler(CallToolRequestSchema, async (request) => {
  const { name, arguments: args } = request.params;
  const tool = tools.find((t) => `task_${t.name}` === name);
  if (!tool) {
    throw new Error(`Unknown tool: ${name}`);
  }
  const result = await tool.execute(args ?? {}, {});
  // Tool handlers return { content: <JSON string> }; surface it as MCP text
  // plus structuredContent matching the declared outputSchema.
  let structuredContent: Record<string, unknown> | undefined;
  try {
    const parsed = JSON.parse(result.content);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      structuredContent = parsed;
    }
  } catch { /* text-only result */ }
  return {
    content: [{ type: "text", text: result.content }],
    ...(structuredContent ? { structuredContent } : {}),
  };
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("taskwarrior-mcp failed:", err);
  process.exit(1);
});
