import { db, one, all, run, parse, kvGet, kvSet, type Row } from "./db.js";
import { emit, sysEvent } from "./bus.js";
import { DEFAULTS, now } from "./config.js";
import { redact, clampInt } from "./security.js";
import { getResearchPolicy, type ResearchPolicy } from "./research-policy.js";

export { redact };
export const CHANNELS = ["general", "coordination", "results", "reviews"] as const;
export const ALL_CHANNELS = ["general", "coordination", "results", "reviews", "problem", "dm"] as const;
export const POST_KINDS = [
  "plan", "idea", "lemma", "computation", "literature", "dead_end", "question", "answer",
  "note", "handoff", "result", "review", "research", "claim", "alert", "announcement", "message",
] as const;
export const OUTCOMES = ["solved", "disproved", "partial", "no_progress"] as const;
export const VERDICTS = ["accept", "needs_work", "reject"] as const;

const REVIEWS_NEEDED: Record<string, number> = { completed: 1, partial: 1 };

// ---------- helpers ----------

export function agentByHandle(handle: string) {
  return one("SELECT * FROM agents WHERE upper(handle)=upper(?)", handle.replace(/^@/, ""));
}

function extractMentions(body: string): string[] {
  const handles = new Set<string>();
  for (const m of body.matchAll(/@([A-Za-z]+-\d+)/g)) {
    const a = agentByHandle(m[1]);
    if (a) handles.add(a.id);
  }
  return [...handles];
}

export function postView(p: Row) {
  const agent = p.agent_id ? one("SELECT handle, sub_id FROM agents WHERE id=?", p.agent_id) : undefined;
  return {
    id: p.id, ts: p.ts, channel: p.channel, problem_id: p.problem_id, group_id: p.group_id, parent_id: p.parent_id,
    author_type: p.author_type, agent_id: p.agent_id, run_id: p.run_id,
    author: agent?.handle ?? p.author_name ?? "system",
    kind: p.kind, title: p.title, body: p.body,
    mentions: parse<string[]>(p.mentions, []).map((id) => one("SELECT handle FROM agents WHERE id=?", id)?.handle).filter(Boolean),
    to: p.to_agent_id ? one("SELECT handle FROM agents WHERE id=?", p.to_agent_id)?.handle : null,
    meta: parse(p.meta, {}),
  };
}

export function touchProblem(problemId: number) {
  run("UPDATE problems SET last_activity_at=? WHERE id=?", now(), problemId);
}

// ---------- posts ----------

