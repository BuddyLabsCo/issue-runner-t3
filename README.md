# Issue Runner for T3 Code

Deliver GitHub Issues from native T3 Code task threads using [Issue Runner Core](https://github.com/BuddyLabsCo/issue-runner-core).

## Prerequisites

Meet the [Core prerequisites](https://github.com/BuddyLabsCo/issue-runner-core/blob/main/README.md#prerequisites), replacing the terminal multiplexer and Agent CLI requirements with these T3-specific checks:

- **T3 Code:** the `t3` CLI on `PATH` and at least one available, authenticated provider with advertised models (`orchestrator_capabilities`, `canRunChildTask: true`). Configure providers in T3 settings.
- **Access mode:** run Issue Runner's Agents in Full Access mode. Use only trusted repositories and environments; interactive permission approvals are outside the supported workflow.
- **Runner:** install with `npm install --global issue-runner-agent-t3`; check `issue-runner-t3 --version`.
- **Core control** — Register the [Core MCP server](#core-control-mcp) globally as `issue-runner-mcp` in each Agent harness used by the Supervisor or Recovery Agents.

### Install the companion skill

With Runner stopped, copy the complete `issue-runner-agent-t3/skills/issue-runner-t3` directory from `npm root -g` into your T3 provider's active Skills directory. Verify the installed CLI version and destination first. Back up any existing Skill outside the destination, replace the entire directory and compare the result with the package copy. Restore the backup if replacement fails.

Install the `issue-runner-handoff` Skill from the Core dependency resolved by the installed Runner package for every Worker provider. Setup checks the full companion bundle and Handoff Skill compatibility.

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

Use the exact name `issue-runner-mcp` so both Agent profiles can find the server. Adapt this entry to your harness's MCP configuration format.

```json
{
  "issue-runner-mcp": {
    "command": "issue-runner-t3",
    "args": ["mcp"]
  }
}
```

On Windows, use `node` as the command to bypass the npm `.cmd` shim for stdio. Pass the absolute path to `issue-runner-agent-t3/dist/cli.js` under `npm root -g` as the first argument, followed by `mcp`.

Verify the connection by calling `listRuns` through the harness. An empty `runs` array is valid. Both roles can query `listRuns` and `getRunStatus`. Only the Supervisor may use `respondToPause` and `endRun`.

Run `issue-runner-t3 --help` for the CLI commands.

## Setup and launch

### Manual commands

Use [manual invocation](skills/issue-runner-t3/references/manual.md) in the T3 Project conversation.

1. `$issue-runner-t3 setup` — check prerequisites, including Full Access, T3 authorization and access to the `issue-runner-mcp` MCP server. Approve any installation, repair or settings change before it happens.
2. `$issue-runner-t3 init` — create the Project files, then review the generated configuration and confirm only the prompts for enabled workflows. Existing Projects are preserved.
3. `$issue-runner-t3 run` — start a dedicated Supervisor for the selected Delivery Task. The Supervisor launches Runner in its Integrated Terminal and coordinates delivery.
4. `$issue-runner-t3 upgrade` — check versions before proposing an upgrade. Approve the target version and confirm Runner has stopped before updating the CLI and complete Skill bundle together.
5. `$issue-runner-t3 cleanup` — review the owning Project's deletion plan, confirm Runner has stopped, and approve cleanup. Preserve `config.yaml` and all User Prompts under `prompts/`.

### Automatic delivery

For development or documentation tasks, the AI can [start delivery automatically](skills/issue-runner-t3/references/automatic.md). It selects work within your request and follows the same [run workflow](skills/issue-runner-t3/references/run.md) without asking for confirmation. You can also start `run` manually.

Only `run` can start automatically. If prerequisites are missing, the AI suggests the relevant manual command.

## Configuration

T3 related settings in `~/.issue-runner-t3/runner/<project>/config.yaml`:

```yaml
platformAdapter:
  mcpUrl: http://127.0.0.1:3773/mcp # Omit for the local default.

agents:
  implement:
    start: 't3 start --provider <instance-id> --model <model>'
    resume: 't3 resume {sessionref}'
  # Same settings for review, ciRepair, conflictRepair and documentation.
```

Use `--option <id>=<value>` for string choices and `--boolean-option <id>=true|false` for Boolean options, based on the selected model's advertised values. For example, `--option effort=high --boolean-option fastMode=false` preserves the string and Boolean types. Even `--option choice=true` is a string. Update existing Boolean settings from `--option` to `--boolean-option` before running.

See the [code architecture](docs/code-architecture.md) for module ownership and the [T3 protocol](docs/t3-protocol.md) for native interfaces and interaction sequences.
