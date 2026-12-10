import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  openSync,
  closeSync,
  readFileSync,
  existsSync,
  writeFileSync,
} from "node:fs";
import {
  chmod,
  mkdtemp,
  mkdir,
  lstat,
  readFile,
  readdir,
  realpath,
  stat,
  writeFile,
  rm,
  copyFile,
  cp,
  rename,
  symlink,
} from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { after, before, test } from "node:test";
import { parse, stringify } from "yaml";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { substitute, unauthorized } from "./fixtures/mcp-substitute.mjs";
import { recoveryLifecycle } from "./fixtures/recovery-lifecycle.mjs";
import {
  configureDeliveryProject,
  deliveryCapabilities,
  deliveryContext,
} from "./fixtures/delivery-project.mjs";

let root, bin, packageRoot;
function windowsPowerShellEnv(overrides) {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(
        ([key]) => key.toLowerCase() !== "psmodulepath",
      ),
    ),
    ...overrides,
  };
}

before(async () => {
  // Keep Node self-reference resolution out of the disposable global prefix.
  root = await mkdtemp(join(tmpdir(), "issue-runner-t3-test-"));
  // npm 11 exports global allow-scripts settings to lifecycle children, but scoped installs reject that flag.
  const env = { ...process.env };
  for (const key of Object.keys(env))
    if (key.toLowerCase() === "npm_config_allow_scripts") delete env[key];
  const options = { env, encoding: "utf8" };
  const npm = (args, overrides = {}) =>
    process.env.npm_execpath
      ? execFileSync(process.execPath, [process.env.npm_execpath, ...args], {
          ...options,
          ...overrides,
        })
      : execFileSync(process.platform === "win32" ? "npm.cmd" : "npm", args, {
          ...options,
          ...overrides,
          shell: process.platform === "win32",
        });
  const [pack] = JSON.parse(
    npm(["pack", "--ignore-scripts", "--json", "--pack-destination", root]),
  );
  assert.equal(pack.filename, `issue-runner-agent-t3-${pack.version}.tgz`);
  const installHome = await mkdtemp(join(root, "install-home-"));
  const installLaunch = await mkdtemp(join(root, "install-launch-"));
  const prefix = join(installHome, "install");
  npm(
    [
      "install",
      "--global",
      // npm ci can cache tarballs without caching dependency metadata.
      "--prefer-offline",
      "--ignore-scripts",
      "--no-audit",
      "--no-fund",
      "--prefix",
      prefix,
      join(root, pack.filename),
    ],
    {
      cwd: installLaunch,
      env: {
        ...env,
        HOME: installHome,
        USERPROFILE: installHome,
        npm_config_cache: npm(["config", "get", "cache"]).trim(),
      },
    },
  );
  packageRoot = join(
    prefix,
    ...(process.platform === "win32" ? [] : ["lib"]),
    "node_modules",
    "issue-runner-agent-t3",
  );
  bin =
    process.platform === "win32"
      ? join(packageRoot, "dist", "cli.js")
      : join(prefix, "bin", "issue-runner-t3");
  if (process.platform === "win32")
    await stat(join(prefix, "issue-runner-t3.cmd"));
});
async function cliFixture() {
  const home = await mkdtemp(join(root, "home-"));
  const launch = await mkdtemp(join(root, "launch-"));
  return { home, launch, cli: runInstalledCli.bind(null, home, launch) };
}

function runSkillHelper(cli, bundle, script, input) {
  return cli([], {
    entry: join(bundle, "skills", "issue-runner-t3", "scripts", script),
    control: (child) => child.stdin.end(JSON.stringify(input)),
  });
}
after(async () => {
  if (root) await rm(root, { recursive: true, force: true });
});

function runInstalledCli(home, launch, args, options = {}) {
  return new Promise((resolve, reject) => {
    const entry = options.entry ?? bin;
    const viaNode = options.entry || process.platform === "win32";
    const stdout = options.log ? openSync(options.log, "w") : "pipe";
    const child = spawn(
      viaNode ? process.execPath : entry,
      viaNode ? [entry, ...args] : args,
      {
        cwd: options.cwd ?? launch,
        env: {
          ...process.env,
          HOME: home,
          USERPROFILE: home,
          BROWSER: process.execPath,
          T3CODE_THREAD_ID: options.entry ? "launcher" : "",
          ...options.env,
        },
        stdio: [options.control ? "pipe" : "ignore", stdout, "pipe"],
        timeout: options.timeout ?? 30_000,
        killSignal: "SIGKILL",
      },
    );
    if (typeof stdout === "number") closeSync(stdout);
    let output = "";
    let approved = false;
    child.stdout?.on("data", (chunk) => {
      output += chunk;
      const url = output.match(/Approve access: (https?:\/\/[^\s]+)\n/)?.[1];
      if (url && options.approve && !approved) {
        approved = true;
        options.approve(url).catch((error) => {
          child.kill();
          reject(error);
        });
      }
    });
    child.stderr.on("data", (chunk) => {
      output += chunk;
    });
    child.once("error", reject);
    options.control?.(child);
    child.once("close", (code, signal) => {
      try {
        if (signal === "SIGKILL")
          throw new Error(`CLI timed out: ${args.join(" ")}`);
        resolve({
          code,
          output:
            (options.log ? readFileSync(options.log, "utf8") : "") + output,
        });
      } catch (error) {
        reject(error);
      }
    });
  });
}

test("installed CLI offers help and version without credentials", async () => {
  const { cli } = await cliFixture();
  const help = await cli(["--help"]);
  assert.equal(help.code, 0, help.output);
  assert.match(help.output, /auth login/);
  assert.match(help.output, /init --project/);
  assert.match(help.output, /\bmcp\b/);
  assert.match(help.output, /run --project/);
  const runHelp = await cli(["run", "--help"]);
  assert.equal(runHelp.code, 0, runHelp.output);
  assert.match(runHelp.output, /--parent <number>/);
  assert.match(runHelp.output, /--issue \[<number>\]/);
  assert.match(runHelp.output, /--document/);
  assert.match(runHelp.output, /--no-auto-merge/);
  const initHelp = await cli(["init", "--help"]);
  assert.equal(initHelp.code, 0, initHelp.output);
  assert.match(initHelp.output, /init --project <project-key>/);
  assert.match(initHelp.output, /prompts\/implement\.md/);
  const authHelp = await cli(["auth", "--help"]);
  assert.equal(authHelp.code, 0);
  assert.match(
    authHelp.output,
    /Default MCP URL: http:\/\/127\.0\.0\.1:3773\/mcp/,
  );
  const version = await cli(["--version"]);
  assert.equal(version.code, 0, version.output);
  const manifest = JSON.parse(
    await readFile(join(packageRoot, "package.json"), "utf8"),
  );
  assert.equal(manifest.name, "issue-runner-agent-t3");
  assert.equal(manifest.dependencies["issue-runner-core"], "2.0.0");
  assert.deepEqual(manifest.bin, { "issue-runner-t3": "dist/cli.js" });
  assert.equal(
    version.output.trim(),
    `issue-runner-t3 ${manifest.version} (core ${manifest.dependencies["issue-runner-core"]})`,
  );
});

function coreMcp(home, launch) {
  // Launch Node directly on Windows to avoid stdio timeouts through the cmd shim.
  const windows = process.platform === "win32";
  const transport = new StdioClientTransport({
    command: windows ? process.execPath : bin,
    args: windows ? [bin, "mcp"] : ["mcp"],
    cwd: launch,
    // Core launches Windows PowerShell for registry ACL checks.
    env: {
      ...(windows ? windowsPowerShellEnv({}) : {}),
      HOME: home,
      USERPROFILE: home,
      T3CODE_THREAD_ID: "",
    },
    stderr: "pipe",
  });
  let stderr = "";
  transport.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  const client = new Client({ name: "packed-cli-test", version: "1" });
  const tool = async (name, args = {}) => {
    try {
      return await client.callTool({ name, arguments: args }, undefined, {
        // Core may retry a timed-out Windows ACL batch before loopback I/O.
        timeout: windows ? 35_000 : 10_000,
      });
    } catch (error) {
      throw new Error(`Core MCP ${name} failed: ${stderr}`, { cause: error });
    }
  };
  return { client, transport, tool, stderr: () => stderr };
}

test("installed Core MCP lists Runs without a Project, Supervisor or credentials", async () => {
  const { home, launch, cli } = await cliFixture();
  const { client, transport, tool, stderr } = coreMcp(home, launch);
  try {
    await client.connect(transport, { timeout: 10_000 });
    const { tools } = await client.listTools({}, { timeout: 10_000 });
    assert.deepEqual(tools.map(({ name }) => name).sort(), [
      "endRun",
      "getRunStatus",
      "listRuns",
      "respondToPause",
    ]);
    const result = await tool("listRuns");
    assert.notEqual(result.isError, true);
    assert.deepEqual(result.structuredContent, { runs: [] });
    assert.equal(stderr(), "");
    const missing = await tool("getRunStatus", { runId: "not-a-run" });
    assert.equal(missing.isError, true);
    assert.equal(missing.structuredContent.code, "RUN_NOT_FOUND");
    assert.deepEqual(await readdir(launch), []);
    await assert.rejects(stat(join(home, ".issue-runner-t3")), {
      code: "ENOENT",
    });
  } finally {
    await client.close();
  }
  const invalid = await cli(["mcp", "--project", "demo"]);
  assert.notEqual(invalid.code, 0);
  assert.match(invalid.output, /usage: issue-runner-t3 mcp/);
});

test("installed credential storage can save and read a private credential", async () => {
  const { home } = await cliFixture();
  const credentials = pathToFileURL(
    join(packageRoot, "dist", "credentials.js"),
  ).href;
  execFileSync(
    process.execPath,
    [
      "--input-type=module",
      "-e",
      `
    import assert from "node:assert/strict";
    import { saveCredential, requireCredential } from ${JSON.stringify(credentials)};
    const endpoint = "http://127.0.0.1:3773/mcp";
    const credential = { accessToken: "fixture-token", expiresAt: Date.now() + 60_000, scope: "orchestration:operate" };
    await saveCredential(endpoint, credential);
    assert.deepEqual(await requireCredential(endpoint), credential);
  `,
    ],
    {
      env: { ...process.env, HOME: home, USERPROFILE: home },
      encoding: "utf8",
    },
  );
});

test("installed Runner replaces the complete version-matched Skill bundle only after approval", async () => {
  const { home, cli } = await cliFixture();
  const manifest = JSON.parse(
    await readFile(join(packageRoot, "package.json"), "utf8"),
  );
  const coreEntry = createRequire(join(packageRoot, "package.json")).resolve(
    "issue-runner-core/cli",
  );
  const coreRoot = resolve(coreEntry, "../..");
  assert.equal(
    await realpath(coreRoot),
    await realpath(join(packageRoot, "node_modules", "issue-runner-core")),
  );
  assert.equal(
    JSON.parse(await readFile(join(coreRoot, "package.json"), "utf8")).version,
    "2.0.0",
  );
  const handoff = await readFile(
    join(coreRoot, "skills", "issue-runner-handoff", "SKILL.md"),
    "utf8",
  );
  assert.equal(parse(handoff.split("---")[1]).name, "issue-runner-handoff");
  const bundle = join(packageRoot, "skills", "issue-runner-t3");
  const skillDirectory = join(home, "skills", "issue-runner-t3");
  await mkdir(skillDirectory, { recursive: true });
  await writeFile(join(skillDirectory, "SKILL.md"), "old skill");
  await writeFile(join(skillDirectory, "obsolete.md"), "obsolete template");
  const sync = (input) =>
    runSkillHelper(cli, packageRoot, "install-skill.mjs", {
      skillDirectory,
      ...input,
    });
  const inspect = await sync({});
  assert.equal(inspect.code, 0, inspect.output);
  assert.deepEqual(JSON.parse(inspect.output), {
    version: manifest.version,
    coreVersion: "2.0.0",
    matches: false,
  });
  for (const input of [
    { approvedVersion: manifest.version },
    { approvedVersion: "0.0.0", runnerStopped: true },
  ]) {
    const refused = await sync(input);
    assert.notEqual(refused.code, 0, refused.output);
    assert.equal(
      await readFile(join(skillDirectory, "SKILL.md"), "utf8"),
      "old skill",
    );
    assert.equal(
      await readFile(join(skillDirectory, "obsolete.md"), "utf8"),
      "obsolete template",
    );
  }
  const installed = await sync({
    approvedVersion: manifest.version,
    runnerStopped: true,
  });
  assert.equal(installed.code, 0, installed.output);
  assert.deepEqual(JSON.parse(installed.output), {
    version: manifest.version,
    coreVersion: "2.0.0",
    matches: true,
  });
  const files = (
    await readdir(bundle, { recursive: true, withFileTypes: true })
  )
    .filter((entry) => entry.isFile())
    .map((entry) => resolve(entry.parentPath, entry.name));
  for (const file of files) {
    const relative = file.slice(bundle.length + 1);
    assert.deepEqual(
      await readFile(join(skillDirectory, relative)),
      await readFile(file),
    );
  }
  for (const file of [
    "supervisor",
    "recovery-agent",
    "delivery-task",
    "recovery-task",
    "supervisor-wake",
    "recovery-wake",
    "worker-intervention",
    "recovery-resume",
  ]) {
    assert.ok(
      (
        await readFile(join(skillDirectory, "references", file + ".md"), "utf8")
      ).trim(),
    );
  }
  assert.equal(
    parse(
      (await readFile(join(skillDirectory, "SKILL.md"), "utf8")).split(
        "---",
      )[1],
    ).name,
    "issue-runner-t3",
  );
  await assert.rejects(stat(join(skillDirectory, "obsolete.md")), {
    code: "ENOENT",
  });
  assert.deepEqual(JSON.parse((await sync({})).output), {
    version: manifest.version,
    coreVersion: "2.0.0",
    matches: true,
  });
  assert.deepEqual(
    JSON.parse(
      await readFile(join(skillDirectory, "bundle-version.json"), "utf8"),
    ),
    {
      version: manifest.version,
      coreVersion: "2.0.0",
    },
  );
  const fresh = join(home, "other-provider", "skills", "issue-runner-t3");
  const freshInstall = await sync({
    skillDirectory: fresh,
    approvedVersion: manifest.version,
    runnerStopped: true,
  });
  assert.equal(freshInstall.code, 0, freshInstall.output);
  assert.equal(JSON.parse(freshInstall.output).matches, true);
  await writeFile(
    join(skillDirectory, "references", "supervisor.md"),
    "stale role",
  );
  assert.equal(JSON.parse((await sync({})).output).matches, false);
});

test("installed Skill prepares an independent Recovery Thread with its full role and exception context", async () => {
  const { home, launch, cli } = await cliFixture();
  const { checkout } = await gitFixture(home, launch);
  execFileSync(
    "git",
    ["remote", "set-url", "origin", "https://github.com/fixture/demo.git"],
    { cwd: checkout },
  );
  const request = {
    project: { id: "project", workspaceRoot: checkout },
    thread: {
      threadId: "supervisor",
      projectId: "project",
      parentThreadId: null,
      worktreePath: null,
      runtimeMode: "full-access",
      archived: false,
    },
    capabilities: {
      ...deliveryCapabilities("supervisor"),
      inheritedProviderInstanceId: "fixture",
    },
    exception: "Worker Handoff missing after Native Turn settlement",
    resourcePaths: [join(launch, "missing-handoff.json"), checkout],
  };
  const prepare = (input) =>
    runSkillHelper(cli, packageRoot, "prepare-recovery.mjs", input);
  const result = await prepare(request);
  assert.equal(result.code, 0, result.output);
  const args = JSON.parse(result.output);
  assert.deepEqual(args.workspaceStrategy, { type: "root" });
  assert.equal(args.projectId, "project");
  assert.equal(args.runtimeMode, "full-access");
  assert.equal(args.interactionMode, "default");
  assert.ok(args.clientRequestId);
  assert.ok(!Object.hasOwn(args, "modelSelection"));
  assert.ok(!Object.hasOwn(args, "delegatedFrom"));
  const references = join(
    packageRoot,
    "skills",
    "issue-runner-t3",
    "references",
  );
  const rolePath = join(references, "recovery-agent.md");
  const role = await readFile(rolePath, "utf8");
  assert.ok(args.message.startsWith(role));
  assert.match(role, /Core MCP read-only/);
  assert.match(role, /Core control operations belong to the Supervisor/);
  assert.match(
    role,
    /wait for explicit Supervisor authorization before making remediation changes/,
  );
  assert.match(role, /same Recovery Thread/);
  assert.match(
    role,
    /Supervisor decides whether the Recovery Task is complete/,
  );
  assert.match(role, /Never ask the human directly/);
  const context = JSON.parse(args.message.match(/```json\n([\s\S]*?)\n```/)[1]);
  assert.equal(context.supervisorThreadId, "supervisor");
  assert.equal(context.projectId, "project");
  assert.equal(await realpath(context.checkout), await realpath(checkout));
  assert.equal(context.exception, request.exception);
  assert.deepEqual(context.resourcePaths, request.resourcePaths);
  assert.equal(await readFile(context.roleDefinitionPath, "utf8"), role);
  assert.equal(
    (await readFile(join(references, "recovery-resume.md"), "utf8")).trim(),
    "Resume as Recovery Agent. Review your role instructions if needed.",
  );
  const supervisorRole = await readFile(
    join(references, "supervisor.md"),
    "utf8",
  );
  for (const contract of [
    /nested `thread` record/,
    /t3_thread_launch.*Omit `modelSelection`/,
    /Immediately start one dedicated Thread Observer/,
    /stopOnSettle: false/,
    /T3CODE_THREAD_ID/,
    /launch-terminal\.mjs.*--observe/s,
    /--observer-status <terminal-id>/,
    /Explicitly authorize a specific repair only after reviewing the investigation/,
    /same Recovery Thread using `t3_thread_send`/,
    /recovery-resume\.md/,
    /Native Turn settlement alone does not establish Recovery Task completion/,
    /--stop-observer <terminal-id>/,
    /stop the prior Terminal before restarting observation of the same Recovery Thread/,
    /Stop all remaining owned Observers/,
  ])
    assert.match(supervisorRole, contract);
  const identityError =
    /Verify the invoking Thread, owning Project and Full Access mode/;
  const capabilityError =
    /Verify the top-level Supervisor in Full Access mode and its inherited provider/;
  const contextError =
    /Supply exception context and absolute affected resource paths/;
  const provider = request.capabilities.providers[0];
  const invalidProvider = (changes) => ({
    capabilities: {
      ...request.capabilities,
      providers: [{ ...provider, ...changes }],
    },
  });
  for (const [invalid, diagnostic] of [
    [{ thread: { ...request.thread, runtimeMode: "auto" } }, identityError],
    [
      { thread: { ...request.thread, parentThreadId: "other" } },
      capabilityError,
    ],
    [
      { thread: { ...request.thread, worktreePath: checkout } },
      capabilityError,
    ],
    [
      { thread: { ...request.thread, worktreePath: undefined } },
      capabilityError,
    ],
    [{ thread: { ...request.thread, archived: true } }, capabilityError],
    [{ thread: { ...request.thread, archived: undefined } }, capabilityError],
    [{ thread: { ...request.thread, archived: "false" } }, capabilityError],
    [
      { capabilities: { ...request.capabilities, parentThreadId: "other" } },
      capabilityError,
    ],
    [
      { capabilities: { ...request.capabilities, providers: [] } },
      capabilityError,
    ],
    [
      { capabilities: { ...request.capabilities, providers: {} } },
      capabilityError,
    ],
    [
      { capabilities: { ...request.capabilities, providers: undefined } },
      capabilityError,
    ],
    [
      {
        capabilities: {
          ...request.capabilities,
          inheritedProviderInstanceId: undefined,
        },
      },
      capabilityError,
    ],
    [
      {
        capabilities: {
          ...request.capabilities,
          inheritedProviderInstanceId: "",
        },
      },
      capabilityError,
    ],
    [invalidProvider({ runtimeModes: "full-access" }), capabilityError],
    [invalidProvider({ runtimeModes: undefined }), capabilityError],
    [invalidProvider({ runtimeModes: ["auto"] }), capabilityError],
    [invalidProvider({ canRunChildTask: false }), capabilityError],
    [invalidProvider({ canRunChildTask: undefined }), capabilityError],
    [{ project: { ...request.project, id: "other" } }, identityError],
    [{ exception: "" }, contextError],
    [{ resourcePaths: ["relative"] }, contextError],
  ]) {
    const refused = await prepare({ ...request, ...invalid });
    assert.notEqual(refused.code, 0, refused.output);
    assert.match(refused.output, diagnostic);
    assert.doesNotMatch(
      refused.output,
      /"workspaceStrategy"|"clientRequestId"|"message":/,
    );
  }
});

