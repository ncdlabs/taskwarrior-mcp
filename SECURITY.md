# Security

Report vulnerabilities privately to the repository owner before opening a public issue.

The server is intended to be launched locally by an MCP client using stdio. It executes the local Taskwarrior binary with the current user's privileges and accesses that user's Taskwarrior profile. Do not expose it through an unauthenticated network transport.

Task data sent to a TaskChampion sync server is encrypted by Taskwarrior. Protect the local Taskwarrior configuration and encryption secret. Tool guards and actor labels are workflow conventions, not authenticated authorization boundaries.
