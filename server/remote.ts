import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { all, one, run, type Row } from "./db.js";
import { emit, sysEvent } from "./bus.js";
import { DEFAULTS, PUBLIC_TASK_ASSETS_DIR, RUNS_DIR, now } from "./config.js";
import { acquireLease, pickTask, releaseLeases, renewLease, researchForReview, systemPost, type Task } from "./board.js";
import { attemptPrompt, problemBlock, researchReviewPrompt, reviewPrompt } from "./prompts.js";
import { normalize } from "./runner/events.js";
import { agentView, runView } from "./runner/supervisor.js";
import { experiment, experimentAllowsRun, experimentInstructionText, experimentRunning } from "./experiment.js";
import { claimPilotBid, pilotInstructions, pilotSlots, pilotTrial, recordPilotReady, settlePilotBid } from "./pilot.js";

const FINAL = new Set(["completed", "failed", "interrupted", "timeout", "killed"]);
const WORKER_SILENCE_MS = 90_000;
const hash = (token: string) => crypto.createHash("sha256").update(token).digest("hex");
const REMOTE_SHARING_BOUNDARY = `
You are working on a collaborator-managed remote machine. The group board is intentionally visible to the other workers assigned to this related-task group. Share concise findings, hypotheses, and reproducible high-level conclusions only. Never post source code, credentials, tokens, private file contents, raw logs, or local filesystem paths to Agora. Do not attempt to access work outside your assignment or its explicit group context.
`;

type RemoteContext = { worker: Row; agent: Row; subscription: Row };

function remoteHandle() {
  for (let i = 0; i < 100; i++) {
    const handle = `REMOTE-${Math.floor(10000 + Math.random() * 90000)}`;
    if (!one("SELECT id FROM agents WHERE handle=?", handle)) return handle;
  }
  return `REMOTE-${crypto.randomBytes(4).readUInt32BE(0)}`;
}

function emitAgent(id: string) {
  const agent = one("SELECT * FROM agents WHERE id=?", id);
  if (agent) emit("agent", agentView(agent));
}

function emitRun(id: string) {
  const current = one("SELECT * FROM runs WHERE id=?", id);
  if (current) emit("run", runView(current));
}

function remoteInvite(token: string, requireUnclaimed = false) {
  const invite = one("SELECT * FROM remote_worker_invites WHERE token_hash=?", hash(token));
  if (!invite || invite.revoked_at) throw Object.assign(new Error("remote-worker invitation is invalid or revoked"), { status: 401 });
  if (!invite.worker_id && Number(invite.expires_at) <= now()) throw Object.assign(new Error("remote-worker invitation has expired"), { status: 401 });
  if (requireUnclaimed && invite.worker_id) throw new Error("this remote-worker invitation has already been used");
  return invite;
}

/**
 * A one-time enrollment token may download the small worker launcher before it
 * is claimed. The endpoint never returns hub state, task data, or credentials.
 */
export function validateRemoteEnrollment(token: string) {
  remoteInvite(token, true);
}

export function remoteWorkerContext(token: string): RemoteContext {
  const worker = one(`SELECT w.*,i.managed_experiment FROM remote_workers w
    JOIN remote_worker_invites i ON i.id=w.invite_id
    WHERE w.token_hash=? AND w.revoked_at IS NULL`, hash(token));
  if (!worker) throw Object.assign(new Error("unknown remote worker"), { status: 401 });
  const agent = one("SELECT * FROM agents WHERE id=?", worker.agent_id);
  const subscription = one("SELECT * FROM subscriptions WHERE id=?", worker.sub_id);
  if (!agent || !subscription || subscription.status === "detached") throw Object.assign(new Error("remote worker is no longer active"), { status: 401 });
  return { worker, agent, subscription };
}

