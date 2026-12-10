import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { isMap, parseDocument } from "yaml";
import { callMcp } from "../../../dist/authorization.js";
import { normalizeEndpoint } from "../../../dist/credentials.js";
import {
  enhancementSettings,
  pauseGuidanceEnabled,
} from "../../../dist/t3-config.js";

const positiveIssue = (number) => Number.isSafeInteger(number) && number > 0;

function select({ kind, issue, issues, parent, noAutoMerge = false }) {
  const list =
    Array.isArray(issues) &&
    issues.length > 0 &&
    issues.every(positiveIssue) &&
    new Set(issues).size === issues.length;
  if (
    typeof noAutoMerge !== "boolean" ||
    (noAutoMerge && !["issue", "document"].includes(kind))
  )
    throw new Error(
      "--no-auto-merge requires a numbered --issue or --document.",
    );
  const forms = {
    issue: () =>
      positiveIssue(issue) &&
      issues === undefined &&
      parent === undefined && {
        args: ["--issue", String(issue)],
        numbers: [issue],
      },
    issues: () =>
      list &&
      issue === undefined &&
      parent === undefined && {
        args: ["--issue"],
        numbers: issues,
        issueList: issues,
      },
    parent: () =>
      positiveIssue(parent) &&
      issue === undefined &&
      issues === undefined && {
        args: ["--parent", String(parent)],
        numbers: [parent],
        issueList: [],
      },
    children: () =>
      positiveIssue(parent) &&
      list &&
      issue === undefined &&
      !issues.includes(parent) && {
        args: ["--parent", String(parent)],
        numbers: [parent, ...issues],
        issueList: issues,
        parent,
      },
    document: () =>
      issue === undefined &&
      issues === undefined &&
      parent === undefined && { args: ["--document"], numbers: [] },
  };
  const selected = Object.hasOwn(forms, kind) && forms[kind]();
  if (!selected) throw new Error("Invalid Delivery Task selection.");
  if (noAutoMerge) selected.args.push("--no-auto-merge");
  return selected;
}

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

