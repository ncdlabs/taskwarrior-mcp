# Taskwarrior MCP

A local MCP server that gives coding agents structured access to a shared Taskwarrior 3 / TaskChampion task pool. It exposes the task lifecycle as MCP tools over stdio, so Codex, OpenCode, and other MCP clients can use the same interface.

The server runs as a process on the agent's machine and invokes the local `task` command. It does not open a network port or host task data. TaskChampion sync connects Taskwarrior replicas to the shared sync server; MCP is the separate interface agents use to read and manage tasks.

## Requirements

- Node.js 20 or newer
- Taskwarrior 3.x on `PATH` (or set `TASK_BIN`)
- A configured TaskChampion sync pool if tasks must be shared across replicas

Taskwarrior 2.x uses the older taskd sync protocol and is not compatible with Taskwarrior 3's TaskChampion sync. Install Taskwarrior using the [official download instructions](https://taskwarrior.org/download/).

## Install from npm

After publication, install the command globally:

```sh
npm install --global ncdlabs-taskwarrior-mcp
```

Or let an MCP client download and run it with `npx --yes ncdlabs-taskwarrior-mcp`. The npm package has not been published yet.

## Install from source

```sh
git clone https://github.com/ncdlabs/taskwarrior-mcp.git
cd taskwarrior-mcp
npm ci
npm run build
```

The source build creates `dist/mcp-server.js`; MCP clients launch it over stdio.

### Codex

In `~/.codex/config.toml`:

```toml
[mcp_servers.taskwarrior]
command = "npx"
args = ["--yes", "ncdlabs-taskwarrior-mcp"]
```

### OpenCode

In `opencode.json` (OpenCode v2):

```jsonc
{
  "mcp": {
    "servers": {
      "taskwarrior": {
        "type": "local",
        "command": ["npx", "--yes", "ncdlabs-taskwarrior-mcp"],
        "environment": {
          "TASK_BIN": "/path/to/task",
          "TASKRC": "/path/to/.taskrc"
        }
      }
    }
  }
}
```

Restart or reload the client and confirm that the `task_*` tools are listed.

## Configuration

The server uses the Taskwarrior configuration and data for the user account running the MCP process. Optional environment variables:

| Variable | Purpose |
|---|---|
| `TASK_BIN` | Taskwarrior executable; defaults to `/opt/homebrew/bin/task` when present, otherwise `task` from `PATH` |
| `TASKRC` | Taskwarrior configuration file for this process |
| `TASK_AUTO_SYNC=0` | Disable automatic sync around tool operations; normally leave enabled |

Configure Taskwarrior 3's TaskChampion sync in `~/.taskrc` (or the file selected by `TASKRC`). Every replica joining one shared pool must use the same sync server URL, client ID, and encryption secret. Obtain those values from the pool administrator; do not put them in source control, prompts, or task annotations. See the [Taskwarrior sync guide](https://taskwarrior.org/docs/sync/) and [sync configuration reference](https://taskwarrior.org/docs/man/task-sync.5/).

## Workflow skill

The reusable agent instructions are in [`SKILL.md`](SKILL.md). They define the lifecycle and guardrails; the MCP tools perform the operations. Add the skill to each agent runtime's supported skill location and configure that runtime to connect to this server. Keep system-specific rules in its `AGENTS.md` or equivalent.

## Tool groups

The server exposes 22 tools under the `task_` prefix:

- **Find and inspect:** `task_sync`, `task_list`, `task_get`, `task_overview`, `task_agent_queue`, `task_review_queue`, `task_blocked_tasks`
- **Create and organize:** `task_add`, `task_modify`, `task_add_dependency`, `task_record_decision`
- **Claim and hand off:** `task_claim`, `task_start`, `task_annotate`, `task_stop`, `task_release`
- **Review and finish:** `task_submit_for_review`, `task_approve`, `task_complete`
- **Diagnose and bootstrap:** `task_doctor`, `task_setup`, `task_auto`

See [`docs/tools.md`](docs/tools.md) for schemas, lifecycle guards, and behavior details.

## Development

```sh
npm ci
npm run typecheck
npm test
```

`npm run test:integration` exercises Taskwarrior commands, sync, and MCP stdio. Run it only against a disposable Taskwarrior profile and isolated sync pool; it creates and removes real tasks. Read [`docs/development.md`](docs/development.md) first.

## License

MIT. See [LICENSE](LICENSE).