/** Return only the reviewed public kit for this worker's current task. */
export function remoteTaskAsset(ctx: RemoteContext, problemId: number) {
  const current = ctx.agent.current_run_id ? one("SELECT * FROM runs WHERE id=?", ctx.agent.current_run_id) : undefined;
  if (!current || FINAL.has(current.state) || Number(current.problem_id) !== problemId || !experimentAllowsRun(current)) {
    throw Object.assign(new Error("remote workers can download assets only for their active task"), { status: 403 });
  }
  if (!PUBLIC_TASK_ASSETS_DIR) throw Object.assign(new Error("no public task kit is configured"), { status: 404 });
  const problem = one("SELECT slug FROM problems WHERE id=?", problemId);
  if (!problem) throw Object.assign(new Error("task does not exist"), { status: 404 });
  const root = path.resolve(PUBLIC_TASK_ASSETS_DIR);
  const file = path.resolve(root, `${String(problem.slug)}.tar.gz`);
  if (!file.startsWith(root + path.sep) || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    throw Object.assign(new Error("no public task kit is available for this task"), { status: 404 });
  }
  return { file, filename: path.basename(file) };
}

export function createRemoteInvite(input: { label: string; model?: string; effort?: string; expiresHours?: number; managed?: boolean }) {
  const label = input.label.trim().slice(0, 60);
  if (!label) throw new Error("a remote-worker invitation needs a label");
  const rawHours = Number(input.expiresHours ?? 72);
  const hours = Number.isFinite(rawHours) ? Math.max(1, Math.min(24 * 30, rawHours)) : 72;
  const token = crypto.randomBytes(32).toString("base64url");
  const id = "rinvite_" + crypto.randomBytes(6).toString("hex");
  const createdAt = now();
  const model = String(input.model ?? DEFAULTS.model);
  const effort = String(input.effort ?? DEFAULTS.effort);
  run(
    "INSERT INTO remote_worker_invites(id,token_hash,label,model,effort,created_at,expires_at,managed_experiment) VALUES(?,?,?,?,?,?,?,?)",
    id, hash(token), label, model, effort, createdAt, createdAt + hours * 60 * 60_000, input.managed ? 1 : 0,
  );
  sysEvent("info", "remote_invite.created", `Created remote-worker invitation \"${label}\"`, {}, { invite_id: id });
  return { id, label, model, effort, expires_at: createdAt + hours * 60 * 60_000, token };
}

export function listRemoteInvites() {
  return all("SELECT id,label,model,effort,created_at,expires_at,claimed_at,worker_id,revoked_at,managed_experiment FROM remote_worker_invites ORDER BY created_at DESC LIMIT 100")
    .map((row) => ({ ...row, claimed: !!row.worker_id }));
}

export function enrollRemoteWorker(enrollmentToken: string, name: string | null, managed: boolean) {
  const invite = remoteInvite(enrollmentToken, true);
  if (Boolean(invite.managed_experiment) !== managed) {
    throw new Error(invite.managed_experiment
      ? "This invitation requires the current launcher and explicit enrollment with --managed."
      : "This invitation is for an independent worker. Enroll without --managed.");
  }
  const claimed = run("UPDATE remote_worker_invites SET claimed_at=? WHERE id=? AND claimed_at IS NULL AND worker_id IS NULL AND revoked_at IS NULL", now(), invite.id);
  if (!claimed.changes) throw new Error("this remote-worker invitation is already being used");
  try {
    const workerId = "rworker_" + crypto.randomBytes(6).toString("hex");
    const subId = "sub_remote_" + crypto.randomBytes(5).toString("hex");
    const agentId = "agt_remote_" + crypto.randomBytes(5).toString("hex");
    const workerToken = crypto.randomBytes(32).toString("base64url");
    const createdAt = now();
    run(
      `INSERT INTO subscriptions(id,label,owner,source,home,status,agents_target,model,effort,reserve_pct,manage_token,created_at)
       VALUES(?,?,?,?,?,?,?,?,?,?,?,?)`,
      subId, invite.label, null, "remote", `remote://${workerId}`, "active", 1, invite.model, invite.effort, 100, null, createdAt,
    );
    run("INSERT INTO agents(id,handle,sub_id,slot,status,status_detail,created_at,last_active_at) VALUES(?,?,?,?,?,?,?,?)",
      agentId, remoteHandle(), subId, 0, "idle", "remote worker connected", createdAt, createdAt);
    run("INSERT INTO remote_workers(id,invite_id,token_hash,agent_id,sub_id,name,created_at,last_seen_at) VALUES(?,?,?,?,?,?,?,?)",
      workerId, invite.id, hash(workerToken), agentId, subId, name?.trim().slice(0, 80) || null, createdAt, createdAt);
    run("UPDATE remote_worker_invites SET worker_id=? WHERE id=?", workerId, invite.id);
    const agent = one("SELECT * FROM agents WHERE id=?", agentId)!;
    emit("agent", agentView(agent));
    sysEvent("ok", "remote_worker.enrolled", `${agent.handle} enrolled from remote worker \"${invite.label}\"`, { agent_id: agentId, sub_id: subId }, { worker_id: workerId, invite_id: invite.id });
    return { worker_id: workerId, worker_token: workerToken, agent_handle: agent.handle, model: invite.model, effort: invite.effort, managed };
  } catch (error) {
    run("UPDATE remote_worker_invites SET claimed_at=NULL WHERE id=? AND worker_id IS NULL", invite.id);
    throw error;
  }
}