function projectIdentity(project, thread) {
  if (
    !project?.id ||
    !thread?.threadId ||
    thread.projectId !== project.id ||
    thread.runtimeMode !== "full-access"
  )
    throw new Error(
      "Verify the invoking Thread, owning Project and Full Access mode.",
    );
  if (!isAbsolute(project.workspaceRoot))
    throw new Error("Project root must be absolute.");
  // Native realpath also resolves Windows short (8.3) path names.
  const checkout = realpathSync.native(project.workspaceRoot);
  if (
    realpathSync.native(git(checkout, "rev-parse", "--show-toplevel")) !==
    checkout
  )
    throw new Error("Project root is not the checkout root.");
  if (thread.worktreePath) {
    const worktree = realpathSync.native(thread.worktreePath);
    if (
      realpathSync.native(git(worktree, "rev-parse", "--show-toplevel")) !==
        worktree ||
      realpathSync.native(
        git(
          worktree,
          "rev-parse",
          "--path-format=absolute",
          "--git-common-dir",
        ),
      ) !==
        realpathSync.native(
          git(
            checkout,
            "rev-parse",
            "--path-format=absolute",
            "--git-common-dir",
          ),
        )
    )
      throw new Error(
        "Invoking Worktree does not belong to the Project checkout.",
      );
  }
  const remote = git(checkout, "remote", "get-url", "origin");
  // Accept GitHub HTTPS, ssh:// and SCP-style SSH remotes; never emit credentials.
  const normalized = remote.replace(
    /^git@github\.com:/i,
    "ssh://git@github.com/",
  );
  let url;
  try {
    url = new URL(normalized);
  } catch {
    throw new Error("Project origin must identify a GitHub repository.");
  }
  const repository = url.pathname.replace(/^\//, "").replace(/\.git$/i, "");
  if (
    url.hostname.toLowerCase() !== "github.com" ||
    !["https:", "ssh:"].includes(url.protocol) ||
    !/^[\w.-]+\/[\w.-]+$/.test(repository)
  )
    throw new Error("Project origin must identify a GitHub repository.");
  const projectKey = repository.split("/")[1];
  if ([".", ".."].includes(projectKey)) throw new Error("Invalid Project key.");
  return { checkout, repository, projectKey };
}

function configDocument(source, checkout, repository) {
  const document = parseDocument(source);
  if (document.errors.length || !isMap(document.contents))
    throw new Error("Invalid Project config.yaml.");
  const config = document.toJS();
  if (
    typeof config.repository !== "string" ||
    config.repository.toLowerCase() !== repository.toLowerCase() ||
    typeof config.checkout !== "string" ||
    !isAbsolute(config.checkout) ||
    realpathSync.native(config.checkout) !== checkout
  )
    throw new Error(
      "Project config.yaml does not match the owning repository and checkout.",
    );
  if (
    config.issueList !== undefined &&
    (!Array.isArray(config.issueList) ||
      !config.issueList.every(positiveIssue) ||
      new Set(config.issueList).size !== config.issueList.length)
  )
    throw new Error("Invalid Project issueList.");
  return document;
}

async function loadEffectiveConfig(projectKey, source, prompts, selection) {
  // Core's pinned package has no public validation export. Reuse its installed
  // loader on a disposable Project rather than maintain another schema or run Core.
  const { loadProject } = await import(
    new URL("config.js", import.meta.resolve("issue-runner-core/cli"))
  );
  const scratch = mkdtempSync(join(tmpdir(), "issue-runner-validate-"));
  try {
    const project = join(scratch, projectKey);
    mkdirSync(join(project, "prompts"), { recursive: true });
    for (const prompt of prompts)
      copyFileSync(prompt, join(project, "prompts", basename(prompt)));
    writeFileSync(join(project, "config.yaml"), source, { mode: 0o600 });
    const { config } = await loadProject(scratch, projectKey, {
      requireDocumentationMaintenance: selection.kind === "document",
    });
    return config;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function validateProfiles(config, capabilities, thread) {
  if (
    capabilities?.parentThreadId !== thread.threadId ||
    capabilities.runtimeMode !== "full-access" ||
    !Array.isArray(capabilities.providers)
  )
    throw new Error(
      "Verify T3 capabilities for the invoking Full Access Thread.",
    );
  for (const [role, profile] of Object.entries(config.agents)) {
    if (!profile) continue;
    const invalid = () =>
      new Error(`Invalid or unavailable T3 Worker profile: ${role}.`);
    if (
      (profile.agent !== undefined && profile.agent !== "t3") ||
      !/^t3\s+resume\s+\{sessionref\}$/.test(profile.resume.trim())
    )
      throw invalid();
    const [tool, action, ...args] = profile.start.trim().split(/\s+/);
    if (tool !== "t3" || action !== "start") throw invalid();
    const { values, tokens } = parseArgs({
      args,
      options: {
        provider: { type: "string" },
        model: { type: "string" },
        option: { type: "string", multiple: true },
      },
      tokens: true,
    });
    if (
      tokens.filter((t) => t.kind === "option" && t.name === "provider")
        .length !== 1 ||
      tokens.filter((t) => t.kind === "option" && t.name === "model").length !==
        1
    )
      throw invalid();
    const provider = capabilities.providers.find(
      (p) =>
        p.providerInstanceId === values.provider && p.canRunChildTask === true,
    );
    const model = provider?.models?.find((m) => m.id === values.model);
    if (
      !model ||
      (provider.runtimeModes && !provider.runtimeModes.includes("full-access"))
    )
      throw invalid();
    const seen = new Set();
    for (const option of values.option ?? []) {
      const separator = option.indexOf("=");
      const id = option.slice(0, separator);
      const value = option.slice(separator + 1);
      if (
        separator <= 0 ||
        !value ||
        seen.has(id) ||
        !model.options
          ?.find((o) => o.id === id)
          ?.values?.some((v) => String(v) === value)
      )
        throw invalid();
      seen.add(id);
    }
  }
}

async function authorizeDelivery(endpoint, thread) {
  const { thread: actual } = await callMcp(endpoint, "t3_thread_read", {
    threadId: thread.threadId,
  });
  if (
    actual?.threadId !== thread.threadId ||
    actual.projectId !== thread.projectId
  )
    throw new Error(
      "The effective T3 endpoint cannot verify the invoking Thread and owning Project.",
    );
}

function readTracker(path, paginate) {
  const args = ["api", "--hostname", "github.com", "--method", "GET", path];
  if (paginate) args.push("--paginate", "--slurp");
  return JSON.parse(
    execFileSync("gh", args, {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }),
  );
}

// Prepare native launch arguments only. The calling AI owns the native Thread launch.
export async function prepareDelivery(
  request,
  tracker = readTracker,
  authorize = authorizeDelivery,
) {
  const {
    project,
    thread,
    capabilities,
    selection,
    launchDirectory,
    originalConfigYaml,
    configYaml,
  } = request;
  const { checkout, repository, projectKey } = projectIdentity(project, thread);
  const selected = select(selection);
  if (!isAbsolute(launchDirectory))
    throw new Error("Launch Directory must be absolute.");
  const directory = realpathSync.native(launchDirectory);
  const projectDirectory = join(directory, projectKey);
  const configPath = join(projectDirectory, "config.yaml");
  const original = readFileSync(configPath, "utf8");
  const current = configDocument(original, checkout, repository);
  if (configYaml !== undefined && originalConfigYaml !== original)
    throw new Error(
      "Project configuration changed since the draft was prepared.",
    );
  const effective =
    configYaml === undefined
      ? current
      : configDocument(configYaml, checkout, repository);
  if (!isDeepStrictEqual(current.toJS().issueList, effective.toJS().issueList))
    throw new Error(
      "Select Issues through the Delivery Task selection, not the config draft.",
    );
  const prompts = ["implement", "review", "documentation"].map((role) =>
    join(projectDirectory, "prompts", `${role}.md`),
  );
  for (const prompt of prompts)
    if (!statSync(prompt).isFile())
      throw new Error(`Missing User Prompt: ${prompt}`);

  const issuesPath = `repos/${repository}/issues`;
  const repositoryUrl =
    `https://api.github.com/repos/${repository}`.toLowerCase();
  const belongsToRepository = (issue) =>
    issue?.repository_url?.toLowerCase() === repositoryUrl;
  for (const number of selected.numbers) {
    const issue = tracker(`${issuesPath}/${number}`, false);
    if (
      issue?.number !== number ||
      issue.pull_request ||
      !belongsToRepository(issue)
    )
      throw new Error(`Not an Issue in ${repository}: #${number}.`);
  }
  if (selected.parent !== undefined) {
    const pages = tracker(`${issuesPath}/${selected.parent}/sub_issues`, true);
    const children = new Set(
      pages
        .flat()
        .filter(belongsToRepository)
        .map((issue) => issue.number),
    );
    if (!selected.issueList.every((number) => children.has(number)))
      throw new Error(
        "Requested Issues are not children of the selected Parent.",
      );
  }
  if (selected.issueList !== undefined)
    effective.set("issueList", selected.issueList);
  const effectiveYaml =
    configYaml === undefined && selected.issueList === undefined
      ? original
      : effective.toString();
  const config = await loadEffectiveConfig(
    projectKey,
    effectiveYaml,
    prompts,
    selection,
  );
  validateProfiles(config, capabilities, thread);
  // Use the endpoint field consumed by the installed Core contract. Core 2.0
  // uses platformAdapter; the currently pinned Core 1.x uses terminalPlugins.
  const endpointSettings = config.platformAdapter ?? config.terminalPlugins;
  if (config.platformAdapter === undefined && effective.has("platformAdapter"))
    throw new Error(
      "platformAdapter requires Core 2.0; use terminalPlugins for the installed Core version.",
    );
  if (config.platformAdapter !== undefined && effective.has("terminalPlugins"))
    throw new Error("Use platformAdapter with Core 2.0, not terminalPlugins.");
  if (config.platformAdapter === undefined) {
    pauseGuidanceEnabled(endpointSettings?.pauseGuidance);
    enhancementSettings(endpointSettings?.enhancements);
  }
  await authorize(normalizeEndpoint(endpointSettings?.mcpUrl), thread);
  const command = `issue-runner-t3 run --project=${projectKey} ${selected.args.join(" ")}`;
  const roleDefinitionPath = fileURLToPath(
    new URL("../references/supervisor.md", import.meta.url),
  );
  const role = readFileSync(roleDefinitionPath, "utf8");
  const template = readFileSync(
    new URL("../references/delivery-task.md", import.meta.url),
    "utf8",
  );
  const context = {
    projectId: project.id,
    checkout,
    repository,
    projectKey,
    launchDirectory: directory,
    configPath,
    prompts,
    roleDefinitionPath,
    selection,
    command,
  };
  const message = `${role}\n${template.replace(/\{\{(context|configuration)\}\}/g, (_, key) => (key === "context" ? JSON.stringify(context, null, 2) : effectiveYaml))}`;
  if (readFileSync(configPath, "utf8") !== original)
    throw new Error("Project configuration changed during preparation.");
  if (effectiveYaml !== original) writeFileSync(configPath, effectiveYaml);
  return {
    projectId: project.id,
    title: `Supervisor: ${repository} ${selected.args.join(" ")}`,
    message,
    workspaceStrategy: { type: "root" },
    runtimeMode: "full-access",
    interactionMode: "default",
    clientRequestId: randomUUID(),
  };
}

if (import.meta.main) {
  try {
    const request = JSON.parse(readFileSync(process.argv[2] ?? 0, "utf8"));
    console.log(JSON.stringify(await prepareDelivery(request), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
