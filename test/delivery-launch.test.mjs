import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { parse, stringify } from "yaml";
import {
  configureDeliveryProject,
  deliveryCapabilities,
  deliveryContext,
} from "./fixtures/delivery-project.mjs";
const core = await import(
  new URL("config.js", import.meta.resolve("issue-runner-core/cli"))
);
import { prepareDelivery } from "../skills/issue-runner-t3/scripts/prepare-delivery.mjs";

async function fixture(t) {
  const directory = await mkdtemp(resolve(".test-delivery-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const checkout = join(directory, "checkout");
  const worktree = join(directory, "worktree");
  const launchDirectory = join(directory, "Runner Projects");
  const configPath = join(launchDirectory, "demo", "config.yaml");
  await mkdir(checkout);
  const git = (...args) =>
    execFileSync("git", args, { cwd: checkout, stdio: "pipe" });
  git("init");
  git(
    "-c",
    "user.name=Fixture",
    "-c",
    "user.email=fixture@example.test",
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--allow-empty",
    "-m",
    "fixture",
  );
  git("remote", "add", "origin", "https://github.com/fixture/demo.git");
  git("worktree", "add", "--detach", worktree);
  await mkdir(launchDirectory);
  const { config, original } = await configureDeliveryProject(
    core,
    launchDirectory,
    checkout,
    "old",
  );
  const request = {
    project: { id: "owning-project", workspaceRoot: checkout },
    thread: {
      threadId: "invoking-thread",
      projectId: "owning-project",
      worktreePath: worktree,
      runtimeMode: "full-access",
    },
    capabilities: deliveryCapabilities("invoking-thread"),
    launchDirectory,
    selection: { kind: "children", parent: 10, issues: [11, 12] },
  };
  const queries = [];
  const tracker = (path, paginate = false) => {
    queries.push([path, paginate]);
    if (path === "repos/fixture/demo/issues/10/sub_issues" && paginate)
      return [
        [
          {
            number: 11,
            repository_url: "https://api.github.com/repos/fixture/demo",
          },
        ],
        [
          {
            number: 12,
            repository_url: "https://api.github.com/repos/fixture/demo",
          },
        ],
      ];
    const number = Number(path.split("/").at(-1));
    assert.ok([10, 11, 12, 42].includes(number), path);
    return {
      number,
      state: "open",
      repository_url: "https://api.github.com/repos/fixture/demo",
    };
  };
  const authorized = [];
  const authorize = async (endpoint) => {
    authorized.push(endpoint);
  };
  return {
    request,
    config,
    original,
    configPath,
    tracker,
    queries,
    authorize,
    authorized,
  };
}

test("a Worktree request prepares the owning Project and transfers edited settings to an independent Supervisor", async (t) => {
  const {
    request,
    config,
    original,
    configPath,
    tracker,
    queries,
    authorize,
    authorized,
  } = await fixture(t);
  config.agents.implement.start =
    "t3 start --provider fixture --model new --option effort=high";
  config.platformAdapter.mcpUrl = "http://127.0.0.1:4545/mcp";
  config.workflow.review = false;
  const launch = await prepareDelivery(
    { ...request, originalConfigYaml: original, configYaml: stringify(config) },
    tracker,
    authorize,
  );
  await core.loadProject(request.launchDirectory, "demo");
  assert.deepEqual(authorized, ["http://127.0.0.1:4545/mcp"]);
  const saved = parse(await readFile(configPath, "utf8"));
  assert.deepEqual(saved.issueList, [11, 12]);
  assert.equal(
    saved.agents.implement.start,
    "t3 start --provider fixture --model new --option effort=high",
  );
  assert.equal(saved.workflow.review, false);
  assert.equal(
    saved.agents.review.start,
    "t3 start --provider fixture --model old",
  );
  assert.deepEqual(launch.workspaceStrategy, { type: "root" });
  assert.equal(launch.projectId, "owning-project");
  assert.equal(launch.runtimeMode, "full-access");
  assert.equal(Object.hasOwn(launch, "modelSelection"), false);
  assert.equal(Object.hasOwn(launch, "delegatedFrom"), false);
  assert.equal(
    deliveryContext(launch.message).command,
    "issue-runner-t3 run --project=demo --parent 10",
  );
  assert.ok(launch.message.includes(await readFile(configPath, "utf8")));
  assert.ok(
    launch.message.includes(
      await readFile(
        new URL(
          "../skills/issue-runner-t3/references/supervisor.md",
          import.meta.url,
        ),
        "utf8",
      ),
    ),
  );
  assert.deepEqual(queries, [
    ["repos/fixture/demo/issues/10", false],
    ["repos/fixture/demo/issues/11", false],
    ["repos/fixture/demo/issues/12", false],
    ["repos/fixture/demo/issues/10/sub_issues", true],
  ]);
});

for (const [name, selection, list, command] of [
  [
    "numbered Issue",
    { kind: "issue", issue: 42, noAutoMerge: true },
    [7],
    "--issue 42 --no-auto-merge",
  ],
  [
    "independent Issues",
    { kind: "issues", issues: [11, 12] },
    [11, 12],
    "--issue",
  ],
  ["all Parent children", { kind: "parent", parent: 10 }, [], "--parent 10"],
  [
    "specific Parent children",
    { kind: "children", parent: 10, issues: [12] },
    [12],
    "--parent 10",
  ],
  [
    "standalone documentation",
    { kind: "document", noAutoMerge: true },
    [7],
    "--document --no-auto-merge",
  ],
]) {
  test(`${name} uses the Core selector and correct issueList effect`, async (t) => {
    const { request, configPath, original, tracker, authorize } =
      await fixture(t);
    const launch = await prepareDelivery(
      { ...request, selection },
      tracker,
      authorize,
    );
    assert.equal(
      deliveryContext(launch.message).command,
      `issue-runner-t3 run --project=demo ${command}`,
    );
    await core.loadProject(request.launchDirectory, "demo", {
      requireDocumentationMaintenance: selection.kind === "document",
    });
    const saved = await readFile(configPath, "utf8");
    assert.deepEqual(parse(saved).issueList, list);
    if (selection.kind === "issue" || selection.kind === "document")
      assert.equal(saved, original);
  });
}

test("invalid scope, identity or draft never writes Project configuration", async (t) => {
  const { request, config, original, configPath, tracker, authorize } =
    await fixture(t);
  for (const selection of [
    { kind: "issues", issues: [11, 12], noAutoMerge: true },
    { kind: "parent", parent: 10, noAutoMerge: true },
    { kind: "children", parent: 10, issues: [42] },
    { kind: "children", parent: 10, issues: [11], noAutoMerge: true },
    { kind: "issue", issue: 0 },
    { kind: "issues", issues: [11, 11] },
    { kind: "document", issue: 42 },
  ]) {
    await assert.rejects(() =>
      prepareDelivery({ ...request, selection }, tracker, authorize),
    );
    assert.equal(await readFile(configPath, "utf8"), original);
  }
  await assert.rejects(
    () =>
      prepareDelivery(
        { ...request, thread: { ...request.thread, projectId: "other" } },
        tracker,
        authorize,
      ),
    /owning Project/,
  );
  await assert.rejects(
    () =>
      prepareDelivery(
        { ...request, thread: { ...request.thread, runtimeMode: "auto" } },
        tracker,
        authorize,
      ),
    /Full Access/,
  );
  await assert.rejects(
    () =>
      prepareDelivery(
        { ...request, originalConfigYaml: "stale", configYaml: original },
        tracker,
        authorize,
      ),
    /changed since/,
  );
  await assert.rejects(
    () =>
      prepareDelivery(
        {
          ...request,
          originalConfigYaml: original,
          configYaml: stringify({
            ...config,
            checkout: request.thread.worktreePath,
          }),
        },
        tracker,
        authorize,
      ),
    /does not match/,
  );
  await assert.rejects(
    () =>
      prepareDelivery(
        {
          ...request,
          originalConfigYaml: original,
          configYaml: stringify({ ...config, issueList: [42] }),
        },
        tracker,
        authorize,
      ),
    /selection/,
  );
  assert.equal(await readFile(configPath, "utf8"), original);
});

test("a requested pull request or missing Issue cannot be delivered", async (t) => {
  const { request, original, configPath, authorize } = await fixture(t);
  const single = { ...request, selection: { kind: "issue", issue: 42 } };
  await assert.rejects(
    () =>
      prepareDelivery(
        single,
        () => ({
          number: 42,
          pull_request: {},
          repository_url: "https://api.github.com/repos/fixture/demo",
        }),
        authorize,
      ),
    /Not an Issue/,
  );
  await assert.rejects(
    () =>
      prepareDelivery(
        single,
        () => {
          throw new Error("Not found");
        },
        authorize,
      ),
    /Not found/,
  );
  assert.equal(await readFile(configPath, "utf8"), original);
});

test("invalid effective Core and T3 settings never overwrite the original config or return launch arguments", async (t) => {
  const {
    request,
    config,
    original,
    configPath,
    tracker,
    authorize,
    authorized,
  } = await fixture(t);
  const cases = [
    [
      (draft) => {
        draft.maxBatchSize = 0;
      },
      /maxBatchSize/,
    ],
    [
      (draft) => {
        draft.workflow.review = "yes";
      },
      /workflow.review/,
    ],
    [
      (draft) => {
        draft.agents.implement.start =
          "t3 start --provider missing --model old";
      },
      /Worker profile/,
    ],
    [
      (draft) => {
        draft.agents.implement.start =
          "t3 start --provider fixture --model missing";
      },
      /Worker profile/,
    ],
    [
      (draft) => {
        draft.agents.implement.start =
          "t3 start --provider fixture --model old --option effort=invalid";
      },
      /Worker profile/,
    ],
    [
      (draft) => {
        draft.agents.implement.resume = "t3 resume {sessionref} extra";
      },
      /Worker profile/,
    ],
    [
      (draft) => {
        draft.platformAdapter.mcpUrl = "http://example.com/mcp";
      },
      /MCP URL/,
    ],
  ];
  for (const [edit, error] of cases) {
    const draft = structuredClone(config);
    edit(draft);
    await assert.rejects(
      () =>
        prepareDelivery(
          {
            ...request,
            originalConfigYaml: original,
            configYaml: stringify(draft),
          },
          tracker,
          authorize,
        ),
      error,
    );
    assert.equal(await readFile(configPath, "utf8"), original);
  }
  assert.deepEqual(authorized, []);
});

test("delivery rejects missing, ambiguous and incorrectly typed model options", async (t) => {
  const {
    request,
    config,
    original,
    configPath,
    tracker,
    authorize,
    authorized,
  } = await fixture(t);
  const model = request.capabilities.providers[0].models.find(
    ({ id }) => id === "old",
  );
  model.options.push(
    { id: "toggle", values: [true, false] },
    { id: "choice", values: ["true", "false"] },
    { id: "missing" },
    { id: "mixed", values: [true, "true"] },
    { id: "duplicate", values: [false, true] },
    { id: "duplicate", values: ["false", "true"] },
  );
  for (const options of [
    "--option toggle=false",
    "--boolean-option choice=true",
    "--boolean-option toggle=yes",
    "--boolean-option missing=true",
    "--boolean-option unknown=true",
    "--boolean-option mixed=true",
    "--boolean-option duplicate=true",
    "--option toggle=true --boolean-option toggle=false",
  ]) {
    config.agents.implement.start = `t3 start --provider fixture --model old ${options}`;
    await assert.rejects(
      () =>
        prepareDelivery(
          {
            ...request,
            originalConfigYaml: original,
            configYaml: stringify(config),
          },
          tracker,
          authorize,
        ),
      /Worker profile: implement/,
      options,
    );
    assert.equal(await readFile(configPath, "utf8"), original);
  }
  assert.deepEqual(authorized, []);
});

test("an unadvertised or mismatched capability snapshot cannot authorize delivery", async (t) => {
  const { request, original, configPath, tracker, authorize, authorized } =
    await fixture(t);
  await assert.rejects(
    () =>
      prepareDelivery(
        { ...request, capabilities: deliveryCapabilities("other-thread") },
        tracker,
        authorize,
      ),
    /capabilities/,
  );
  assert.equal(await readFile(configPath, "utf8"), original);
  const capabilities = structuredClone(request.capabilities);
  delete capabilities.providers[0].runtimeModes;
  await assert.rejects(
    () => prepareDelivery({ ...request, capabilities }, tracker, authorize),
    /Worker profile/,
  );
  assert.equal(await readFile(configPath, "utf8"), original);
  assert.deepEqual(authorized, []);
});

test("legacy terminalPlugins settings are rejected before saving a draft", async (t) => {
  const {
    request,
    config,
    original,
    configPath,
    tracker,
    authorize,
    authorized,
  } = await fixture(t);
  const draft = {
    ...config,
    terminalPlugins: { mcpUrl: "http://127.0.0.1:4545/mcp" },
  };
  delete draft.platformAdapter;
  await assert.rejects(
    () =>
      prepareDelivery(
        {
          ...request,
          originalConfigYaml: original,
          configYaml: stringify(draft),
        },
        tracker,
        authorize,
      ),
    /Use platformAdapter/,
  );
  assert.equal(await readFile(configPath, "utf8"), original);
  assert.deepEqual(authorized, []);
});

test("Supervisor role coordinates related Recovery Tasks and rechecks Worker intervention authority", async () => {
  const role = await readFile(
    new URL(
      "../skills/issue-runner-t3/references/supervisor.md",
      import.meta.url,
    ),
    "utf8",
  );
  const recovery = role.split("### Recovery Tasks\n")[1].split("\n### ")[0];
  assert.match(
    recovery,
    /Delegate technical investigation and remediation to Recovery Agents/,
  );
  assert.match(recovery, /Worker intervention.*Core Pause.*same exception/);
  assert.match(recovery, /Reuse the existing Recovery Agent/);
  assert.match(recovery, /independent exceptions concurrently/);
  assert.match(
    recovery,
    /coordinate overlapping repairs before authorizing changes/i,
  );
  assert.match(
    recovery,
    /Repeat the applicable Scoped Pauses and Worker intervention checks.*before authorizing repair or intervening/,
  );
  assert.match(
    recovery,
    /reassess the related Recovery Task against all remaining unresolved signals/,
  );
  assert.match(
    recovery,
    /human.*skipping Issues, cancellation, abandonment or delivery scope changes/,
  );
  const worker = role.split("### Worker intervention\n")[1].split("\n### ")[0];
  assert.match(
    worker,
    /Correct Worker misunderstandings and resolve answerable requirements questions/,
  );
  assert.match(worker, /t3_pending_request\(action: "read".*requestId\)/);
  assert.match(
    worker,
    /t3_pending_request\(action: "respond".*requestId, answers\)/,
  );
  assert.match(worker, /reported native run ID still latest and terminal/);
  assert.match(worker, /clientRequestId/);
  assert.match(
    worker,
    /Repeat the applicable scope and native checks immediately before any write/,
  );
  assert.match(worker, /direct them to the Worker Thread/);
  assert.match(worker, /Core continues observing Handoff/);
});