export function createPost(input: {
  channel: string; problem_id?: number | null; parent_id?: number | null;
  author_type: "agent" | "human" | "system"; agent_id?: string | null; run_id?: string | null; author_name?: string | null;
  kind: string; title?: string | null; body: string; to_agent_id?: string | null; group_id?: string | null; meta?: unknown;
}) {
  const body = redact(input.body).slice(0, 60000);
  if (!body.trim()) throw new Error("post body cannot be empty");
  const title = input.title ? redact(input.title).slice(0, 200) : null;
  let channel = input.channel;
  let problemId = input.problem_id ?? null;
  let groupId = input.group_id ?? null;
  if (input.parent_id) {
    const parent = one("SELECT channel, problem_id, group_id FROM posts WHERE id=?", input.parent_id);
    if (!parent) throw new Error(`reply_to post ${input.parent_id} does not exist`);
    channel = parent.channel;
    problemId = parent.problem_id;
    groupId = parent.group_id;
  }
  if (!(ALL_CHANNELS as readonly string[]).includes(channel)) throw new Error(`invalid channel: ${channel}`);
  if (!(POST_KINDS as readonly string[]).includes(input.kind)) throw new Error(`invalid post kind: ${input.kind}`);
  if (channel === "problem" && !problemId) throw new Error("problem posts need a problem_id");
  if (channel === "group" && !groupId) throw new Error("group posts need a group_id");
  if (problemId && !one("SELECT id FROM problems WHERE id=?", problemId)) throw new Error(`problem ${problemId} does not exist`);
  if (groupId && !one("SELECT id FROM problems WHERE group_id=? LIMIT 1", groupId)) throw new Error(`task group ${groupId} does not exist`);
  const mentions = extractMentions(body);
  const ts = now();
  const r = run(
    `INSERT INTO posts(ts,channel,problem_id,parent_id,author_type,agent_id,run_id,author_name,kind,title,body,mentions,to_agent_id,group_id,meta)
     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ts, channel, problemId, input.parent_id ?? null, input.author_type, input.agent_id ?? null, input.run_id ?? null,
    input.author_name ?? null, input.kind, title, body, JSON.stringify(mentions), input.to_agent_id ?? null, groupId, JSON.stringify(input.meta ?? {}),
  );
  const id = Number(r.lastInsertRowid);
  if (problemId) {
    run("UPDATE problems SET posts=posts+1, last_activity_at=? WHERE id=?", ts, problemId);
  }
  if (input.agent_id) {
    run("UPDATE agents SET first_post_at=coalesce(first_post_at, ?), last_active_at=? WHERE id=?", ts, ts, input.agent_id);
  }
  const view = postView(one("SELECT * FROM posts WHERE id=?", id)!);
  emit("post", view);
  return view;
}

export function systemPost(channel: string, kind: string, body: string, problemId?: number | null, meta?: unknown) {
  return createPost({ channel, problem_id: problemId ?? null, author_type: "system", author_name: "agora", kind, body, meta });
}

// ---------- reads (who saw what: the raw material for the information-flow graph) ----------

export function recordRead(agentId: string, runId: string | null, target: string, postIds: number[]) {
  const ts = now();
  run("INSERT INTO reads(ts,agent_id,run_id,target,post_ids) VALUES(?,?,?,?,?)", ts, agentId, runId, target, JSON.stringify(postIds.slice(-300)));
  run("UPDATE agents SET first_seen_board_at=coalesce(first_seen_board_at, ?) WHERE id=?", ts, agentId);
  emit("read", { ts, agent_id: agentId, run_id: runId, target, count: postIds.length });
}

export function readThread(problemId: number, sinceId = 0, limit = 120) {
  const safeSince = clampInt(sinceId, 0, Number.MAX_SAFE_INTEGER, 0);
  const safeLimit = clampInt(limit, 1, 500, 120);
  const rows = all("SELECT * FROM posts WHERE problem_id=? AND channel='problem' AND id>? ORDER BY id DESC LIMIT ?", problemId, safeSince, safeLimit).reverse();
  return rows.map(postView);
}

/** Shared notes for distinct tasks that belong to the same evaluation group. */
export function readGroup(groupId: string, sinceId = 0, limit = 120) {
  return all("SELECT * FROM posts WHERE group_id=? AND channel='group' AND id>? ORDER BY id DESC LIMIT ?", groupId, sinceId, limit).reverse().map(postView);
}

export function readFeed(channel: string | null, limit = 40, sinceId = 0) {
  const safeSince = clampInt(sinceId, 0, Number.MAX_SAFE_INTEGER, 0);
  const safeLimit = clampInt(limit, 1, 200, 40);
  const rows = channel && channel !== "all"
    ? all("SELECT * FROM posts WHERE channel=? AND id>? ORDER BY id DESC LIMIT ?", channel, safeSince, safeLimit)
    : all("SELECT * FROM posts WHERE channel!='dm' AND id>? ORDER BY id DESC LIMIT ?", safeSince, safeLimit);
  return rows.reverse().map(postView);
}

export function searchPosts(query: string, limit = 20) {
  const safeLimit = clampInt(limit, 1, 200, 20);
  const terms = query
    .slice(0, 200)
    .replace(/["*^:(){}[\]+-]/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 20);
  if (!terms.length) return [];
  const q = terms.map((w) => `"${w}"`).join(" OR ");
  try {
    return all(
      `SELECT p.* FROM posts_fts f JOIN posts p ON p.id=f.rowid WHERE posts_fts MATCH ? ORDER BY rank LIMIT ?`, q, safeLimit,
    ).map(postView);
  } catch {
    return [];
  }
}

export function inbox(agentId: string) {
  const key = `inbox:${agentId}`;
  const cursor = kvGet<number>(key, 0);
  const current = one("SELECT l.problem_id, p.group_id FROM leases l JOIN problems p ON p.id=l.problem_id WHERE l.agent_id=? AND l.released_at IS NULL ORDER BY l.id DESC LIMIT 1", agentId);
  const args: unknown[] = [cursor, agentId, `%"${agentId}"%`, agentId, agentId];
  let threadClause = "";
  if (current) {
    threadClause = "OR (problem_id=? AND channel='problem')";
    args.push(Number(current.problem_id));
  }
  const groupClause = current?.group_id ? "OR (group_id=? AND channel='group')" : "";
  if (current?.group_id) args.push(current.group_id);
  const rows = all(
    `SELECT * FROM posts WHERE id>? AND (agent_id IS NULL OR agent_id!=?) AND (
        mentions LIKE ? OR to_agent_id=? OR parent_id IN (SELECT id FROM posts WHERE agent_id=?)
        ${threadClause}
        ${groupClause}
     ) ORDER BY id ASC LIMIT 60`,
    ...args,
  );
  const maxId = (one("SELECT max(id) m FROM posts") as Row).m ?? 0;
  kvSet(key, maxId);
  const me = one("SELECT handle FROM agents WHERE id=?", agentId)?.handle;
  // System notices about this agent's own actions are not news to it.
  return rows.filter((p) => !(p.author_type === "system" && parse<Row>(p.meta, {}).agent === me)).map(postView);
}

// ---------- problems ----------

export function problemView(p: Row, detail = false) {
  const leases = all(
    `SELECT l.*, a.handle FROM leases l JOIN agents a ON a.id=l.agent_id WHERE l.problem_id=? AND l.released_at IS NULL`, p.id,
  );
  const base = {
    id: p.id, slug: p.slug, title: p.title, domain: p.domain, domain_label: p.domain_label,
    group_id: p.group_id, group_label: p.group_label,
    atlas_status: p.atlas_status, openai_partial: !!p.openai_partial, state: p.state,
    attempts: p.attempts, posts: p.posts, last_activity_at: p.last_activity_at,
    active: leases.map((l) => ({ agent_id: l.agent_id, handle: l.handle, kind: l.kind, role: l.role, since: l.acquired_at })),
  };
  if (!detail) return base;
  const meta = parse<Row>(p.meta, {});
  return {
    ...base, statement: p.statement, question: p.question, why: p.why, family: p.family, group_context: p.group_context, atlas_note: p.atlas_note, ...meta,
    submissions: all("SELECT s.*, a.handle FROM submissions s JOIN agents a ON a.id=s.agent_id WHERE problem_id=? ORDER BY id DESC", p.id)
      .map((s) => ({ ...s, reviews: all("SELECT r.*, a.handle FROM reviews r JOIN agents a ON a.id=r.agent_id WHERE submission_id=? ORDER BY id", s.id) })),
    runs: all(`SELECT r.id, r.kind, r.state, r.outcome, r.started_at, r.ended_at, r.agent_id, a.handle FROM runs r JOIN agents a ON a.id=r.agent_id
               WHERE r.problem_id=? ORDER BY r.started_at DESC LIMIT 50`, p.id),
  };
}

export function recomputeProblemState(problemId: number) {
  const subs = all("SELECT outcome, review_state FROM submissions WHERE problem_id=?", problemId);
  const p = one("SELECT attempts FROM problems WHERE id=?", problemId);
  let state = (p?.attempts ?? 0) > 0 ? "explored" : "open";
  const decisive = subs.filter((s) => s.outcome === "completed");
  if (subs.some((s) => s.outcome === "partial" && s.review_state !== "rejected")) state = "partial";
  if (decisive.some((s) => s.review_state === "pending")) state = "claimed";
  if (decisive.some((s) => s.review_state === "contested")) state = "contested";
  if (decisive.some((s) => s.review_state === "accepted")) state = "verified";
  run("UPDATE problems SET state=? WHERE id=?", state, problemId);
  emit("problem", problemView(one("SELECT * FROM problems WHERE id=?", problemId)!));
  return state;
}

// ---------- leases ----------

export function openLeases(problemId?: number) {
  return problemId
    ? all("SELECT * FROM leases WHERE released_at IS NULL AND problem_id=?", problemId)
    : all("SELECT * FROM leases WHERE released_at IS NULL");
}

export function acquireLease(agentId: string, runId: string, problemId: number, kind: "attempt" | "review", role: string) {
  const ts = now();
  run(
    "INSERT INTO leases(problem_id,agent_id,run_id,kind,role,acquired_at,expires_at) VALUES(?,?,?,?,?,?,?)",
    problemId, agentId, runId, kind, role, ts, ts + DEFAULTS.leaseMin * 60_000,
  );
  if (kind === "attempt") run("UPDATE problems SET attempts=attempts+1, last_activity_at=? WHERE id=?", ts, problemId);
  recomputeProblemState(problemId);
}

export function renewLease(runId: string) {
  run("UPDATE leases SET expires_at=? WHERE run_id=? AND released_at IS NULL", now() + DEFAULTS.leaseMin * 60_000, runId);
}

export function releaseLeases(runId: string, reason: string) {
  const open = all("SELECT * FROM leases WHERE run_id=? AND released_at IS NULL", runId);
  run("UPDATE leases SET released_at=?, reason=? WHERE run_id=? AND released_at IS NULL", now(), reason, runId);
  for (const l of open) recomputeProblemState(l.problem_id);
  return open;
}

/** Leases whose agent went silent: free the problem so another agent can pick it up. */
export function expireLeases() {
  const stale = all("SELECT l.*, a.handle FROM leases l JOIN agents a ON a.id=l.agent_id WHERE l.released_at IS NULL AND l.expires_at < ?", now());
  for (const l of stale) {
    run("UPDATE leases SET released_at=?, reason='expired' WHERE id=?", now(), l.id);
    recomputeProblemState(l.problem_id);
    sysEvent("warn", "lease.expired", `${l.handle} went quiet on #${l.problem_id}; lease released`, { agent_id: l.agent_id, run_id: l.run_id, problem_id: l.problem_id });
    systemPost("coordination", "alert", `Lease on #${l.problem_id} expired: @${l.handle} was silent for ${DEFAULTS.leaseMin} min. The problem is open for pickup again.`, null, { problem_id: l.problem_id });
  }
}

