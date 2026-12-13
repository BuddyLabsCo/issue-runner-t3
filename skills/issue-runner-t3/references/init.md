# Initialize a Project

Require Full Access and resolve the [Project parameters](project.md) as needed. If `<launchDirectory>/<projectKey>` exists, compare `config.yaml` with `<repository>` and `<checkout>`. Link existing files by absolute path, report mismatches or missing files and stop without changes.

For a new Project, resolve `<mcpUrl>` and `<agentStart>`. From `<launchDirectory>` (create it if needed), run `issue-runner-t3 init --project <projectKey>`. On failure, report the error and preserve any partial output.

## Configuration

Fill in the generated `config.yaml`. Preserve unrelated defaults and comments.

```yaml
repository: <repository>
checkout: <checkout>
platformAdapter:
  mcpUrl: <mcpUrl>
issueLabel: ready-for-agent
tracker:
  reservationLabel: runner:reserved
workflow:
  docMaintainTriggerLabel: ""
  review: true
  maxReviewRounds: 2
maxBatchSize: 2
codeHost:
  adminMerge: false
```

Under `agents`, apply this profile to `implement`, `review`, `ciRepair`, `conflictRepair` and `documentation`. Verify overrides against the same catalog requirements.

```yaml
start: '<agentStart>'
resume: 't3 resume {sessionref}'
```

## Review

Go through the settings below one at a time. Briefly explain what each setting controls and how it affects delivery. Ask for the user's choice and write it to `config.yaml` before moving on.

1. Automatic Documentation Maintenance. If enabled, confirm a nonempty trigger label and `maintenanceTicket` title, body and label.
2. Independent Review. If enabled, confirm a positive round limit.
3. Batch size (positive integer).
4. Administrator merge bypass, subject to GitHub permissions.

Use absolute file links. After `config.yaml` approval, show, edit and confirm each prompt in order.

1. `implement.md`
2. `review.md` only if Review is enabled
3. `documentation.md` only if automatic Documentation Maintenance is enabled

Report `<launchDirectory>/<projectKey>` and suggest `$issue-runner-t3 run`.
