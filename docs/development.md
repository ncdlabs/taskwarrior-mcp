# Development and verification

Install Node.js 20+ and dependencies with `npm ci`.

- `npm run typecheck` checks TypeScript without emitting files.
- `npm test` runs isolated unit tests with a fake Taskwarrior executable.
- `npm run test:integration` uses a real Taskwarrior executable and sync configuration, including the MCP stdio transport. It creates and removes tasks; set `TASKWARRIOR_MCP_INTEGRATION=1`, point `TASKRC` at a disposable profile, set `TASK_BIN`, and use an isolated test pool first.

Do not run the live integration suite against a production task pool. Review test prerequisites and environment requirements before invoking it.
