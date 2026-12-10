---
name: issue-runner-t3
description: Deliver authorized GitHub Issues or standalone documentation through Issue Runner in T3 Code. Invoke proactively for an authorized Delivery Task or explicitly with $issue-runner-t3 run. Also use for setup, init, upgrade, and cleanup.
---

# Issue Runner for T3 Code

Prepare the Runner host and Project, then launch an independent Supervisor for an authorized Delivery Task. Explicit and proactive run invocation follow the same workflow.

## Prepare project parameters (except upgrade)

- `checkout`: absolute owning T3 Project root, not the invoking Worktree. Resolve via `orchestrator_capabilities` (`parentThreadId`) → `t3_thread_read` (`thread.projectId`) → `t3_project_read` (`workspaceRoot`). Verify the returned Thread and Project IDs, Git checkout root, and that any invoking Worktree shares the checkout's Git common directory.
- `repository`: GitHub `owner/repo` from `git remote get-url origin` in `checkout`; strip `.git` and redact credentials.
- `projectKey`: repository name, e.g. `widget-api` for `acme/widget-api`.
- For `init` and `run`, retain the capabilities, nested Thread and Project records for the helpers.
- `launchDirectory` (`init`, `run`, and `cleanup` only): absolute path to `~/.issue-runner-t3/runner`. Create it only after approval of a fresh initialization. A Run requires a preconfigured Project.
- `mcpUrl` (`setup` and `init` only): the current T3 Server's [MCP URL](https://github.com/BuddyLabsCo/issue-runner-t3/blob/main/README.md#mcp-url). Default to `http://127.0.0.1:3773/mcp` when no other endpoint is configured. Resolve any ambiguity with the operator.

If a required parameter is missing, ambiguous, or invalid, resolve it before `init`, `run`, or `cleanup`. For `setup`, report gaps and continue independent checks.

## `$issue-runner-t3 setup`