test("installed Skill validates Core configuration and effective endpoint before preparing the native Supervisor", async (t) => {
  const { home, launch, cli } = await cliFixture();
  const { checkout } = await gitFixture(home, launch);
  execFileSync(
    "git",
    ["remote", "set-url", "origin", "https://github.com/fixture/demo.git"],
    { cwd: checkout },
  );
  let changedProject = "other-project";
  const threadResponse = (projectId) => (name, args) => {
    assert.equal(name, "t3_thread_read");
    assert.equal(args.threadId, "invoker");
    return { thread: { threadId: "invoker", projectId } };
  };
  const server = await substitute(threadResponse("project"));
  const changed = await substitute((name, args) =>
    threadResponse(changedProject)(name, args),
  );
  t.after(() => Promise.all([server.close(true), changed.close(true)]));
  assert.equal(
    (await cli(["auth", "login", server.endpoint], { approve })).code,
    0,
  );
  const coreEntry = createRequire(join(packageRoot, "package.json")).resolve(
    "issue-runner-core/cli",
  );
  const core = await import(new URL("config.js", pathToFileURL(coreEntry)));
  const {
    config,
    configPath,
    original: configuration,
  } = await configureDeliveryProject(
    core,
    launch,
    checkout,
    "current",
    server.endpoint,
  );
  const skill = join(packageRoot, "skills", "issue-runner-t3");
  const alias = join(launch, "package-alias");
  await symlink(
    packageRoot,
    alias,
    process.platform === "win32" ? "junction" : "dir",
  );
  const request = {
    project: { id: "project", workspaceRoot: checkout },
    thread: {
      threadId: "invoker",
      projectId: "project",
      runtimeMode: "full-access",
      worktreePath: null,
    },
    capabilities: deliveryCapabilities("invoker"),
    launchDirectory: launch,
    selection: { kind: "document" },
  };
  const prepare = (input) =>
    runSkillHelper(cli, alias, "prepare-delivery.mjs", input);
  const result = await prepare(request);
  assert.equal(result.code, 0, result.output);
  const args = JSON.parse(result.output);
  assert.deepEqual(args.workspaceStrategy, { type: "root" });
  assert.ok(!Object.hasOwn(args, "modelSelection"));
  const role = await readFile(
    join(skill, "references", "supervisor.md"),
    "utf8",
  );
  assert.ok(args.message.startsWith(role));
  assert.match(role, /You own Core control operations among Agent roles/);
  assert.match(role, /stopOnSettle: false/);
  assert.match(role, /T3CODE_THREAD_ID/);
  assert.match(role, /exact Terminal for five seconds/);
  assert.match(role, /end the Native Turn and wait for events/);
  assert.match(role, /prior launch is live or its exit is unconfirmed/);
  assert.match(role, /Record the launch time/);
  assert.match(
    role,
    /first forwarded Core Notification for the current launch/,
  );
  assert.match(role, /Reject .*prior Run IDs/);
  assert.match(role, /leave the Run ID unbound/);
  assert.match(role, /Never guess it from `listRuns\(\)`/);
  assert.match(role, /Worker intervention does not bind the Core Run/);
  const launchRole = role.split("## Launch Runner\n")[1]?.split("\n## ")[0];
  assert.ok(launchRole, "Missing launch instructions");
  assert.match(
    launchRole,
    /prepared settings for the first launch, or the validated restart baseline/,
  );
  const restart = role.split("### Restart\n")[1]?.split("\n### ")[0];
  assert.ok(restart, "Missing restart instructions");
  assert.match(restart, /exact Runner process .*exited/);
  assert.match(restart, /faulty Worker profile/);
  assert.match(restart, /preserve the authorized Issue selection/i);
  assert.match(restart, /unrelated settings and User Prompts/);
  assert.match(restart, /prepare-delivery\.mjs/);
  assert.match(restart, /installed Core loader/);
  assert.match(restart, /Worker profiles.*capabilities/);
  assert.match(restart, /effective endpoint/);
  assert.match(
    restart,
    /validated.*restart baseline, replacing the original snapshot/,
  );
  assert.match(restart, /Do not launch a new Supervisor/);
  assert.match(restart, /same Supervisor Thread/);
  assert.match(restart, /observe the new Terminal for five seconds/);

  const pauses = role.split("### Scoped Pauses\n")[1]?.split("\n### ")[0];
  assert.ok(pauses, "Missing scoped Pause instructions");
  assert.match(pauses, /getRunStatus\(runId\).*before authorizing remediation/);
  assert.match(pauses, /exact unresolved `pauseId`, scope and allowed actions/);
  assert.match(pauses, /any eligible Pause.*CLI FIFO order/);
  assert.match(
    pauses,
    /before responding.*getRunStatus\(runId\).*again and repeat those checks/,
  );
  assert.match(
    pauses,
    /Call `respondToPause` with that Run ID, Pause ID and allowed action only if still justified/,
  );
  assert.match(pauses, /first valid response.*exactly once/);
  assert.match(pauses, /stale or rejected.*re-read.*reassess/);
  assert.match(
    pauses,
    /Do not replay an old recommendation or apply it to a different Pause/,
  );
  assert.match(pauses, /stop unnecessary work.*close.*Observer/);
  assert.match(pauses, /no Pause-resolved wake/);
  assert.match(pauses, /next decision or human wake/);
  assert.match(pauses, /Do not poll Core for resolution/);
  assert.match(pauses, /immediate intervention.*contact.*Supervisor/);

  const completion = role.split("### Run outcome\n")[1]?.split("\n### ")[0];
  assert.ok(completion, "Missing completion instructions");
  assert.match(completion, /human wake.*bound Run.*getRunStatus\(runId\)/);
  assert.match(completion, /even without.*completion notification/);
  assert.match(
    completion,
    /getRunStatus\(runId\)[\s\S]*?state is `completed`[\s\S]*?report the actual outcome and unfinished work[\s\S]*?before calling `endRun\(runId\)`/,
  );
  assert.match(
    completion,
    /status is unavailable, report the uncertainty rather than inferring success/,
  );
  assert.match(
    completion,
    /completion notification does not mean delivery succeeded/,
  );
  assert.match(
    completion,
    /endRun\(runId\)[\s\S]*?acknowledged request does not prove termination[\s\S]*?Check the exact launch Terminal for evidence that the Runner command ended[\s\S]*?Report unconfirmed exit[\s\S]*?Do not restart or relinquish responsibility until exit is confirmed/i,
  );
  assert.match(
    completion,
    /process exit or return to the shell after that command/,
  );
  assert.match(
    completion,
    /missing Run in Core or a closed or idle Native Turn alone is not process exit evidence/,
  );

  assert.match(role, /ask the human whether to abandon/);
  assert.match(role, /authorized cancellation or abandonment/);
  assert.match(role, /retained recovery evidence/);
  assert.match(role, /human must wake you/);
  assert.ok(args.message.includes(configuration));
  const context = deliveryContext(args.message);
  assert.equal(context.checkout, await realpath(checkout));
  assert.equal(context.launchDirectory, await realpath(launch));
  assert.equal(
    context.command,
    "issue-runner-t3 run --project=demo --document",
  );
  assert.equal(await readFile(configPath, "utf8"), configuration);
  const draft = structuredClone(config);
  draft.platformAdapter.mcpUrl = changed.endpoint;
  const edited = {
    ...request,
    originalConfigYaml: configuration,
    configYaml: stringify(draft),
  };
  const refused = await prepare(edited);
  assert.notEqual(refused.code, 0);
  assert.match(refused.output, /Missing credentials/);
  assert.ok(refused.output.includes(changed.endpoint));
  assert.doesNotMatch(refused.output, /clientRequestId/);
  assert.equal(await readFile(configPath, "utf8"), configuration);
  assert.equal(
    (await cli(["auth", "login", changed.endpoint], { approve })).code,
    0,
  );
  const wrongProject = await prepare(edited);
  assert.notEqual(wrongProject.code, 0);
  assert.match(wrongProject.output, /effective T3 endpoint cannot verify/);
  assert.equal(await readFile(configPath, "utf8"), configuration);
  changedProject = "project";
  const reads = changed.state.finishedToolResponses.length;
  const accepted = await prepare(edited);
  assert.equal(accepted.code, 0, accepted.output);
  assert.ok(changed.state.finishedToolResponses.length > reads);
  const saved = await readFile(configPath, "utf8");
  assert.ok(JSON.parse(accepted.output).message.includes(saved));
  assert.equal(parse(saved).platformAdapter.mcpUrl, changed.endpoint);
  await core.loadProject(launch, "demo", {
    requireDocumentationMaintenance: true,
  });
});

async function initProject(cli, launch, key = "demo", endpoint) {
  const result = await cli(["init", "--project", key]);
  assert.equal(result.code, 0, result.output);
  const configPath = join(launch, key, "config.yaml");
  const config = parse(await readFile(configPath, "utf8"));
  if (endpoint !== undefined) {
    config.platformAdapter.mcpUrl = endpoint;
    await writeFile(configPath, stringify(config));
  }
  return config;
}

test("run refuses missing or blank launcher thread before authorization", async () => {
  const { cli, launch } = await cliFixture();
  await initProject(cli, launch);
  for (const id of [undefined, "", "   "]) {
    const result = await cli(["run", "--project", "demo", "--issue", "42"], {
      env: { T3CODE_THREAD_ID: id },
    });
    assert.notEqual(result.code, 0);
    assert.match(
      result.output,
      /Start issue-runner-t3 from a T3 Code integrated terminal\./,
    );
    assert.doesNotMatch(result.output, /Missing credentials/);
  }
});

test("Core validates Run selector and merge flag restrictions before Adapter initialization", async () => {
  const { cli, launch } = await cliFixture();
  const base = ["run", "--project", "demo"];
  for (const [args, expected] of [
    [[], /Exactly one of --parent, --issue, or --document is required/],
    [["--parent", "42", "--issue", "2"], /Exactly one of/],
    [["--parent", "42", "--no-auto-merge"], /auto-merge flags require/],
    [["--issue", "--no-auto-merge"], /auto-merge flags require/],
    [
      ["--issue", "42", "--auto-merge", "--no-auto-merge"],
      /mutually exclusive/,
    ],
  ]) {
    const result = await cli([...base, ...args]);
    assert.notEqual(result.code, 0, result.output);
    assert.match(result.output, expected);
  }
  const config = await initProject(cli, launch);
  const noList = await cli([...base, "--issue"]);
  assert.notEqual(noList.code, 0, noList.output);
  assert.match(noList.output, /issueList must not be empty/);
  config.issueList = [42];
  await writeFile(join(launch, "demo", "config.yaml"), stringify(config));
  for (const args of [
    ["--parent", "42"],
    ["--issue", "42"],
    ["--issue"],
    ["--document", "--no-auto-merge"],
  ]) {
    const result = await cli([...base, ...args]);
    assert.notEqual(result.code, 0);
    assert.match(
      result.output,
      /Start issue-runner-t3 from a T3 Code integrated terminal/,
    );
  }
});

const approve = async (url) => {
  const response = await fetch(url);
  assert.equal(response.status, 200);
};

test("run validates the containing Thread and Project before Core starts", async () => {
  const { cli, home, launch } = await cliFixture();
  const { checkout } = await gitFixture(home, launch);
  const nested = join(checkout, "nested");
  await mkdir(nested);
  let mode;
  const server = await substitute((name, args) => {
    if (name === "t3_thread_read") {
      assert.equal(args.threadId, "launcher");
      return {
        thread: {
          threadId: mode === "thread" ? "other" : "launcher",
          projectId: "project",
        },
      };
    }
    assert.equal(name, "t3_project_read");
    assert.equal(args.projectId, "project");
    return {
      id: mode === "project" ? "wrong-project" : "project",
      workspaceRoot: nested,
    };
  });
  try {
    await initProject(cli, launch, "demo", server.endpoint);
    assert.equal(
      (await cli(["auth", "login", server.endpoint], { approve })).code,
      0,
    );
    for (const [scenario, expected] of [
      ["thread", /invalid thread identity/],
      ["project", /invalid containing Project/],
      ["nested", /Project root is not the checkout root/],
    ]) {
      mode = scenario;
      const result = await cli(["run", "--project", "demo", "--issue", "42"], {
        env: { T3CODE_THREAD_ID: "launcher" },
      });
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, expected);
      assert.deepEqual((await readdir(join(launch, "demo"))).sort(), [
        "config.yaml",
        "prompts",
      ]);
    }
  } finally {
    await server.close();
  }
});

async function adapterProject(launch, taskTool, projectRoot = launch) {
  if (projectRoot === launch)
    execFileSync("git", ["init", "-b", "main", launch], { stdio: "pipe" });
  return substitute((name, args) => {
    if (name === "t3_project_read") {
      assert.deepEqual(args, { projectId: "project" });
      return { id: "project", workspaceRoot: projectRoot };
    }
    return taskTool(name, args);
  });
}

test("adapter acknowledges delivery without a handoff and rejects malformed archival status", async () => {
  const { cli, launch } = await cliFixture();
  const history = [];
  let archiveRequests = 0;
  let sent = false;
  const handoff = join(launch, "handoff.json");
  const server = await adapterProject(launch, (name, args) => {
    if (name === "t3_thread_read")
      return {
        thread: {
          threadId: args.threadId,
          projectId: "project",
          activeRunId: null,
          archived: false,
          parentThreadId: null,
          title: "test",
          providerInstanceId: "codex",
          model: "test",
          worktreePath: launch,
          status: sent ? ["completed"] : "idle",
          pendingRequestCount: 0,
        },
      };
    if (name === "t3_thread_launch")
      return {
        threadId: "task",
        projectId: "project",
        runId: null,
        status: null,
        modelSelection: { instanceId: "codex", model: "test" },
      };
    if (name === "t3_thread_send") {
      history.push(args.message);
      sent = true;
      assert.equal(args.threadId, "task");
      assert.equal(args.clientRequestId, "core-message");
      return {
        threadId: "task",
        messageId: "message",
        runId: "run",
        status: "running",
        delivery: "started",
      };
    }
    if (name === "t3_thread_organize") {
      archiveRequests++;
      return { sequence: 1 };
    }
    assert.fail(`Unexpected T3 tool ${name}`);
  });
  try {
    assert.equal(
      (await cli(["auth", "login", server.endpoint], { approve })).code,
      0,
    );
    const result = await cli([server.endpoint, handoff], {
      entry: fileURLToPath(
        new URL("./fixtures/adapter-check.mjs", import.meta.url),
      ),
      timeout: 15_000,
    });
    assert.equal(result.code, 0, result.output);
    assert.deepEqual(history, [`Handoff path: ${handoff}`]);
    assert.equal(archiveRequests, 0);
    await assert.rejects(stat(handoff), { code: "ENOENT" });
  } finally {
    await server.close();
  }
});

test("Adapter rejects uncertain Worker receipts without replay", async () => {
  const { cli, launch, home } = await cliFixture();
  let mode,
    launches = 0,
    workerReads = 0,
    sends = 0,
    launchKey;
  const server = await adapterProject(launch, (name, args) => {
    if (name === "t3_thread_read") {
      if (args.threadId === "launcher")
        return { thread: { threadId: "launcher", projectId: "project" } };
      workerReads++;
      return {
        thread: {
          threadId: mode === "wrong-read-id" ? "other" : "task",
          projectId: "project",
          worktreePath:
            mode === "wrong-worktree" ||
            (mode === "changed-worktree" && workerReads > 1)
              ? home
              : launch,
          activeRunId: null,
          status: "idle",
          archived: false,
          parentThreadId: mode === "child-thread" ? "launcher" : null,
          title: "test",
          providerInstanceId: "codex",
          model: mode === "wrong-model" ? "other" : "test",
        },
      };
    }
    if (name === "t3_thread_launch") {
      launches++;
      assert.match(args.clientRequestId, /^[0-9a-f-]{36}$/);
      launchKey = args.clientRequestId;
      assert.deepEqual(args.modelSelection, {
        instanceId: "codex",
        model: "test",
        options: [
          { id: "effort", value: "high" },
          { id: "speed", value: "fast" },
        ],
      });
      if (mode === "credential-thread")
        return { threadId: server.token, projectId: "wrong", runId: null };
      if (mode === "lost-launch") return undefined;
      const selection = {
        instanceId: "codex",
        model: "test",
        options: [
          { id: "speed", value: "fast" },
          { id: "effort", value: "high" },
        ],
      };
      const receipt = {
        threadId: "task",
        projectId: "project",
        runId: null,
        status: null,
        modelSelection: selection,
      };
      const overrides = {
        "wrong-project": { projectId: "wrong" },
        "malformed-thread": { threadId: "task\n\u001b[31m" },
        "launch-missing-model": { modelSelection: undefined },
        "launch-missing-status": { status: undefined },
        "launch-running-status": { status: "running" },
        "launch-wrong-instance": {
          modelSelection: { ...selection, instanceId: "other" },
        },
        "launch-wrong-model": {
          modelSelection: { ...selection, model: "other" },
        },
        "launch-wrong-options": {
          modelSelection: {
            ...selection,
            options: { effort: "low", speed: "fast" },
          },
        },
        "launch-missing-options": {
          modelSelection: { ...selection, options: undefined },
        },
        "launch-malformed-options": {
          modelSelection: {
            ...selection,
            options: [...selection.options, { id: "effort", value: "high" }],
          },
        },
        "valid-map": {
          modelSelection: {
            ...selection,
            options: { effort: "high", speed: "fast" },
          },
        },
      };
      return { ...receipt, ...overrides[mode] };
    }
    if (name === "t3_thread_send") {
      sends++;
      assert.equal(args.clientRequestId, "core-message");
      if (mode === "lost-send") return undefined;
      if (
        [
          "missing-status",
          "invalid-status",
          "valid-array",
          "valid-map",
        ].includes(mode)
      )
        return {
          threadId: "task",
          messageId: "message",
          runId: "run",
          delivery: mode === "valid-array" ? "started" : "queued",
          status:
            mode === "missing-status"
              ? undefined
              : mode === "invalid-status"
                ? "idle"
                : mode === "valid-array"
                  ? "running"
                  : "queued",
        };
      if (mode === "malformed-send")
        return {
          threadId: "task",
          messageId: " ",
          runId: "run",
          delivery: "queued",
          status: "queued",
        };
      if (mode === "steered-send")
        return {
          threadId: "task",
          messageId: "message",
          runId: "run",
          delivery: "steered",
          status: "running",
        };
      return {
        threadId: "other-thread",
        messageId: "message",
        runId: "run",
        delivery: "queued",
        status: "queued",
      };
    }
    assert.fail(`Unexpected T3 tool ${name}`);
  });
  try {
    assert.equal(
      (await cli(["auth", "login", server.endpoint], { approve })).code,
      0,
    );
    for (const scenario of [
      "wrong-project",
      "malformed-thread",
      "credential-thread",
      "lost-launch",
      "launch-missing-model",
      "launch-missing-status",
      "launch-running-status",
      "launch-wrong-instance",
      "launch-wrong-model",
      "launch-wrong-options",
      "launch-missing-options",
      "launch-malformed-options",
      "wrong-worktree",
      "wrong-read-id",
      "child-thread",
      "wrong-model",
      "foreign-cwd",
      "changed-worktree",
      "wrong-thread",
      "lost-send",
      "malformed-send",
      "steered-send",
      "missing-status",
      "invalid-status",
      "valid-array",
      "valid-map",
    ]) {
      mode = scenario;
      launches = 0;
      workerReads = 0;
      sends = 0;
      const result = await cli([server.endpoint, scenario], {
        cwd: scenario === "foreign-cwd" ? home : launch,
        entry: fileURLToPath(
          new URL("./fixtures/receipt-check.mjs", import.meta.url),
        ),
      });
      assert.equal(result.code, 0, result.output);
      assert.equal(launches, scenario === "foreign-cwd" ? 0 : 1);
      if (["wrong-project", "malformed-thread"].includes(scenario))
        assert.equal(workerReads, 0);
      if (scenario.startsWith("launch-")) {
        assert.equal(workerReads, 0);
        assert.ok(result.output.includes(launchKey), result.output);
        assert.ok(result.output.includes('threadId: "task"'), result.output);
        assert.ok(result.output.includes("Project project"), result.output);
      }
      assert.equal(
        sends,
        [
          "wrong-thread",
          "lost-send",
          "malformed-send",
          "steered-send",
          "missing-status",
          "invalid-status",
          "valid-array",
          "valid-map",
        ].includes(mode)
          ? 1
          : 0,
      );
    }
  } finally {
    await server.close();
  }
});

