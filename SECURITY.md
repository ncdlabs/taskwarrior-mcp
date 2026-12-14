# Security

Report vulnerabilities privately to the repository owner before opening a public issue.

The server is intended to be launched by an MCP client over stdio, directly or through a protected remote command such as SSH. It executes the local Taskwarrior binary with the current user's privileges and accesses that user's Taskwarrior profile. Do not expose it through an unauthenticated network transport.

For agents sharing one TaskChampion pool, designate one host as the MCP writer and connect agent sessions to it over a protected channel such as SSH. The MCP locks are local filesystem locks: they coordinate MCP processes on that host using the same account and profile, but cannot coordinate independent hosts or direct Taskwarrior writers. Do not configure separate MCP writers on independent replicas for the same shared pool.

Task data sent to a TaskChampion sync server is encrypted by Taskwarrior. Protect the local Taskwarrior configuration and encryption secret. Tool guards and actor labels are workflow conventions, not authenticated authorization boundaries.
