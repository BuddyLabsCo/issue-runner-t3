# Resolve Project parameters

Resolve only the required variables. Stop on missing, ambiguous or invalid values.

- `projectId` — `orchestrator_capabilities` (`parentThreadId`) → `t3_thread_read` (`thread.projectId`). Verify the Thread ID.
- `checkout` — Absolute `workspaceRoot` from `t3_project_read(projectId)`. Verify the Project ID, Git root and any invoking Worktree's shared Git common directory.
- `repository` — GitHub `owner/repo` from `git remote get-url origin` in `checkout`. Strip `.git` and credentials.
- `projectKey` — Repository name matching `^[A-Za-z0-9._-]+$`, excluding `.` and `..`.
- `launchDirectory` — Absolute path to `~/.issue-runner-t3/runner`. Only `init` may create it.
- `mcpUrl` — Current T3 Server's [MCP URL](https://github.com/BuddyLabsCo/issue-runner-t3/blob/main/README.md#mcp-url). For `run`, verify the effective `platformAdapter.mcpUrl` (default `http://127.0.0.1:3773/mcp`) belongs to this server.
- `agentStart` — Build `t3 start --provider <instance-id> --model <model>` from `orchestrator_capabilities` (`inheritedProviderInstanceId`, `inheritedModel`, `inheritedOptions`). Append `--option <id>=<value>` for strings and `--boolean-option <id>=true|false` for Booleans. Verify the selection, `canRunChildTask: true` and Full Access against the catalog.
