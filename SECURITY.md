# Security

Report vulnerabilities privately to the repository owner before opening a public issue.

The server is intended to be launched by an MCP client over stdio, directly or through a protected remote command such as SSH. It executes the local Taskwarrior binary with the current user's privileges and accesses that user's Taskwarrior profile. Do not expose it through an unauthenticated network transport.

For agents sharing one TaskChampion pool, designate one host as the MCP writer and connect agent sessions to it over a protected channel such as SSH. Configure `TASK_WRITER_HOST` on that host so mutations fail fast elsewhere. The MCP locks are local filesystem locks (per-task plus a global mutation lock) that coordinate MCP processes on that host using the same account and profile; they cannot coordinate independent hosts, direct Taskwarrior CLI writers, or other tools that bypass this MCP server. Do not configure separate MCP writers on independent replicas for the same shared pool.

For stronger workflow control, set `TASK_ALLOWED_ACTORS` and/or `TASK_REQUIRE_ACTOR=1`. These are operator-configured guardrails, not cryptographic authentication. The real trust boundary is the protected stdio/SSH launch channel and the Unix account that can run the server.

Task data sent to a TaskChampion sync server is encrypted by Taskwarrior. Protect the local Taskwarrior configuration and encryption secret. Never place secrets in prompts, task annotations, or source control.