1. Inspect prerequisites without changing anything. Check Node/npm, Git, GitHub CLI and authentication (`gh auth status`), the T3 CLI on PATH, and the other [Core and T3 prerequisites](https://github.com/BuddyLabsCo/issue-runner-t3/blob/main/README.md#prerequisites). Verify the installed Runner CLI version, npm package, and matching installed companion Skill. Flag the legacy `issue-runner-t3` npm package for removal if installed globally.
2. If the Project already has configuration, inspect its Worker profiles and effective endpoint without editing the file. Verify the endpoint belongs to this T3 environment. Run `issue-runner-t3 auth status <mcpUrl>` to verify the saved outside-client authorization. A missing or rejected grant requires an approved `auth login`; status alone must not sign in or repair credentials.
3. Inspect the invoking Thread and `orchestrator_capabilities`. Verify Full Access for the invoking AI and availability of Full Access for the Supervisor, Recovery Agent, and all five Worker roles. Check each configured Worker provider/model/options, or the inherited selection for a fresh Project. Verify `canRunChildTask: true` and the advertised selections and runtime modes. Report any unverified access or provider capability as a gap; do not treat missing information as confirmation.
4. Read global T3 MCP settings with `t3_mcp_servers_read` (omit `projectId`). Verify that the enabled `issue-runner` registration runs the installed CLI's Core stdio entry point. On Linux/macOS, propose:
   ```json
   {"issue-runner": {"command": "issue-runner-t3", "args": ["mcp"]}}
   ```
   On Windows, propose `command: "node"` and `args: [absoluteCliPath, "mcp"]`, where `absoluteCliPath` is the actual absolute path to the installed `issue-runner-agent-t3/dist/cli.js` under `npm root -g`. Verify the file and Node executable are available; the npm `.cmd` shim does not work for stdio.
   Accept correct manual configuration, including equivalent absolute executable paths. Verify the effective global and owning Project settings, including overrides. If a correction is needed, show the platform-specific command and args before requesting approval. After approval, use `t3_mcp_server_update` with name `issue-runner`, the approved command and args, and no `projectId`, or guide the operator through T3's native settings interface. Do not edit settings files directly. Re-read global and owning Project MCP settings to verify the effective enabled registration runs the installed Core stdio entry point and is not disabled or replaced by a Project override.
5. Locate the Core dependency resolved by the installed `issue-runner-agent-t3` package (not a separate global Core install). Check its version against the Runner package's pinned dependency. Locate Core's bundled `skills/issue-runner-handoff/SKILL.md` and verify the actual Handoff Skill available to every Worker provider matches that bundled version (compare content, allowing line-ending differences). A same-named Skill is not enough. If unavailable, stale, or shadowed by an incompatible copy, propose installing/replacing it from this Core bundle in the provider's active Skill directory. Report unverified availability if the provider's Skill directory or loaded version cannot be determined.
6. Report all gaps and the exact proposed actions. Obtain human confirmation before any installation, repair, sign-in, or settings change, including Full Access and Skill changes. Perform only the approved actions. Recheck each prerequisite and report remaining blockers; offer `init` when setup is ready.

## `$issue-runner-t3 upgrade`

1. Check latest `issue-runner-agent-t3`, both global packages, CLI links and Skill against the installed latest bundle if available.
2. If changes are needed, show version/actions. Require approval and confirmation all Runner processes stopped; do not inspect or terminate them.
3. Uninstall global legacy `issue-runner-t3` if present; install approved exact version globally if needed, including after legacy removal or broken CLI links. Replace the invoked Skill with the bundled Skill.
4. Stop on failure and report completed/failed actions.

## `$issue-runner-t3 init`

1. Verify setup prerequisites, the owning Project and checkout. Locate the installed npm bundle under `npm root -g` (`issue-runner-agent-t3/skills/issue-runner-t3`), not a copied Skill directory without its dependencies. Use Node to run the installed [initialization helper](scripts/initialize-project.mjs) with a JSON file as its sole argument (or JSON on stdin). Supply `project` from `t3_project_read`, `thread` from `t3_thread_read` (the nested Thread record), `capabilities` from `orchestrator_capabilities`, absolute `launchDirectory`, and the verified `mcpUrl` from setup (omit only for the verified local default). Include the advertised inherited provider/model/options in capabilities; query a catalog search if needed. The helper verifies identity and drafts from the installed Core templates without creating Project files.
2. If the helper returns `status: "existing"`, link the existing `config.yaml` and User Prompts with absolute file links. Report the settings and stop without changing anything. On missing files, identity mismatch or other errors, report the problem, link any existing configuration and User Prompts, and preserve all files. Do not initialize over a partial Project.
3. For `status: "draft"`, show the full proposed `configYaml` and the five Worker profiles (`implement`, `review`, `ciRepair`, `conflictRepair`, `documentation`). The initial selections are the invoking AI's provider, model and options; allow per-role edits using T3 start commands and literal `t3 resume {sessionref}`. Verify edited provider/model/options against the catalog. Require each selected provider to advertise Full Access; query the catalog again if modes are missing or null, and stop if Full Access remains unverified. Recheck Handoff Skill compatibility for any newly selected provider. Keep Core's defaults unless the operator chooses otherwise. Explain the [Core workflow](https://github.com/BuddyLabsCo/issue-runner-core/blob/main/README.md#workflow-overview) and confirm these settings individually:
   - **Documentation Maintenance:** after a Batch delivers an Issue with the trigger label, Core creates a Maintenance Ticket. Confirm whether to enable it; if enabled, confirm nonempty `maintenanceTicket.title`, `.body`, `.label` and `workflow.docMaintainTriggerLabel`. Leave the trigger empty to disable it.
   - **Review:** independent Review of implementation, with findings repaired in the original conversation. Confirm `workflow.review` and, if enabled, `workflow.maxReviewRounds` (positive integer, default 2).
   - **Batch size:** confirm `maxBatchSize` (positive integer, default 2).
   - **Administrator merge bypass:** confirm `codeHost.adminMerge`. GitHub still enforces the account's bypass permissions.
4. Present the contents of all three proposed `prompts` (`implement`, `review`, `documentation`). Explain which currently enabled workflows use them. Allow edits and confirm the final text of each. Keep the draft in memory or a temporary request, not in the Project.
5. Keep the draft's effective `platformAdapter.mcpUrl` equal to the verified endpoint in the request. If a different endpoint is needed, verify that it belongs to the owning T3 environment and run `auth status` there before preparing a new draft. Show the final configuration, User Prompts and destination paths. Obtain explicit human approval to create the Launch Directory if needed and initialize the Project with these exact contents. Only after approval, call the same helper with the original identity parameters and verified endpoint, updated capabilities if necessary, and `approvedDraft` containing the returned draft object with the agreed `configYaml` and `prompts`. The helper validates the agreed contents using Core and refuses an existing destination. If it fails, leave any partial output for inspection; report the error and stop.
6. Verify `status: "initialized"` and read back the generated `config.yaml` and three User Prompts. Confirm that they match the approved contents and provide absolute file links. Remove any temporary request. Report `launchDirectory`, `projectKey`, and that `$issue-runner-t3 run` is available. Init approval covers initialization only; run follows its own authorization rules.

## `$issue-runner-t3 run`

1. Identify the authorized Delivery Task from the conversation. Require Full Access and a verified owning Project, even when invoked from a Worktree. Resolve ambiguity or a change to delivery scope with the human. Do not request a second approval for authorized delivery, config edits, or Supervisor launch.
2. Inspect the Project config and User Prompts. Verify repository and checkout identity. Read the installed Core configuration template and applicable documentation to identify supported settings and defaults. Use `platformAdapter.mcpUrl` for the T3 endpoint (default: `http://127.0.0.1:3773/mcp`). Stop on missing prerequisites or unresolved mismatches.
3. Decide which supported config settings to change within the authorized Delivery Task, including Worker profiles and workflow settings. Preserve unrelated settings, repository/checkout identity and User Prompts. Do not expand the authorized delivery scope through settings, selection, or merge flags. Prepare the revised YAML as a draft without writing the Project file. Check the final Worker profiles against advertised T3 providers, models, options and Full Access runtime modes; query `orchestrator_capabilities` with a search if the catalog is incomplete. Leave `issueList` to the selection below.

| Requested work | Selection JSON | `issueList` effect | Core selector |
| --- | --- | --- | --- |
| One Issue | `{"kind":"issue","issue":42}` | Preserve | `--issue 42` |
| Multiple independent Issues | `{"kind":"issues","issues":[42,43]}` | Set list | `--issue` |
| All eligible children | `{"kind":"parent","parent":42}` | Clear to `[]` | `--parent 42` |
| Specific children | `{"kind":"children","parent":42,"issues":[43,44]}` | Set list | `--parent 42` |
| Standalone documentation | `{"kind":"document"}` | Preserve | `--document` |

Add `"noAutoMerge": true` to the selection only for a single numbered Issue or standalone documentation when manual PR review is authorized.

4. Run the installed package's [preparation helper](scripts/prepare-delivery.mjs) using Node. Locate the matching npm bundle under `npm root -g` (`issue-runner-agent-t3/skills/issue-runner-t3`), not a copied Skill directory without the package's dependencies. Supply a JSON file as the sole argument (or JSON on stdin). Include `project` from `t3_project_read`, `thread` from `t3_thread_read` (the nested Thread record), `capabilities` from `orchestrator_capabilities` (including the advertised selections for all configured Workers), absolute `launchDirectory`, and `selection` from the table. If changing config settings, also include `originalConfigYaml` (the exact originally read text) and `configYaml` (the revised YAML text). The helper verifies the owning checkout, requested Issues and specific Parent membership with read-only GitHub queries. Before writing, it validates the exact effective YAML and required prompts through the installed Core loader in a temporary Project, validates each configured Worker against the advertised capabilities, and checks outside-client authorization by reading the exact invoking Thread and owning Project identity at the effective endpoint. Only then does it save the config and return native launch arguments. Core owns eligibility and execution. Stop on any failure; do not launch an unverified task. Remove any temporary request file after preparation.
5. Review the returned effective configuration, command, and scope. Invoke native `t3_thread_launch` with the returned JSON arguments. It includes the complete installed [Supervisor role](references/supervisor.md), task context and effective configuration, `projectId` of the owning Project, `workspaceStrategy: {type: "root"}`, and Full Access. Omit `modelSelection` so the Supervisor inherits your selection. Do not use a subagent, create a Worktree, or launch Runner in this conversation. On an uncertain launch receipt, reconcile the exact request using its returned `clientRequestId` rather than creating another Supervisor.
6. Verify the acknowledged Supervisor Thread belongs to the owning Project and has no Worktree. Report its native link, the selection and changed settings, and absolute links to the config and relevant User Prompts. Return to the original task without waiting for Runner or joining the Supervisor's Native Turn. The Supervisor handles its own Terminal launch and subsequent events.

## `$issue-runner-t3 cleanup`

Verify the Project directory `<launchDirectory>/<projectKey>` matches the current repository and checkout. Show the deletion list and ask the operator to confirm Runner is stopped and approve cleanup. Recursively delete all entries, including hidden files, except `config.yaml` and `prompts/`, without following symbolic links. Verify and report the result.
