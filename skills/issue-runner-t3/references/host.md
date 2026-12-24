# Runner host

## Setup

1. Check the [Issue Runner T3 prerequisites](https://github.com/BuddyLabsCo/issue-runner-t3/blob/main/README.md#prerequisites) without making changes, using [`mcpUrl`](https://github.com/BuddyLabsCo/issue-runner-t3/blob/main/README.md#mcp-url) where applicable. Report gaps and unverified permissions. Flag the legacy `issue-runner-t3` npm package for removal if installed globally.
2. Get the operator's approval for repairs and sign-ins, then address each reported gap in turn.
3. Recheck and report remaining blockers. Offer `init` when setup is ready.

## Upgrade

1. Check the latest `issue-runner-agent-t3` version, both global packages, CLI links, and the installed Skill against the latest bundle when available.
2. Check the two MCP connections. Run `issue-runner-t3 auth status` against the current [T3 MCP URL](https://github.com/BuddyLabsCo/issue-runner-t3/blob/main/README.md#mcp-url). In a Supervisor provider session, check that [Core control MCP](https://github.com/BuddyLabsCo/issue-runner-t3/blob/main/README.md#core-control-mcp) is available as `issue-runner-mcp` and its command resolves to the installed Runner. Check each provider used for Supervisor sessions.
3. If every check passes and the CLI and Skill are current, go to verification. Otherwise show the target version and planned actions, including any MCP repair. Require approval and confirmation that all Runner processes have stopped. Leave process inspection and termination to the operator.
4. Uninstall global legacy `issue-runner-t3` if present. Install the approved exact version globally when needed, including after legacy removal or broken CLI links. Replace the invoked Skill with the bundled Skill.
5. Repair the approved MCP gaps. If T3 authorization is invalid, run `issue-runner-t3 auth login` against the same endpoint. Use `t3_mcp_server_update` to add or repair the T3 agent registration for `issue-runner-mcp`, backed by `issue-runner-t3 mcp` or the [Windows stdio command](https://github.com/BuddyLabsCo/issue-runner-t3/blob/main/README.md#core-control-mcp). Reuse a working registration.
6. Verify the CLI version, installed Skill, and T3 authorization. Call `issue-runner-mcp`'s read-only `listRuns` from each Supervisor provider, using a fresh session if it needs to load the updated registration. Stop on failure and report completed actions and blockers.