test("Adapter accepts only the exact legacy ultracode normalization", async () => {
  const { cli, launch } = await cliFixture();
  const instanceId = "claude-instance";
  const model = "claude-opus-4-7";
  const command = `t3 start --provider ${instanceId} --model ${model} --option effort=ultracode`;
  let options, launches, workerReads, sends, launchKey;
  const server = await adapterProject(launch, (name, args) => {
    if (name === "t3_thread_read") {
      if (args.threadId === "launcher")
        return { thread: { threadId: "launcher", projectId: "project" } };
      assert.equal(args.threadId, "task");
      workerReads++;
      return {
        thread: {
          threadId: "task",
          projectId: "project",
          worktreePath: launch,
          activeRunId: null,
          status: "idle",
          archived: false,
          parentThreadId: null,
          title: "test",
          providerInstanceId: instanceId,
          model,
        },
      };
    }
    if (name === "t3_thread_launch") {
      launches++;
      launchKey = args.clientRequestId;
      assert.deepEqual(args.modelSelection, {
        instanceId,
        model,
        options: [{ id: "effort", value: "ultracode" }],
      });
      return {
        threadId: "task",
        projectId: "project",
        runId: null,
        status: null,
        modelSelection: { instanceId, model, options },
      };
    }
    if (name === "t3_thread_send") {
      sends++;
      assert.equal(args.threadId, "task");
      assert.equal(args.clientRequestId, "core-message");
      return {
        threadId: "task",
        messageId: "message",
        runId: "run",
        delivery: "queued",
        status: "queued",
      };
    }
    assert.fail(`Unexpected T3 tool ${name}`);
  });
  try {
    assert.equal(
      (await cli(["auth", "login", server.endpoint], { approve })).code,
      0,
    );
    for (const [scenario, returned] of [
      [
        "valid-legacy-array",
        [
          { id: "effort", value: "xhigh" },
          { id: "ultracode", value: true },
        ],
      ],
      ["valid-legacy-map", { effort: "xhigh", ultracode: true }],
      ["valid-legacy-original", { effort: "ultracode" }],
      ["launch-legacy-wrong-toggle", { effort: "xhigh", ultracode: false }],
      ["launch-legacy-missing-toggle", { effort: "xhigh" }],
      ["launch-legacy-wrong-effort", { effort: "high", ultracode: true }],
      [
        "launch-legacy-extra-option",
        { effort: "xhigh", ultracode: true, unrelated: "changed" },
      ],
    ]) {
      options = returned;
      launches = workerReads = sends = 0;
      const result = await cli([server.endpoint, scenario, command], {
        entry: fileURLToPath(
          new URL("./fixtures/receipt-check.mjs", import.meta.url),
        ),
      });
      assert.equal(result.code, 0, result.output);
      assert.equal(launches, 1);
      if (scenario.startsWith("valid-")) {
        assert.equal(workerReads, 2);
        assert.equal(sends, 1);
      } else {
        assert.equal(workerReads, 0);
        assert.equal(sends, 0);
        assert.ok(result.output.includes(launchKey), result.output);
      }
    }
  } finally {
    await server.close();
  }
});

test("closure retains ownership across busy work and archive failure, and recognizes confirmed disappearance", async () => {
  const { cli, launch } = await cliFixture();
  const idle = {
    threadId: "task",
    worktreePath: launch,
    parentThreadId: null,
    title: "test",
    providerInstanceId: "codex",
    model: "test",
    projectId: "project",
    pendingRequestCount: 0,
    activeRunId: null,
    archived: false,
    status: "completed",
  };
  const observations = [
    ["t3_thread_read", { thread: { ...idle, status: "idle" } }],
    ["t3_thread_read", { thread: { ...idle, worktreePath: null } }],
    ["t3_thread_read", { thread: { ...idle, activeRunId: "running" } }],
    ["t3_thread_read", { thread: { ...idle, pendingRequestCount: 1 } }],
    [
      "t3_thread_read",
      {
        thread: { ...idle, pendingBackgroundTasks: [{ taskId: "background" }] },
      },
    ],
    ["t3_thread_read", { thread: idle }],
    ["t3_queue", { items: [{ queuedRunId: "held" }], nextCursor: null }],
    ["t3_thread_read", { thread: idle }],
    ["t3_queue", { items: [], nextCursor: null }],
    ["t3_thread_read", { thread: { ...idle, status: "running" } }],
    ["t3_thread_read", { thread: idle }],
    ["t3_queue", { items: [], nextCursor: null }],
    ["t3_thread_read", { thread: idle }],
    [
      "t3_thread_organize",
      { code: "invalid_request", message: "Archive refused" },
    ],
    ["t3_thread_read", { thread: idle }],
    ["t3_queue", { items: [], nextCursor: null }],
    ["t3_thread_read", { thread: idle }],
    ["t3_thread_organize", { sequence: -1 }],
    [
      "t3_thread_read",
      { code: "thread_not_found", message: "Thread not found" },
    ],
  ];
  const server = await adapterProject(launch, (name, args) => {
    if (name === "t3_thread_read" && args.threadId === "launcher")
      return { thread: { threadId: "launcher", projectId: "project" } };
    if (name === "t3_thread_launch")
      return {
        threadId: "task",
        projectId: "project",
        runId: null,
        status: null,
        modelSelection: { instanceId: "codex", model: "test" },
      };
    assert.equal(args.threadId, "task");
    const [expected, response] = observations.shift();
    assert.equal(name, expected);
    if (name === "t3_queue")
      assert.deepEqual(args, { threadId: "task", action: "list", limit: 1 });
    if (name === "t3_thread_organize")
      assert.deepEqual(args, { threadId: "task", action: "archive" });
    return response;
  });
  try {
    assert.equal(
      (await cli(["auth", "login", server.endpoint], { approve })).code,
      0,
    );
    const result = await cli(
      [
        server.endpoint,
        "Worktree",
        "busy",
        "busy",
        "busy",
        "busy",
        "busy",
        "Archive refused",
        "acknowledge",
      ],
      {
        entry: fileURLToPath(
          new URL("./fixtures/close-check.mjs", import.meta.url),
        ),
        // Repeated Windows credential ACL checks can exceed the default timeout.
        timeout: 90_000,
      },
    );
    assert.equal(result.code, 0, result.output);
    assert.deepEqual(observations, []);
    observations.push(
      ["t3_thread_read", { thread: { ...idle, status: "idle" } }],
      [
        "t3_thread_read",
        { thread: { ...idle, archived: true, worktreePath: null } },
      ],
    );
    const alreadyArchived = await cli([server.endpoint], {
      entry: fileURLToPath(
        new URL("./fixtures/close-check.mjs", import.meta.url),
      ),
    });
    assert.equal(alreadyArchived.code, 0, alreadyArchived.output);
    assert.deepEqual(observations, []);
    observations.push(
      ["t3_thread_read", { thread: { ...idle, status: "idle" } }],
      ["t3_thread_read", { thread: idle }],
      ["t3_queue", { items: [], nextCursor: null }],
      ["t3_thread_read", { thread: idle }],
      [
        "t3_thread_organize",
        { code: "thread_not_found", message: "Thread not found" },
      ],
    );
    const disappeared = await cli([server.endpoint], {
      entry: fileURLToPath(
        new URL("./fixtures/close-check.mjs", import.meta.url),
      ),
    });
    assert.equal(disappeared.code, 0, disappeared.output);
    assert.deepEqual(observations, []);
  } finally {
    await server.close();
  }
});

test("exact resume validates the saved thread before unarchive, rename or input", async () => {
  const { cli, home, launch } = await cliFixture();
  const original = {
    threadId: "saved-thread",
    projectId: "project",
    worktreePath: launch,
    title: "issue-42 implement",
    archived: true,
    activeRunId: null,
    status: "completed",
    model: "original-model",
    parentThreadId: null,
  };
  const history = ["Implementation context"];
  let thread,
    calls,
    afterQueueRead,
    queued = false,
    renameDenied = false,
    interruptDenied = false,
    interruptReceiptOverride;
  const server = await adapterProject(launch, (name, args) => {
    if (name === "t3_thread_read" && args.threadId === "launcher")
      return { thread: { threadId: "launcher", projectId: "project" } };
    calls.push(name);
    assert.equal(args.threadId, "saved-thread");
    if (name === "t3_thread_read")
      return thread
        ? { thread, recentRuns: [], items: history }
        : { code: "thread_not_found", message: "Thread not found" };
    if (name === "t3_queue") {
      assert.deepEqual(args, {
        threadId: "saved-thread",
        action: "list",
        limit: 1,
      });
      if (afterQueueRead !== undefined) {
        queued = false;
        thread = afterQueueRead && { ...thread, ...afterQueueRead };
      }
      return {
        items: queued
          ? [
              {
                queuedRunId: "older-queued-run",
                text: "Pending",
                truncated: false,
              },
            ]
          : [],
        nextCursor: null,
      };
    }
    if (name === "t3_thread_interrupt") {
      assert.equal(args.runId, thread.activeRunId);
      assert.notEqual(args.stop, true);
      if (interruptDenied)
        return { code: "run_not_found", message: "Run not found" };
      return {
        threadId: args.threadId,
        runId: args.runId,
        status: "interrupt_requested",
        ...interruptReceiptOverride,
      };
    }
    if (name === "t3_thread_organize") {
      assert.deepEqual(args, { threadId: "saved-thread", action: "unarchive" });
      thread.archived = false;
      return { sequence: 1 };
    }
    if (name === "t3_thread_update") {
      assert.equal(thread.archived, false);
      assert.equal(args.action, "rename");
      assert.equal(args.title, "issue-42 fix review r1");
      assert.ok(!("modelSelection" in args));
      if (renameDenied)
        return { code: "invalid_request", message: "Rename rejected" };
      thread.title = args.title;
      return { sequence: 2, title: thread.title };
    }
    if (name === "t3_thread_send") {
      assert.equal(thread.title, "issue-42 fix review r1");
      assert.equal(thread.archived, false);
      assert.equal(thread.model, "original-model");
      history.push(args.message);
      return {
        threadId: args.threadId,
        messageId: "message",
        runId: "run",
        delivery: "queued",
        status: "queued",
      };
    }
    assert.fail(`Unexpected T3 tool ${name}`);
  });
  try {
    assert.equal(
      (await cli(["auth", "login", server.endpoint], { approve })).code,
      0,
    );
    const resume = (error) =>
      cli([server.endpoint, ...(error ? [error] : [])], {
        entry: fileURLToPath(
          new URL("./fixtures/resume-check.mjs", import.meta.url),
        ),
      });
    for (const [override, error] of [
      [null, "not found"],
      [{ threadId: "different" }, "identity"],
      [{ projectId: "different" }, "project"],
      [{ parentThreadId: "parent" }, "top-level"],
      [{ worktreePath: null }, "worktree"],
      [{ worktreePath: "." }, "worktree"],
      [{ worktreePath: home }, "worktree"],
      [{ status: "queued" }, "finish or stop"],
    ]) {
      thread = override && { ...original, ...override };
      calls = [];
      const result = await resume(error);
      assert.equal(result.code, 0, result.output);
      assert.deepEqual(calls, ["t3_thread_read"]);
      assert.deepEqual(history, ["Implementation context"]);
    }
    thread = { ...original };
    queued = true;
    calls = [];
    const held = await resume();
    assert.equal(held.code, 0, held.output);
    assert.equal(queued, true);
    assert.ok(!calls.includes("t3_thread_interrupt"));
    history.pop();
    thread = {
      ...original,
      archived: false,
      activeRunId: "active",
      status: "running",
    };
    calls = [];
    interruptDenied = true;
    const denied = await resume("run not found");
    assert.equal(denied.code, 0, denied.output);
    assert.ok(calls.includes("t3_thread_interrupt"));
    assert.ok(!calls.includes("t3_thread_send"));
    interruptDenied = false;
    for (const override of [
      { runId: "wrong-run" },
      { threadId: "wrong-thread" },
      { status: "unknown" },
    ]) {
      interruptReceiptOverride = override;
      calls = [];
      const unknown = await resume("did not acknowledge interruption");
      assert.equal(unknown.code, 0, unknown.output);
      assert.ok(calls.includes("t3_thread_interrupt"));
      assert.ok(!calls.includes("t3_thread_send"));
    }
    interruptReceiptOverride = undefined;
    calls = [];
    const active = await resume();
    assert.equal(active.code, 0, active.output);
    assert.equal(thread.activeRunId, "active");
    assert.equal(queued, true);
    assert.ok(
      calls.indexOf("t3_thread_interrupt") < calls.indexOf("t3_thread_send"),
    );
    history.pop();
    thread = { ...original, archived: false };
    afterQueueRead = { activeRunId: "older-queued-run", status: "running" };
    calls = [];
    const racing = await resume();
    assert.equal(racing.code, 0, racing.output);
    assert.ok(!calls.includes("t3_thread_interrupt"));
    assert.equal(thread.activeRunId, "older-queued-run");
    history.pop();
    for (const [change, error] of [
      [null, "not found"],
      [{ threadId: "different" }, "identity"],
      [{ projectId: "different" }, "project"],
      [{ worktreePath: home }, "worktree"],
    ]) {
      thread = { ...original, archived: false };
      queued = change?.status === "running";
      afterQueueRead = change;
      calls = [];
      const changed = await resume(error);
      assert.equal(changed.code, 0, changed.output);
      assert.deepEqual(calls, ["t3_thread_read", "t3_queue", "t3_thread_read"]);
      assert.deepEqual(history, ["Implementation context"]);
    }
    afterQueueRead = undefined;
    queued = false;
    thread = { ...original };
    renameDenied = true;
    calls = [];
    const rejected = await resume("rename rejected");
    assert.equal(rejected.code, 0, rejected.output);
    assert.deepEqual(calls, [
      "t3_thread_read",
      "t3_queue",
      "t3_thread_read",
      "t3_thread_organize",
      "t3_thread_update",
    ]);
    assert.deepEqual(history, ["Implementation context"]);
    renameDenied = false;
    const alias = join(home, "worktree-alias");
    await symlink(
      launch,
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );
    thread = { ...original, worktreePath: alias };
    calls = [];
    const result = await resume();
    assert.equal(result.code, 0, result.output);
    assert.deepEqual(calls, [
      "t3_thread_read",
      "t3_queue",
      "t3_thread_read",
      "t3_thread_organize",
      "t3_thread_update",
      "t3_thread_read",
      "t3_thread_send",
    ]);
    assert.deepEqual(history, ["Implementation context", "Review fix"]);
    calls = [];
    const unchanged = await resume();
    assert.equal(unchanged.code, 0, unchanged.output);
    assert.deepEqual(calls, [
      "t3_thread_read",
      "t3_queue",
      "t3_thread_read",
      "t3_thread_read",
      "t3_thread_send",
    ]);
  } finally {
    await server.close();
  }
});

// The child controls when a state changes; markers acknowledge actual native reads.
function observationPhases(launch) {
  const counts = new Map();
  return {
    current: () =>
      existsSync(join(launch, "phase"))
        ? readFileSync(join(launch, "phase"), "utf8")
        : "resume",
    mark(phase, view) {
      const key = phase + "-" + view;
      const count = (counts.get(key) ?? 0) + 1;
      counts.set(key, count);
      writeFileSync(join(launch, key + "-" + count), "");
    },
  };
}

function workerSnapshot(
  launch,
  overrides = {},
  recentRuns = [],
  items = [],
  earlierPosition = null,
) {
  return {
    thread: {
      threadId: "worker",
      projectId: "project",
      worktreePath: launch,
      archived: false,
      title: "Worker",
      parentThreadId: null,
      activeRunId: null,
      latestRunId: null,
      status: "idle",
      pendingRequestCount: 0,
      blockedOnThreadWait: null,
      pendingBackgroundTasks: null,
      ...overrides,
    },
    recentRuns,
    items,
    earlierPosition,
    hasMore: earlierPosition !== null,
  };
}

