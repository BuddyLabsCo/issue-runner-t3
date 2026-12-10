# Issue Runner for T3 Code

Deliver GitHub Issues from native T3 Code task threads using [Issue Runner Core](https://github.com/BuddyLabsCo/issue-runner-core).

## Prerequisites

Meet the [Core prerequisites](https://github.com/BuddyLabsCo/issue-runner-core/blob/main/README.md#prerequisites), replacing the terminal multiplexer and Agent CLI requirements with these T3-specific checks:

- **T3 Code:** the `t3` CLI on `PATH` and at least one available, authenticated provider with advertised models (`orchestrator_capabilities`, `canRunChildTask: true`). Configure providers in T3 settings.
- **Access mode:** run Issue Runner's Agents in Full Access mode. Use only trusted repositories and environments; interactive permission approvals are outside the supported workflow.
- **Runner:** install with `npm install --global issue-runner-agent-t3`; check `issue-runner-t3 --version`.

### Install the companion skill

Install the [companion skill](skills/issue-runner-t3/) in your T3 provider's skill directory.
Install the `issue-runner-handoff` Skill bundled with Runner's pinned Core dependency for every Worker provider. Setup checks that the installed Skills match their respective bundles.

### MCP URL

Use the current T3 Server's loopback address followed by `/mcp`. The runtime record is `userdata/server-runtime.json` under `T3CODE_HOME` (default `~/.t3`). The default URL is `http://127.0.0.1:3773/mcp`; see [T3's MCP URL instructions](https://github.com/pingdotgg/t3code/blob/main/docs/user/outside-agents.md#get-the-mcp-url) for other addresses.

### MCP authorization

Check authorization:

```bash
issue-runner-t3 auth status
```

If access is missing or invalid, sign in and approve the browser request:

```bash
issue-runner-t3 auth login
```

For a nondefault endpoint, append its URL to both commands and set `platformAdapter.mcpUrl` in the Project configuration.

### Core control MCP

The installed `issue-runner-t3 mcp` command serves Core 2.0's shared stdio MCP server. It does not require T3 authorization, an initialized Project, or a live Run.

Configure an MCP client to start the server:

```json
{
  "issue-runner": {
    "command": "issue-runner-t3",
    "args": ["mcp"]
  }
}
```

On Windows, use `node` as the command to bypass the npm `.cmd` shim for stdio. Pass the absolute path to `issue-runner-agent-t3/dist/cli.js` under `npm root -g` as the first argument, followed by `mcp`.

The server exposes `listRuns`, `getRunStatus`, `respondToPause`, and `endRun`. Run `issue-runner-t3 --help` for the CLI commands.

## Setup and launch

In the T3 Project conversation:

1. `$issue-runner-t3 setup` — inspect prerequisites, including Full Access, outside-client authorization, and global Core MCP registration. Approve any installation, repair or settings change before it happens.
2. `$issue-runner-t3 init` — review the owning Project's proposed Core settings, five Worker profiles and User Prompts. Approve the draft before initialization creates files. Existing Projects are preserved.
3. `$issue-runner-t3 run` — launch Runner.
4. `$issue-runner-t3 upgrade` — update Runner and the Skill.
5. `$issue-runner-t3 cleanup` — remove Project state, preserving `config.yaml` and `prompts/`.

## Configuration

T3 related settings in `~/.issue-runner-t3/runner/<project>/config.yaml`:

```yaml
platformAdapter:
  mcpUrl: http://127.0.0.1:3773/mcp # Omit for the local default.

agents:
  implement:
    start: 't3 start --provider <instance-id> --model <model>' # Optional: --option <id>=<value>
    resume: 't3 resume {sessionref}'
  # Same settings for review, ciRepair, conflictRepair and documentation.
```

See the [code architecture](docs/code-architecture.md) for module ownership and the [T3 protocol](docs/t3-protocol.md) for native interfaces and interaction sequences.