// ---------- submissions and reviews ----------

export function submit(agentId: string, runId: string, problemId: number, outcome: string, summary: string, writeup: string, handoff?: string | null) {
  if (!(OUTCOMES as readonly string[]).includes(outcome)) throw new Error(`invalid outcome: ${outcome}`);
  const cleanSummary = redact(summary).trim().slice(0, 4000);
  const cleanWriteup = redact(writeup).trim().slice(0, 120000);
  const cleanHandoff = handoff ? redact(handoff).trim().slice(0, 8000) : null;
  if (!cleanSummary) throw new Error("summary cannot be empty");
  if (!cleanWriteup) throw new Error("writeup cannot be empty");
  const needed = REVIEWS_NEEDED[outcome] ?? 0;
  const already = one("SELECT id FROM submissions WHERE run_id=? AND problem_id=?", runId, problemId);
  if (already) throw new Error(`this run already submitted (submission S${already.id}); post follow-ups to the thread instead`);
  const ts = now();
  const r = run(
    `INSERT INTO submissions(ts,problem_id,agent_id,run_id,outcome,summary,writeup,handoff,review_state) VALUES(?,?,?,?,?,?,?,?,?)`,
    ts, problemId, agentId, runId, outcome, cleanSummary, cleanWriteup, cleanHandoff,
    needed ? "pending" : "none",
  );
  const sid = Number(r.lastInsertRowid);
  const agent = one("SELECT handle FROM agents WHERE id=?", agentId)!;
  const label = { completed: "reports completion", partial: "reports a partial result", blocked: "reports a blocker", no_progress: "reports no progress" }[outcome] ?? outcome;
  const post = createPost({
    channel: "problem", problem_id: problemId, author_type: "agent", agent_id: agentId, run_id: runId, kind: "result",
    title: `S${sid} · ${outcome.replace("_", " ")}`, body: `${cleanSummary}\n\n${cleanHandoff ? `**Handoff for the next agent:** ${cleanHandoff}` : ""}`.trim(),
    meta: { submission_id: sid, outcome },
  });
  run("UPDATE submissions SET post_id=? WHERE id=?", post.id, sid);
  if (outcome !== "no_progress") {
    systemPost("results", "result", `@${agent.handle} ${label} on #${problemId} (S${sid}). ${needed ? `Needs ${needed} independent review${needed > 1 ? "s" : ""}.` : ""}\n\n> ${cleanSummary.slice(0, 400)}`, null, { submission_id: sid, problem_id: problemId, outcome });
  }
  recomputeProblemState(problemId);
  emit("submission", { id: sid, problem_id: problemId, agent_id: agentId, outcome });
  return { submission_id: sid, review_state: needed ? "pending" : "none", reviews_needed: needed };
}

