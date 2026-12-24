# Runner host

## Setup

1. Check the [Issue Runner T3 prerequisites](https://github.com/BuddyLabsCo/issue-runner-t3/blob/main/README.md#prerequisites) without making changes, using [`mcpUrl`](https://github.com/BuddyLabsCo/issue-runner-t3/blob/main/README.md#mcp-url) where applicable. Report gaps and unverified permissions. Flag the legacy `issue-runner-t3` npm package for removal if installed globally.
2. Get the operator's approval for repairs and sign-ins, then address each reported gap in turn.
3. Recheck and report remaining blockers. Offer `init` when setup is ready.

## Upgrade

Check [T3 MCP authorization](https://github.com/BuddyLabsCo/issue-runner-t3/blob/main/README.md#mcp-authorization) and the Supervisor's [`issue-runner-mcp` registration](https://github.com/BuddyLabsCo/issue-runner-t3/blob/main/README.md#core-control-mcp) during upgrade. Include needed repairs in the approval plan, then apply them and verify with `auth status` and `listRuns`.

1. Check latest `issue-runner-agent-t3`, both global packages, CLI links and Skill against the installed latest bundle if available.
2. If changes are needed, show version/actions. Require approval and confirmation all Runner processes stopped; do not inspect or terminate them.
3. Uninstall global legacy `issue-runner-t3` if present; install approved exact version globally if needed, including after legacy removal or broken CLI links. Replace the invoked Skill with the bundled Skill.
4. Stop on failure and report completed/failed actions.
