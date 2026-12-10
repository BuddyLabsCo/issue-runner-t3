#!/usr/bin/env node
import assert from "node:assert/strict";
import { basename } from "node:path";
import { readFileSync, writeFileSync } from "node:fs";

// Simulate disposable GitHub Issues. Separate files keep concurrent reservations independent.
const args = process.argv.slice(2);
const graphql =
  args[1] === "graphql" ? JSON.parse(readFileSync(0, "utf8")) : undefined;
const number = Number(
  graphql?.variables?.number ??
    graphql?.variables?.issue?.slice(1) ??
    (args[0] === "issue" ? args[2] : args[3]?.match(/issues\/(\d+)/)?.[1]) ??
    42,
);
assert.ok([42, 43].includes(number));
const file = process.env.FIXTURE_STATE + (number === 42 ? "" : "-" + number);
const state = JSON.parse(readFileSync(file, "utf8"));
const save = () => writeFileSync(file, JSON.stringify(state));
const [tool] = basename(process.argv[1]).split(".");
if (tool === "gh") {
  const viewer = { __typename: "User", id: "U1", login: "runner" };
  const repo = { id: "R1", nameWithOwner: "fixture/repo" };
  const reservation = { id: "L1", name: "fixture:reserved" };
  const page = (nodes) => ({
    nodes,
    totalCount: nodes.length,
    pageInfo: { hasNextPage: false, endCursor: nodes.length ? "end" : null },
  });
  const labels = () => (state.reserved ? [reservation] : []);
  const assignees = () => (state.reserved ? [viewer] : []);
  const issue = () => ({
    id: "I" + number,
    number,
    state: state.closed ? "CLOSED" : "OPEN",
    stateReason: state.closed ? "COMPLETED" : null,
    repository: repo,
    title: "Fixture",
    body: "Already satisfied.",
    url: "https://example.test/issue/" + number,
    labels: page(labels()),
    assignees: page(assignees()),
    blockedBy: page([]),
  });
  if (args[1] === "graphql") {
    const { query } = graphql;
    let data;
    if (query.includes("query IssueStart"))
      data = {
        repository: { ...repo, label: reservation, target: issue() },
        viewer,
      };
    else if (query.includes("mutation ReserveIssue")) {
      state.reserved = true;
      save();
      data = {
        addReservation: { labelable: issue() },
        addRunner: { assignable: issue() },
      };
    } else if (query.includes("query Viewer")) data = { viewer };
    else assert.fail(`Unexpected GraphQL query: ${query}`);
    console.log(JSON.stringify({ data }));
  } else if (args[0] === "issue" && args[1] === "close") {
    state.closed = true;
    save();
  } else if (args[3] === `repos/fixture/repo/issues/${number}`) {
    console.log(
      JSON.stringify({
        number,
        state: state.closed ? "closed" : "open",
        state_reason: state.closed ? "completed" : null,
        title: "Fixture",
        body: "Already satisfied.",
        html_url: "https://example.test/issue/" + number,
        labels: labels(),
        assignees: assignees(),
      }),
    );
  } else if (
    args[3] === `repos/fixture/repo/issues/${number}/dependencies/blocked_by`
  )
    console.log("[]");
  else if (args[3] === `repos/fixture/repo/issues/${number}/comments`)
    console.log("{}");
  else assert.fail(`Unexpected gh command: ${args.join(" ")}`);
} else assert.fail(`Unexpected tool: ${tool}`);