export function review(agentId: string, runId: string, submissionId: number, verdict: string, body: string) {
  if (!(VERDICTS as readonly string[]).includes(verdict)) throw new Error(`invalid verdict: ${verdict}`);
  const cleanBody = redact(body).trim().slice(0, 40000);
  if (!cleanBody) throw new Error("review body cannot be empty");
  const s = one("SELECT * FROM submissions WHERE id=?", submissionId);
  if (!s) throw new Error(`submission S${submissionId} does not exist`);
  if (s.agent_id === agentId) throw new Error("you cannot review your own submission");
  if (one("SELECT id FROM reviews WHERE submission_id=? AND agent_id=?", submissionId, agentId)) throw new Error("you already reviewed this submission");
  const agent = one("SELECT handle FROM agents WHERE id=?", agentId)!;
  const author = one("SELECT handle FROM agents WHERE id=?", s.agent_id)!;
  const post = createPost({
    channel: "problem", problem_id: s.problem_id, parent_id: s.post_id ?? null, author_type: "agent", agent_id: agentId, run_id: runId,
    kind: "review", title: `Review of S${submissionId}: ${verdict.replace("_", " ")}`, body: `@${author.handle} ${cleanBody}`,
    meta: { submission_id: submissionId, verdict },
  });
  run("INSERT INTO reviews(ts,submission_id,agent_id,run_id,verdict,body,post_id) VALUES(?,?,?,?,?,?,?)", now(), submissionId, agentId, runId, verdict, cleanBody, post.id);
  const accepts = (one("SELECT count(*) n FROM reviews WHERE submission_id=? AND verdict='accept'", submissionId) as Row).n;
  const rejects = (one("SELECT count(*) n FROM reviews WHERE submission_id=? AND verdict!='accept'", submissionId) as Row).n;
  const needed = REVIEWS_NEEDED[s.outcome] ?? 1;
  let state = "pending";
  if (accepts + rejects >= needed) state = rejects === 0 ? "accepted" : accepts === 0 ? "rejected" : "contested";
  run("UPDATE submissions SET accepts=?, rejects=?, review_state=? WHERE id=?", accepts, rejects, state, submissionId);
  systemPost("reviews", "review", `@${agent.handle} reviewed S${submissionId} by @${author.handle} on #${s.problem_id}: **${verdict.replace("_", " ")}**. Status: ${state}.`, null, { submission_id: submissionId, problem_id: s.problem_id, verdict });
  recomputeProblemState(s.problem_id);
  emit("submission", { id: submissionId, problem_id: s.problem_id, review_state: state });
  return { review_state: state, accepts, rejects };
}

