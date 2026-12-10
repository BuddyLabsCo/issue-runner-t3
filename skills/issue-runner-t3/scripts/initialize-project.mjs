import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { parseDocument } from "yaml";
import { normalizeEndpoint } from "../../../dist/credentials.js";
import {
  configDocument,
  projectIdentity,
  validateProfiles,
} from "./project-config.mjs";

// Use the same pinned Core initializer and loader as the CLI.
const coreEntry = import.meta.resolve("issue-runner-core/cli");
const core = await import(new URL("config.js", coreEntry));
const templates = new URL("../templates/", coreEntry);
const promptRoles = ["implement", "review", "documentation"];
const workerRoles = [...promptRoles, "ciRepair", "conflictRepair"];

function readPrompts(directory) {
  return Object.fromEntries(
    promptRoles.map((role) => [
      role,
      readFileSync(join(directory, "prompts", role + ".md"), "utf8"),
    ]),
  );
}

function defaultConfiguration(request, checkout, repository) {
  const { capabilities, thread } = request;
  const { inheritedProviderInstanceId, inheritedModel, inheritedOptions } =
    capabilities;
  if (!inheritedProviderInstanceId || !inheritedModel)
    throw new Error("Resolve the invoking AI's provider and model.");
  const start = [
    "t3 start",
    "--provider",
    inheritedProviderInstanceId,
    "--model",
    inheritedModel,
    ...(inheritedOptions ?? []).flatMap(({ id, value }) => [
      "--option",
      `${id}=${value}`,
    ]),
  ].join(" ");
  const agents = Object.fromEntries(
    workerRoles.map((role) => [
      role,
      { start, resume: "t3 resume {sessionref}" },
    ]),
  );
  validateProfiles({ agents }, capabilities, thread);
  const config = parseDocument(
    readFileSync(new URL("config.yaml", templates), "utf8"),
  );
  config.set("repository", repository);
  config.set("checkout", checkout);
  config.set("platformAdapter", { mcpUrl: normalizeEndpoint(request.mcpUrl) });
  config.set("agents", agents);
  return config.toString();
}

function writeDraft(directory, draft) {
  writeFileSync(join(directory, "config.yaml"), draft.configYaml);
  for (const role of promptRoles)
    writeFileSync(
      join(directory, "prompts", role + ".md"),
      draft.prompts[role],
    );
}

function validateApprovedDraft(
  request,
  projectDirectory,
  checkout,
  repository,
) {
  const { approvedDraft, capabilities, thread } = request;
  if (
    approvedDraft?.status !== "draft" ||
    approvedDraft.projectDirectory !== projectDirectory
  )
    throw new Error(
      "Approve the draft for this Project before initialization.",
    );
  const document = configDocument(
    approvedDraft.configYaml,
    checkout,
    repository,
  );
  const config = document.toJS();
  if (document.has("terminalPlugins"))
    throw new Error("Use platformAdapter with Core 2.0, not terminalPlugins.");
  normalizeEndpoint(config.platformAdapter?.mcpUrl);
  for (const role of workerRoles)
    if (!config.agents?.[role])
      throw new Error(`Missing T3 Worker profile: ${role}.`);
  validateProfiles(config, capabilities, thread);
  for (const role of promptRoles)
    if (
      typeof approvedDraft.prompts?.[role] !== "string" ||
      !approvedDraft.prompts[role].trim()
    )
      throw new Error(`Missing or empty User Prompt: ${role}.md`);
}

async function initialize(request) {
  const { project, thread, launchDirectory, approvedDraft } = request;
  const { checkout, repository, projectKey } = projectIdentity(project, thread);
  if (!isAbsolute(launchDirectory))
    throw new Error("Launch Directory must be absolute.");
  const projectDirectory = join(launchDirectory, projectKey);
  const destination = lstatSync(projectDirectory, { throwIfNoEntry: false });
  if (destination) {
    if (approvedDraft !== undefined || !destination.isDirectory())
      throw new Error(
        `Cannot initialize Project at ${projectDirectory}: the destination already exists.`,
      );
    const configYaml = readFileSync(
      join(projectDirectory, "config.yaml"),
      "utf8",
    );
    configDocument(configYaml, checkout, repository);
    return {
      status: "existing",
      projectDirectory,
      configYaml,
      prompts: readPrompts(projectDirectory),
    };
  }

  if (approvedDraft === undefined) {
    return {
      status: "draft",
      projectDirectory,
      configYaml: defaultConfiguration(request, checkout, repository),
      prompts: Object.fromEntries(
        promptRoles.map((role) => [
          role,
          readFileSync(new URL(`prompts/${role}.md`, templates), "utf8"),
        ]),
      ),
    };
  }

  validateApprovedDraft(request, projectDirectory, checkout, repository);
  // Validate the approved bytes with Core before creating the owning Project.
  const scratch = mkdtempSync(join(tmpdir(), "issue-runner-init-"));
  try {
    const directory = await core.initializeProject(scratch, projectKey);
    writeDraft(directory, approvedDraft);
    await core.loadProject(scratch, projectKey);
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
  mkdirSync(launchDirectory, { recursive: true });
  const directory = await core.initializeProject(launchDirectory, projectKey);
  writeDraft(directory, approvedDraft);
  return { ...approvedDraft, status: "initialized" };
}

if (import.meta.main) {
  try {
    const request = JSON.parse(readFileSync(process.argv[2] ?? 0, "utf8"));
    console.log(JSON.stringify(await initialize(request), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
