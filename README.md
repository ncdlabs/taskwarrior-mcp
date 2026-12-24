# Taskwarrior MCP

[![Taskwarrior MCP MCP server – quality and maintenance score on Glama](https://glama.ai/mcp/servers/ncdlabs/taskwarrior-mcp/badges/card.svg)](https://glama.ai/mcp/servers/ncdlabs/taskwarrior-mcp)

An stdio MCP server that gives coding agents structured access to a shared Taskwarrior 3 / TaskChampion task pool. Codex, OpenCode, and other MCP clients use the same 30 lifecycle tools.

The server invokes the local `task` command and does not open a network port. For a pool used by multiple agents, run the MCP process on one designated Taskwarrior host and have every agent connect to that host. Do not run independent MCP writers on separate Taskwarrior replicas for the same pool: TaskChampion sync replicates task history but does not provide a distributed claim lock.

## Requirements

- Node.js 20 or newer
- Taskwarrior 3.x on `PATH` (or set `TASK_BIN`)
- A configured TaskChampion pool
- For a multi-agent pool, one designated writer host and a shared Unix account/profile for all MCP sessions

Taskwarrior 2.x uses the older taskd sync protocol and is not compatible with Taskwarrior 3's TaskChampion sync. Install Taskwarrior using the [official download instructions](https://taskwarrior.org/download/).

## Install from npm

Install the command globally:

```sh
npm install --global ncdlabs-taskwarrior-mcp
```

Or let an MCP client download and run it with `npx --yes ncdlabs-taskwarrior-mcp`.

## Install from source

```sh
git clone https://github.com/ncdlabs/taskwarrior-mcp.git
cd taskwarrior-mcp
npm ci
npm run build
```

The source build creates `dist/mcp-server.js`; MCP clients launch it over stdio.

## TaskChampion sync setup (local or remote)

Use the `task_setup` MCP tool to generate a setup script for your platform:

- **Local (on-machine) sync server:** `syncMode: "local"` installs Taskwarrior, installs/configures `taskchampion-sync-server` locally, creates a local service (launchd on macOS / systemd user service on Linux), and writes Taskwarrior sync settings to `~/.taskrc`.
- **Remote sync server:** `syncMode: "remote"` installs Taskwarrior and writes Taskwarrior sync settings for an existing remote TaskChampion server (the current shared-pool setup).
- **Taskwarrior only:** `syncMode: "none"` installs Taskwarrior without configuring sync.

The generated script uses placeholders for missing secrets (`__TASKCHAMPION_CLIENT_ID__`, `__TASKCHAMPION_ENCRYPTION_SECRET__`, and for remote mode `__TASKCHAMPION_SYNC_URL__`). Replace placeholders with real values from your server administrator or generate them for a local server. Do not commit secrets.

### Codex (shared writer host)

For a shared pool, set up Taskwarrior and install this package on the designated writer host. Configure SSH access for each agent host to log in as the same Unix account. In `~/.codex/config.toml`, launch the server remotely over SSH:

```toml
[mcp_servers.taskwarrior]
command = "ssh"
args = ["taskwarrior-writer", "npx", "--yes", "ncdlabs-taskwarrior-mcp"]
```

The SSH alias `taskwarrior-writer` belongs in the agent host's `~/.ssh/config` and should point to the designated machine. For source installs, replace the remote `npx ...` command with `node /absolute/path/to/taskwarrior-mcp/dist/mcp-server.js`. Each SSH session runs a stdio server on the writer host; all sessions use the same local Taskwarrior database and the MCP file locks serialize their mutations.

### OpenCode (shared writer host)

In `opencode.json` (OpenCode v2):

```jsonc
{
  "mcp": {
    "servers": {
      "taskwarrior": {
        "type": "local",
        "command": ["ssh", "taskwarrior-writer", "npx", "--yes", "ncdlabs-taskwarrior-mcp"]
      }
    }
  }
}
```

Restart or reload the client and confirm that the `task_*` tools are listed.

## Configuration

The server uses the Taskwarrior configuration and data for the user account running the MCP process. On the designated writer host, all MCP sessions must use the same Unix account, Taskwarrior profile, and lock directory. Optional environment variables:

| Variable | Purpose |
|---|---|
| `TASK_BIN` | Taskwarrior executable; defaults to `/opt/homebrew/bin/task` when present, otherwise `task` from `PATH` |
| `TASKRC` | Taskwarrior configuration file for this process |
| `TASK_AUTO_SYNC=0` | Disable automatic sync around tool operations; normally leave enabled |
| `TASK_ALLOW_UDAS=1` | Allow custom UDA reads/writes for a Taskwarrior profile that defines those UDAs |
| `TASK_WRITER_HOST` | Designated writer hostname; when set, mutations are refused on other hosts |
| `TASK_ALLOWED_ACTORS` | Comma-separated allowlist of actor names; when set, other actors are rejected |
| `TASK_REQUIRE_ACTOR=1` | Reject missing/blank/default `agent` actor values |
| `TASK_GLOBAL_MUTATION_LOCK=0` | Disable the process-local global mutation lock (not recommended for shared writer hosts) |

Configure Taskwarrior 3's TaskChampion sync in `~/.taskrc` (or the file selected by `TASKRC`) on the writer host. Obtain sync configuration from the pool administrator; do not put secrets in source control, prompts, or task annotations. Agent hosts should use the MCP connection above rather than maintain independent writable replicas. The per-task file lock coordinates cooperating MCP processes on the writer host; it does not coordinate direct Taskwarrior commands or other writers that bypass this MCP server. See the [Taskwarrior sync guide](https://taskwarrior.org/docs/sync/) and [sync configuration reference](https://taskwarrior.org/docs/man/task-sync.5/).

## Workflow skill

The reusable agent instructions are in [`SKILL.md`](SKILL.md). They define the lifecycle and guardrails; the MCP tools perform the operations. Add the skill to each agent runtime's supported skill location and configure that runtime to connect to this server. Keep system-specific rules in its `AGENTS.md` or equivalent.

## Tool groups

The server exposes 20 tools under the `task_` prefix:

- **Find and inspect:** `task_sync`, `task_list`, `task_get`, `task_summarize`
- **Create and organize:** `task_add`, `task_modify`, `task_delete`, `task_denotate`, `task_record_decision`
- **Claim and hand off:** `task_claim`, `task_start`, `task_annotate`, `task_stop`, `task_release`
- **Review and finish:** `task_submit_for_review`, `task_approve`, `task_complete`
- **Diagnose and bootstrap:** `task_doctor`, `task_setup`, `task_auto`

`task_list` offers `tasks`, `actionable`, `claimed_by_actor`, `review`, `blocked`, and `waiting` views. `task_summarize` reports lifecycle counts, filtered matching counts, projects, and tags. `task_modify` adds and removes dependencies through its `depends` and `remove_depends` fields.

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