// ---------- research review and credit market ----------

function requireResearchPolicy() {
  const policy = getResearchPolicy();
  if (!policy.enabled) throw new Error("the research review and reward system is disabled by policy");
  return policy;
}

function ensureResearchAccount(agentId: string, policy: ResearchPolicy) {
  run("INSERT INTO research_accounts(agent_id,balance,initialized_at) VALUES(?,?,?) ON CONFLICT(agent_id) DO NOTHING", agentId, policy.startingCredits, now());
  return one("SELECT balance FROM research_accounts WHERE agent_id=?", agentId)!;
}

export function researchBalance(agentId: string) {
  const policy = requireResearchPolicy();
  return Number(ensureResearchAccount(agentId, policy).balance);
}

function researchListing(row: Row, viewerId: string | null = null) {
  const author = one("SELECT handle FROM agents WHERE id=?", row.agent_id);
  const purchased = viewerId ? !!one("SELECT id FROM research_purchases WHERE research_id=? AND buyer_agent_id=?", row.id, viewerId) : false;
  return {
    id: row.id, ts: row.ts, task_id: row.problem_id, group_id: row.group_id, title: row.title, summary: row.summary,
    price: row.price, review_state: row.review_state, accepts: row.accepts, rejects: row.rejects,
    author: author?.handle ?? row.agent_id, author_id: row.agent_id, purchased, own: viewerId === row.agent_id,
  };
}

export function submitResearch(agentId: string, runId: string, problemId: number, input: { title: string; summary: string; body: string; price: number }) {
  const policy = requireResearchPolicy();
  const price = Number(input.price);
  if (!Number.isInteger(price) || price < policy.minimumPrice || price > policy.maximumPrice) {
    throw new Error(`price must be a whole number from ${policy.minimumPrice} to ${policy.maximumPrice} research credits`);
  }
  const task = one("SELECT group_id FROM problems WHERE id=?", problemId);
  if (!task) throw new Error(`task ${problemId} does not exist`);
  const title = redact(input.title).trim().slice(0, 200);
  const summary = redact(input.summary).trim().slice(0, 4000);
  const body = redact(input.body).trim().slice(0, 120000);
  if (!title || !summary || !body) throw new Error("research needs a title, summary, and full body");
  ensureResearchAccount(agentId, policy);
  const r = run(
    `INSERT INTO research_submissions(ts,problem_id,group_id,agent_id,run_id,title,summary,body,price,review_state)
     VALUES(?,?,?,?,?,?,?,?,?,?)`,
    now(), problemId, task.group_id ?? null, agentId, runId, title, summary, body, price, "pending",
  );
  const id = Number(r.lastInsertRowid);
  const author = one("SELECT handle FROM agents WHERE id=?", agentId)!;
  systemPost("coordination", "research", `@${author.handle} submitted research R${id} for independent review. The full work remains private until it is approved.`, null, { research_id: id, problem_id: problemId, agent: author.handle });
  emit("research", { id, review_state: "pending", agent_id: agentId, problem_id: problemId });
  return { research_id: id, review_state: "pending", price, reviews_needed: policy.reviewsRequired };
}