for (const closure of ["missing", "archived"]) {
  test(`Worker observation reconciles queued, blocked and changing Turns before ${closure} closure`, async () => {
    const { cli, launch } = await cliFixture();
    const phases = observationPhases(launch);
    let sends = 0,
      interrupts = 0,
      raceAfterQueue = false,
      unexpectedLookups = 0;
    const calls = [];
    const wakes = [];
    function record(phase, call) {
      calls.push({ phase, call });
      phases.mark(phase, call);
    }
    const historyWindow = (last) =>
      Array.from({ length: 50 }, (_, i) =>
        run("followup-" + (last - i), last - i),
      );
    const run = (runId, ordinal, status = "failed") => ({
      runId,
      ordinal,
      status,
    });
    const old = run("old", 1, "interrupted");
    const server = await adapterProject(launch, (name, args) => {
      if (name === "t3_thread_read" && args.threadId === "launcher")
        return { thread: { threadId: "launcher", projectId: "project" } };
      if (name === "t3_thread_send" && args.threadId === "launcher")
        return recordSupervisorWake(args, wakes);
      assert.equal(args.threadId, "worker");
      const phase = phases.current();
      if (name === "t3_pending_request") return { requestIds: [] };
      if (name === "t3_thread_interrupt") {
        assert.deepEqual(args, { threadId: "worker", runId: "old" });
        interrupts++;
        return {
          threadId: "worker",
          runId: "old",
          status: "interrupt_requested",
        };
      }
      if (name === "t3_thread_send") {
        sends++;
        assert.ok(sends <= 3);
        return {
          threadId: "worker",
          messageId: "message-" + sends,
          runId: "run-" + sends,
          delivery: "queued",
          status: "queued",
        };
      }
      if (name === "t3_thread_wait") {
        if (
          !phase.startsWith("lookup-") ||
          ["lookup-incomplete", "lookup-unordered"].includes(phase)
        )
          unexpectedLookups++;
        record(phase, "lookup");
        assert.deepEqual(args, {
          threadId: "worker",
          runId: "run-3",
          timeoutMs: 250,
        });
        if (phase === "lookup-unavailable")
          return { code: "run_not_found", message: "unknown" };
        return {
          threadId: phase === "lookup-wrong-thread" ? "other" : "worker",
          runId: phase === "lookup-wrong-run" ? "restart" : "run-3",
          status: phase === "lookup-nonterminal" ? "running" : "failed",
          timedOut: phase === "lookup-timed-out",
        };
      }
      if (name === "t3_queue") {
        record(phase, "queue");
        if (phase === "race") raceAfterQueue = true;
        return {
          items: phase === "queue" ? [{ queuedRunId: "unrelated" }] : [],
          nextCursor: null,
        };
      }
      assert.equal(name, "t3_thread_read");
      if (args.view) {
        record(
          phase,
          args.beforePosition === undefined
            ? args.view
            : "older-" + args.beforePosition,
        );
        if (phase === "race" && args.view === "activity")
          raceAfterQueue = false;
      }
      if (phase === "resume")
        return workerSnapshot(
          launch,
          { latestRunId: "old", activeRunId: "old", status: "running" },
          [run("old", 1, "running")],
        );
      if (phase === "stale" || phase === "queued")
        return workerSnapshot(
          launch,
          { latestRunId: "old", status: "interrupted" },
          [old, ...(sends ? [run("run-1", 2, "queued")] : [])],
        );
      if (phase === "query-error")
        return { code: "orchestration_error", message: "temporary" };
      if (phase === "auth-error") return unauthorized;
      if (phase === "transport-error") return undefined;
      if (phase === "closure" && closure === "missing")
        return { code: "thread_not_found", message: "missing" };
      if (phase === "unknown")
        return workerSnapshot(
          launch,
          { latestRunId: "unknown", status: "failed" },
          [run("unknown", 3)],
        );
      if (phase === "second-active")
        return workerSnapshot(
          launch,
          {
            latestRunId: "followup-62",
            activeRunId: "followup-62",
            status: "running",
          },
          [
            run("followup-62", 62, "running"),
            ...(sends === 2 ? [run("run-2", 61)] : []),
          ],
        );
      if (phase === "cached-rollover")
        return workerSnapshot(
          launch,
          { latestRunId: "followup-120", status: "failed", runCount: 120 },
          historyWindow(120),
        );
      if (phase === "third-queued")
        return workerSnapshot(
          launch,
          { latestRunId: "followup-120", status: "failed" },
          [
            ...(sends === 3 ? [run("run-3", 121, "queued")] : []),
            ...historyWindow(120).slice(0, 49),
          ],
        );
      if (phase === "third-outage") return unauthorized;
      if (phase.startsWith("lookup-") || phase === "closure")
        return workerSnapshot(
          launch,
          {
            latestRunId: "followup-180",
            runCount: 180,
            status: "failed",
            archived: phase === "closure" && closure === "archived",
          },
          phase === "lookup-incomplete"
            ? historyWindow(180).slice(0, 49)
            : phase === "lookup-unordered"
              ? historyWindow(180).reverse()
              : historyWindow(180),
        );
      const rollover = ["page-outage", "older-marker", "rollover"].includes(
        phase,
      );
      const last = phase === "rollover" ? 60 : 59;
      const latest = rollover ? "followup-" + last : "run-1";
      const recent = rollover ? historyWindow(last) : [old, run("run-1", 2)];
      const item = (type, text, position) => ({
        sourceThreadId: "worker",
        visibility: "local",
        runId: latest,
        type,
        text,
        position,
      });
      const raced = phase === "race" && raceAfterQueue;
      if (phase === "page-outage" && args.beforePosition !== undefined)
        return unauthorized;
      if (args.beforePosition !== undefined)
        assert.ok([200, 100].includes(args.beforePosition));
      const items =
        args.view !== "messages"
          ? []
          : phase === "marker"
            ? [item("assistant_message", "[action required] human input", 201)]
            : rollover && args.beforePosition === 100
              ? phase === "older-marker"
                ? [
                    item(
                      "assistant_message",
                      "[action required] older reply",
                      99,
                    ),
                  ]
                : [item("user_message", "Follow-up prompt", 99)]
              : [];
      return workerSnapshot(
        launch,
        {
          latestRunId: latest,
          runCount: rollover ? last : recent.length,
          status: raced ? "running" : "failed",
          activeRunId: raced ? latest : null,
          archived: phase === "closure" && closure === "archived",
          pendingRequestCount: phase === "pending" ? 1 : 0,
          blockedOnThreadWait: phase === "wait" ? true : null,
          pendingBackgroundTasks:
            phase === "background" ? [{ taskId: "background" }] : null,
        },
        raced ? [run(latest, 2, "running")] : recent,
        items,
        rollover && args.view === "messages"
          ? args.beforePosition === undefined
            ? 200
            : args.beforePosition === 200
              ? 100
              : null
          : null,
      );
    });
    try {
      assert.equal(
        (await cli(["auth", "login", server.endpoint], { approve })).code,
        0,
      );
      const result = await cli([server.endpoint], {
        entry: fileURLToPath(
          new URL("./fixtures/worker-observation-check.mjs", import.meta.url),
        ),
        // The full observation sequence may overlap other Windows ACL checks.
        timeout: 180_000,
      });
      assert.equal(result.code, 0, result.output);
      assert.equal(sends, 3);
      assert.equal(unexpectedLookups, 0);
      assert.deepEqual(
        wakes.map((wake) => wake.nativeRunId),
        ["run-1", "followup-59"],
      );
      const ordered = calls.map(({ call }) => call);
      const lastPage = calls.findIndex(
        ({ phase, call }) => phase === "rollover" && call === "older-100",
      );
      assert.ok(lastPage >= 4);
      assert.deepEqual(ordered.slice(lastPage - 4, lastPage + 1), [
        "activity",
        "queue",
        "messages",
        "older-200",
        "older-100",
      ]);
      const lookup = calls.findIndex(
        ({ phase, call }) => phase === "lookup-restored" && call === "lookup",
      );
      assert.ok(lookup > 0);
      assert.deepEqual(ordered.slice(lookup - 1, lookup + 3), [
        "activity",
        "lookup",
        "queue",
        "messages",
      ]);
      assert.equal(
        calls.filter(
          ({ phase, call }) => phase === "lookup-restored" && call === "lookup",
        ).length,
        1,
      );
      assert.equal(interrupts, 1);
    } finally {
      await server.close();
    }
  });
}

for (const mode of ["unsubscribe", "revoke", "dispose", "close"]) {
  test(`Worker ${mode} races an outstanding observation without automatic archival`, async () => {
    const { cli, launch } = await cliFixture();
    const phases = observationPhases(launch);
    let archives = 0,
      automaticArchives = 0,
      pollsAfterStop = 0,
      sends = 0;
    const stopped = () => existsSync(join(launch, "observation-stopped"));
    const server = await adapterProject(launch, async (name, args) => {
      if (name === "t3_thread_read" && args.threadId === "launcher")
        return { thread: { threadId: "launcher", projectId: "project" } };
      assert.equal(args.threadId, "worker");
      if (name === "t3_thread_send") {
        assert.equal(++sends, 1);
        return {
          threadId: "worker",
          messageId: "message",
          runId: "run",
          delivery: "started",
          status: "running",
        };
      }
      if (name === "t3_thread_read") {
        if (args.view && stopped()) pollsAfterStop++;
        if (args.view === "messages" && !stopped()) {
          phases.mark("stop", "in-flight");
          const deadline = Date.now() + 15_000;
          while (!stopped() && Date.now() < deadline)
            await new Promise((r) => setTimeout(r, 20));
          assert.ok(stopped());
        }
        return workerSnapshot(
          launch,
          {
            archived: archives > 0,
            latestRunId: sends ? "run" : null,
            status: sends ? "completed" : "idle",
          },
          sends ? [{ runId: "run", ordinal: 1, status: "completed" }] : [],
        );
      }
      if (name === "t3_queue") return { items: [], nextCursor: null };
      if (name === "t3_thread_organize") {
        assert.equal(args.action, "archive");
        if (!existsSync(join(launch, "explicit-close"))) automaticArchives++;
        archives++;
        return { sequence: 1 };
      }
      assert.fail("Unexpected tool " + name);
    });
    try {
      assert.equal(
        (await cli(["auth", "login", server.endpoint], { approve })).code,
        0,
      );
      const result = await cli([server.endpoint, mode], {
        entry: fileURLToPath(
          new URL("./fixtures/worker-observation-check.mjs", import.meta.url),
        ),
      });
      assert.equal(result.code, 0, result.output);
      assert.equal(pollsAfterStop, 0);
      assert.equal(automaticArchives, 0);
      assert.equal(sends, 1);
      assert.equal(archives, mode === "dispose" ? 0 : 1);
    } finally {
      await server.close(true);
    }
  });
}

async function gitFixture(home, launch) {
  const origin = join(launch, "origin");
  const checkout = join(launch, "checkout");
  const git = (cwd, ...args) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      env: { ...process.env, HOME: home, USERPROFILE: home },
    }).trim();
  await mkdir(checkout);
  git(checkout, "init", "-b", "main");
  git(checkout, "config", "user.name", "Fixture");
  git(checkout, "config", "user.email", "fixture@example.invalid");
  git(checkout, "config", "commit.gpgsign", "false");
  git(checkout, "commit", "--allow-empty", "-m", "Initial commit");
  git(launch, "clone", "--bare", checkout, origin);
  git(checkout, "remote", "add", "origin", origin);
  const worktree = () => {
    const path = git(checkout, "worktree", "list", "--porcelain", "-z")
      .split("\0")
      .filter((field) => field.startsWith("worktree "))[1]
      ?.slice("worktree ".length);
    return path && resolve(path);
  };
  return { checkout, worktree };
}

async function assertWorktreeStrategy(strategy, worktree) {
  assert.ok(isAbsolute(strategy.worktreePath));
  // Git and Core may spell the same Windows path differently (e.g. 8.3 names).
  assert.deepEqual(
    { ...strategy, worktreePath: await realpath(strategy.worktreePath) },
    { type: "existing_worktree", worktreePath: await realpath(worktree) },
  );
}

function recordSupervisorWake(args, wakes) {
  assert.equal(args.mode, "queue");
  assert.match(
    args.message,
    /Resume as Supervisor\. Review your role instructions if needed\./,
  );
  const notification = JSON.parse(
    args.message.match(/```json\n([\s\S]+?)\n```/)[1],
  );
  wakes.push(notification);
  return {
    threadId: "launcher",
    messageId: "wake-message",
    runId: "wake-run",
    delivery: "queued",
    status: "queued",
  };
}

