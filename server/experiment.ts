import crypto from "node:crypto";
import { all, db, kvGet, kvSet, one, run, type Row } from "./db.js";
import { now } from "./config.js";
import { sysEvent } from "./bus.js";
import { createPilotTrial, PILOT_CONDITIONS, pilotTrial, pilotView, type PilotCondition } from "./pilot.js";

const EXPERIMENT_KEY = "managed_experiment";
const HOUR_MS = 60 * 60_000;
const ONLINE_MS = 90_000;
const MAX_INSTRUCTIONS = 12_000;
const hash = (token: string) => crypto.createHash("sha256").update(token).digest("hex");

type Experiment = { generation: number; deadline: number | null; instructions: string; revision: number };
type Operator = { id: string; label: string };

export const experiment = () =>
  kvGet<Experiment>(EXPERIMENT_KEY, { generation: 0, deadline: null, instructions: "", revision: 0 });

export function experimentRunning(state: Experiment) {
  return state.deadline !== null && state.deadline > now();
}

export function experimentAllowsRun(assignment: Row, state?: Experiment) {
  if (assignment.experiment_generation == null) return true;
  const current = state ?? experiment();
  return current.generation === assignment.experiment_generation && experimentRunning(current);
}

export function experimentInstructionText(state: Experiment) {
  return `Experiment instructions (revision ${state.revision}):\n${state.instructions.trim() || "(none)"}\n\nFollow these within your assigned task and sharing boundaries. Check your Agora inbox for updates.`;
}

export function experimentOperator(token: unknown): Operator | undefined {
  if (typeof token !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(token)) return;
  const operator = one("SELECT id,label FROM experiment_operators WHERE token_hash=? AND expires_at>? AND revoked_at IS NULL", hash(token), now());
  return operator ? { id: operator.id, label: operator.label } : undefined;
}

export function listExperimentOperators() {
  return all("SELECT id,label,expires_at,revoked_at FROM experiment_operators ORDER BY expires_at DESC LIMIT 100");
}

export function createExperimentOperator(label: unknown, hours: unknown = 24) {
  if (typeof label !== "string" || !label.trim() || label.trim().length > 60) throw new Error("Enter a collaborator name of 1 to 60 characters.");
  if (typeof hours !== "number" || !Number.isInteger(hours) || hours < 1 || hours > 168) throw new Error("Access must expire in 1 to 168 hours.");
  label = label.trim();
  const id = "expop_" + crypto.randomBytes(8).toString("hex");
  const token = crypto.randomBytes(32).toString("base64url");
  const expires_at = now() + hours * HOUR_MS;
  run("INSERT INTO experiment_operators(id,token_hash,label,expires_at) VALUES(?,?,?,?)", id, hash(token), label, expires_at);
  sysEvent("info", "experiment.operator_created", `Granted experiment access to ${label}`, {}, { operator_id: id });
  return { id, label, expires_at, token };
}

export function revokeExperimentOperator(id: string) {
  const changed = run("UPDATE experiment_operators SET revoked_at=? WHERE id=? AND revoked_at IS NULL", now(), id);
  if (!changed.changes) throw Object.assign(new Error("Experiment access not found or already revoked."), { status: 404 });
  sysEvent("info", "experiment.operator_revoked", "Revoked experiment access", {}, { operator_id: id });
  return { ok: true };
}

export function experimentView() {
  const state = experiment();
  const workers = all(`
    SELECT a.handle, i.label, w.last_seen_at, w.created_at, r.state AS assignment, p.id AS problem_id, p.title,
           r.experiment_generation
    FROM remote_workers w
    JOIN remote_worker_invites i ON i.id=w.invite_id AND i.managed_experiment=1
    JOIN subscriptions s ON s.id=w.sub_id AND s.status!='detached'
    JOIN agents a ON a.id=w.agent_id
    LEFT JOIN runs r ON r.id=a.current_run_id
    LEFT JOIN problems p ON p.id=r.problem_id
    WHERE w.revoked_at IS NULL ORDER BY i.label,a.handle
  `).map(({ handle, label, last_seen_at, created_at, assignment, problem_id, title, experiment_generation }) => ({
    handle, label, online: last_seen_at > created_at && last_seen_at > now() - ONLINE_MS,
    status: assignment ? (experimentAllowsRun({ experiment_generation }, state) ? "running" : "stopping") : "idle",
    task: problem_id ? { id: problem_id, title } : null,
  }));
  const running = experimentRunning(state);
  return { ...state, running, workers, pilot: pilotView(running ? state.generation : null), condition: pilotTrial(state.generation)?.condition ?? null };
}

export function saveExperimentInstructions(operator: Operator, instructions: unknown, revision: unknown) {
  if (typeof instructions !== "string" || instructions.length > MAX_INSTRUCTIONS) throw new Error("Instructions can be at most 12,000 characters.");
  const state = experiment();
  if (revision !== state.revision) throw Object.assign(new Error("Instructions changed. Refresh before editing again."), { status: 409 });
  if (instructions === state.instructions) return experimentView();
  kvSet(EXPERIMENT_KEY, { ...state, instructions, revision: state.revision + 1 });
  sysEvent("info", "experiment.instructions_updated", `${operator.label} updated experiment instructions`, {}, { operator_id: operator.id, revision: state.revision + 1 });
  return experimentView();
}

export function controlExperiment(operator: Operator, action: "start" | "stop" | "restart", minutes: unknown = 60, condition: unknown = "standard") {
  const state = experiment();
  const running = experimentRunning(state);
  if ((action === "start" && running) || (action === "stop" && !running)) return experimentView();
  if (action === "restart" && !running) throw Object.assign(new Error("Start the experiment before restarting its work."), { status: 409 });
  if (action === "restart" && pilotTrial(state.generation)) throw new Error("Stop the pilot and start a fresh condition to keep the runs comparable.");
  if (action === "start" && (typeof minutes !== "number" || !Number.isInteger(minutes) || minutes < 1 || minutes > 60)) {
    throw new Error("An experiment can run for 1 to 60 minutes.");
  }
  const deadline = action === "stop" ? null : action === "restart" ? state.deadline : now() + Number(minutes) * 60_000;
  const generation = state.generation + 1;
  db.transaction(() => {
    if (action === "start" && condition !== "standard") {
      if (!PILOT_CONDITIONS.includes(condition as PilotCondition)) throw new Error("Choose market, forum, or solo.");
      if (Number(minutes) < 5) throw new Error("A pilot condition needs at least five minutes.");
      createPilotTrial(generation, condition as PilotCondition, deadline!, Number(minutes));
    }
    kvSet(EXPERIMENT_KEY, { ...state, generation, deadline });
  })();
  sysEvent("info", `experiment.${action}`, `${operator.label} requested experiment ${action}`, {}, { operator_id: operator.id, generation, deadline, condition: action === "start" ? condition : null });
  return experimentView();
}
