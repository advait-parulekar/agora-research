#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { addUsage, forkBid } from "./agora-pilot-bidder.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const BOARD_MCP = path.join(HERE, "agora-remote-board-mcp.mjs");
const DEFAULT_STATE = path.join(os.homedir(), ".config", "agora-remote-worker", "worker.json");
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function usage() {
  console.error(`Usage:
  agora-remote-worker enroll --hub https://agora.example --token ENROLLMENT_TOKEN [--name NAME] [--state FILE] [--managed]
  agora-remote-worker run [--state FILE] [--workspace DIRECTORY] [--once | --listen-minutes MINUTES] [--pilot]

The enrollment token is single-use. The worker stores only its own revocable worker token after enrollment.`);
}

function options(argv) {
  const values = new Map();
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const part = argv[i];
    if (!part.startsWith("--")) { positional.push(part); continue; }
    const key = part.slice(2);
    if (key === "once" || key === "managed" || key === "pilot") { values.set(key, true); continue; }
    const value = argv[++i];
    if (!value || value.startsWith("--")) throw new Error(`missing value for --${key}`);
    values.set(key, value);
  }
  return { command: positional[0], values };
}

function statePath(values) { return path.resolve(values.get("state") ?? DEFAULT_STATE); }
function normalizeHub(input) {
  const url = new URL(input);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost"].includes(url.hostname))) throw new Error("the hub URL must use HTTPS, except for localhost testing");
  url.pathname = url.pathname.replace(/\/$/, "");
  url.search = ""; url.hash = "";
  return url.toString().replace(/\/$/, "");
}
function writeState(file, state) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  fs.renameSync(tmp, file);
  fs.chmodSync(file, 0o600);
}
function readState(file) {
  try {
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!state.hub || !state.worker_token) throw new Error("required fields are missing");
    return { ...state, hub: normalizeHub(state.hub) };
  } catch (error) { throw new Error(`cannot read worker state at ${file}: ${error.message}`); }
}

async function request(hub, endpoint, tokenHeader, token, body, retries = 0, timeoutMs = 65_000) {
  const headers = { "content-type": "application/json", [tokenHeader]: token };
  let lastError = "";
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      const response = await fetch(`${hub}/api${endpoint}`, { method: "POST", headers, body: JSON.stringify(body ?? {}), signal: AbortSignal.timeout(timeoutMs) });
      const data = await response.json().catch(() => ({}));
      if (response.ok) return data;
      const err = new Error(data.error ?? response.statusText);
      err.status = response.status;
      throw err;
    } catch (error) {
      lastError = error.message ?? String(error);
      if (attempt === retries || (error.status && error.status < 500 && error.status !== 429)) throw error;
      await sleep(Math.min(15_000, 1000 * 2 ** attempt));
    }
  }
  throw new Error(lastError);
}

async function enroll(values) {
  const hubValue = values.get("hub");
  const enrollmentToken = values.get("token");
  if (!hubValue || !enrollmentToken) throw new Error("enroll requires --hub and --token");
  const hub = normalizeHub(hubValue);
  const file = statePath(values);
  if (fs.existsSync(file)) throw new Error(`worker state already exists at ${file}; use a separate --state path for another worker`);
  const managed = values.has("managed");
  const out = await request(hub, "/remote/enroll", "x-agora-enroll", enrollmentToken, { name: values.get("name") ?? os.hostname(), managed });
  if (managed && out.managed !== true) throw new Error("the hub does not support managed experiments");
  writeState(file, { hub, worker_token: out.worker_token, worker_id: out.worker_id, agent_handle: out.agent_handle, managed, enrolled_at: new Date().toISOString() });
  console.log(`Enrolled ${out.agent_handle}. Worker state is stored at ${file}.`);
  console.log(`Start it with: agora-remote-worker run --state ${file} --workspace /path/to/workspace${managed ? " --listen-minutes 60" : ""}`);
}

async function stageTaskKit(state, assignment, workspace) {
  const problemId = Number(assignment.problem_id);
  if (!Number.isInteger(problemId) || problemId <= 0) return null;
  const assetDir = path.join(workspace, ".agora-task-assets", assignment.run_id);
  const marker = path.join(assetDir, "instruction.md");
  if (fs.existsSync(marker)) return assetDir;
  fs.mkdirSync(assetDir, { recursive: true, mode: 0o700 });
  const archive = path.join(os.tmpdir(), `agora-task-${assignment.run_id}-${crypto.randomBytes(4).toString("hex")}.tar.gz`);
  try {
    const response = await fetch(`${state.hub}/api/remote/assets/${problemId}`, {
      headers: { "x-agora-worker": state.worker_token }, signal: AbortSignal.timeout(65_000),
    });
    if (!response.ok) throw new Error(`task-kit download failed: ${response.status}`);
    fs.writeFileSync(archive, Buffer.from(await response.arrayBuffer()), { mode: 0o600 });
    await new Promise((resolve, reject) => {
      const child = spawn("tar", ["-xzf", archive, "-C", assetDir], { stdio: "ignore" });
      child.once("error", reject);
      child.once("exit", (code) => code === 0 ? resolve() : reject(new Error(`task-kit extraction exited with ${code}`)));
    });
    if (!fs.existsSync(marker)) throw new Error("task kit did not contain instruction.md");
    return assetDir;
  } finally {
    try { fs.unlinkSync(archive); } catch { /* archive was not written */ }
  }
}