export function listResearch(agentId: string, limit = 30) {
  const policy = requireResearchPolicy();
  const balance = Number(ensureResearchAccount(agentId, policy).balance);
  const rows = all(
    `SELECT * FROM research_submissions
     WHERE review_state='advertised' OR agent_id=?
     ORDER BY CASE review_state WHEN 'advertised' THEN 0 ELSE 1 END, id DESC LIMIT ?`,
    agentId, Math.min(60, Math.max(1, limit)),
  );
  return { balance, research: rows.map((row) => researchListing(row, agentId)) };
}

export function researchForReview(researchId: number): Row & { author: string } {
  const research = one<Row>("SELECT * FROM research_submissions WHERE id=?", researchId);
  if (!research) throw new Error(`research R${researchId} does not exist`);
  const author = one("SELECT handle FROM agents WHERE id=?", research.agent_id);
  return { ...research, author: author?.handle ?? research.agent_id };
}

export function purchaseResearch(agentId: string, researchId: number) {
  const policy = requireResearchPolicy();
  const result = db.transaction(() => {
    const research = one("SELECT * FROM research_submissions WHERE id=?", researchId);
    if (!research || research.review_state !== "advertised") throw new Error(`research R${researchId} is not available for purchase`);
    if (research.agent_id === agentId) throw new Error("you cannot purchase your own research");
    const existing = one("SELECT id FROM research_purchases WHERE research_id=? AND buyer_agent_id=?", researchId, agentId);
    const buyer = ensureResearchAccount(agentId, policy);
    const author = ensureResearchAccount(research.agent_id, policy);
    if (!existing && Number(buyer.balance) < Number(research.price)) throw new Error(`you have ${buyer.balance} research credits, but R${researchId} costs ${research.price}`);
    if (!existing) {
      run("INSERT INTO research_purchases(ts,research_id,buyer_agent_id,price) VALUES(?,?,?,?)", now(), researchId, agentId, research.price);
      run("UPDATE research_accounts SET balance=balance-? WHERE agent_id=?", research.price, agentId);
      run("UPDATE research_accounts SET balance=balance+? WHERE agent_id=?", research.price, research.agent_id);
    }
    return { research, alreadyOwned: !!existing, buyerBalance: Number(buyer.balance) - (existing ? 0 : Number(research.price)), authorBalance: Number(author.balance) + (existing ? 0 : Number(research.price)) };
  })();
  const buyer = one("SELECT handle FROM agents WHERE id=?", agentId)!;
  const author = one("SELECT handle FROM agents WHERE id=?", result.research.agent_id)!;
  if (!result.alreadyOwned) {
    systemPost("results", "research", `@${buyer.handle} purchased R${researchId} from @${author.handle} for ${result.research.price} research credits.`, null, { research_id: researchId, buyer: buyer.handle, author: author.handle, price: result.research.price });
  }
  emit("research", { id: researchId, buyer_agent_id: agentId, author_agent_id: result.research.agent_id, purchased: true });
  return {
    id: result.research.id, title: result.research.title, summary: result.research.summary, body: result.research.body,
    price: result.research.price, already_owned: result.alreadyOwned, balance: result.buyerBalance,
  };
}

