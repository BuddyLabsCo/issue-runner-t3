import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { parse, stringify } from "yaml";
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
  await mkdir(join(launchDirectory, "demo", "prompts"), { recursive: true });
  for (const prompt of ["implement", "review", "documentation"])
    await writeFile(
      join(launchDirectory, "demo", "prompts", `${prompt}.md`),
      `${prompt} instructions`,
    );
  const profile = {
    start: "t3 start --provider fixture --model old",
    resume: "t3 resume {sessionref}",
  };
  const config = {
    repository: "fixture/demo",
    checkout,
    issueList: [7],
    workflow: { review: true },
    agents: Object.fromEntries(
      [
        "implement",
        "review",
        "ciRepair",
        "conflictRepair",
        "documentation",
      ].map((role) => [role, { ...profile }]),
    ),
  };
  const original = stringify(config);
  await writeFile(configPath, original);
  const request = {
    project: { id: "owning-project", workspaceRoot: checkout },
    thread: {
      threadId: "invoking-thread",
      projectId: "owning-project",
      worktreePath: worktree,
      runtimeMode: "full-access",
    },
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
  return { request, config, original, configPath, tracker, queries };
}

test("a Worktree request prepares the owning Project and transfers edited settings to an independent Supervisor", async (t) => {
  const { request, config, original, configPath, tracker, queries } =
    await fixture(t);
  config.agents.implement.start = "t3 start --provider fixture --model new";
  config.workflow.review = false;
  const launch = prepareDelivery(
    { ...request, originalConfigYaml: original, configYaml: stringify(config) },
    tracker,
  );
  const saved = parse(await readFile(configPath, "utf8"));
  assert.deepEqual(saved.issueList, [11, 12]);
  assert.equal(
    saved.agents.implement.start,
    "t3 start --provider fixture --model new",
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
  assert.match(
    launch.message,
    /issue-runner-t3 run --project=demo --parent 10/,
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
    const { request, configPath, original, tracker } = await fixture(t);
    const launch = prepareDelivery({ ...request, selection }, tracker);
    assert.ok(
      launch.message.includes(`issue-runner-t3 run --project=demo ${command}`),
    );
    const saved = await readFile(configPath, "utf8");
    assert.deepEqual(parse(saved).issueList, list);
    if (selection.kind === "issue" || selection.kind === "document")
      assert.equal(saved, original);
  });
}

test("invalid scope, identity or draft never writes Project configuration", async (t) => {
  const { request, config, original, configPath, tracker } = await fixture(t);
  for (const selection of [
    { kind: "issues", issues: [11, 12], noAutoMerge: true },
    { kind: "parent", parent: 10, noAutoMerge: true },
    { kind: "children", parent: 10, issues: [42] },
    { kind: "children", parent: 10, issues: [11], noAutoMerge: true },
    { kind: "issue", issue: 0 },
    { kind: "issues", issues: [11, 11] },
    { kind: "document", issue: 42 },
  ]) {
    assert.throws(() => prepareDelivery({ ...request, selection }, tracker));
    assert.equal(await readFile(configPath, "utf8"), original);
  }
  assert.throws(
    () =>
      prepareDelivery(
        { ...request, thread: { ...request.thread, projectId: "other" } },
        tracker,
      ),
    /owning Project/,
  );
  assert.throws(
    () =>
      prepareDelivery(
        { ...request, thread: { ...request.thread, runtimeMode: "auto" } },
        tracker,
      ),
    /Full Access/,
  );
  assert.throws(
    () =>
      prepareDelivery(
        { ...request, originalConfigYaml: "stale", configYaml: original },
        tracker,
      ),
    /changed since/,
  );
  assert.throws(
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
      ),
    /does not match/,
  );
  assert.throws(
    () =>
      prepareDelivery(
        {
          ...request,
          originalConfigYaml: original,
          configYaml: stringify({ ...config, issueList: [42] }),
        },
        tracker,
      ),
    /selection/,
  );
  assert.equal(await readFile(configPath, "utf8"), original);
});

test("a requested pull request or missing Issue cannot be delivered", async (t) => {
  const { request, original, configPath } = await fixture(t);
  const single = { ...request, selection: { kind: "issue", issue: 42 } };
  assert.throws(
    () => prepareDelivery(single, () => ({ number: 42, pull_request: {} })),
    /Not an Issue/,
  );
  assert.throws(
    () =>
      prepareDelivery(single, () => {
        throw new Error("Not found");
      }),
    /Not found/,
  );
  assert.equal(await readFile(configPath, "utf8"), original);
});