function promptForRun(agent: Row, row: Row) {
  const problem = one("SELECT * FROM problems WHERE id=?", row.problem_id)!;
  if (row.kind === "research_review") return REMOTE_SHARING_BOUNDARY + researchReviewPrompt({ handle: agent.handle, research: researchForReview(row.research_id) });
  if (row.kind === "review") {
    const submission = one("SELECT * FROM submissions WHERE id=?", row.submission_id)!;
    const author = one("SELECT handle FROM agents WHERE id=?", submission.agent_id)!.handle;
    return REMOTE_SHARING_BOUNDARY + reviewPrompt({ handle: agent.handle, problem, submission, author });
  }
  const relatedAgents = problem.group_id
    ? all("SELECT DISTINCT a.handle FROM leases l JOIN agents a ON a.id=l.agent_id JOIN problems other ON other.id=l.problem_id WHERE other.group_id=? AND l.released_at IS NULL AND l.agent_id!=?", problem.group_id, agent.id).map((x) => x.handle)
    : [];
  return REMOTE_SHARING_BOUNDARY + attemptPrompt({ handle: agent.handle, problem, role: row.role === "related" ? "related" : "lead", relatedAgents, reason: row.reason ?? "" });
}

function createRemoteRun(agent: Row, subscription: Row, task: Task, generation: number | null) {
  const pilot = pilotTrial(generation);
  const id = "run_" + crypto.randomBytes(6).toString("hex");
  const token = crypto.randomBytes(24).toString("base64url");
  const dir = path.join(RUNS_DIR, id);
  fs.mkdirSync(dir, { recursive: true });
  const role = task.kind === "attempt" ? task.role : "reviewer";
  run(
    `INSERT INTO runs(id,agent_id,sub_id,kind,problem_id,submission_id,research_id,state,token,dir,started_at,model,effort,proc,role,reason,last_event_at,experiment_generation)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    id, agent.id, subscription.id, task.kind, task.problem_id, task.kind === "review" ? task.submission_id : null,
    task.kind === "research_review" ? task.research_id : null, "running", token, dir, now(), subscription.model, subscription.effort, "remote", role, task.reason, now(), generation,
  );
  if (!pilot && task.kind !== "research_review") acquireLease(agent.id, id, task.problem_id, task.kind, role);
  run("UPDATE agents SET current_run_id=?, runs=runs+1, status='running', status_detail=?, last_active_at=? WHERE id=?",
    id, task.kind === "research_review" ? `reviewing R${task.research_id}` : task.kind === "review" ? `reviewing S${task.submission_id}` : `working #${task.problem_id}`, now(), agent.id);
  const problem = one("SELECT id,title FROM problems WHERE id=?", task.problem_id)!;
  const message = task.kind === "research_review"
    ? `@${agent.handle} is independently reviewing research R${task.research_id} submitted from #${problem.id} (${problem.title}).`
    : task.kind === "review"
      ? `@${agent.handle} is reviewing S${task.submission_id} on #${problem.id} (${problem.title}).`
      : task.role === "related"
        ? `@${agent.handle} picked up distinct task #${problem.id} (${problem.title}) in a related-task group.`
        : `@${agent.handle} picked up #${problem.id} (${problem.title}): ${task.reason}.`;
  if (!pilot) systemPost("coordination", task.kind === "attempt" ? "claim" : "review", message, null, { problem_id: problem.id, run_id: id, agent: agent.handle, role, remote: true });
  sysEvent("info", "remote_run.started", `${agent.handle} started ${task.kind} on #${problem.id}`, { agent_id: agent.id, sub_id: subscription.id, run_id: id, problem_id: problem.id });
  emitAgent(agent.id); emitRun(id);
  return one("SELECT * FROM runs WHERE id=?", id)!;
}

function touch(ctx: RemoteContext, detail?: string) {
  run("UPDATE remote_workers SET last_seen_at=? WHERE id=?", now(), ctx.worker.id);
  run("UPDATE agents SET last_active_at=?, status=CASE WHEN current_run_id IS NULL THEN 'idle' ELSE status END, status_detail=coalesce(?,status_detail) WHERE id=?", now(), detail ?? null, ctx.agent.id);
  renewLease(ctx.agent.current_run_id ?? "");
  emitAgent(ctx.agent.id);
}

export function remoteNext(ctx: RemoteContext, pilotOptIn = false) {
  touch(ctx);
  if (ctx.worker.managed_experiment) recordPilotReady(ctx.worker.id, pilotOptIn);
  const latestAgent = one("SELECT * FROM agents WHERE id=?", ctx.agent.id)!;
  const state = ctx.worker.managed_experiment ? experiment() : null;
  const pilot = pilotTrial(state?.generation);
  if (latestAgent.current_run_id) {
    const current = one("SELECT * FROM runs WHERE id=?", latestAgent.current_run_id);
    if (current && !FINAL.has(current.state)) {
      if (state && !experimentAllowsRun(current, state)) {
        // The launcher only asks for another assignment after its local child exits.
        finishRemoteRun(ctx, current.id, null);
      } else {
        if (!!pilot !== pilotOptIn) return { kind: "wait", wait_ms: 5_000, reason: "launcher mode does not match the current assignment" };
        if (workerPaused(ctx, latestAgent)) return { kind: "wait", wait_ms: 15_000, reason: "worker is paused or disabled" };
        return { kind: "assignment", resumed: true, ...remoteAssignment(latestAgent, current) };
      }
    }
    run("UPDATE agents SET current_run_id=NULL WHERE id=?", latestAgent.id);
  }
  if (workerPaused(ctx, latestAgent)) return { kind: "wait", wait_ms: 15_000, reason: "worker is paused or disabled" };
  if (state && !experimentRunning(state)) return { kind: "wait", wait_ms: 5_000, reason: "experiment is stopped" };
  if (pilotOptIn && !pilot) return { kind: "wait", wait_ms: 5_000, reason: "waiting for a comparison pilot" };
  if (state && one("SELECT id FROM runs WHERE agent_id=? AND experiment_generation=? LIMIT 1", latestAgent.id, state.generation)) {
    return { kind: "wait", wait_ms: 5_000, reason: "assignment finished for this experiment start" };
  }
  const slot = pilot ? pilotSlots(pilot).find(s => s.agent_id === latestAgent.id) : undefined;
  if (pilot && (!pilotOptIn || !slot)) return { kind: "wait", wait_ms: 5_000, reason: "worker is outside this pilot roster" };
  if (slot && (slot.model !== ctx.subscription.model || slot.effort !== ctx.subscription.effort)) {
    return { kind: "wait", wait_ms: 5_000, reason: "restore the pilot model settings" };
  }
  const task: Task | null = slot
    ? { kind: "attempt", problem_id: slot.task_id, role: "lead", related_handles: [], reason: "fixed pilot assignment" }
    : (state ? retryExperimentTask(latestAgent.id) : null) ?? pickTask(latestAgent.id);
  if (!task) return { kind: "wait", wait_ms: state ? 5_000 : 20_000, reason: "no task available" };
  const assignment = createRemoteRun(latestAgent, ctx.subscription, task, state?.generation ?? null);
  return { kind: "assignment", resumed: false, ...remoteAssignment(latestAgent, assignment) };
}

function workerPaused(ctx: RemoteContext, agent: Row) {
  return !agent.enabled || agent.paused || ctx.subscription.status !== "active";
}

function retryExperimentTask(agentId: string): Task | null {
  const last = one(`SELECT kind,state,problem_id FROM runs WHERE agent_id=? AND experiment_generation IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM pilot_trials pt WHERE pt.generation=runs.experiment_generation)
    ORDER BY started_at DESC LIMIT 1`, agentId);
  if (last?.kind !== "attempt" || !["failed", "interrupted"].includes(last.state)) return null;
  const available = one(`SELECT id FROM problems p WHERE p.id=? AND p.state IN ('open','explored','partial')
    AND NOT EXISTS (SELECT 1 FROM leases WHERE problem_id=p.id AND released_at IS NULL)`, last.problem_id);
  return available ? { kind: "attempt", problem_id: available.id, role: "lead", related_handles: [], reason: "retry prior experiment task" } : null;
}

function remoteAssignment(agent: Row, assignment: Row) {
  const state = assignment.experiment_generation == null ? null : experiment();
  const pilot = pilotTrial(assignment.experiment_generation);
  let prompt: string;
  if (pilot) {
    const assigned = one("SELECT * FROM problems WHERE id=?", assignment.problem_id)!;
    const otherBriefs = pilotSlots(pilot)
      .filter(slot => slot.task_id !== assigned.id)
      .map(slot => {
        const task = one("SELECT id,title,statement FROM problems WHERE id=?", slot.task_id)!;
        return `### Task #${task.id} (${task.title})\n${task.statement}`;
      });
    prompt = [
      `Solve only Task #${assigned.id}, your assigned task. Work for up to ${pilot.duration_minutes} minutes and reserve time to submit.`,
      problemBlock(assigned),
      "## Other tasks in this trial\nThese public briefs are for context only.",
      ...otherBriefs,
      pilotInstructions(pilot),
    ].join("\n\n");
  } else {
    prompt = promptForRun(agent, assignment);
    if (state) prompt += `\n\n${experimentInstructionText(state)}`;
  }
  return {
    run_id: assignment.id, run_token: assignment.token, problem_id: assignment.problem_id, model: assignment.model, effort: assignment.effort,
    prompt,
    resume_thread: assignment.thread_id ?? null,
    ...(state ? { remaining_ms: Math.max(0, (state.deadline ?? 0) - now()) } : {}),
    ...(pilot ? { pilot: pilot.condition } : {}),
  };
}

export function remoteHeartbeat(ctx: RemoteContext, detail?: string, pilotOptIn = false) {
  touch(ctx, detail?.slice(0, 160));
  if (ctx.worker.managed_experiment) {
    recordPilotReady(ctx.worker.id, pilotOptIn);
    const a = one("SELECT * FROM agents WHERE id=?", ctx.agent.id)!;
    const active = a.current_run_id ? one("SELECT * FROM runs WHERE id=?", a.current_run_id) : undefined;
    const active_run_id = active && !FINAL.has(active.state) && !workerPaused(ctx, a) && experimentAllowsRun(active) ? active.id : null;
    return { ok: true, now: now(), active_run_id };
  }
  return { ok: true, now: now() };
}

export function remotePilotBid(ctx: RemoteContext, input?: Row) {
  const a = one("SELECT * FROM agents WHERE id=?", ctx.agent.id)!;
  const assignment = a.current_run_id ? one("SELECT * FROM runs WHERE id=?", a.current_run_id) : undefined;
  const pilot = pilotTrial(assignment?.experiment_generation);
  if (!assignment || pilot?.condition !== "market" || FINAL.has(assignment.state) || workerPaused(ctx, a)
      || !experimentAllowsRun(assignment) || !pilotSlots(pilot).some(slot => slot.agent_id === a.id)) {
    throw Object.assign(new Error("No authorized market assignment."), { status: 403 });
  }
  return input ? settlePilotBid(pilot, assignment, input) : { job: claimPilotBid(pilot, assignment) };
}

export function remoteEvent(ctx: RemoteContext, runId: string, line: string) {
  if (line.length > 512_000) throw new Error("remote event is too large");
  const current = one("SELECT * FROM runs WHERE id=? AND agent_id=?", runId, ctx.agent.id);
  if (!current || FINAL.has(current.state)) throw new Error("run is not active for this worker");
  const event = normalize(line);
  if (!event) return { ok: true };
  const ts = now();
  // Remote machines keep Codex transcripts, shell commands, and workspace output local.
  // The hub receives only the opaque local session id needed to resume after a launcher restart.
  if (event.kind !== "thread") return { ok: true, ignored: true };
  if (!current.thread_id && event.data.thread_id) run("UPDATE runs SET thread_id=? WHERE id=?", String(event.data.thread_id), runId);
  run("UPDATE runs SET last_event_at=? WHERE id=?", ts, runId);
  touch(ctx);
  emitRun(runId);
  return { ok: true };
}

function finishRemoteRun(ctx: RemoteContext, runId: string, note: string | null) {
  const current = one("SELECT * FROM runs WHERE id=? AND agent_id=?", runId, ctx.agent.id);
  if (!current) throw new Error("run does not belong to this worker");
  if (FINAL.has(current.state)) return { ok: true, already_finished: true };
  const pilot = pilotTrial(current.experiment_generation);
  const submission = pilot ? one("SELECT outcome,summary FROM pilot_results WHERE run_id=?", runId) : one("SELECT outcome,summary FROM submissions WHERE run_id=?", runId);
  const review = one("SELECT verdict FROM reviews WHERE run_id=?", runId);
  const researchReview = one("SELECT verdict FROM research_reviews WHERE run_id=?", runId);
  const outcome = submission?.outcome ?? (review ? `review:${review.verdict}` : researchReview ? `research_review:${researchReview.verdict}` : null);
  const interrupted = !experimentAllowsRun(current);
  const state = outcome ? "completed" : interrupted ? "interrupted" : "failed";
  const endNote = outcome ? null : interrupted ? "experiment stopped, restarted, or reached its time limit" : (note ?? "remote worker ended without filing a result");
  run("UPDATE runs SET state=?,proc='done',ended_at=?,outcome=?,summary=?,end_reason=?,error=? WHERE id=?",
    state, now(), outcome, submission?.summary ?? null, endNote, endNote, runId);
  releaseLeases(runId, state);
  run("UPDATE agents SET current_run_id=NULL,status='idle',status_detail=?,last_active_at=? WHERE id=?", `finished ${outcome ?? state}`, now(), ctx.agent.id);
  if (!outcome && !pilot) systemPost("coordination", "handoff", `@${ctx.agent.handle}'s remote session on #${current.problem_id} ended (${endNote}). The task is free for pickup.`, null, { run_id: runId, problem_id: current.problem_id, remote: true });
  sysEvent(state === "completed" ? "ok" : "warn", `remote_run.${state}`, `${ctx.agent.handle} ${state} #${current.problem_id}${outcome ? ` → ${outcome}` : ""}`, { agent_id: ctx.agent.id, sub_id: ctx.subscription.id, run_id: runId, problem_id: current.problem_id });
  emitAgent(ctx.agent.id); emitRun(runId);
  return { ok: true, state, outcome };
}

export function remoteFinished(ctx: RemoteContext, runId: string, exitCode: number | null, signal: string | null, usage?: Row) {
  touch(ctx);
  const assignment = one("SELECT experiment_generation FROM runs WHERE id=? AND agent_id=?", runId, ctx.agent.id);
  if (pilotTrial(assignment?.experiment_generation) && usage) {
    const fields = ["input_tokens", "output_tokens", "reasoning_output_tokens", "cached_input_tokens"];
    if (fields.every(key => Number.isSafeInteger(usage[key]) && usage[key] >= 0)) {
      run("UPDATE runs SET tokens_in=?,tokens_out=?,tokens_reasoning=?,tokens_cached=? WHERE id=?", ...fields.map(key => usage[key]), runId);
    }
  }
  return finishRemoteRun(ctx, runId, exitCode === 0 ? null : `local Codex exited${signal ? ` with ${signal}` : ` with code ${exitCode ?? "unknown"}`}`);
}

export function expireRemoteWorkers() {
  const cutoff = now() - WORKER_SILENCE_MS;
  for (const worker of all("SELECT rw.*,a.current_run_id,a.handle FROM remote_workers rw JOIN agents a ON a.id=rw.agent_id WHERE rw.revoked_at IS NULL AND rw.last_seen_at<?", cutoff)) {
    const current = worker.current_run_id ? one("SELECT * FROM runs WHERE id=?", worker.current_run_id) : undefined;
    if (current && !FINAL.has(current.state)) {
      run("UPDATE runs SET state='interrupted',proc='done',ended_at=?,end_reason=?,error=? WHERE id=?", now(), "remote worker disconnected", "remote worker disconnected", current.id);
      releaseLeases(current.id, "interrupted");
      systemPost("coordination", "handoff", `@${worker.handle}'s remote worker disconnected. Its task is free for pickup.`, null, { run_id: current.id, problem_id: current.problem_id, remote: true });
      emitRun(current.id);
    }
    run("UPDATE agents SET current_run_id=NULL,status='waiting',status_detail=? WHERE id=?", "remote worker disconnected", worker.agent_id);
    emitAgent(worker.agent_id);
  }
}

export function revokeRemoteInvite(id: string) {
  const invite = one("SELECT * FROM remote_worker_invites WHERE id=?", id);
  if (!invite || invite.revoked_at) throw new Error("remote-worker invitation not found or already revoked");
  run("UPDATE remote_worker_invites SET revoked_at=? WHERE id=?", now(), id);
  if (invite.worker_id) {
    const worker = one("SELECT * FROM remote_workers WHERE id=?", invite.worker_id);
    if (worker) {
      run("UPDATE remote_workers SET revoked_at=? WHERE id=?", now(), worker.id);
      run("UPDATE subscriptions SET status='detached',agents_target=0 WHERE id=?", worker.sub_id);
      const agent = one("SELECT * FROM agents WHERE id=?", worker.agent_id);
      if (agent?.current_run_id) {
        const current = one("SELECT * FROM runs WHERE id=?", agent.current_run_id);
        if (current && !FINAL.has(current.state)) { run("UPDATE runs SET state='interrupted',proc='done',ended_at=?,end_reason=? WHERE id=?", now(), "remote worker revoked", current.id); releaseLeases(current.id, "interrupted"); emitRun(current.id); }
      }
      run("UPDATE agents SET current_run_id=NULL,enabled=0,status='retired',status_detail='remote worker revoked' WHERE id=?", worker.agent_id);
      emitAgent(worker.agent_id);
    }
  }
  sysEvent("warn", "remote_invite.revoked", `Revoked remote-worker invitation ${id}`, {}, { invite_id: id });
  return { ok: true };
}