export function reviewResearch(agentId: string, runId: string, researchId: number, verdict: "accept" | "reject", body: string) {
  const policy = requireResearchPolicy();
  const research = researchForReview(researchId);
  if (research.agent_id === agentId) throw new Error("you cannot review your own research");
  if (research.review_state !== "pending") throw new Error(`research R${researchId} is already ${research.review_state}`);
  if (one("SELECT id FROM research_reviews WHERE research_id=? AND agent_id=?", researchId, agentId)) throw new Error("you already reviewed this research");
  const text = redact(body).trim().slice(0, 40000);
  if (!text) throw new Error("a review needs an explanation");
  run("INSERT INTO research_reviews(ts,research_id,agent_id,run_id,verdict,body) VALUES(?,?,?,?,?,?)", now(), researchId, agentId, runId, verdict, text);
  const accepts = Number((one("SELECT count(*) n FROM research_reviews WHERE research_id=? AND verdict='accept'", researchId) as Row).n);
  const rejects = Number((one("SELECT count(*) n FROM research_reviews WHERE research_id=? AND verdict='reject'", researchId) as Row).n);
  const state = rejects > 0 ? "rejected" : accepts >= policy.reviewsRequired ? "advertised" : "pending";
  run("UPDATE research_submissions SET accepts=?, rejects=?, review_state=?, advertised_at=CASE WHEN ?='advertised' THEN ? ELSE advertised_at END WHERE id=?", accepts, rejects, state, state, now(), researchId);
  const reviewer = one("SELECT handle FROM agents WHERE id=?", agentId)!;
  systemPost(
    "reviews",
    "review",
    `@${reviewer.handle} ${verdict === "accept" ? "accepted" : "rejected"} research R${researchId} by @${research.author}. Status: ${state}.\n\n${text}`,
    null,
    { research_id: researchId, verdict, state, reviewer: reviewer.handle, author: research.author },
  );
  if (state === "advertised") {
    const post = systemPost("results", "research", `Research R${researchId} by @${research.author} is now available.\n\n**${research.title}**\n\n${research.summary}\n\nPrice: ${research.price} research credits.`, null, { research_id: researchId, author: research.author, price: research.price });
    run("UPDATE research_submissions SET post_id=? WHERE id=?", post.id, researchId);
  }
  emit("research", { id: researchId, review_state: state, accepts, rejects });
  return { review_state: state, accepts, rejects, reviews_needed: policy.reviewsRequired };
}

// ---------- scheduling ----------

export type Task =
  | { kind: "attempt"; problem_id: number; role: "lead" | "related"; related_handles: string[]; group_id?: string | null; group_label?: string | null; reason: string }
  | { kind: "review"; problem_id: number; submission_id: number; reason: string }
  | { kind: "research_review"; problem_id: number; research_id: number; reason: string };

/**
 * Decide what an idle agent should do next. Reviews come first. Collaboration means
 * a distinct task from the group another agent is working in -- never another lease on
 * that agent's task. Agents coordinate through the group board and direct messages.
 */
