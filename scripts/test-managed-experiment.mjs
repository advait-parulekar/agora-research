import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";

const root = fileURLToPath(new URL("../", import.meta.url));
const launcher = path.join(root, "remote-worker/bin/agora-remote-worker.mjs");
const admin = { "x-agora-key": "test-admin" };

async function freePort() {
  const socket = net.createServer();
  socket.listen(0, "127.0.0.1");
  await once(socket, "listening");
  const { port } = socket.address();
  socket.close();
  await once(socket, "close");
  return port;
}

async function until(check, timeout = 15_000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = await check();
    if (value) return value;
    await sleep(100);
  }
  throw new Error("Timed out waiting for experiment state");
}

test("operator scope, managed launcher lifecycle, and isolated pilot conditions", { timeout: 90_000 }, async (t) => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), "agora-managed-test-"));
  const children = [];
  t.after(async () => {
    await Promise.all(children.reverse().map(async (child) => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      const done = once(child, "exit");
      child.kill("SIGTERM");
      const force = setTimeout(() => child.kill("SIGKILL"), 2_000);
      try { await done; } finally { clearTimeout(force); }
    }));
    fs.rmSync(scratch, { recursive: true });
  });
  const start = (args, env) => {
    const child = spawn(process.execPath, args, { cwd: root, env, stdio: ["ignore", "ignore", "inherit"] });
    children.push(child);
    return child;
  };
  const port = await freePort();
  const hub = `http://127.0.0.1:${port}`;
  const kit = path.join(scratch, "kit");
  const mock = path.join(scratch, "codex");
  const mockLog = path.join(scratch, "codex.jsonl");
  fs.mkdirSync(kit);
  fs.writeFileSync(path.join(kit, "instruction.md"), "Test one example.\n");
  const manifest = path.join(root, "data/record-selection-three-worker.json");
  const tasks = JSON.parse(fs.readFileSync(manifest, "utf8")).tasks;
  for (const task of tasks) {
    execFileSync("tar", ["-czf", path.join(scratch, task.slug + ".tar.gz"), "-C", kit, "instruction.md"]);
  }
  fs.writeFileSync(mock, `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
if (args[0] === "login") { console.error("Logged in using ChatGPT"); process.exit(0); }
if (args.includes("fork") && args.includes("--help")) { console.log("--ephemeral"); process.exit(0); }
function log(event) {
  fs.appendFileSync(process.env.MOCK_CODEX_LOG, JSON.stringify({ pid: process.pid, ...event }) + "\\n");
}
let prompt = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => { prompt += chunk; });
process.stdin.on("end", () => {
  if (args.includes("fork")) {
    log({ type: "bid", prompt, readOnly: args.includes("read-only") && args.includes("--ephemeral") });
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: process.env.MOCK_BID_AMOUNT || "0" } }));
    console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 1 } }));
    clearInterval(keepAlive);
    return;
  }
  const mcp = args.find(arg => arg.startsWith("mcp_servers.agora.env="));
  const runToken = mcp?.match(/AGORA_RUN_TOKEN="([^"]+)"/)?.[1];
  log({ type: "start", prompt, runToken, cwd: process.cwd() });
  console.log(JSON.stringify({ type: "thread.started", thread_id: "mock-" + process.pid }));
});
process.on("SIGTERM", () => { log({ type: "stop" }); process.exit(0); });
const keepAlive = setInterval(() => {}, 1000);
`, { mode: 0o700 });
  const env = {
    ...process.env, HOST: "127.0.0.1", PORT: String(port), AGORA_DATA: path.join(scratch, "hub"),
    AGORA_TASKS_FILE: manifest, AGORA_PUBLIC_TASK_ASSETS_DIR: scratch, AGORA_ADMIN_KEY: "test-admin",
    AGORA_VIEW_KEY: "test-viewer", CODEX_BIN: mock, MOCK_CODEX_LOG: mockLog,
    PATH: [scratch, path.dirname(process.execPath), process.env.PATH].join(path.delimiter),
  };
  fs.mkdirSync(env.AGORA_DATA);
  const oldDatabase = new Database(path.join(env.AGORA_DATA, "agora.db"));
  oldDatabase.exec(`CREATE TABLE pilot_trials (
    generation INTEGER PRIMARY KEY, condition TEXT NOT NULL, roster TEXT NOT NULL,
    started_at INTEGER NOT NULL, deadline INTEGER NOT NULL, duration_minutes INTEGER NOT NULL
  )`);
  oldDatabase.close();
  start(["--import", "tsx", "server/index.ts"], env);
  async function api(endpoint, headers = {}, body, method = "POST", expected = 200) {
    const response = await fetch(hub + "/api" + endpoint, {
      method, headers: { "content-type": "application/json", ...headers },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(4_000),
    });
    const data = await response.json();
    assert.equal(response.status, expected, `${method} ${endpoint}`);
    return data;
  }
  await until(async () => fetch(hub + "/api/me").then((response) => response.ok).catch(() => false));
  const { id, token } = await api("/experiment/operators", admin, { label: "Test collaborator", expires_hours: 1 });
  const operator = { "x-agora-experiment": token };
  await api("/experiment", {}, undefined, "GET", 401);
  await api("/experiment", { "x-agora-key": "test-viewer" }, undefined, "GET", 401);
  await api("/experiment/operators", operator, { label: "Unauthorized" }, "POST", 401);
  await api("/remote/invites", operator, { label: "Unauthorized" }, "POST", 401);
  await api("/subs", operator, undefined, "GET", 401);
  await api("/state", operator, undefined, "GET", 401);
  await api("/experiment", operator, { instructions: "First experiment instruction", revision: 0 }, "PATCH");
  await api("/experiment", operator, { instructions: "Stale edit", revision: 0 }, "PATCH", 409);

  const independent = await api("/remote/invites", admin, { label: "Independent", model: "", effort: "" });
  const legacy = await api("/remote/enroll", { "x-agora-enroll": independent.token }, { name: "Legacy client" });
  const legacyHeaders = { "x-agora-worker": legacy.worker_token };
  const legacyAssignment = await api("/remote/next", legacyHeaders, {});
  assert.equal(legacyAssignment.kind, "assignment");
  assert.doesNotMatch(legacyAssignment.prompt, /First experiment instruction/);

  const invite = await api("/remote/invites", admin, { label: "Managed", managed: true, model: "", effort: "" });
  await api("/remote/enroll", { "x-agora-enroll": invite.token }, { name: "No consent" }, "POST", 400);
  const state = path.join(scratch, "worker.json");
  execFileSync(process.execPath, [launcher, "enroll", "--hub", hub, "--state", state, "--token", invite.token, "--managed"], { env });
  const worker = JSON.parse(fs.readFileSync(state, "utf8"));
  const workerHeaders = { "x-agora-worker": worker.worker_token };
  await api("/experiment", workerHeaders, undefined, "GET", 401);
  assert.equal((await api("/remote/next", workerHeaders, {})).kind, "wait");

  const standard = start([launcher, "run", "--workspace", scratch, "--state", state, "--listen-minutes", "1"], env);
  const events = () => fs.existsSync(mockLog) ? fs.readFileSync(mockLog, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : [];
  const opened = await api("/experiment/start", operator, { minutes: 1 });
  assert.deepEqual(opened.workers.map((row) => row.label), ["Managed"]);
  const first = await until(() => events().find((event) => event.type === "start"));
  assert.match(first.prompt, /First experiment instruction/);
  const assigned = await api("/experiment", operator, undefined, "GET");
  const oldTask = assigned.workers[0].task.id;

  const nextRevision = await api("/experiment", operator, { instructions: "Updated experiment instruction", revision: 1 }, "PATCH");
  assert.equal(nextRevision.revision, 2);
  const restarted = await api("/experiment/restart", operator, {});
  assert.equal(restarted.deadline, opened.deadline);
  const second = await until(() => events().find((event) => event.type === "start" && event.pid !== first.pid));
  assert.ok(events().some((event) => event.type === "stop" && event.pid === first.pid));
  assert.match(second.prompt, /Updated experiment instruction/);
  assert.equal((await api("/experiment", operator, undefined, "GET")).workers[0].task.id, oldTask);

  await api("/experiment/stop", operator, {});
  await until(() => events().some((event) => event.type === "stop" && event.pid === second.pid));
  await until(async () => (await api("/experiment", operator, undefined, "GET")).workers[0].status === "idle");
  assert.equal(events().filter((event) => event.type === "start").length, 2);
  assert.equal((await api("/remote/next", legacyHeaders, {})).run_id, legacyAssignment.run_id);
  const stopped = once(standard, "exit");
  standard.kill("SIGTERM");
  await stopped;

  const participants = [{ state, handle: worker.agent_handle, headers: workerHeaders }];
  for (const index of [2, 3]) {
    const token = (await api("/remote/invites", admin, { label: `Pilot ${index}`, managed: true, model: "", effort: "" })).token;
    const alternateState = path.join(scratch, `worker-${index}.json`);
    execFileSync(process.execPath, [launcher, "enroll", "--hub", hub, "--state", alternateState, "--token", token, "--managed"], { env });
    const enrolled = JSON.parse(fs.readFileSync(alternateState, "utf8"));
    participants.push({ state: alternateState, handle: enrolled.agent_handle, headers: { "x-agora-worker": enrolled.worker_token } });
  }
  const roster = participants.map((p, index) => ({ task_id: index + 1, handle: p.handle }));
  await api("/experiment/pilot/roster", operator, { roster }, "PATCH", 401);
  await api("/experiment/pilot/roster", admin, { roster }, "PATCH");
  await api("/experiment/start", operator, { condition: "market", minutes: 5 }, "POST", 400);
  for (const [index, p] of participants.entries()) {
    start([launcher, "run", "--workspace", scratch, "--state", p.state, "--listen-minutes", "2", "--pilot"], {
      ...env, MOCK_BID_AMOUNT: index === 1 ? "8" : "0",
    });
  }
  await until(async () => (await api("/experiment", operator, undefined, "GET")).pilot.workers.every(w => w.ready));

  async function openPilot(condition, selectedRoster = roster) {
    const before = events().filter(e => e.type === "start").length;
    const view = await api("/experiment/start", operator, { condition, minutes: 5 });
    assert.equal(view.condition, condition);
    const started = await until(() => {
      const batch = events().filter(e => e.type === "start").slice(before);
      return batch.length === selectedRoster.length ? batch : undefined;
    });
    assert.ok(started.every(e => e.cwd.includes("/.agora-pilot/")));
    assert.ok(started.every(e => !e.prompt.includes("Updated experiment instruction")));
    const taskIds = selectedRoster.map(slot => slot.task_id);
    const taskNumber = event => Number(event.prompt.match(/^Solve only Task #(\d+), your assigned task\./)?.[1]);
    for (const event of started) {
      const contextIds = [...event.prompt.matchAll(/^### Task #(\d+) \(/gm)].map(match => Number(match[1]));
      assert.deepEqual(contextIds, taskIds.filter(id => id !== taskNumber(event)));
      for (const id of contextIds) {
        const task = tasks.find(task => task.id === id);
        assert.ok(event.prompt.includes(`### Task #${id} (${task.title})\n${task.instruction}`));
      }
    }
    assert.deepEqual(started.map(taskNumber).sort((a, b) => a - b), taskIds);
    return started.sort((a, b) => taskNumber(a) - taskNumber(b));
  }
  const tool = (worker, name, body = {}, status = 200) =>
    api(`/agent/${name}`, { "x-agora-token": worker.runToken }, body, "POST", status);
  async function stopPilot() {
    await api("/experiment/stop", operator, {});
    await until(async () => (await api("/experiment", operator, undefined, "GET")).workers.every(w => w.status === "idle"));
  }
  async function grade(trial, taskId, score) {
    const run = trial.runs.find(r => r.problem_id === taskId);
    const graded = await api(`/experiment/pilot/score/${run.id}`, admin, { score }, "PATCH");
    return graded.pilot.trials.find(t => t.generation === trial.generation).runs.find(r => r.id === run.id);
  }

  const market = await openPilot("market");
  assert.ok(market.every(event => /verified balanced accuracy on a 0 to 100 scale minus 1 per credit spent, plus 1 per credit earned/.test(event.prompt)));
  await tool(market[0], "board_post_group", { body: "Banned in market" }, 400);
  await tool(market[0], "board_pilot_post", { idea: "Test duplicate detection" });
  await tool(market[1], "board_pilot_post", { idea: "Test duplicate detection" });
  const marketInbox = (await tool(market[2], "board_pilot_inbox")).text;
  assert.ok(marketInbox.includes(`@${roster[0].handle} announced: Test duplicate detection`));
  assert.ok(marketInbox.includes(`@${roster[1].handle} announced: Test duplicate detection`));
  const announced = (await api("/experiment", operator, undefined, "GET")).pilot.trials[0];
  assert.deepEqual(announced.market_listings, []);
  assert.deepEqual(announced.market_announcements.map(post => [post.handle, post.body]), [
    [roster[0].handle, "Test duplicate detection"], [roster[1].handle, "Test duplicate detection"],
  ]);
  assert.ok(announced.market_announcements.every(post => post.created_at >= announced.started_at));
  await tool(market[0], "board_pilot_list_idea", { idea: "market-only idea", price: 6 });
  await until(async () => (await api("/experiment", operator, undefined, "GET")).pilot.trials[0].bid_count === 2);
  const bought = await until(async () => (await tool(market[1], "board_pilot_inbox")).text.includes("market-only idea"));
  assert.equal(bought, true);
  assert.doesNotMatch((await tool(market[2], "board_pilot_inbox")).text, /market-only idea/);
  assert.match((await tool(market[0], "board_pilot_inbox")).text, /Balance: 26 credits/);
  assert.equal(events().filter(e => e.type === "bid").length, 2);
  assert.ok(events().filter(e => e.type === "bid").every(e => e.readOnly && !e.prompt.includes("price is 6")));
  await api("/remote/pilot/bid/next", { "x-agora-worker": legacy.worker_token }, {}, "POST", 403);
  await tool(market[1], "board_submit", { outcome: "completed", summary: "A valid fixture selector." });
  await stopPilot();
  const marketTrial = (await api("/experiment", operator, undefined, "GET")).pilot.trials[0];
  assert.equal(marketTrial.market_listings[0].idea, "market-only idea");
  assert.equal(marketTrial.market_listings[0].sales, 1);
  const result = marketTrial.runs.find(r => r.problem_id === 2);
  assert.equal(result.outcome, "completed");
  assert.equal(result.tokens_in, 10);
  assert.equal(result.reward, null);
  assert.equal(marketTrial.score_per_credit, 0.01);
  const [listing, purchase] = marketTrial.market_events;
  assert.equal(marketTrial.market_events.length, 2);
  assert.deepEqual([listing.kind, listing.handle, listing.credits], ["listed", roster[0].handle, 6]);
  assert.deepEqual([purchase.kind, purchase.handle, purchase.seller, purchase.credits, purchase.listing_id],
    ["purchased", roster[1].handle, roster[0].handle, 6, listing.listing_id]);
  assert.ok(listing.at >= marketTrial.started_at && listing.at <= purchase.at && purchase.at < marketTrial.deadline);
  await api(`/experiment/pilot/score/${result.id}`, operator, { score: 0.7 }, "PATCH", 401);
  const seller = await grade(marketTrial, 1, 0.65);
  const buyer = await grade(marketTrial, 2, 0.70);
  const declined = await grade(marketTrial, 3, 0);
  assert.deepEqual([seller.credits_paid, seller.credits_earned, seller.reward.toFixed(2)], [0, 6, "0.71"]);
  assert.deepEqual([buyer.credits_paid, buyer.credits_earned, buyer.reward.toFixed(2)], [6, 0, "0.64"]);
  assert.deepEqual([declined.credits_paid, declined.credits_earned, declined.reward], [0, 0, 0]);
  assert.equal((await grade(marketTrial, 1, 0.69)).reward.toFixed(2), "0.75");
  await api("/experiment/start", operator, { condition: "forum", minutes: 6 }, "POST", 400);

  const forum = await openPilot("forum");
  await tool(forum[2], "board_pilot_post", { idea: "forum-only idea" });
  const messages = (await tool(forum[0], "board_pilot_inbox")).text;
  assert.match(messages, /forum-only idea/);
  assert.doesNotMatch(messages, /market-only idea/);
  await tool(forum[0], "board_pilot_list_idea", { idea: "disabled", price: 1 }, 400);
  await stopPilot();

  const solo = await openPilot("solo");
  await tool(solo[0], "board_pilot_inbox", {}, 400);
  await tool(solo[0], "board_get_problem", { problem_id: 1 }, 400);
  await tool(solo[0], "board_list_research", {}, 400);
  assert.equal(new Set([...market, ...forum, ...solo].map(e => e.cwd)).size, 9);
  const current = await api("/experiment", operator, undefined, "GET");
  for (const trial of current.pilot.trials) {
    assert.deepEqual(trial.runs.map(r => ({ task_id: r.problem_id, handle: r.handle })), roster);
    if (trial.condition !== "market") {
      assert.deepEqual(trial.market_events, []);
      assert.deepEqual(trial.market_announcements, []);
    }
  }
  await stopPilot();
  for (const condition of ["forum", "solo"]) {
    const trial = current.pilot.trials.find(t => t.condition === condition);
    const graded = await grade(trial, 1, 0.75);
    assert.deepEqual([graded.credits_paid, graded.credits_earned, graded.reward], [0, 0, 0.75]);
  }

  const pair = [roster[0], roster[2]];
  await api("/experiment/pilot/roster", admin, { roster: [pair[0]] }, "PATCH", 400);
  await api("/experiment/pilot/roster", admin, { roster: [pair[0], { ...pair[1], task_id: pair[0].task_id }] }, "PATCH", 400);
  await api("/experiment/pilot/roster", admin, { roster: pair }, "PATCH");
  const pairedMarket = await openPilot("market", pair);
  const pairedTrial = (await api("/experiment", operator, undefined, "GET")).pilot.trials[0];
  assert.deepEqual(pairedTrial.runs.map(r => ({ task_id: r.problem_id, handle: r.handle })), pair);
  await tool(pairedMarket[0], "board_pilot_list_idea", { idea: "paired idea", price: 6 });
  await until(async () => (await api("/experiment", operator, undefined, "GET")).pilot.trials[0].bid_count === 1);
  await stopPilot();
  await api(`/experiment/operators/${id}/revoke`, admin, {});
  await api("/experiment/start", operator, {}, "POST", 401);
});
