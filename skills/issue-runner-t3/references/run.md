# Deliver a task

## Prepare delivery

Require Full Access and resolve the [Project parameters](project.md). Verify `<launchDirectory>/<projectKey>/config.yaml` matches `<repository>`, `<checkout>` and the effective `<mcpUrl>`. Stop on mismatch or missing config or required prompts.

- `scope` — Selected Issues, Parent and children, or documentation target, including the user's merge preferences.
- `selector` — CLI arguments for `<scope>` from the table. Substitute the actual Issue numbers.
- `expectedIssueList` — The exact `issueList` required by `<scope>` in the table, including `[]`. Omit this field from the Supervisor YAML for rows marked `Preserve`.
- `runnerCommand` — `issue-runner-t3 run --project=<projectKey> <selector>`. For manual PR review, use `--no-auto-merge` with `--issue <number>` or `--document` and reject all other selectors.

Update only `issueList` as shown.

| Selected work | Selector | `issueList` |
| --- | --- | --- |
| One Issue | `--issue 42` | Preserve |
| Independent Issues | `--issue` | Set to `[42, 43]` |
| All eligible children | `--parent 42` | Clear to `[]` |
| Specific children | `--parent 42` | Set to `[43, 44]` |
| Standalone documentation | `--document` | Preserve |

## Launch the Supervisor

- `referencesDirectory` — Absolute path to the directory containing this file and `supervisor.md`.

1. Launch exactly one Supervisor for this Delivery Task. Call `t3_thread_launch` with `projectId: <projectId>`, `workspaceStrategy: {type: "root"}` and `runtimeMode: "full-access"`. Omit `modelSelection` and `delegatedFrom`.
2. Set `message` to [supervisor.md](supervisor.md) verbatim followed by this YAML with all placeholders resolved.

   ```yaml
   referencesDirectory: <referencesDirectory>
   scope: <scope>
   expectedIssueList: <expectedIssueList>
   projectId: <projectId>
   repository: <repository>
   checkout: <checkout>
   launchDirectory: <launchDirectory>
   runnerCommand: <runnerCommand>
   ```

3. Report the Supervisor's native link, selection and absolute links to the config and required prompts. Do not wait for delivery to complete.
