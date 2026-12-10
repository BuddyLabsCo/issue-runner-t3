import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { isMap, parseDocument } from "yaml";

// Core's pinned package has no public validation export; use its installed
// initializer, templates and loader rather than maintain a competing schema.
const coreEntry = import.meta.resolve("issue-runner-core/cli");
const { initializeProject, loadProject } = await import(
  new URL("config.js", coreEntry)
);
export { initializeProject };
export const coreTemplates = fileURLToPath(new URL("../templates/", coreEntry));
export const promptRoles = ["implement", "review", "documentation"];

export function readPrompts(directory) {
  return Object.fromEntries(
    promptRoles.map((role) => [
      role,
      readFileSync(join(directory, "prompts", role + ".md"), "utf8"),
    ]),
  );
}

export function writeProjectFiles(directory, { configYaml, prompts }) {
  writeFileSync(join(directory, "config.yaml"), configYaml, { mode: 0o600 });
  for (const role of promptRoles)
    writeFileSync(join(directory, "prompts", role + ".md"), prompts[role]);
}

export async function validateCoreConfig(projectKey, draft, options) {
  const scratch = mkdtempSync(join(tmpdir(), "issue-runner-validate-"));
  try {
    const directory = join(scratch, projectKey);
    mkdirSync(join(directory, "prompts"), { recursive: true });
    writeProjectFiles(directory, draft);
    const { config } = await loadProject(scratch, projectKey, options);
    return config;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

export const positiveIssue = (number) =>
  Number.isSafeInteger(number) && number > 0;

function git(cwd, ...args) {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

export function projectIdentity(project, thread) {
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

export function configDocument(source, checkout, repository) {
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

export function validateProfiles(config, capabilities, thread) {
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
      !Array.isArray(provider.runtimeModes) ||
      !provider.runtimeModes.includes("full-access")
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