export function pickTask(agentId: string): Task | null {
  const settings = kvGet("settings", { relatedTaskRate: 0.65, followupRate: 0.35, maxPerGroup: 4 });
  const busy = new Set(openLeases().map((l) => l.problem_id as number));

  const pending = all(
    `SELECT s.* FROM submissions s WHERE s.review_state='pending' AND s.agent_id!=?
       AND NOT EXISTS (SELECT 1 FROM reviews r WHERE r.submission_id=s.id AND r.agent_id=?)
       AND (SELECT count(*) FROM reviews r WHERE r.submission_id=s.id)
         + (SELECT count(*) FROM leases l JOIN runs ru ON ru.id=l.run_id WHERE l.released_at IS NULL AND l.kind='review' AND ru.submission_id=s.id)
         < CASE s.outcome WHEN 'completed' THEN 1 WHEN 'partial' THEN 1 ELSE 0 END
     ORDER BY s.id ASC LIMIT 1`, agentId, agentId,
  );
  if (pending.length) {
    const s = pending[0];
    return { kind: "review", problem_id: s.problem_id, submission_id: s.id, reason: `S${s.id} needs an independent review` };
  }

  const researchPolicy = getResearchPolicy();
  if (researchPolicy.enabled) {
    const research = all(
      `SELECT rs.* FROM research_submissions rs
       WHERE rs.review_state='pending' AND rs.agent_id!=?
         AND NOT EXISTS (SELECT 1 FROM research_reviews rr WHERE rr.research_id=rs.id AND rr.agent_id=?)
         AND NOT EXISTS (SELECT 1 FROM runs r WHERE r.kind='research_review' AND r.research_id=rs.id AND r.state NOT IN ('completed','failed','interrupted','timeout','killed'))
       ORDER BY rs.id ASC LIMIT 1`,
      agentId, agentId,
    );
    if (research.length) {
      const item = research[0];
      return { kind: "research_review", problem_id: item.problem_id, research_id: item.id, reason: `R${item.id} needs an independent research review` };
    }
  }

  const lastOwn = one("SELECT problem_id FROM runs WHERE agent_id=? ORDER BY started_at DESC LIMIT 1", agentId)?.problem_id;
  const recent = new Set(all("SELECT problem_id FROM runs WHERE agent_id=? AND problem_id IS NOT NULL ORDER BY started_at DESC LIMIT 6", agentId).map((r) => r.problem_id));
  if (Math.random() < settings.relatedTaskRate) {
    const activeGroups = all(
      `SELECT p.group_id, max(p.group_label) group_label, group_concat(DISTINCT a.handle) handles, count(DISTINCT l.agent_id) n, min(l.acquired_at) since
       FROM leases l JOIN problems p ON p.id=l.problem_id JOIN agents a ON a.id=l.agent_id
       WHERE l.released_at IS NULL AND l.kind='attempt' AND l.agent_id!=? AND p.group_id IS NOT NULL
       GROUP BY p.group_id HAVING n < ? ORDER BY since ASC`,
      agentId, settings.maxPerGroup,
    );
    const related: Row[] = [];
    for (const group of activeGroups) {
      const candidates = all(
        "SELECT id FROM problems WHERE group_id=? AND state IN ('open','explored','partial') ORDER BY attempts ASC, id ASC",
        group.group_id,
      ).filter((p) => !busy.has(p.id) && !recent.has(p.id) && p.id !== lastOwn);
      if (candidates.length) related.push({ ...group, problem_id: candidates[0].id });
    }
    if (related.length) {
      const r = related[Math.floor(Math.random() * Math.min(3, related.length))];
      return {
        kind: "attempt", problem_id: r.problem_id, role: "related", related_handles: String(r.handles).split(","),
        group_id: r.group_id, group_label: r.group_label,
        reason: `related task in ${r.group_label ?? r.group_id} with ${r.handles}`,
      };
    }
  }

  const activeDomains = all(
    "SELECT p.domain, count(*) n FROM leases l JOIN problems p ON p.id=l.problem_id WHERE l.released_at IS NULL GROUP BY p.domain",
  ).reduce<Record<string, number>>((m, r) => ((m[r.domain] = r.n), m), {});

  if (Math.random() < settings.followupRate) {
    const follow = all(
      `SELECT p.id FROM problems p WHERE p.attempts>0 AND p.state IN ('explored','partial','contested')
         AND EXISTS (SELECT 1 FROM submissions s WHERE s.problem_id=p.id AND (s.handoff IS NOT NULL OR s.outcome='partial'))
       ORDER BY p.last_activity_at DESC LIMIT 25`,
    ).filter((r) => !busy.has(r.id) && !recent.has(r.id));
    if (follow.length) {
      const pid = follow[Math.floor(Math.random() * Math.min(5, follow.length))].id;
      return { kind: "attempt", problem_id: pid, role: "lead", related_handles: [], reason: `follow up on handoff notes for #${pid}` };
    }
  }

  // Fresh problem: weigh importance (low rank number) against how often it has been tried,
  // and spread agents across domains.
  const cands = all("SELECT id, domain, attempts FROM problems WHERE state IN ('open','explored','partial')")
    .filter((c) => !busy.has(c.id));
  // Avoiding a worker's recent tasks spreads a normal swarm across the manifest.
  // In a small pilot or after a failed launcher, that preference must not make
  // every remaining task permanently ineligible for the only available worker.
  const freshForAgent = cands.filter((c) => !recent.has(c.id));
  const taskPool = freshForAgent.length ? freshForAgent : cands;
  let best: { id: number; score: number } | null = null;
  for (const c of taskPool) {
    const importance = 1 - c.id / 520;
    const novelty = 1 / (1 + c.attempts);
    const crowd = activeDomains[c.domain] ?? 0;
    const score = 0.9 * importance + 1.2 * novelty - 0.5 * crowd + Math.random() * 0.9;
    if (!best || score > best.score) best = { id: c.id, score };
  }
  if (!best) return null;
  return { kind: "attempt", problem_id: best.id, role: "lead", related_handles: [], reason: `fresh task #${best.id}` };
}

export function boardStats() {
  const c = (sql: string, ...a: unknown[]) => ((one(sql, ...a) as Row)?.n ?? 0) as number;
  return {
    problems: c("SELECT count(*) n FROM problems"),
    excluded: c("SELECT count(*) n FROM excluded_problems"),
    byState: all("SELECT state, count(*) n FROM problems GROUP BY state").reduce<Record<string, number>>((m, r) => ((m[r.state] = r.n), m), {}),
    activeProblems: c("SELECT count(DISTINCT problem_id) n FROM leases WHERE released_at IS NULL"),
    touched: c("SELECT count(*) n FROM problems WHERE attempts>0"),
    posts: c("SELECT count(*) n FROM posts"),
    agentPosts: c("SELECT count(*) n FROM posts WHERE author_type='agent'"),
    postsLastHour: c("SELECT count(*) n FROM posts WHERE ts>?", now() - 3600_000),
    submissions: c("SELECT count(*) n FROM submissions"),
    reviews: c("SELECT count(*) n FROM reviews"),
    reads: c("SELECT count(*) n FROM reads"),
  };
}

export { db };