function pilotPermissions(workspace, stateFile) {
  const pilotRoot = path.dirname(workspace);
  const siblings = fs.readdirSync(pilotRoot).filter(name => name !== path.basename(workspace));
  const codexHome = path.resolve(process.env.CODEX_HOME || path.join(os.homedir(), ".codex"));
  const filesystem = Object.fromEntries(siblings.map(name => [path.join(pilotRoot, name), "deny"]));
  filesystem[stateFile] = "deny";
  if (process.platform === "linux") {
    // Bubblewrap masks a denied directory as a unit, including helper aliases inside it.
    // Start from a restricted filesystem and explicitly allow the helper and its target.
    const executable = spawnSync("/bin/sh", ["-c", "command -v codex"], { encoding: "utf8", timeout: 5_000 });
    if (executable.status !== 0 || !executable.stdout.trim()) throw new Error("Codex is not on the worker's PATH.");
    const binary = fs.realpathSync(executable.stdout.trim());
    const npmScope = binary.match(/^(.*\/node_modules\/@openai)\//)?.[1];
    Object.assign(filesystem, {
      ":root": "deny",
      ":minimal": "read",
      [workspace]: "write",
      [path.join(codexHome, "tmp", "arg0-linux")]: "read",
      [npmScope ?? binary]: "read",
    });
  } else {
    filesystem[codexHome] = "deny";
  }
  const entries = Object.entries(filesystem).map(([file, access]) => `${JSON.stringify(file)}=${JSON.stringify(access)}`);
  return [
    "-c", 'default_permissions="agora_pilot"',
    "-c", 'permissions.agora_pilot.extends=":workspace"',
    "-c", 'permissions.agora_pilot.network.enabled=false',
    "-c", `permissions.agora_pilot.filesystem={${entries.join(",")}}`,
  ];
}

function codexArgs(assignment, workspace, stateFile) {
  const workerEnv = `{AGORA_URL="${assignment.hub}", AGORA_RUN_TOKEN="${assignment.run_token}"}`;
  const args = [
    "exec", "--json", "--skip-git-repo-check", "-C", workspace,
  ];
  args.push(...(assignment.pilot ? pilotPermissions(workspace, stateFile) : ["-s", "workspace-write"]));
  // An empty model or effort uses the worker owner's current Codex defaults.
  // This keeps remote workers compatible with subscriptions whose available
  // models differ from the hub operator's model list.
  if (assignment.model) args.push("-m", assignment.model);
  if (assignment.effort) args.push("-c", `model_reasoning_effort="${assignment.effort}"`);
  args.push(
    "-c", 'model_reasoning_summary="detailed"',
    "-c", assignment.pilot ? 'web_search="disabled"' : 'web_search="live"',
    "-c", `mcp_servers.agora.command="${process.execPath}"`,
    "-c", `mcp_servers.agora.args=["${BOARD_MCP}"]`,
    "-c", `mcp_servers.agora.env=${workerEnv}`,
    "-c", 'mcp_servers.agora.default_tools_approval_mode="approve"',
    "-c", "mcp_servers.agora.startup_timeout_sec=60",
    "-c", "mcp_servers.agora.tool_timeout_sec=300",
    "--disable", "apps", "--disable", "browser_use", "--disable", "browser_use_external", "--disable", "computer_use", "--disable", "in_app_browser", "--disable", "image_generation", "--disable", "plugins", "--disable", "remote_plugin", "--disable", "multi_agent", "--disable", "goals",
  );
  if (assignment.pilot) args.push("--ignore-user-config", "--disable", "hooks", "--disable", "multi_agent_v2", "--disable", "memories",
    "-c", 'approval_policy="never"');
  if (assignment.resume_thread) args.push("resume", assignment.resume_thread, "-");
  else args.push("-");
  return args;
}

async function runAssignment(state, assignment, workspace, setDetail, shutdown) {
  if (assignment.pilot) {
    if (!state.pilot || !/^run_[a-f0-9]{12}$/.test(assignment.run_id)) throw new Error("invalid pilot assignment");
    workspace = path.join(workspace, ".agora-pilot", assignment.run_id);
    fs.mkdirSync(workspace, { recursive: true, mode: 0o700 });
  }
  const basePrompt = assignment.resume_thread
    ? "[Agora supervisor] Resume your prior assignment from the saved Codex session. Read your inbox and the relevant board context, including any new experiment instructions, before continuing. Finish by filing the required submission or review."
    : assignment.prompt;
  let stopped = false;
  let child;
  let escalation;
  let deadline;
  let threadId;
  let bidding;
  const bidder = new AbortController();
  const usage = { input_tokens: 0, output_tokens: 0, reasoning_output_tokens: 0, cached_input_tokens: 0 };
  const sendSignal = (signal) => {
    if (!child?.pid) return;
    try {
      if (state.managed && process.platform !== "win32") process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch { /* the process already ended */ }
  };
  const stop = () => {
    if (stopped) return;
    stopped = true;
    bidder.abort();
    sendSignal("SIGTERM");
    if (state.managed && child) escalation = setTimeout(() => sendSignal("SIGKILL"), 5_000);
  };
  function checkAuthorization() {
    return request(state.hub, "/remote/heartbeat", "x-agora-worker", state.worker_token, { detail: `running ${assignment.run_id}`, pilot: state.pilot }, 0, 4_000)
      .then((status) => {
        if (status.active_run_id !== assignment.run_id) stop();
        if (!stopped && assignment.pilot === "market" && threadId && !bidding) {
          bidding = bidOnce(state, assignment, threadId, bidder.signal, usage).catch(() => {}).finally(() => { bidding = undefined; });
        }
      })
      .catch(() => stop());
  }
  const heartbeat = state.managed ? setInterval(() => void checkAuthorization(), 5_000) : undefined;
  let ended = { code: null, signal: null };
  const startedAt = Date.now();
  shutdown.addEventListener("abort", stop, { once: true });
  if (shutdown.aborted) stop();
  try {
    if (state.managed) {
      if (!Number.isFinite(assignment.remaining_ms) || assignment.remaining_ms <= 0) stop();
      else deadline = setTimeout(stop, Math.max(0, assignment.remaining_ms - (Date.now() - startedAt)));
      if (!stopped) await checkAuthorization();
    }
    if (!stopped) {
      const assetDir = await stageTaskKit(state, assignment, workspace);
      if (!stopped) {
        const prompt = assetDir
          ? `${basePrompt}\n\nA reviewed public task kit has been staged at ${assetDir}. Read its instruction.md before working. The kit contains only public practice material. Do not post its source code, private local paths, or file contents to the shared board.`
          : basePrompt;
        child = spawn("codex", codexArgs({ ...assignment, hub: state.hub }, workspace, state.file), {
          cwd: workspace, stdio: ["pipe", "pipe", "pipe"], detached: state.managed && process.platform !== "win32",
        });
        const childExit = new Promise((resolve, reject) => {
          child.once("error", reject);
          child.once("close", (code, signal) => resolve({ code, signal }));
        });
        child.stdin.on("error", () => {});
        child.stdin.end(prompt);
        child.stderr.on("data", (data) => process.stderr.write(data));
        ended = await watchCodexThread(state, assignment, child.stdout, childExit, (id) => { threadId = id; }, usage);
      }
    }
  } catch (error) {
    if (!stopped) console.error(`Assignment failed locally: ${error.message}`);
  } finally {
    clearInterval(heartbeat);
    clearTimeout(deadline);
    bidder.abort();
    await bidding;
    if (escalation) {
      clearTimeout(escalation);
      sendSignal("SIGKILL");
    }
    shutdown.removeEventListener("abort", stop);
    await acknowledgeAssignment(state, assignment.run_id, ended, shutdown, assignment.pilot ? usage : undefined);
    setDetail(stopped ? "stopped local Codex" : "finished local Codex");
  }
}

async function bidOnce(state, assignment, threadId, signal, usage) {
  const response = await request(state.hub, "/remote/pilot/bid/next", "x-agora-worker", state.worker_token, {}, 0, 4_000);
  if (!response.job || signal.aborted) return;
  const result = await forkBid(assignment, threadId, response.job, signal, usage);
  if (signal.aborted) return;
  await request(state.hub, "/remote/pilot/bid/finish", "x-agora-worker", state.worker_token,
    { listing_id: response.job.listing_id, ...result }, 1, 4_000);
}

async function acknowledgeAssignment(state, runId, ended, shutdown, usage) {
  const body = { run_id: runId, exit_code: ended.code, signal: ended.signal, usage };
  for (;;) {
    try {
      await request(state.hub, "/remote/finished", "x-agora-worker", state.worker_token, body, 1, 6_000);
      return;
    } catch (error) {
      if (!state.managed || shutdown.aborted || (error.status && error.status < 500 && error.status !== 429)) throw error;
      await sleep(5_000);
    }
  }
}

async function watchCodexThread(state, assignment, stdout, childExit, onThread, usage) {
  const sendLine = async (line) => {
    // Send only the opaque thread id used for local crash recovery.
    let event;
    try { event = JSON.parse(line); } catch { return; }
    if (event.type === "turn.completed") addUsage(usage, event.usage);
    if (event.type !== "thread.started" || typeof event.thread_id !== "string") return;
    const identity = JSON.stringify({ type: "thread.started", thread_id: event.thread_id });
    await request(state.hub, "/remote/event", "x-agora-worker", state.worker_token, { run_id: assignment.run_id, line: identity }, 0, 4_000);
    onThread(event.thread_id);
  };
  let chain = Promise.resolve();
  const stream = readline.createInterface({ input: stdout });
  stream.on("line", (line) => {
    chain = chain.then(() => sendLine(line)).catch((error) => console.error(`Could not send the local Codex thread id to Agora: ${error.message}`));
  });
  try { return await childExit; }
  finally { stream.close(); await chain; }
}

async function run(values) {
  const file = statePath(values);
  const state = readState(file);
  state.file = file;
  const workspace = path.resolve(values.get("workspace") ?? process.cwd());
  if (!fs.existsSync(workspace) || !fs.statSync(workspace).isDirectory()) throw new Error(`workspace does not exist: ${workspace}`);
  const minutes = Number(values.get("listen-minutes"));
  if (state.managed && (values.has("once") || !Number.isInteger(minutes) || minutes < 1 || minutes > 480)) {
    throw new Error("managed workers require --listen-minutes between 1 and 480. This is the time you allow the operator to dispatch work.");
  }
  if (!state.managed && values.has("listen-minutes")) throw new Error("--listen-minutes is for managed workers.");
  state.pilot = values.has("pilot");
  if (state.pilot) {
    if (!state.managed) throw new Error("--pilot requires an enrolled managed worker");
    delete process.env.OPENAI_API_KEY;
    const auth = spawnSync("codex", ["login", "status"], { encoding: "utf8", timeout: 10_000 });
    if (auth.status !== 0 || !/Logged in using ChatGPT/.test(`${auth.stdout}\n${auth.stderr}`)) {
      throw new Error("Sign in to this worker's ChatGPT subscription before enabling --pilot.");
    }
    const fork = spawnSync("codex", ["exec", "fork", "--help"], { encoding: "utf8", timeout: 10_000 });
    if (fork.status !== 0 || !fork.stdout.includes("--ephemeral")) throw new Error("Install Codex with ephemeral exec fork support.");
  }
  let detail = "starting";
  let active = false;
  const shutdown = new AbortController();
  const heartbeat = setInterval(() => {
    if (!shutdown.signal.aborted && !(state.managed && active)) {
      void request(state.hub, "/remote/heartbeat", "x-agora-worker", state.worker_token, { detail, pilot: state.pilot }, 0, 4_000).catch(() => {});
    }
  }, 15_000);
  heartbeat.unref();
  const close = () => { shutdown.abort(); clearInterval(heartbeat); };
  const localLimit = state.managed ? setTimeout(close, minutes * 60_000) : undefined;
  process.once("SIGINT", close); process.once("SIGTERM", close);
  console.log(`Remote worker ${state.agent_handle ?? state.worker_id} connected to ${state.hub}. Workspace: ${workspace}`);
  try {
    while (!shutdown.signal.aborted) {
      detail = "asking hub for work";
      let next;
      try {
        next = await request(state.hub, "/remote/next", "x-agora-worker", state.worker_token, { pilot: state.pilot }, state.managed ? 0 : 3, state.managed ? 4_000 : 65_000);
      } catch (error) {
        if (!state.managed || (error.status && error.status < 500 && error.status !== 429)) throw error;
        await sleep(5_000);
        continue;
      }
      if (next.kind === "wait") { detail = next.reason ?? "waiting for work"; if (values.get("once")) break; await sleep(Math.max(1000, Math.min(60_000, Number(next.wait_ms ?? 15_000)))); continue; }
      detail = `running ${next.run_id}`;
      active = true;
      try { await runAssignment(state, next, workspace, (value) => { detail = value; }, shutdown.signal); }
      finally { active = false; }
      if (values.get("once")) break;
    }
  } finally {
    close();
    clearTimeout(localLimit);
    process.removeListener("SIGINT", close); process.removeListener("SIGTERM", close);
  }
}

try {
  const { command, values } = options(process.argv.slice(2));
  if (command === "enroll") await enroll(values);
  else if (command === "run") await run(values);
  else { usage(); process.exitCode = 2; }
} catch (error) {
  console.error(`Agora remote worker: ${error.message ?? error}`);
  process.exitCode = 1;
}