async function documentedNoChangeHandoff() {
  const handoffSkill = await readFile(
    join(
      packageRoot,
      "node_modules",
      "issue-runner-core",
      "skills",
      "issue-runner-handoff",
      "SKILL.md",
    ),
    "utf8",
  );
  const documented = JSON.parse(
    handoffSkill.match(/```json\r?\n([\s\S]+?)\r?\n```/)[1],
  );
  assert.equal(documented.outcome, "committed");
  assert.ok(Array.isArray(documented.commits) && documented.commits.length > 0);
  for (const commit of documented.commits) {
    assert.deepEqual(Object.keys(commit).sort(), ["message", "sha"]);
    assert.match(commit.sha, /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
    assert.ok(typeof commit.message === "string" && commit.message.trim());
  }
  // This fixture makes no commits. Keep every other documented field intact
  // so the real installed Core validates the Skill's schema and metadata.
  return { ...documented, outcome: "no_change", commits: [] };
}

async function installedWorkerDelivery({
  failure,
  sendReceiptOverride,
  recovery,
  resume = false,
  observerLifecycle = false,
  intervention = false,
  skip = false,
} = {}) {
  const fixtureHandoff = await documentedNoChangeHandoff();
  const { home, launch, cli } = await cliFixture();
  const { checkout, worktree } = await gitFixture(home, launch);
  const wakes = [];
  const lifecycle = observerLifecycle
    ? recoveryLifecycle(cli, launch, checkout, packageRoot, {
        workerSnapshot,
        recordSupervisorWake,
        runSkillHelper,
      })
    : undefined;
  const stateFile = join(launch, "fixture.json");
  const gh = join(launch, "gh.mjs");
  const log = join(launch, "run.log");
  await writeFile(stateFile, "{}");
  await copyFile(new URL("./fixtures/core-command.mjs", import.meta.url), gh);
  let launches = 0,
    sends = 0,
    archives = 0,
    launchKey,
    messageKey,
    stageWorktree,
    initialHandoff,
    initialAssignment,
    interrupts = 0,
    queuedPolls = 0,
    resumePhase = resume ? "first" : undefined,
    interventionPhase = "question",
    responseAttempts = 0,
    continuationAttempts = 0,
    interventionPolls = 0;
  const expectedSends = resume ? 3 : recovery || intervention ? 2 : 1;
  const messageKeys = new Set();
  const interventionMessages = [];
  const recordInterventionMessage = (
    messageId,
    runId,
    text,
    type = "user_message",
  ) => {
    interventionMessages.push({
      type,
      sourceThreadId: "worker",
      visibility: "local",
      position: interventionMessages.length + 1,
      messageId,
      runId,
      text,
    });
  };
  const recordInterventionReply = (
    runId,
    text = "[action required] Need a decision",
  ) =>
    recordInterventionMessage(
      `reply-${runId}`,
      runId,
      text,
      "assistant_message",
    );
  const server = await adapterProject(
    launch,
    async (name, args) => {
      if (lifecycle?.matches(name, args)) return lifecycle.respond(name, args);

      if (name === "t3_thread_read") {
        assert.ok(["launcher", "worker"].includes(args.threadId));
        if (intervention && args.threadId === "worker" && sends > 0) {
          if (args.view === "activity") interventionPolls++;
          const question = interventionPhase === "question";
          const human = interventionPhase === "human";
          const continued = interventionPhase === "supervisor-followup";
          const runId = continued
            ? "supervisor-run"
            : human
              ? "human-run"
              : "native-run-" + sends;
          const status = question ? "waiting" : "completed";
          const runs = [{ runId: "native-run-1", ordinal: 1, status }];
          if (human || sends > 1)
            runs.unshift({
              runId: "human-run",
              ordinal: 2,
              status: "completed",
            });
          if (sends > 1)
            runs.unshift({
              runId: "native-run-2",
              ordinal: 3,
              status: "completed",
            });
          if (continued)
            runs.unshift({ runId, ordinal: 4, status: "completed" });
          return workerSnapshot(
            worktree(),
            {
              title: "issue-42 implement",
              link: "https://example.test/thread/worker",
              activeRunId: question ? runId : null,
              latestRunId: runId,
              status,
              pendingRequestCount: question ? 1 : 0,
              archived: archives > 0,
            },
            runs,
            [...interventionMessages],
          );
        }
        if (resume && args.threadId === "worker" && sends > 0) {
          if (resumePhase === "queued" && args.view === "activity")
            queuedPolls++;
          const stopping =
            resumePhase === "first" || resumePhase === "resuming";
          const queued = resumePhase === "queued";
          const latestRunId =
            stopping || queued
              ? "native-run-1"
              : resumePhase === "settled" && sends === 2
                ? "human-run"
                : "native-run-" + sends;
          const status = stopping
            ? "running"
            : queued
              ? "interrupted"
              : "failed";
          return workerSnapshot(
            worktree(),
            {
              title: "issue-42 implement",
              providerInstanceId: "codex",
              model: "fixture",
              activeRunId: stopping ? latestRunId : null,
              latestRunId,
              status,
              archived: archives > 0,
            },
            [
              ...(latestRunId === "human-run"
                ? [{ runId: "human-run", ordinal: 3, status: "failed" }]
                : []),
              ...Array.from({ length: sends }, (_, index) => ({
                runId: "native-run-" + (index + 1),
                ordinal: index === 2 ? 4 : index + 1,
                status: stopping
                  ? "running"
                  : queued && index === 1
                    ? "queued"
                    : index === 0
                      ? "interrupted"
                      : "failed",
              })),
            ],
            resumePhase === "marked"
              ? [
                  {
                    type: "assistant_message",
                    sourceThreadId: "worker",
                    visibility: "local",
                    runId: latestRunId,
                    position: 4,
                    text: "[action required] Need a decision",
                  },
                ]
              : [],
          );
        }
        return {
          thread: {
            threadId: args.threadId,
            projectId: "project",
            activeRunId: null,
            latestRunId: sends ? "native-run-" + sends : null,
            status: sends ? "completed" : "idle",
            pendingRequestCount: 0,
            pendingBackgroundTasks: [],
            blockedOnThreadWait: false,
            archived: archives > 0,
            title: "issue-42 implement",
            parentThreadId: null,
            providerInstanceId: "codex",
            model: "fixture",
            worktreePath:
              args.threadId === "worker"
                ? failure === "launch"
                  ? checkout
                  : worktree()
                : null,
          },
          recentRuns: Array.from({ length: sends }, (_, index) => ({
            runId: "native-run-" + (index + 1),
            ordinal: index + 1,
            status: "completed",
          })),
          items: [],
          earlierPosition: null,
          hasMore: false,
        };
      }
      if (name === "t3_thread_launch") {
        assert.equal(++launches, 1);
        assert.equal(args.projectId, "project");
        assert.equal(args.title, "issue-42 implement");
        assert.deepEqual(args.modelSelection, {
          instanceId: "codex",
          model: "fixture",
        });
        await assertWorktreeStrategy(args.workspaceStrategy, worktree());
        assert.ok(!("message" in args));
        assert.match(args.clientRequestId, /^[0-9a-f-]{36}$/);
        launchKey = args.clientRequestId;
        stageWorktree = args.workspaceStrategy.worktreePath;
        return {
          threadId: "worker",
          projectId: "project",
          runId: null,
          status: null,
          modelSelection: { instanceId: "codex", model: "fixture" },
        };
      }
      if (name === "t3_thread_interrupt") {
        assert.equal(resumePhase, "resuming");
        assert.deepEqual(args, { threadId: "worker", runId: "native-run-1" });
        assert.equal(++interrupts, 1);
        return {
          threadId: "worker",
          runId: "native-run-1",
          status: "interrupt_requested",
        };
      }
      if (name === "t3_thread_send") {
        if (args.threadId === "launcher")
          return recordSupervisorWake(args, wakes);
        if (intervention && args.clientRequestId === "human-continuation") {
          continuationAttempts++;
          assert.equal(interventionPhase, "marker");
          assert.equal(args.threadId, "worker");
          interventionPhase = "human";
          recordInterventionMessage("human-message", "human-run", args.message);
          recordInterventionReply("human-run", "Is this sufficient?");
          return {
            threadId: "worker",
            runId: "human-run",
            messageId: "human-message",
            status: "running",
            delivery: "started",
          };
        }
        if (
          intervention &&
          args.clientRequestId === "supervisor-continuation"
        ) {
          continuationAttempts++;
          assert.equal(interventionPhase, "second-marker");
          assert.equal(args.threadId, "worker");
          interventionPhase = "supervisor-followup";
          recordInterventionMessage(
            "supervisor-message",
            "supervisor-run",
            args.message,
          );
          recordInterventionReply("supervisor-run");
          return {
            threadId: "worker",
            runId: "supervisor-run",
            messageId: "supervisor-message",
            status: "running",
            delivery: "started",
          };
        }
        sends++;
        assert.ok(sends <= (failure ? 1 : expectedSends));
        if (resume && sends === 3) assert.equal(resumePhase, "settled");
        assert.equal(args.threadId, "worker");
        assert.equal(args.mode, "queue");
        assert.match(args.clientRequestId, /^[0-9a-f-]{36}$/);
        assert.match(
          args.message,
          sends === 1
            ? /Issue Runner fixture/
            : resume && sends === 2
              ? /^continue\s*$/
              : recovery === "invalid"
                ? /Correct the .* handoff/
                : /Continue unfinished work/,
        );
        assert.ok(!messageKeys.has(args.clientRequestId));
        messageKeys.add(args.clientRequestId);
        if (recovery) {
          const { runs } = (await tool("listRuns")).structuredContent;
          const { issues } = (
            await tool("getRunStatus", { runId: runs[0].run.runId })
          ).structuredContent;
          const context = issues[0].issue;
          assert.equal(context.nativeSessionReference, "worker");
          assert.ok(context.assignmentId);
          assert.equal(
            await realpath(context.worktree),
            await realpath(stageWorktree),
          );
          if (sends === 1) initialAssignment = context.assignmentId;
          else assert.equal(context.assignmentId, initialAssignment);
        }
        messageKey = args.clientRequestId;
        const receipt = {
          threadId: "worker",
          messageId: "native-message-" + sends,
          runId: "native-run-" + sends,
          delivery: "started",
          status: "running",
        };
        if (intervention)
          recordInterventionMessage(
            receipt.messageId,
            receipt.runId,
            args.message,
          );
        if (failure === "send") return { ...receipt, ...sendReceiptOverride };
        if (resume && sends === 2) {
          assert.equal(interrupts, 1);
          assert.equal(resumePhase, "resuming");
          resumePhase = "queued";
          return { ...receipt, delivery: "queued", status: "queued" };
        }
        const handoff = JSON.parse(args.message.match(/Handoff path: (.+)/)[1]);
        assert.ok(isAbsolute(handoff));
        if (sends === 1) {
          initialHandoff = handoff;
          if (intervention) return receipt;
          if (recovery === "missing") return receipt;
          if (recovery === "invalid") {
            await writeFile(handoff, JSON.stringify({ outcome: "invalid" }));
            return receipt;
          }
        } else {
          if (recovery === "missing") assert.equal(handoff, initialHandoff);
          if (recovery === "invalid") assert.notEqual(handoff, initialHandoff);
        }
        if (intervention) {
          interventionPhase = "second-marker";
          recordInterventionReply(receipt.runId);
          assert.equal(handoff, initialHandoff);
          return receipt;
        }
        await writeFile(`${handoff}.tmp`, JSON.stringify(fixtureHandoff));
        await rename(`${handoff}.tmp`, handoff);
        return receipt;
      }
      if (name === "t3_pending_request" && intervention) {
        assert.equal(args.threadId, "worker");
        if (args.action === "list")
          return {
            requestIds: interventionPhase === "question" ? ["question-1"] : [],
          };
        assert.equal(args.requestId, "question-1");
        if (args.action === "respond") responseAttempts++;
        if (interventionPhase !== "question")
          return { code: "invalid_request", message: "No longer pending" };
        if (args.action === "read")
          return {
            requestId: "question-1",
            questions: [{ id: "choice", question: "Proceed?" }],
          };
        assert.equal(args.action, "respond");
        assert.deepEqual(args.answers, { choice: "yes" });
        interventionPhase = "marker";
        recordInterventionReply("native-run-1");
        return { sequence: 1 };
      }
      if (name === "t3_queue")
        return {
          items:
            resumePhase === "queued" ? [{ queuedRunId: "native-run-2" }] : [],
          nextCursor: null,
        };
      if (name === "t3_thread_organize") {
        assert.deepEqual(args, { threadId: "worker", action: "archive" });
        assert.equal(sends, expectedSends);
        assert.equal(++archives, 1);
        return { sequence: 1 };
      }
      assert.fail(`Unexpected T3 tool ${name}`);
    },
    checkout,
  );
  const { client, transport, tool } = coreMcp(home, launch);
  let child, run, native, previousRunId;
  try {
    assert.equal(
      (await cli(["auth", "login", server.endpoint], { approve })).code,
      0,
    );
    const config = await initProject(cli, launch, "demo", server.endpoint);
    const agent = {
      start: "t3 start --provider codex --model fixture",
      resume: "t3 resume {sessionref}",
    };
    Object.assign(config, {
      repository: "fixture/repo",
      checkout,
      issueLabel: "",
      operationRetry: 0,
      ...(failure === "recovery-limit" ? { agentRecoveryLimit: 0 } : {}),
      ...(failure === "correction-limit" ? { handoffCorrectionLimit: 0 } : {}),
      workflow: { review: false },
      tracker: { reservationLabel: "fixture:reserved" },
      agents: { implement: agent, ciRepair: agent, conflictRepair: agent },
    });
    await writeFile(join(launch, "demo", "config.yaml"), stringify(config));
    await writeFile(
      join(launch, "demo", "prompts", "implement.md"),
      "Issue Runner fixture",
    );
    await client.connect(transport, { timeout: 10_000 });
    if (intervention || observerLifecycle) {
      native = new Client({ name: "native-fixture", version: "1" });
      await native.connect(
        new StreamableHTTPClientTransport(new URL(server.endpoint), {
          requestInit: { headers: { Authorization: `Bearer ${server.token}` } },
        }),
      );
    }
    assert.deepEqual((await tool("listRuns")).structuredContent, { runs: [] });
    const launchRun = () =>
      cli(["run", "--project", "demo", "--issue", "42"], {
        log,
        control: (process) => {
          child = process;
        },
        timeout: intervention ? 150_000 : 90_000,
        env: {
          T3CODE_THREAD_ID: "launcher",
          NODE_OPTIONS: `--import=${new URL("./fixtures/core-command-preload.mjs", import.meta.url).href}`,
          FIXTURE_GH_ENTRY: gh,
          FIXTURE_STATE: stateFile,
        },
      });
    run = launchRun();
    void run.catch(() => {});
    if (resume) {
      // Wait until the first receipt is recorded in the actual Core checkpoint.
      const recoveryDirectory = join(launch, "demo", "recovery");
      const deadline = Date.now() + 20_000;
      let checkpoint;
      while (Date.now() < deadline) {
        if (sends === 1 && existsSync(recoveryDirectory)) {
          const file = (await readdir(recoveryDirectory)).find((name) =>
            name.endsWith("-42.json"),
          );
          if (file) {
            const saved = JSON.parse(
              await readFile(join(recoveryDirectory, file), "utf8"),
            );
            if (
              saved.phase === "implementing" &&
              saved.assignmentId === initialAssignment &&
              !saved.uncertainSubmission &&
              !saved.pendingPrompt
            ) {
              checkpoint = saved;
              break;
            }
          }
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      assert.ok(checkpoint, readFileSync(log, "utf8"));
      assert.equal(checkpoint.roles.implement.sessionid, "worker");
      assert.equal(checkpoint.invocation.path, initialHandoff);
      assert.equal(
        await realpath(checkpoint.worktree),
        await realpath(stageWorktree),
      );
      const { runs } = (await tool("listRuns")).structuredContent;
      previousRunId = runs[0].run.runId;
      assert.equal(
        (await tool("endRun", { runId: previousRunId })).isError,
        undefined,
      );
      assert.equal((await run).code, 1);
      const exited = await tool("getRunStatus", { runId: previousRunId });
      assert.equal(exited.isError, true);
      assert.equal(exited.structuredContent.code, "RUN_NOT_FOUND");
      assert.equal(archives, 0);
      assert.equal((await stat(stageWorktree)).isDirectory(), true);
      resumePhase = "resuming";
      run = launchRun();
      void run.catch(() => {});
    }
    // Prevent an early exit from leaving a rejected subprocess promise unhandled.
    void run.catch(() => {});
    let completed, paused;
    const workerWakes = () =>
      wakes.filter((wake) => wake.type === "worker_intervention");
    const nativeTool = async (name, args) =>
      JSON.parse(
        (await native.callTool({ name, arguments: args })).content[0].text,
      );
    function assertMarkerHistory(snapshot, wake, submissionRunId) {
      assert.equal(snapshot.thread.latestRunId, wake.nativeRunId);
      const marker = snapshot.items.find(
        (item) =>
          item.type === "assistant_message" &&
          item.runId === wake.nativeRunId &&
          item.sourceThreadId === wake.threadId &&
          item.visibility === "local",
      );
      assert.match(marker?.text, /^\[action required\]/);
      assert.equal(wake.core.submission.messageId, messageKey);
      assert.equal(wake.core.submission.nativeRunId, submissionRunId);
      assert.ok(
        snapshot.items.some(
          (item) =>
            item.type === "user_message" &&
            item.sourceThreadId === wake.threadId &&
            item.visibility === "local" &&
            item.messageId === wake.core.submission.nativeMessageId &&
            item.runId === wake.core.submission.nativeRunId,
        ),
        "Acknowledged Core submission must be readable in native history",
      );
      return marker;
    }
    // Script the documented pre-write rechecks using only the wake and public tools.
    async function consumeWake(wake, boundRunId) {
      const { threadId, core } = wake;
      if (core.runId && boundRunId && core.runId !== boundRunId)
        return "stale_scope";
      const runId = core.runId ?? boundRunId;
      if (runId) {
        const result = await tool("getRunStatus", { runId });
        const current = result.structuredContent;
        if (
          result.isError ||
          !["running", "paused"].includes(current?.state) ||
          !current.issues.some(
            ({ phase, outcome, issue }) =>
              phase === "agent" &&
              !outcome &&
              issue.nativeSessionReference === threadId &&
              (!core.submission ||
                issue.assignmentId === core.submission.assignmentId) &&
              resolve(issue.worktree) === resolve(core.worktree),
          )
        )
          return "stale_scope";
      }
      const initial = await nativeTool("t3_thread_read", { threadId });
      if (
        initial.thread?.archived !== false ||
        initial.thread.threadId !== threadId ||
        initial.thread.projectId !== "project" ||
        (await realpath(initial.thread.worktreePath)) !==
          (await realpath(core.worktree))
      )
        return "stale_thread";
      if (wake.intervention === "native_question") {
        const exact = { threadId, requestId: wake.requestId };
        const request = await nativeTool("t3_pending_request", {
          ...exact,
          action: "read",
        });
        if (request.requestId !== wake.requestId) return "stale_request";
        const receipt = await nativeTool("t3_pending_request", {
          ...exact,
          action: "respond",
          answers: { choice: "yes" },
        });
        assert.equal(receipt.sequence, 1);
        return "responded";
      }
      const queue = await nativeTool("t3_queue", { threadId, action: "list" });
      const { thread, recentRuns, items } = await nativeTool("t3_thread_read", {
        threadId,
        view: "messages",
      });
      const final = items.find(
        (item) =>
          item.runId === wake.nativeRunId &&
          item.type === "assistant_message" &&
          item.sourceThreadId === threadId &&
          item.visibility === "local" &&
          !item.subagentId,
      );
      if (
        queue.items.length ||
        queue.nextCursor !== null ||
        thread.archived !== false ||
        thread.activeRunId !== null ||
        thread.pendingRequestCount !== 0 ||
        thread.blockedOnThreadWait ||
        thread.pendingBackgroundTasks?.length ||
        thread.latestRunId !== wake.nativeRunId ||
        !recentRuns.some(
          (run) => run.runId === wake.nativeRunId && run.status === "completed",
        ) ||
        !final?.text.startsWith("[action required]")
      )
        return "stale_turn";
      const receipt = await nativeTool("t3_thread_send", {
        threadId,
        mode: "queue",
        clientRequestId: "supervisor-continuation",
        message: "Proceed with the decision.",
      });
      assert.equal(receipt.runId, "supervisor-run");
      assert.equal(receipt.messageId, "supervisor-message");
      return "continued";
    }
    let actedPoll = 0,
      handoffWritten = false;
    // Intervention requires several additional polls, each with Windows ACL checks.
    const deadline = Date.now() + (intervention ? 120_000 : 60_000);
    while (Date.now() < deadline) {
      const early = await Promise.race([
        run,
        new Promise((resolve) => setTimeout(resolve, 100)),
      ]);
      assert.equal(early, undefined, early?.output);
      // Wait for observable milestones before reading the registry: each Core
      // query launches a Windows ACL check, even when nothing has changed.
      const workerWakeCount = workerWakes().length;
      const queuedReady = resumePhase === "queued" && queuedPolls >= 3;
      const interventionReady =
        intervention &&
        ((interventionPhase === "question" &&
          workerWakeCount >= 1 &&
          interventionPolls >= 3) ||
          (interventionPhase === "marker" &&
            workerWakeCount >= 2 &&
            interventionPolls >= actedPoll + 3) ||
          (interventionPhase === "second-marker" && workerWakeCount >= 3) ||
          (interventionPhase === "supervisor-followup" &&
            workerWakeCount >= 4 &&
            !handoffWritten));
      if (
        !interventionReady &&
        !queuedReady &&
        !(resumePhase === "marked" && workerWakeCount) &&
        !wakes.some(
          (wake) => wake.type === "pause" || wake.event === "run_completed",
        )
      )
        continue;
      const result = await tool("listRuns");
      assert.notEqual(result.isError, true);
      const { runs } = result.structuredContent;
      assert.ok(runs.length <= 1);
      const live = runs[0];
      if (!live) continue;
      assert.equal(live.run.project, "demo");
      assert.deepEqual(live.run.selection, { kind: "issue", issueNumber: 42 });
      if (queuedReady) {
        assert.equal(sends, 2);
        resumePhase = "marked";
      }
      const status = await tool("getRunStatus", { runId: live.run.runId });
      assert.notEqual(status.isError, true);
      if (resumePhase === "marked" && workerWakes().length) {
        assert.equal(sends, 2);
        assert.equal(status.structuredContent.state, "running");
        assert.equal(workerWakes()[0].intervention, "action_required");
        assert.equal(workerWakes()[0].nativeRunId, "native-run-2");
        // The resumed Session observes the human's subsequent Turn.
        resumePhase = "settled";
      }
      if (interventionReady) {
        const first = workerWakes()[0];
        if (interventionPhase === "question") {
          assert.equal(sends, 1);
          assert.equal(status.structuredContent.state, "running");
          const { core, ...identity } = first;
          assert.deepEqual(identity, {
            type: "worker_intervention",
            intervention: "native_question",
            requestId: "question-1",
            nativeRunId: null,
            threadId: "worker",
            threadLink: "https://example.test/thread/worker",
          });
          assert.equal(core.runId, null);
          assert.equal(
            await realpath(core.worktree),
            await realpath(stageWorktree),
          );
          if (core.submission !== null)
            assert.deepEqual(core.submission, {
              messageId: messageKey,
              assignmentId:
                status.structuredContent.issues[0].issue.assignmentId,
              nativeMessageId: "native-message-1",
              nativeRunId: "native-run-1",
            });
          const exact = {
            threadId: first.threadId,
            requestId: first.requestId,
          };
          assert.equal(
            (
              await nativeTool("t3_pending_request", {
                ...exact,
                action: "read",
              })
            ).requestId,
            "question-1",
          );
          // Human answers directly; the old wake can no longer be acted on.
          assert.equal(
            (
              await nativeTool("t3_pending_request", {
                ...exact,
                action: "respond",
                answers: { choice: "yes" },
              })
            ).sequence,
            1,
          );
          assert.deepEqual(
            await nativeTool("t3_pending_request", {
              threadId: first.threadId,
              action: "list",
            }),
            { requestIds: [] },
          );
          assert.equal(await consumeWake(first), "stale_request");
          assert.equal(responseAttempts, 1);
          actedPoll = interventionPolls;
        } else if (interventionPhase === "marker") {
          assert.equal(sends, 1);
          assert.equal(status.structuredContent.state, "running");
          const marker = workerWakes()[1];
          assert.equal(marker.intervention, "action_required");
          assert.equal(marker.nativeRunId, "native-run-1");
          assert.equal(
            marker.core.submission.assignmentId,
            status.structuredContent.issues[0].issue.assignmentId,
          );
          const beforeHuman = await nativeTool("t3_thread_read", {
            threadId: marker.threadId,
            view: "messages",
          });
          const oldMarker = assertMarkerHistory(
            beforeHuman,
            marker,
            "native-run-1",
          );
          // A human continuation supersedes the old marker before the Supervisor acts.
          const humanReceipt = await nativeTool("t3_thread_send", {
            threadId: marker.threadId,
            mode: "queue",
            clientRequestId: "human-continuation",
            message: "Proceed with the decision.",
          });
          assert.equal(humanReceipt.runId, "human-run");
          assert.equal(humanReceipt.messageId, "human-message");
          const afterHuman = await nativeTool("t3_thread_read", {
            threadId: marker.threadId,
            view: "messages",
          });
          assert.equal(afterHuman.thread.latestRunId, humanReceipt.runId);
          assert.deepEqual(
            afterHuman.items.find(
              (item) => item.position === oldMarker.position,
            ),
            oldMarker,
          );
          assert.ok(
            afterHuman.items.some(
              (item) =>
                item.type === "user_message" &&
                item.messageId === humanReceipt.messageId &&
                item.runId === humanReceipt.runId,
            ),
          );
          assert.equal(await consumeWake(marker), "stale_turn");
          assert.equal(continuationAttempts, 1);
        } else if (interventionPhase === "second-marker") {
          assert.equal(sends, 2);
          assert.equal(status.structuredContent.state, "running");
          const marker = workerWakes()[2];
          assert.equal(marker.nativeRunId, "native-run-2");
          const beforeSupervisor = await nativeTool("t3_thread_read", {
            threadId: marker.threadId,
            view: "messages",
          });
          const oldMarker = assertMarkerHistory(
            beforeSupervisor,
            marker,
            "native-run-2",
          );
          assert.equal(await consumeWake(marker), "continued");
          const afterSupervisor = await nativeTool("t3_thread_read", {
            threadId: marker.threadId,
            view: "messages",
          });
          assert.equal(afterSupervisor.thread.latestRunId, "supervisor-run");
          assert.deepEqual(
            afterSupervisor.items.find(
              (item) => item.position === oldMarker.position,
            ),
            oldMarker,
          );
          assert.ok(
            afterSupervisor.items.some(
              (item) =>
                item.type === "user_message" &&
                item.messageId === "supervisor-message" &&
                item.runId === "supervisor-run",
            ),
          );
          assert.equal(await consumeWake(marker), "stale_turn");
          assert.equal(continuationAttempts, 2);
        } else if (interventionPhase === "supervisor-followup") {
          assert.equal(sends, 2);
          assert.equal(status.structuredContent.state, "running");
          const marker = workerWakes()[3];
          assert.equal(marker.nativeRunId, "supervisor-run");
          assertMarkerHistory(
            await nativeTool("t3_thread_read", {
              threadId: marker.threadId,
              view: "messages",
            }),
            marker,
            "native-run-2",
          );
          // The Handoff is observed even while the final reply suppresses readiness.
          await writeFile(
            initialHandoff + ".tmp",
            JSON.stringify(fixtureHandoff),
          );
          await rename(initialHandoff + ".tmp", initialHandoff);
          handoffWritten = true;
        }
      }
      if (!wakes.length) continue;
      if (status.structuredContent.state === "completed") {
        // Core status can settle before the asynchronous Supervisor wake arrives.
        if (!wakes.some((wake) => wake.event === "run_completed")) continue;
        completed = status.structuredContent;
        break;
      }
      if (failure && status.structuredContent.pauses.length) {
        paused = status.structuredContent;
        break;
      }
      assert.deepEqual(
        status.structuredContent.pauses,
        [],
        readFileSync(log, "utf8"),
      );
    }
    if (failure) {
      assert.ok(paused, readFileSync(log, "utf8"));
      assert.equal(paused.pauses.length, 1);
      const pause = paused.pauses[0];
      assert.equal(pause.state, "active");
      assert.deepEqual(wakes, [
        { type: "pause", runId: paused.run.runId, pause },
      ]);
      assert.equal(pause.scope.kind, "issue");
      assert.equal(pause.scope.issue.issueNumber, 42);
      assert.equal(launches, 1);
      assert.equal(sends, failure === "launch" ? 0 : 1);
      assert.equal(archives, 0);
      if (failure === "launch") {
        assert.match(pause.reason.message, /Worktree/);
        assert.ok(pause.reason.message.includes(launchKey));
        assert.ok(pause.reason.message.includes('threadId: "worker"'));
      } else if (failure === "send") {
        assert.match(pause.reason.message, /acknowledge/);
        assert.ok(pause.reason.message.includes(messageKey));
        assert.equal(pause.scope.issue.nativeSessionReference, "worker");
      } else {
        assert.equal(pause.scope.issue.nativeSessionReference, "worker");
        assert.equal(
          pause.operation,
          failure === "recovery-limit"
            ? "agent_recovery"
            : "handoff_correction",
        );
      }
      let retainedPaths = [];
      if (skip) {
        // A human-authorized skip leaves a completed but incomplete Run.
        const runId = wakes[0].runId;
        assert.ok(pause.allowedActions.includes("skip"));
        assert.notEqual(
          (
            await tool("respondToPause", {
              runId,
              pauseId: pause.pauseId,
              action: "skip",
            })
          ).isError,
          true,
        );
        const deadline = Date.now() + 30_000;
        while (!wakes.some((wake) => wake.event === "run_completed")) {
          assert.ok(Date.now() < deadline, readFileSync(log, "utf8"));
          const early = await Promise.race([
            run,
            new Promise((resolve) => setTimeout(resolve, 100)),
          ]);
          assert.equal(early, undefined, early?.output);
        }
        assert.deepEqual(wakes.slice(1), [
          {
            type: "process",
            runId,
            event: "run_completed",
            message: "Run completed",
          },
        ]);
        const status = await tool("getRunStatus", { runId });
        assert.notEqual(status.isError, true);
        const final = status.structuredContent;
        assert.equal(final.state, "completed");
        assert.equal(final.outcome, "incomplete");
        assert.equal(final.issues.length, 1);
        const [unfinished] = final.issues;
        assert.equal(unfinished.issue.issueNumber, 42);
        assert.equal(unfinished.outcome, "incomplete");
        assert.match(unfinished.detail, /skipped Issue #42/i);
        const retained = final.retainedEvidence.find(
          (entry) => entry.issueNumber === 42,
        );
        assert.ok(retained);
        assert.deepEqual(
          await Promise.all(retained.worktrees.map((path) => realpath(path))),
          [await realpath(stageWorktree)],
        );
        assert.ok(retained.paths.length > 0);
        retainedPaths = retained.paths;
        assert.deepEqual(final.pauses, []);
      }
      assert.equal(
        (await tool("endRun", { runId: paused.run.runId })).isError,
        undefined,
      );
      const result = await run;
      assert.equal(result.code, 1, result.output);
      assert.equal(
        JSON.parse(await readFile(stateFile, "utf8")).closed,
        undefined,
      );
      assert.deepEqual(
        [launches, sends, archives],
        [1, failure === "launch" ? 0 : 1, 0],
      );
      assert.equal((await stat(stageWorktree)).isDirectory(), true);
      for (const path of retainedPaths) assert.ok((await stat(path)).isFile());
      const exited = await tool("getRunStatus", { runId: paused.run.runId });
      assert.equal(exited.isError, true);
      assert.equal(exited.structuredContent.code, "RUN_NOT_FOUND");
      return;
    }
    assert.ok(completed, readFileSync(log, "utf8"));
    const completionWake = wakes.find((wake) => wake.event === "run_completed");
    const finalStatus = await tool("getRunStatus", {
      runId: completionWake.runId,
    });
    assert.notEqual(finalStatus.isError, true);
    assert.deepEqual(finalStatus.structuredContent, completed);
    assert.equal(completed.outcome, "succeeded");
    if (resume) assert.notEqual(completionWake.runId, previousRunId);
    if (intervention) {
      assert.equal(responseAttempts, 1);
      assert.equal(continuationAttempts, 2);
      assert.equal(workerWakes().length, 4);
      assert.ok(handoffWritten);
      const completion = wakes.find((wake) => wake.event === "run_completed");
      assert.ok(completion);
      assert.equal(
        await consumeWake(workerWakes()[3], completion.runId),
        "stale_scope",
      );
      assert.equal(await consumeWake(workerWakes()[3]), "stale_thread");
      assert.equal(continuationAttempts, 2);
    }
    assert.deepEqual(
      wakes.filter((wake) => wake.type !== "worker_intervention"),
      [
        {
          type: "process",
          runId: completed.run.runId,
          event: "run_completed",
          message: "Run completed",
        },
      ],
    );
    assert.equal(completed.issues[0].outcome, "no_change");
    await lifecycle?.beforeExit(nativeTool);

    assert.equal(
      (await tool("endRun", { runId: completed.run.runId })).isError,
      undefined,
    );
    const result = await run;
    assert.equal(result.code, 0, result.output);
    assert.match(
      result.output,
      /Core batch completed: .*"event":"batch_completed"/,
    );
    assert.deepEqual([launches, sends, archives], [1, expectedSends, 1]);
    if (resume) {
      assert.equal(interrupts, 1);
      assert.ok(queuedPolls >= 3);
      assert.equal(workerWakes().length, 1);
    }
    assert.equal(JSON.parse(await readFile(stateFile, "utf8")).closed, true);
    const exited = await tool("getRunStatus", { runId: completionWake.runId });
    assert.equal(exited.isError, true);
    assert.equal(exited.structuredContent.code, "RUN_NOT_FOUND");
    assert.deepEqual((await tool("listRuns")).structuredContent, { runs: [] });
    await lifecycle?.afterExit(nativeTool);
  } finally {
    await lifecycle?.dispose();
    child?.kill();
    await run?.catch(() => {});
    await client.close();
    await native?.close();
    await server.close();
  }
}

test("installed Core MCP discovers a Run and exits it after verifying the documented Handoff; independent packed Observers continue", () =>
  installedWorkerDelivery({ observerLifecycle: true }));
test("installed Observer validates CLI identity and rejects a different configured Project on the same endpoint", async () => {
  const { cli, launch } = await cliFixture();
  const nativeCheckout = join(launch, "native");
  const otherCheckout = join(launch, "other");
  for (const directory of [nativeCheckout, otherCheckout]) {
    await mkdir(directory);
    execFileSync("git", ["init", "-b", "main", directory], { stdio: "pipe" });
    execFileSync(
      "git",
      [
        "-C",
        directory,
        "remote",
        "add",
        "origin",
        "https://github.com/fixture/repo.git",
      ],
      { stdio: "pipe" },
    );
  }
  const operations = [];
  let wrongRecoveryProject = false;
  const server = await adapterProject(
    launch,
    (name, args) => {
      operations.push({ name, args });
      assert.equal(name, "t3_thread_read");
      return workerSnapshot(nativeCheckout, {
        threadId: args.threadId,
        archived: args.threadId === "recovery" && !wrongRecoveryProject,
        projectId:
          args.threadId === "recovery" && wrongRecoveryProject
            ? "other-project"
            : "project",
      });
    },
    nativeCheckout,
  );
  try {
    assert.equal(
      (await cli(["auth", "login", server.endpoint], { approve })).code,
      0,
    );
    const config = await initProject(cli, launch, "demo", server.endpoint);
    const configPath = join(launch, "demo", "config.yaml");
    const save = (checkout, repository) =>
      writeFile(configPath, stringify({ ...config, checkout, repository }));
    const args = [
      "observe",
      "--project",
      "demo",
      "--thread",
      "recovery",
      "--run",
      "initial",
    ];
    const observe = (args, supervisorId = "supervisor-cli") =>
      cli(args, { env: { T3CODE_THREAD_ID: supervisorId } });
    for (const bad of [
      args.slice(0, -2),
      [...args, "--run", "other"],
      ["observe", "--project", "../demo", ...args.slice(3)],
    ]) {
      const result = await observe(bad);
      assert.notEqual(result.code, 0);
      assert.match(result.output, /Usage:/);
    }
    for (const id of ["", "recovery"]) {
      const result = await observe(args, id);
      assert.notEqual(result.code, 0);
      assert.match(result.output, /Supervisor's T3 integrated terminal/);
    }
    const wrongSupervisor = await observe([
      ...args,
      "--supervisor",
      "other-supervisor",
    ]);
    assert.notEqual(wrongSupervisor.code, 0);
    assert.match(wrongSupervisor.output, /Supervisor's T3 integrated terminal/);
    assert.deepEqual(operations, []);
    await save(otherCheckout, "fixture/repo");
    const wrongCheckout = await observe(args);
    assert.notEqual(wrongCheckout.code, 0);
    assert.match(
      wrongCheckout.output,
      /Selected Project checkout does not match/,
    );
    await save(nativeCheckout, "other/repo");
    const wrongRepository = await observe(args);
    assert.notEqual(wrongRepository.code, 0);
    assert.match(
      wrongRepository.output,
      /Selected Project repository does not match/,
    );
    assert.deepEqual(
      operations.map((op) => op.args.threadId),
      ["supervisor-cli", "supervisor-cli"],
    );
    await save(nativeCheckout, "FIXTURE/repo");
    const result = await observe(args);
    assert.equal(result.code, 0, result.output);
    assert.match(result.output, /Recovery Thread recovery: T3 Thread archived/);
    assert.deepEqual(
      operations.map((op) => op.args.threadId),
      ["supervisor-cli", "supervisor-cli", "supervisor-cli", "recovery"],
    );
    // Keep the selected configuration and containing Supervisor valid; only
    // the unarchived Recovery Thread belongs to a different native Project.
    wrongRecoveryProject = true;
    const wrongRecovery = await observe(args);
    assert.notEqual(wrongRecovery.code, 0);
    assert.match(
      wrongRecovery.output,
      /Saved T3 thread belongs to another project/,
    );
    assert.deepEqual(
      operations.slice(-2).map((op) => op.args.threadId),
      ["supervisor-cli", "recovery"],
    );
    assert.equal(operations.length, 6);
    assert.ok(operations.every((op) => op.name === "t3_thread_read"));
  } finally {
    await server.close(true);
  }
});

test("installed Core observes Handoff across explicit Worker intervention and superseded blockers", () =>
  installedWorkerDelivery({ intervention: true }));
async function scopedPauseResponses(concurrent) {
  const { home, launch, cli } = await cliFixture();
  const { checkout } = await gitFixture(home, launch);
  const stateFile = join(launch, "fixture.json");
  const gh = join(launch, "gh.mjs");
  const log = join(launch, "run.log");
  await writeFile(stateFile, "{}");
  await writeFile(stateFile + "-43", "{}");
  await copyFile(new URL("./fixtures/core-command.mjs", import.meta.url), gh);
  const wakes = [];
  const workers = new Map();
  const server = await adapterProject(
    launch,
    async (name, args) => {
      if (name === "t3_thread_launch") {
        const threadId = args.title.match(/^issue-(42|43) implement$/)?.[1];
        assert.ok(threadId);
        assert.ok(!workers.has(threadId), "Core must retain the same Worker");
        workers.set(threadId, {
          worktree: args.workspaceStrategy.worktreePath,
          sends: 0,
          settled: false,
          archived: false,
        });
        return {
          threadId,
          projectId: "project",
          runId: null,
          status: null,
          modelSelection: { instanceId: "codex", model: "fixture" },
        };
      }
      if (name === "t3_thread_send" && args.threadId === "launcher")
        return recordSupervisorWake(args, wakes);
      if (name === "t3_thread_read" && args.threadId === "launcher")
        return workerSnapshot(null, { threadId: "launcher" });
      const worker = workers.get(args.threadId);
      assert.ok(worker, `Unexpected ${name} for ${args.threadId}`);
      if (name === "t3_thread_read") {
        const latestRunId = worker.sends ? `turn-${worker.sends}` : null;
        const status = !worker.sends
          ? "idle"
          : worker.settled
            ? "completed"
            : "running";
        return workerSnapshot(
          worker.worktree,
          {
            threadId: args.threadId,
            title: `issue-${args.threadId} implement`,
            archived: worker.archived,
            activeRunId: status === "running" ? latestRunId : null,
            latestRunId,
            status,
            providerInstanceId: "codex",
            model: "fixture",
          },
          Array.from({ length: worker.sends }, (_, index) => ({
            runId: `turn-${index + 1}`,
            ordinal: index + 1,
            status: index === worker.sends - 1 ? status : "completed",
          })).reverse(),
        );
      }
      if (name === "t3_thread_send") {
        worker.sends++;
        assert.ok(worker.sends <= 2);
        worker.settled = worker.sends === 1;
        if (worker.sends === 1)
          worker.handoff = JSON.parse(
            args.message.match(/Handoff path: (.+)/)[1],
          );
        return {
          threadId: args.threadId,
          messageId: `message-${worker.sends}`,
          runId: `turn-${worker.sends}`,
          delivery: "started",
          status: "running",
        };
      }
      if (name === "t3_queue") return { items: [], nextCursor: null };
      if (name === "t3_thread_organize") {
        assert.equal(args.action, "archive");
        assert.equal(worker.sends, 2);
        assert.equal(worker.archived, false);
        worker.archived = true;
        return { sequence: 1 };
      }
      assert.fail(`Unexpected T3 operation ${name}`);
    },
    checkout,
  );
  const { client, transport, tool } = coreMcp(home, launch);
  let child, run;
  try {
    assert.equal(
      (await cli(["auth", "login", server.endpoint], { approve })).code,
      0,
    );
    const config = await initProject(cli, launch, "demo", server.endpoint);
    const agent = {
      start: "t3 start --provider codex --model fixture",
      resume: "t3 resume {sessionref}",
    };
    Object.assign(config, {
      repository: "fixture/repo",
      checkout,
      issueLabel: "",
      issueList: [42, 43],
      maxBatchSize: 2,
      operationRetry: 0,
      agentRecoveryLimit: 0,
      workflow: { review: false },
      tracker: { reservationLabel: "fixture:reserved" },
      agents: { implement: agent, ciRepair: agent, conflictRepair: agent },
    });
    await writeFile(join(launch, "demo", "config.yaml"), stringify(config));
    await writeFile(
      join(launch, "demo", "prompts", "implement.md"),
      "Issue Runner fixture",
    );
    await client.connect(transport, { timeout: 10_000 });
    run = cli(["run", "--project", "demo", "--issue"], {
      log,
      control: (process) => {
        child = process;
      },
      timeout: 120_000,
      env: {
        T3CODE_THREAD_ID: "launcher",
        NODE_OPTIONS: `--import=${new URL("./fixtures/core-command-preload.mjs", import.meta.url).href}`,
        FIXTURE_GH_ENTRY: gh,
        FIXTURE_STATE: stateFile,
      },
    });
    void run.catch(() => {});
    const deadline = Date.now() + 90_000;
    // Poll only in the test harness to await asynchronous observable events.
    const until = async (read) => {
      while (Date.now() < deadline) {
        const value = await read();
        if (value) return value;
        const early = await Promise.race([
          run,
          new Promise((resolve) => setTimeout(resolve, 100)),
        ]);
        assert.equal(early, undefined, early?.output);
      }
      assert.fail(readFileSync(log, "utf8"));
    };
    await until(
      () => wakes.filter((wake) => wake.type === "pause").length === 2,
    );
    const runId = wakes[0].runId;
    const status = async () => {
      const result = await tool("getRunStatus", { runId });
      assert.notEqual(result.isError, true);
      assert.equal(result.structuredContent.run.runId, runId);
      return result.structuredContent;
    };
    const opened = await status();
    const [active, queued] = opened.pauses;
    assert.equal(opened.pauses.length, 2);
    assert.equal(active.state, "active");
    assert.equal(queued.state, "queued");
    assert.notEqual(active.pauseId, queued.pauseId);
    assert.deepEqual(
      opened.pauses.map((pause) => pause.scope.issue.issueNumber).sort(),
      [42, 43],
    );
    assert.deepEqual(
      wakes.map((wake) => wake.pause.pauseId).sort(),
      opened.pauses.map((pause) => pause.pauseId).sort(),
    );
    for (const pause of opened.pauses) {
      assert.equal(pause.scope.kind, "issue");
      assert.equal(pause.operation, "agent_recovery", JSON.stringify(pause));
      assert.ok(pause.allowedActions.includes("retry"));
      assert.ok(pause.allowedActions.includes("skip"));
      const worker = workers.get(String(pause.scope.issue.issueNumber));
      assert.equal(worker.sends, 1);
      assert.equal(
        pause.scope.issue.nativeSessionReference,
        String(pause.scope.issue.issueNumber),
      );
      assert.equal(
        await realpath(pause.scope.issue.worktree),
        await realpath(worker.worktree),
      );
      assert.deepEqual(
        wakes.find((wake) => wake.pause.pauseId === pause.pauseId),
        { type: "pause", runId, pause },
      );
    }
    const activeWorker = workers.get(String(active.scope.issue.issueNumber));
    const queuedWorker = workers.get(String(queued.scope.issue.issueNumber));
    // The second decision uses a fresh exact status, not the CLI's active prompt.
    const beforeReply = await status();
    assert.deepEqual(beforeReply.pauses, opened.pauses);
    const respond = (pause, action) =>
      tool("respondToPause", { runId, pauseId: pause.pauseId, action });
    const invalid = await respond(queued, "continue");
    assert.equal(invalid.structuredContent.code, "ACTION_NOT_ALLOWED");
    assert.deepEqual((await status()).pauses, opened.pauses);
    assert.notEqual((await respond(queued, "retry")).isError, true);
    await until(() => queuedWorker.sends === 2);
    assert.deepEqual((await status()).pauses, [active]);
    assert.equal(activeWorker.sends, 1);
    assert.equal(wakes.length, 2, "Core emits no Pause-resolved wake");

    // Hold the other Worker open so a second response cannot be mistaken
    // for a Run-completed rejection. In the controlled interleaving the
    // human wins between the Supervisor's decision read and write.
    assert.deepEqual((await status()).pauses, [active]);
    await until(() => readFileSync(log, "utf8").includes("> "));
    const human = () => child.stdin.write("s\n");
    let response;
    if (concurrent) {
      const pending = respond(active, "retry");
      human();
      response = await pending;
    } else {
      human();
      await until(async () => (await status()).pauses.length === 0);
      response = await respond(active, "retry");
      assert.equal(response.isError, true);
    }
    const supervisorWon = !response.isError;
    if (!supervisorWon) {
      assert.equal(response.structuredContent.code, "PAUSE_NOT_FOUND");
    } else {
      await until(() => activeWorker.sends === 2);
    }
    const reconciled = await status();
    assert.deepEqual(reconciled.pauses, []);
    assert.equal(activeWorker.sends, supervisorWon ? 2 : 1);
    assert.equal(queuedWorker.sends, 2);
    assert.equal(wakes.length, 2, "Resolution emits no Pause-resolved wake");
    assert.equal(
      (await respond(active, "retry")).structuredContent.code,
      "PAUSE_NOT_FOUND",
    );

    // Finish Handoffs only for Issues that actually resumed.
    for (const pause of supervisorWon ? [active, queued] : [queued]) {
      const worker = workers.get(String(pause.scope.issue.issueNumber));
      await writeFile(
        worker.handoff + ".tmp",
        JSON.stringify({
          outcome: "no_change",
          summary: "Fixture already satisfied.",
          commits: [],
          findings_file: null,
          pr_title: "Fixture",
          pr_body: `Closes #${pause.scope.issue.issueNumber}`,
        }),
      );
      await rename(worker.handoff + ".tmp", worker.handoff);
      worker.settled = true;
    }
    await until(() => wakes.some((wake) => wake.event === "run_completed"));
    const final = await status();
    assert.equal(final.state, "completed");
    assert.equal(final.outcome, supervisorWon ? "succeeded" : "incomplete");
    assert.deepEqual(final.pauses, []);
    assert.deepEqual(
      final.issues
        .map(({ issue, outcome }) => [issue.issueNumber, outcome])
        .sort(),
      [
        [
          active.scope.issue.issueNumber,
          supervisorWon ? "no_change" : "incomplete",
        ],
        [queued.scope.issue.issueNumber, "no_change"],
      ].sort(),
    );
    assert.equal(activeWorker.archived, supervisorWon);
    assert.equal(queuedWorker.archived, true);
    assert.equal(wakes.length, 3);
    assert.equal(
      JSON.parse(await readFile(stateFile, "utf8")).closed === true,
      supervisorWon || queued.scope.issue.issueNumber === 42,
    );
    assert.equal(
      JSON.parse(await readFile(stateFile + "-43", "utf8")).closed === true,
      supervisorWon || queued.scope.issue.issueNumber === 43,
    );
    assert.notEqual((await tool("endRun", { runId })).isError, true);
    assert.equal((await run).code, supervisorWon ? 0 : 1);
    assert.equal(
      (await tool("getRunStatus", { runId })).structuredContent.code,
      "RUN_NOT_FOUND",
    );
  } finally {
    child?.kill();
    await run?.catch(() => {});
    await client.close();
    await server.close();
  }
}

test("installed Core reconciles scoped Pauses across CLI and out-of-order MCP responses", () =>
  scopedPauseResponses(false));
test("installed Core consumes only the first valid response during concurrent CLI and MCP contention", () =>
  scopedPauseResponses(true));

test("installed Core pauses on mismatched Worker Worktree without repeating launch", () =>
  installedWorkerDelivery({ failure: "launch" }));
test("installed Core pauses on malformed delivery receipt and retains its Worker", () =>
  installedWorkerDelivery({
    failure: "send",
    sendReceiptOverride: { messageId: undefined },
  }));
test("installed Core pauses on a missing native run status without resending", () =>
  installedWorkerDelivery({
    failure: "send",
    sendReceiptOverride: { status: undefined },
  }));
test("installed Core pauses on an invalid native run status without resending", () =>
  installedWorkerDelivery({
    failure: "send",
    sendReceiptOverride: { status: "idle" },
  }));

test("installed Core recovers a missing Handoff in the same Worker", () =>
  installedWorkerDelivery({ recovery: "missing" }));
test("installed Core corrects invalid Handoff evidence in the same Worker", () =>
  installedWorkerDelivery({ recovery: "invalid" }));
test("installed Core preserves its recovery limit", () =>
  installedWorkerDelivery({ failure: "recovery-limit", recovery: "missing" }));
test("installed Core reports an incomplete Run after an authorized skip and exits on request", () =>
  installedWorkerDelivery({
    failure: "recovery-limit",
    recovery: "missing",
    skip: true,
  }));
test("installed Core preserves its correction limit", () =>
  installedWorkerDelivery({
    failure: "correction-limit",
    recovery: "invalid",
  }));

test("installed Core resumes persisted work while the old Turn stops and recovers only after the queued Turn settles", () =>
  installedWorkerDelivery({ resume: true, recovery: "missing" }));

test("custom-only browser login and status preserve private endpoint credentials", async () => {
  const { cli, home } = await cliFixture();
  const server = await substitute();
  try {
    const login = await cli(["auth", "login", server.endpoint], {
      cwd: home,
      approve,
    });
    assert.equal(login.code, 0, login.output);
    assert.ok(!login.output.includes(server.token));
    const store = join(home, ".issue-runner-t3");
    const [file] = await readdir(store);
    const saved = JSON.parse(await readFile(join(store, file), "utf8"));
    assert.equal(saved.accessToken, server.token);
    assert.equal(saved.scope, server.state.scope);
    assert.ok(saved.expiresAt > Date.now());
    if (process.platform !== "win32") {
      assert.equal((await stat(store)).mode & 0o777, 0o700);
      assert.equal((await stat(join(store, file))).mode & 0o777, 0o600);
    } else {
      execFileSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          `
        $ErrorActionPreference = 'Stop'
        $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User
        foreach ($path in @($env:TEST_CREDENTIAL_DIR, $env:TEST_CREDENTIAL_FILE)) {
          $acl = Get-Acl -LiteralPath $path
          if ($acl.GetOwner([System.Security.Principal.SecurityIdentifier]).Value -ne $sid.Value) { throw 'Credential owner is not the current user' }
          $rules = $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
          if ($rules.Count -eq 0 -or @($rules | Where-Object { $_.IdentityReference -ne $sid }).Count -ne 0) { throw 'Credential ACL is not user-only' }
        }
      `,
        ],
        {
          env: windowsPowerShellEnv({
            TEST_CREDENTIAL_DIR: store,
            TEST_CREDENTIAL_FILE: join(store, file),
          }),
        },
      );
    }
    const before = await stat(join(store, file));
    const status = await cli(["auth", "status", server.endpoint]);
    assert.equal(status.code, 0, status.output);
    assert.ok(status.output.includes(`Authorized for ${server.endpoint}`));
    assert.equal((await stat(join(store, file))).mtimeMs, before.mtimeMs);
    assert.equal(server.state.reads, 1);
  } finally {
    await server.close();
  }
});

async function projectInitFixture() {
  const { cli, home, launch } = await cliFixture();
  const { checkout } = await gitFixture(home, launch);
  execFileSync(
    "git",
    ["remote", "set-url", "origin", "https://github.com/fixture/demo.git"],
    { cwd: checkout },
  );
  const worktree = join(launch, "invoking-worktree");
  execFileSync("git", ["worktree", "add", "--detach", worktree], {
    cwd: checkout,
  });
  const launchDirectory = join(home, ".issue-runner-t3", "runner");
  const projectDirectory = join(launchDirectory, "demo");
  const configPath = join(projectDirectory, "config.yaml");
  const request = {
    project: { id: "project", workspaceRoot: checkout },
    thread: {
      threadId: "invoker",
      projectId: "project",
      runtimeMode: "full-access",
      worktreePath: worktree,
    },
    capabilities: {
      ...deliveryCapabilities("invoker"),
      inheritedProviderInstanceId: "fixture",
      inheritedModel: "current",
      inheritedOptions: [{ id: "effort", value: "high" }],
    },
    launchDirectory,
  };
  const init = (input) =>
    runSkillHelper(cli, packageRoot, "initialize-project.mjs", input);
  return {
    checkout,
    launchDirectory,
    projectDirectory,
    configPath,
    request,
    init,
    cli,
  };
}

test("installed Worker profiles round-trip typed model options and reject incorrect receipts", async () => {
  const { checkout, configPath, request, init, cli } =
    await projectInitFixture();
  const inherited = [
    { id: "effort", value: "high" },
    { id: "fastMode", value: false },
    { id: "ultracode", value: true },
    { id: "choice", value: "true" },
  ];
  request.capabilities.inheritedOptions = inherited;
  request.capabilities.providers[0].models
    .find((model) => model.id === "current")
    .options.push(
      { id: "fastMode", values: [false, true] },
      { id: "ultracode", values: [false, true] },
      { id: "choice", values: ["true", "false"] },
    );
  let expected = inherited,
    returned = inherited,
    launches = 0,
    workerReads = 0,
    sends = 0;
  const server = await adapterProject(
    checkout,
    (name, args) => {
      if (name === "t3_thread_read") {
        if (args.threadId === "launcher")
          return { thread: { threadId: "launcher", projectId: "project" } };
        workerReads++;
        return {
          thread: {
            threadId: "task",
            projectId: "project",
            worktreePath: checkout,
            activeRunId: null,
            status: "idle",
            archived: false,
            parentThreadId: null,
            title: "test",
            providerInstanceId: "fixture",
            model: "current",
          },
        };
      }
      if (name === "t3_thread_launch") {
        launches++;
        assert.deepEqual(args.modelSelection, {
          instanceId: "fixture",
          model: "current",
          options: expected,
        });
        return {
          threadId: "task",
          projectId: "project",
          runId: null,
          status: null,
          modelSelection: {
            instanceId: "fixture",
            model: "current",
            options: returned,
          },
        };
      }
      if (name === "t3_thread_send") {
        sends++;
        return {
          threadId: "task",
          messageId: "message",
          runId: "run",
          delivery: "queued",
          status: "queued",
        };
      }
      assert.fail(`Unexpected T3 tool ${name}`);
    },
    checkout,
  );
  try {
    request.mcpUrl = server.endpoint;
    assert.equal(
      (await cli(["auth", "login", server.endpoint], { approve })).code,
      0,
    );
    const result = await init(request);
    assert.equal(result.code, 0, result.output);
    const draft = JSON.parse(result.output);
    const config = parse(draft.configYaml);
    const generated = config.agents.implement.start;
    for (const profile of Object.values(config.agents)) {
      assert.equal(profile.start, generated);
      assert.equal(profile.resume, "t3 resume {sessionref}");
    }
    const run = async (scenario, command) => {
      launches = workerReads = sends = 0;
      const result = await cli([server.endpoint, scenario, command], {
        cwd: checkout,
        entry: fileURLToPath(
          new URL("./fixtures/receipt-check.mjs", import.meta.url),
        ),
        env: { TEST_ADAPTER_ENTRY: join(packageRoot, "dist", "adapter.js") },
      });
      assert.equal(result.code, 0, result.output);
      assert.equal(launches, scenario === "invalid-profile" ? 0 : 1);
      assert.equal(workerReads, scenario.startsWith("valid-") ? 2 : 0);
      assert.equal(sends, scenario.startsWith("valid-") ? 1 : 0);
    };
    config.agents.review.start =
      "t3 start --provider fixture --model current --option effort=high --boolean-option fastMode=true --boolean-option ultracode=false --option choice=false";
    draft.configYaml = stringify(config);
    const initialized = await init({ ...request, approvedDraft: draft });
    assert.equal(initialized.code, 0, initialized.output);
    const saved = parse(await readFile(configPath, "utf8"));
    for (const [role, profile] of Object.entries(saved.agents)) {
      assert.equal(
        profile.start,
        role === "review" ? config.agents.review.start : generated,
      );
      assert.equal(profile.resume, "t3 resume {sessionref}");
    }
    await run("valid-inherited-options", saved.agents.implement.start);
    expected = [
      { id: "effort", value: "high" },
      { id: "fastMode", value: true },
      { id: "ultracode", value: false },
      { id: "choice", value: "false" },
    ];
    returned = Object.fromEntries(expected.map(({ id, value }) => [id, value]));
    await run("valid-edited-options", saved.agents.review.start);
    for (const receipt of [
      { effort: "high", fastMode: "true", ultracode: "false", choice: "false" },
      { effort: "high", fastMode: true, ultracode: false, choice: false },
      { effort: "high", fastMode: true, choice: "false" },
      { effort: "high", fastMode: false, ultracode: false, choice: "false" },
    ]) {
      returned = receipt;
      await run("launch-invalid-typed-options", saved.agents.review.start);
    }
    for (const invalid of [
      "--boolean-option fastMode=1",
      "--boolean-option fastMode=true --option fastMode=true",
    ]) {
      await run(
        "invalid-profile",
        `t3 start --provider fixture --model current ${invalid}`,
      );
    }
  } finally {
    await server.close();
  }
});

test("installed Skill drafts and initializes an approved Core Project without overwriting it", async () => {
  const {
    checkout,
    launchDirectory,
    projectDirectory,
    configPath,
    request,
    init,
  } = await projectInitFixture();
  const result = await init(request);
  assert.equal(result.code, 0, result.output);
  const draft = JSON.parse(result.output);
  assert.equal(draft.status, "draft");
  assert.equal(draft.projectDirectory, projectDirectory);
  await assert.rejects(stat(launchDirectory), { code: "ENOENT" });
  const config = parse(draft.configYaml);
  assert.equal(config.repository, "fixture/demo");
  assert.equal(config.checkout, await realpath(checkout));
  assert.equal(config.platformAdapter.mcpUrl, "http://127.0.0.1:3773/mcp");
  assert.deepEqual(Object.keys(config.agents).sort(), [
    "ciRepair",
    "conflictRepair",
    "documentation",
    "implement",
    "review",
  ]);
  for (const profile of Object.values(config.agents)) {
    assert.equal(
      profile.start,
      "t3 start --provider fixture --model current --option effort=high",
    );
    assert.equal(profile.resume, "t3 resume {sessionref}");
  }
  const templateRoot = join(
    packageRoot,
    "node_modules",
    "issue-runner-core",
    "templates",
  );
  const defaults = parse(
    await readFile(join(templateRoot, "config.yaml"), "utf8"),
  );
  assert.deepEqual(config, {
    ...defaults,
    repository: config.repository,
    checkout: config.checkout,
    agents: config.agents,
    platformAdapter: config.platformAdapter,
  });
  for (const role of ["implement", "review", "documentation"]) {
    assert.equal(
      draft.prompts[role],
      await readFile(join(templateRoot, "prompts", role + ".md"), "utf8"),
    );
  }
  config.agents.review.start = "t3 start --provider fixture --model new";
  config.workflow.review = false;
  config.workflow.docMaintainTriggerLabel = "needs-docs";
  config.maxBatchSize = 4;
  config.codeHost.adminMerge = true;
  draft.configYaml = stringify(config);
  draft.prompts.implement = "Approved implementation prompt.\n";
  const initialized = await init({ ...request, approvedDraft: draft });
  assert.equal(initialized.code, 0, initialized.output);
  assert.equal(JSON.parse(initialized.output).status, "initialized");
  assert.equal(await readFile(configPath, "utf8"), draft.configYaml);
  for (const [role, prompt] of Object.entries(draft.prompts)) {
    assert.equal(
      await readFile(join(projectDirectory, "prompts", role + ".md"), "utf8"),
      prompt,
    );
  }
  const inspected = await init(request);
  assert.equal(inspected.code, 0, inspected.output);
  assert.deepEqual(JSON.parse(inspected.output), {
    ...draft,
    status: "existing",
  });
  const refused = await init({
    ...request,
    approvedDraft: {
      ...draft,
      configYaml: stringify({ ...config, maxBatchSize: 5 }),
    },
  });
  assert.notEqual(refused.code, 0);
  assert.equal(await readFile(configPath, "utf8"), draft.configYaml);
  for (const [role, prompt] of Object.entries(draft.prompts)) {
    assert.equal(
      await readFile(join(projectDirectory, "prompts", role + ".md"), "utf8"),
      prompt,
    );
  }
  const reviewPath = join(projectDirectory, "prompts", "review.md");
  await rename(reviewPath, reviewPath + ".bak");
  const partial = await init(request);
  assert.notEqual(partial.code, 0);
  assert.match(partial.output, /review.md/);
  assert.equal(await readFile(configPath, "utf8"), draft.configYaml);
  await assert.rejects(stat(reviewPath), { code: "ENOENT" });
  assert.equal(
    await readFile(reviewPath + ".bak", "utf8"),
    draft.prompts.review,
  );
});

test("installed Skill cleans only the approved owning Project state and preserves configuration and User Prompts", async () => {
  const { projectDirectory, configPath, request, init, cli, checkout } =
    await projectInitFixture();
  const draft = JSON.parse((await init(request)).output);
  const initialized = await init({ ...request, approvedDraft: draft });
  assert.equal(initialized.code, 0, initialized.output);
  const state = join(projectDirectory, "state");
  const hidden = join(projectDirectory, ".checkpoint");
  const outside = join(checkout, "keep.txt");
  await mkdir(state);
  await writeFile(join(state, "run.json"), "state");
  await writeFile(hidden, "checkpoint");
  await writeFile(outside, "outside");
  await symlink(
    checkout,
    join(projectDirectory, "linked-checkout"),
    process.platform === "win32" ? "junction" : "dir",
  );
  await writeFile(
    join(projectDirectory, "prompts", "extra.md"),
    "extra prompt",
  );
  const cleanup = (input) =>
    runSkillHelper(cli, packageRoot, "cleanup-project.mjs", {
      ...request,
      ...input,
    });
  const originalConfig = await readFile(configPath, "utf8");
  const assertIntact = async ({
    config = originalConfig,
    configName = "config.yaml",
    promptsName = "prompts",
    newState = false,
  } = {}) => {
    const inventory = [
      ".checkpoint",
      "linked-checkout",
      "state",
      configName,
      promptsName,
    ];
    if (newState) inventory.push("new-state");
    assert.deepEqual(
      (await readdir(projectDirectory)).sort(),
      inventory.sort(),
    );
    assert.deepEqual(await readdir(state), ["run.json"]);
    assert.equal(await readFile(join(state, "run.json"), "utf8"), "state");
    assert.equal(await readFile(hidden, "utf8"), "checkpoint");
    assert.ok(
      (await lstat(join(projectDirectory, "linked-checkout"))).isSymbolicLink(),
    );
    assert.equal(
      await realpath(join(projectDirectory, "linked-checkout")),
      await realpath(checkout),
    );
    assert.equal(await readFile(outside, "utf8"), "outside");
    assert.equal(
      await readFile(join(projectDirectory, configName), "utf8"),
      config,
    );
    const prompts = { ...draft.prompts, extra: "extra prompt" };
    assert.deepEqual(
      (await readdir(join(projectDirectory, promptsName))).sort(),
      Object.keys(prompts)
        .map((role) => role + ".md")
        .sort(),
    );
    for (const [role, text] of Object.entries(prompts))
      assert.equal(
        await readFile(
          join(projectDirectory, promptsName, role + ".md"),
          "utf8",
        ),
        text,
      );
    if (newState)
      assert.equal(
        await readFile(join(projectDirectory, "new-state"), "utf8"),
        "appeared since approval",
      );
  };
  const inspected = await cleanup({});
  assert.equal(inspected.code, 0, inspected.output);
  const plan = JSON.parse(inspected.output);
  assert.deepEqual(plan, {
    status: "plan",
    projectDirectory,
    entries: [".checkpoint", "linked-checkout", "state"],
  });
  await assertIntact();
  for (const input of [{ approvedPlan: plan }, { runnerStopped: true }]) {
    const refused = await cleanup(input);
    assert.notEqual(refused.code, 0, refused.output);
    await assertIntact();
  }
  const wrongConfig = stringify({
    ...parse(originalConfig),
    repository: "other/demo",
  });
  await writeFile(configPath, wrongConfig);
  const wrongOwner = await cleanup({ approvedPlan: plan, runnerStopped: true });
  assert.notEqual(wrongOwner.code, 0, wrongOwner.output);
  await assertIntact({ config: wrongConfig });
  await writeFile(configPath, originalConfig);
  // Use an intermediate name so the on-disk spelling changes even on Windows.
  for (const [from, to, spelling] of [
    ["config.yaml", "Config.yaml", { configName: "Config.yaml" }],
    ["prompts", "Prompts", { promptsName: "Prompts" }],
  ]) {
    const temporary = join(projectDirectory, "rename-temp");
    await rename(join(projectDirectory, from), temporary);
    await rename(temporary, join(projectDirectory, to));
    for (const input of [{}, { approvedPlan: plan, runnerStopped: true }]) {
      const refused = await cleanup(input);
      assert.notEqual(refused.code, 0, refused.output);
      assert.match(refused.output, /exact casing/);
      await assertIntact(spelling);
    }
    await rename(join(projectDirectory, to), temporary);
    await rename(temporary, join(projectDirectory, from));
  }
  await writeFile(
    join(projectDirectory, "new-state"),
    "appeared since approval",
  );
  const stale = await cleanup({ approvedPlan: plan, runnerStopped: true });
  assert.notEqual(stale.code, 0, stale.output);
  await assertIntact({ newState: true });
  const updatedPlan = JSON.parse((await cleanup({})).output);
  const cleaned = await cleanup({
    approvedPlan: updatedPlan,
    runnerStopped: true,
  });
  assert.equal(cleaned.code, 0, cleaned.output);
  assert.equal(JSON.parse(cleaned.output).status, "cleaned");
  assert.deepEqual((await readdir(projectDirectory)).sort(), [
    "config.yaml",
    "prompts",
  ]);
  assert.equal(await readFile(configPath, "utf8"), originalConfig);
  for (const [role, prompt] of Object.entries(draft.prompts)) {
    assert.equal(
      await readFile(join(projectDirectory, "prompts", role + ".md"), "utf8"),
      prompt,
    );
  }
  assert.equal(
    await readFile(join(projectDirectory, "prompts", "extra.md"), "utf8"),
    "extra prompt",
  );
  assert.equal(await readFile(outside, "utf8"), "outside");
});

test("invalid initialization proposals leave the Project untouched", async () => {
  const { launchDirectory, request, init } = await projectInitFixture();
  const mismatched = await init({
    ...request,
    thread: { ...request.thread, projectId: "unrelated" },
  });
  assert.notEqual(mismatched.code, 0);
  assert.match(mismatched.output, /owning Project/);

  const denied = await init({
    ...request,
    capabilities: { ...request.capabilities, runtimeMode: "approval-required" },
  });
  assert.notEqual(denied.code, 0);
  assert.match(denied.output, /Full Access/);
  request.mcpUrl = "http://127.0.0.1:4545/mcp/";
  const result = await init(request);
  assert.equal(result.code, 0, result.output);
  const draft = JSON.parse(result.output);
  const config = parse(draft.configYaml);
  assert.equal(config.platformAdapter.mcpUrl, "http://127.0.0.1:4545/mcp");
  const invalidProfile = structuredClone(config);
  invalidProfile.agents.ciRepair.start =
    "t3 start --provider fixture --model nonexistent";
  const invalidResume = structuredClone(config);
  invalidResume.agents.documentation.resume = "t3 resume sessionref";
  for (const [candidate, error] of [
    [
      { ...draft, configYaml: stringify(invalidProfile) },
      /Worker profile: ciRepair/,
    ],
    [
      { ...draft, configYaml: stringify(invalidResume) },
      /Worker profile: documentation/,
    ],
    [
      { ...draft, configYaml: stringify({ ...config, maxBatchSize: 0 }) },
      /maxBatchSize/,
    ],
    [
      { ...draft, prompts: { ...draft.prompts, review: "" } },
      /User Prompt: review.md/,
    ],
  ]) {
    const rejected = await init({ ...request, approvedDraft: candidate });
    assert.notEqual(rejected.code, 0);
    assert.match(rejected.output, error);
    await assert.rejects(stat(launchDirectory), { code: "ENOENT" });
  }
});

test("initialization requires advertised Full Access on every selected Worker provider", async () => {
  const { launchDirectory, request, init } = await projectInitFixture();
  const result = await init(request);
  assert.equal(result.code, 0, result.output);
  const draft = JSON.parse(result.output);
  const config = parse(draft.configYaml);
  config.agents.review.start = "t3 start --provider other --model current";
  for (const runtimeModes of [undefined, null, ["approval-required"]]) {
    const provider = { ...request.capabilities.providers[0], runtimeModes };
    const unverifiedDraft = await init({
      ...request,
      capabilities: { ...request.capabilities, providers: [provider] },
    });
    assert.notEqual(unverifiedDraft.code, 0, unverifiedDraft.output);
    assert.match(unverifiedDraft.output, /Worker profile: implement/);
    await assert.rejects(stat(launchDirectory), { code: "ENOENT" });

    const unverifiedApproval = await init({
      ...request,
      capabilities: {
        ...request.capabilities,
        providers: [
          ...request.capabilities.providers,
          { ...provider, providerInstanceId: "other" },
        ],
      },
      approvedDraft: { ...draft, configYaml: stringify(config) },
    });
    assert.notEqual(unverifiedApproval.code, 0, unverifiedApproval.output);
    assert.match(unverifiedApproval.output, /Worker profile: review/);
    await assert.rejects(stat(launchDirectory), { code: "ENOENT" });
  }
});

test("initialization accepts only the effective endpoint verified for the request", async () => {
  const { configPath, launchDirectory, request, init } =
    await projectInitFixture();
  request.mcpUrl = "http://127.0.0.1:4545/mcp/";
  const result = await init(request);
  assert.equal(result.code, 0, result.output);
  const draft = JSON.parse(result.output);
  const config = parse(draft.configYaml);
  for (const platformAdapter of [{ mcpUrl: "http://127.0.0.1:4546/mcp" }, {}]) {
    const changed = await init({
      ...request,
      approvedDraft: {
        ...draft,
        configYaml: stringify({ ...config, platformAdapter }),
      },
    });
    assert.notEqual(changed.code, 0, changed.output);
    assert.match(changed.output, /verified.*endpoint/i);
    await assert.rejects(stat(launchDirectory), { code: "ENOENT" });
  }
  const approved = await init({ ...request, approvedDraft: draft });
  assert.equal(approved.code, 0, approved.output);
  assert.equal(await readFile(configPath, "utf8"), draft.configYaml);
});

test("Core init creates the published templates without credentials", async () => {
  const { cli, home, launch } = await cliFixture();
  const config = await initProject(cli, launch, "demo");
  const templateRoot = join(
    packageRoot,
    "node_modules",
    "issue-runner-core",
    "templates",
  );
  assert.deepEqual(
    config,
    parse(await readFile(join(templateRoot, "config.yaml"), "utf8")),
  );
  for (const prompt of ["implement.md", "review.md", "documentation.md"]) {
    assert.equal(
      await readFile(join(launch, "demo", "prompts", prompt), "utf8"),
      await readFile(join(templateRoot, "prompts", prompt), "utf8"),
    );
  }
  const status = await cli(["auth", "status"]);
  assert.notEqual(status.code, 0);
  assert.match(status.output, /missing/i);
  assert.ok(status.output.includes("http://127.0.0.1:3773/mcp"));
  await assert.rejects(stat(join(home, ".issue-runner-t3")), {
    code: "ENOENT",
  });
});

test("init refuses existing child directories and preserves partial Project output", async () => {
  const { cli, launch } = await cliFixture();
  // This case removes a bundled template; keep the shared CLI fixture intact.
  const isolatedPackage = join(launch, "isolated-package");
  await cp(packageRoot, isolatedPackage, {
    recursive: true,
    dereference: true,
  });
  const init = (key) =>
    cli(["init", "--project", key], {
      entry: join(isolatedPackage, "dist", "cli.js"),
    });
  const existing = join(launch, "existing");
  await mkdir(existing);
  await writeFile(join(existing, "notes.md"), "Operator work");
  const refused = await init("existing");
  assert.notEqual(refused.code, 0);
  assert.match(refused.output, /destination already exists/);
  assert.deepEqual(await readdir(existing), ["notes.md"]);
  assert.equal(
    await readFile(join(existing, "notes.md"), "utf8"),
    "Operator work",
  );

  const template = join(
    isolatedPackage,
    "node_modules",
    "issue-runner-core",
    "templates",
    "prompts",
    "review.md",
  );
  await rename(template, `${template}.unavailable`);
  try {
    const failed = await init("partial");
    assert.notEqual(failed.code, 0);
    assert.match(failed.output, /partial output was retained/);
  } finally {
    await rename(`${template}.unavailable`, template);
  }
  const partial = join(launch, "partial");
  const config = await readFile(join(partial, "config.yaml"), "utf8");
  const prompt = await readFile(
    join(partial, "prompts", "implement.md"),
    "utf8",
  );
  const repeat = await init("partial");
  assert.notEqual(repeat.code, 0);
  assert.match(repeat.output, /destination already exists/);
  assert.equal(await readFile(join(partial, "config.yaml"), "utf8"), config);
  assert.equal(
    await readFile(join(partial, "prompts", "implement.md"), "utf8"),
    prompt,
  );
  assert.deepEqual(await readdir(join(partial, "prompts")), ["implement.md"]);
});

test("normalized endpoints share credentials and distinct endpoints are isolated", async () => {
  const { cli, home } = await cliFixture();
  const a = await substitute();
  const b = await substitute();
  try {
    assert.equal(
      (await cli(["auth", "login", `${a.endpoint}/`], { approve })).code,
      0,
    );
    assert.equal((await cli(["auth", "status", a.endpoint])).code, 0);
    const other = await cli(["auth", "status", b.endpoint]);
    assert.notEqual(other.code, 0);
    assert.match(other.output, /missing/i);
    assert.equal(b.state.reads, 0);
    assert.equal(
      (await cli(["auth", "login", b.endpoint], { approve })).code,
      0,
    );
    assert.equal((await cli(["auth", "status", a.endpoint])).code, 0);
    assert.equal((await cli(["auth", "status", b.endpoint])).code, 0);
    assert.equal((await readdir(join(home, ".issue-runner-t3"))).length, 2);
  } finally {
    await a.close();
    await b.close();
  }
});

test("status refuses non-private credential directories and files without repairing permissions", async () => {
  const { cli, home } = await cliFixture();
  const server = await substitute();
  try {
    assert.equal(
      (await cli(["auth", "login", server.endpoint], { approve })).code,
      0,
    );
    const store = join(home, ".issue-runner-t3");
    const [file] = await readdir(store);
    const status = () => cli(["auth", "status", server.endpoint]);
    for (const [path, widerMode] of [
      [store, 0o755],
      [join(store, file), 0o644],
    ]) {
      if (process.platform === "win32") {
        const ps = (script, env = {}) =>
          execFileSync(
            "powershell.exe",
            [
              "-NoProfile",
              "-NonInteractive",
              "-Command",
              `$ErrorActionPreference = 'Stop'; ${script}`,
            ],
            {
              env: windowsPowerShellEnv({ TEST_CREDENTIAL_PATH: path, ...env }),
              encoding: "utf8",
            },
          ).trim();
        const acl = () =>
          ps("(Get-Acl -LiteralPath $env:TEST_CREDENTIAL_PATH).Sddl");
        const original = acl();
        ps(`$acl = Get-Acl -LiteralPath $env:TEST_CREDENTIAL_PATH
            $everyone = [System.Security.Principal.SecurityIdentifier]::new('S-1-1-0')
            $acl.AddAccessRule([System.Security.AccessControl.FileSystemAccessRule]::new($everyone, 'Read', 'Allow'))
            Set-Acl -LiteralPath $env:TEST_CREDENTIAL_PATH -AclObject $acl`);
        const widened = acl();
        assert.notEqual(widened, original);
        const result = await status();
        assert.notEqual(result.code, 0);
        assert.match(result.output, /Cannot read private credentials/i);
        assert.equal(acl(), widened);
        ps(`$acl = Get-Acl -LiteralPath $env:TEST_CREDENTIAL_PATH
            $everyone = [System.Security.Principal.SecurityIdentifier]::new('S-1-1-0')
            $acl.RemoveAccessRuleSpecific([System.Security.AccessControl.FileSystemAccessRule]::new($everyone, 'Read', 'Allow'))
            Set-Acl -LiteralPath $env:TEST_CREDENTIAL_PATH -AclObject $acl`);
      } else {
        const original = (await stat(path)).mode & 0o777;
        await chmod(path, widerMode);
        const result = await status();
        assert.notEqual(result.code, 0);
        assert.match(result.output, /Cannot read private credentials/i);
        assert.equal((await stat(path)).mode & 0o777, widerMode);
        await chmod(path, original);
      }
    }
    assert.equal(server.state.reads, 0);
    assert.equal((await status()).code, 0);
  } finally {
    await server.close();
  }
});

test("status and the command gate report rejected, insufficient, expired, and unreachable access without leaking tokens", async () => {
  const { cli, home, launch } = await cliFixture();
  const server = await substitute();
  try {
    await initProject(cli, launch, "custom", `${server.endpoint}/`);
    const run = () =>
      cli(["run", "--project=custom", "--issue", "1"], {
        env: { T3CODE_THREAD_ID: "launcher" },
      });
    const missing = await run();
    assert.notEqual(missing.code, 0);
    assert.ok(
      missing.output.includes(`auth login ${server.endpoint}`),
      missing.output,
    );
    assert.equal(
      (await cli(["auth", "login", server.endpoint], { approve })).code,
      0,
    );
    const status = () => cli(["auth", "status", server.endpoint]);
    server.state.reject = true;
    for (const result of [await status(), await run()]) {
      assert.notEqual(result.code, 0);
      assert.match(result.output, /rejected.*HTTP 401.*Sign in again/i);
      assert.ok(!result.output.includes(server.token));
    }
    server.state.reject = false;
    server.state.readError = true;
    const failedRead = await status();
    assert.notEqual(failedRead.code, 0);
    assert.match(failedRead.output, /authenticated MCP read/);
    assert.ok(!failedRead.output.includes(server.token));
    server.state.readError = false;
    const store = join(home, ".issue-runner-t3");
    const [filename] = await readdir(store);
    const credentialFile = join(store, filename);
    const saved = await readFile(credentialFile, "utf8");
    server.state.scope = "orchestration:read";
    assert.notEqual(
      (await cli(["auth", "login", server.endpoint], { approve })).code,
      0,
    );
    assert.equal(await readFile(credentialFile, "utf8"), saved);
    assert.equal((await status()).code, 0);
    await writeFile(
      credentialFile,
      JSON.stringify({ ...JSON.parse(saved), scope: "orchestration:read" }),
    );
    const insufficient = await status();
    assert.notEqual(insufficient.code, 0);
    assert.match(insufficient.output, /insufficient.*orchestration:operate/i);
    await writeFile(credentialFile, saved);
    server.state.scope = "orchestration:read orchestration:operate";
    server.state.expires = 0;
    assert.notEqual(
      (await cli(["auth", "login", server.endpoint], { approve })).code,
      0,
    );
    assert.equal(await readFile(credentialFile, "utf8"), saved);
    assert.equal((await status()).code, 0);
    await writeFile(
      credentialFile,
      JSON.stringify({ ...JSON.parse(saved), expiresAt: Date.now() - 1000 }),
    );
    const expired = await run();
    assert.notEqual(expired.code, 0);
    assert.match(expired.output, /expired/i);
    assert.ok(expired.output.includes(`auth login ${server.endpoint}`));
    server.state.expires = 3600;
    assert.equal(
      (await cli(["auth", "login", server.endpoint], { approve })).code,
      0,
    );
  } finally {
    await server.close();
  }
  const offline = await cli(["auth", "status", server.endpoint]);
  assert.notEqual(offline.code, 0);
  assert.match(offline.output, /reachable/i);
  assert.ok(!offline.output.includes(server.token));
});

test("the browser callback rejects an incorrect state and does not save a denied grant", async () => {
  const { cli, home } = await cliFixture();
  const server = await substitute();
  try {
    const deny = await cli(["auth", "login", server.endpoint], {
      approve: async (url) => {
        const response = await fetch(url, { redirect: "manual" });
        assert.equal(response.status, 302);
        const callback = new URL(response.headers.get("location"));
        const invalid = new URL(callback);
        invalid.searchParams.set("state", "wrong");
        assert.equal((await fetch(invalid)).status, 400);
        callback.searchParams.delete("code");
        callback.searchParams.set("error", "access_denied");
        assert.equal((await fetch(callback)).status, 200);
      },
    });
    assert.notEqual(deny.code, 0);
    assert.match(deny.output, /denied/i);
    await assert.rejects(stat(join(home, ".issue-runner-t3")), {
      code: "ENOENT",
    });
  } finally {
    await server.close();
  }
});

test("a stalled MCP initialization notification times out before status or Run can hang", async () => {
  const { cli, launch } = await cliFixture();
  const server = await substitute();
  try {
    assert.equal(
      (await cli(["auth", "login", server.endpoint], { approve })).code,
      0,
    );
    await initProject(cli, launch, "stalled", server.endpoint);
    server.state.stallInitialized = true;
    const started = Date.now();
    const timeout = 20_000;
    const results = await Promise.all([
      cli(["auth", "status", server.endpoint], { timeout }),
      cli(["run", "--project", "stalled", "--issue", "1"], {
        timeout,
        env: { T3CODE_THREAD_ID: "launcher" },
      }),
    ]);
    assert.equal(server.state.stalled, 2);
    assert.ok(Date.now() - started < timeout);
    for (const result of results) {
      assert.equal(result.code, 1, result.output);
      assert.match(result.output, /timed out.*reachable/i);
      assert.ok(!result.output.includes(server.token));
    }
    assert.deepEqual((await readdir(join(launch, "stalled"))).sort(), [
      "config.yaml",
      "prompts",
    ]);
  } finally {
    await server.close();
  }
});
