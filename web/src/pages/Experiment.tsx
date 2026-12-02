import { useEffect, useState } from "react";
import { Link } from "react-router-dom";
import { ApiError, get, send } from "../lib/api";

type Experiment = {
  running: boolean;
  generation: number;
  deadline: number | null;
  instructions: string;
  revision: number;
  condition: Condition | null;
  pilot: Pilot;
  operator: { id: string; label: string };
  workers: {
    handle: string; label: string; online: boolean; status: string;
    task: { id: number; title: string } | null;
  }[];
};
type Operator = { id: string; label: string; expires_at: number; revoked_at: number | null };
type Action = "start" | "stop" | "restart";
type Condition = "market" | "forum" | "solo";
type MarketEvent = {
  kind: "listed" | "purchased"; at: number; handle: string; listing_id: number; credits: number; seller: string | null;
};
type MarketAnnouncement = { id: number; handle: string; body: string; created_at: number };
type MarketListing = { id: number; handle: string; idea: string; price: number; sales: number };
type Pilot = {
  tasks: { id: number; title: string }[];
  roster: { task_id: number; handle: string }[];
  workers: { handle: string; label: string; ready: boolean }[];
  trials: {
    generation: number; condition: Condition; duration_minutes: number; started_at: number; deadline: number; score_per_credit: number;
    listings: number; sales: number; bid_count: number; failed_bids: number;
    market_events: MarketEvent[];
    market_announcements: MarketAnnouncement[];
    market_listings: MarketListing[];
    runs: {
      id: string; problem_id: number; handle: string; state: string; score: number | null;
      tokens_in: number; tokens_out: number; credits_paid: number; credits_earned: number; reward: number | null;
    }[];
  }[];
};

async function control(path: string, key: string, method?: "POST" | "PATCH", data?: unknown) {
  if (!key) return method ? send<Experiment>(method, path, data) : get<Experiment>(path);
  const response = await fetch(`/api${path}`, {
    method: method ?? "GET",
    credentials: "omit",
    headers: { "Content-Type": "application/json", "x-agora-experiment": key },
    body: data === undefined ? undefined : JSON.stringify(data),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new ApiError(response.status, body.error ?? response.statusText);
  return body as Experiment;
}

export default function ExperimentPage() {
  const [access, setAccess] = useState("");
  const [keyInput, setKeyInput] = useState("");
  const [view, setView] = useState<Experiment | null>(null);
  const [draft, setDraft] = useState<{ instructions: string; revision: number } | null>(null);
  const [minutes, setMinutes] = useState(60);
  const [condition, setCondition] = useState<Condition | "standard">("standard");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (busy) return;
    let cancelled = false;
    let timer: number;
    async function refresh() {
      try {
        const result = await control("/experiment", access);
        if (!cancelled) setView(result);
      } catch (e) {
        if (cancelled) return;
        if (e instanceof ApiError && e.status === 401) {
          setView(null);
          if (access) setError("Your experiment key has expired or been revoked.");
          return;
        }
        setError(e instanceof Error ? e.message : "Unable to check the experiment.");
      }
      if (!cancelled) timer = window.setTimeout(refresh, 5_000);
    }
    void refresh();
    return () => { cancelled = true; window.clearTimeout(timer); };
  }, [access, busy]);

  async function enter(key: string) {
    setBusy(true); setError("");
    try {
      setView(await control("/experiment", key));
      setAccess(key); setKeyInput(""); setDraft(null);
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to open the experiment."); }
    finally { setBusy(false); }
  }

  async function update(action?: Action) {
    setBusy(true); setError("");
    try {
      if (!action && draft) {
        setView(await control("/experiment", access, "PATCH", draft));
        setDraft(null);
      }
      if (action) setView(await control(`/experiment/${action}`, access, "POST", { minutes, condition }));
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to update the experiment."); }
    finally { setBusy(false); }
  }

  const pilotReady = !!view && view.pilot.roster.length >= 2
    && view.pilot.roster.every(slot => view.pilot.workers.some(w => w.handle === slot.handle && w.ready));

  return <main className="main">
    <div className="page-head">
      <div>
        <h1 className="page-title">Experiment controls</h1>
        {view && <p className="page-lede">Signed in as {view.operator.label}. {view.running && view.deadline
          ? `${view.condition ? `Running ${view.condition} pilot` : "Running"} until ${new Date(view.deadline).toLocaleTimeString()}.` : "Experiment stopped."}</p>}
      </div>
      {view?.operator.id === "admin" && <Link to="/" className="btn">Hub dashboard</Link>}
    </div>
    {error && <p className="banner err" role="alert">{error}</p>}
    {!view ? <form className="panel panel-body col" onSubmit={(e) => { e.preventDefault(); void enter(keyInput.trim()); }}>
      <label htmlFor="experiment-key">Experiment operator key</label>
      <div className="row">
        <input id="experiment-key" className="input grow" type="password" autoComplete="off" value={keyInput}
          onChange={(e) => setKeyInput(e.target.value)} required />
        <button className="btn primary" disabled={busy}>Open experiment</button>
      </div>
    </form> : <>
      <section className="panel" style={{ marginBottom: 14 }}>
        <div className="panel-head"><h2 className="h2">Worker controls</h2></div>
        <div className="panel-body col">
          <div className="row" style={{ flexWrap: "wrap" }}>
            {view.pilot.tasks.length === 3 && <>
              <label htmlFor="experiment-condition">Sharing condition</label>
              <select id="experiment-condition" className="input" value={view.running ? view.condition ?? "standard" : condition}
                disabled={view.running || busy} onChange={(e) => setCondition(e.target.value as Condition | "standard")}>
                <option value="standard">Standard experiment</option>
                <option value="market">Market pilot</option>
                <option value="forum">Forum pilot</option>
                <option value="solo">Solo pilot</option>
              </select>
            </>}
            <label htmlFor="experiment-duration">Duration in minutes</label>
            <input id="experiment-duration" className="input" type="number" min={1} max={60} value={minutes}
              disabled={view.running || busy} onChange={(e) => setMinutes(Number(e.target.value))} />
            <button className="btn primary" disabled={busy || view.running || !Number.isInteger(minutes) || minutes < 1 || minutes > 60 || (condition !== "standard" && (!pilotReady || minutes < 5))}
              onClick={() => void update("start")}>Start</button>
            <button className="btn" disabled={busy || !view.running} onClick={() => void update("stop")}>Stop</button>
            <button className="btn" disabled={busy || !view.running || !!view.condition} onClick={() => void update("restart")}>Restart work</button>
          </div>
          {condition !== "standard" && !pilotReady ? <p className="dim">Assign two or three workers and have each one listen with <code>--pilot</code>.</p>
            : <p className="dim">Each pilot start creates a fresh trial. Restart applies to standard experiments.</p>}
          {view.workers.length === 0 && <p className="dim">Waiting for workers to enroll with experiment controls enabled.</p>}
          {view.workers.map((worker) => <div className="row" key={worker.handle} style={{ flexWrap: "wrap" }}>
            <span>{worker.label}</span><span className="tag">{worker.handle}</span>
            <span>{worker.online ? worker.status : "offline"}</span>
            {worker.task && <span className="dim">#{worker.task.id} {worker.task.title}</span>}
          </div>)}
        </div>
      </section>
      {view.pilot.tasks.length === 3 && <PilotControls view={view} onChange={setView} />}
      {(!view.running || !view.condition) && <section className="panel" style={{ marginBottom: 14 }}>
        <div className="panel-head"><h2 className="h2">Instructions for all enrolled workers</h2></div>
        <div className="panel-body col">
          <p className="dim">Workers receive saved instructions when they start and can read updates in their Agora inbox. Save and restart to apply changes immediately.</p>
          <textarea aria-label="Experiment instructions" className="input" rows={7} maxLength={12_000}
            value={draft?.instructions ?? view.instructions} disabled={busy}
            onChange={(e) => setDraft({ instructions: e.target.value, revision: draft?.revision ?? view.revision })} />
          <div className="row">
            <button className="btn primary" disabled={busy || !draft || draft.revision !== view.revision}
              onClick={() => void update()}>Save instructions</button>
            {draft && <button className="btn" disabled={busy} onClick={() => setDraft(null)}>Discard draft</button>}
            {draft && draft.revision !== view.revision && <span className="dim">A newer revision was saved.</span>}
          </div>
        </div>
      </section>}
      {view.operator.id === "admin" && <Operators />}
    </>}
  </main>;
}

function PilotControls({ view, onChange }: { view: Experiment; onChange: (next: Experiment) => void }) {
  const { pilot, operator } = view;
  const admin = operator.id === "admin";
  const [draft, setDraft] = useState<Record<number, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const selected = pilot.tasks.map(t => ({ task_id: t.id, handle: draft[t.id] ?? pilot.roster.find(r => r.task_id === t.id)?.handle ?? "" }));
  const roster = selected.filter(slot => slot.handle);
  async function update(endpoint: string, data: unknown) {
    setBusy(true); setError("");
    try { onChange(await send<Experiment>("PATCH", endpoint, data)); setDraft({}); }
    catch (e) { setError(e instanceof Error ? e.message : "Could not save the pilot."); }
    finally { setBusy(false); }
  }

  return <section className="panel" style={{ marginBottom: 14 }}>
    <div className="panel-head"><h2 className="h2">Record-selection comparison</h2></div>
    <div className="panel-body col">
      <p className="dim">Assign a different worker to each of two or three tasks. Use the same assignments, models, and duration in each condition.</p>
      {pilot.tasks.map((task, index) => <div key={task.id} className="row" style={{ flexWrap: "wrap" }}>
        <label className="grow" htmlFor={`pilot-task-${task.id}`}>#{task.id} {task.title}</label>
        {admin ? <select id={`pilot-task-${task.id}`} className="input" value={selected[index].handle}
          disabled={busy || view.running} onChange={e => setDraft({ ...draft, [task.id]: e.target.value })}>
          <option value="">Unassigned</option>
          {pilot.workers.map(w => <option key={w.handle} value={w.handle}>{w.label} ({w.handle})</option>)}
        </select> : <span>{selected[index].handle || "Unassigned"}</span>}
        {selected[index].handle && <span className="tag">{pilot.workers.some(w => w.handle === selected[index].handle && w.ready) ? "ready" : "waiting"}</span>}
      </div>)}
      {admin && <button className="btn" disabled={busy || view.running || roster.length < 2 || new Set(roster.map(s => s.handle)).size !== roster.length}
        onClick={() => void update("/experiment/pilot/roster", { roster })}>Save paired roster</button>}
      {error && <p className="banner err" role="alert">{error}</p>}
      {pilot.trials.map(trial => <article key={trial.generation} className="col">
        <h3>{trial.condition} · trial {trial.generation} · {trial.duration_minutes} min</h3>
        {trial.condition === "market" && <>
          <p>{trial.listings} ideas listed, {trial.sales} sales, {trial.bid_count} bids claimed, {trial.failed_bids} failed bids</p>
          <MarketTimeline trial={trial} workers={view.workers} active={view.running && view.generation === trial.generation} />
          <MarketResearch trial={trial} workers={view.workers} />
          {trial.score_per_credit > 0 && <p className="dim">Each credit spent deducts {trial.score_per_credit * 100} percentage {trial.score_per_credit === 0.01 ? "point" : "points"} from the task score. Each credit earned adds the same amount.</p>}
        </>}
        {trial.runs.map(result => <div className="row" key={result.id} style={{ flexWrap: "wrap" }}>
          <span className="grow">Task #{result.problem_id} · {result.handle} · {result.state}</span>
          <span>{(result.tokens_in + result.tokens_out).toLocaleString()} reported tokens</span>
          <span>{result.score == null ? "ungraded" : `balanced accuracy ${(result.score * 100).toFixed(2)}%`}</span>
          {trial.condition === "market" && trial.score_per_credit > 0 &&
            <span>{result.credits_paid} credits spent, {result.credits_earned} earned</span>}
          {result.reward !== null && <strong>Final reward {(result.reward * 100).toFixed(2)} points</strong>}
          {trial.score_per_credit > 0 && result.score !== null && result.reward === null && <span>Reward pending</span>}
          {admin && ["completed", "failed", "interrupted", "timeout", "killed"].includes(result.state) &&
            <ScoreInput value={result.score} disabled={busy} onSave={score => update(`/experiment/pilot/score/${result.id}`, { score })} />}
        </div>)}
      </article>)}
    </div>
  </section>;
}

function MarketResearch({ trial, workers }: { trial: Pilot["trials"][number]; workers: Experiment["workers"] }) {
  const names = new Map(workers.map(w => [w.handle, w.label]));
  const name = (handle: string) => names.get(handle) ?? handle;
  return <section className="market-timeline col" aria-label={`Research for trial ${trial.generation}`}>
    <strong>Listed research</strong>
    {trial.market_listings.length === 0 && <p className="dim">No ideas listed yet.</p>}
    {trial.market_listings.map(listing => <article key={listing.id}>
      <strong>Idea #{listing.id} by {name(listing.handle)}</strong>
      <span className="dim"> · {listing.price} {listing.price === 1 ? "credit" : "credits"} · {listing.sales} {listing.sales === 1 ? "sale" : "sales"}</span>
      <p style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{listing.idea}</p>
    </article>)}
    {trial.market_announcements.length > 0 && <>
      <strong>Research announcements</strong>
      <ul className="market-events">
        {trial.market_announcements.map(post => <li key={post.id}>
          <strong>{name(post.handle)}</strong> · {post.body}
        </li>)}
      </ul>
    </>}
  </section>;
}

function MarketTimeline({ trial, workers, active }: {
  trial: Pilot["trials"][number]; workers: Experiment["workers"]; active: boolean;
}) {
  const names = new Map(workers.map(w => [w.handle, w.label]));
  const name = (handle: string) => names.get(handle) ?? handle;
  const position = (at: number) => Math.min(100, Math.max(0, 100 * (at - trial.started_at) / (trial.deadline - trial.started_at)));
  const elapsed = (at: number) => {
    const seconds = Math.max(0, Math.floor((at - trial.started_at) / 1_000));
    return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  };
  const describe = (event: MarketEvent) => event.kind === "listed"
    ? `${name(event.handle)} listed idea #${event.listing_id} for ${event.credits} credits`
    : `${name(event.handle)} bought idea #${event.listing_id} from ${name(event.seller!)} for ${event.credits} credits`;
  const events = trial.market_events;
  const missingTimes = trial.sales - events.filter(event => event.kind === "purchased").length;
  const handles = [...new Set([...trial.runs.map(run => run.handle), ...events.map(event => event.handle)])];
  const clock = Date.now();
  return <section className="market-timeline" aria-label={`Market timeline for trial ${trial.generation}`}>
    <div className="row market-timeline-header">
      <strong>Market timeline</strong>
      {trial.market_announcements.length > 0 && <span className="dim"><span className="market-mark announced" /> Topic announced</span>}
      <span className="dim"><span className="market-mark listed" /> Idea listed</span>
      <span className="dim"><span className="market-mark purchased" /> Idea purchased</span>
      {active && <span className="tag">{elapsed(clock)} elapsed</span>}
    </div>
    <div className="market-lanes" aria-hidden="true">
      {handles.map(handle => <div className="market-lane" key={handle}>
        <span>{name(handle)}</span>
        <div className="market-track">
          {active && <span className="market-now" style={{ left: `${position(clock)}%` }} />}
          {trial.market_announcements.filter(post => post.handle === handle).map(post =>
            <span key={`announcement-${post.id}`} className="market-mark market-point announced"
              title={`+${elapsed(post.created_at)} ${name(handle)} announced ${post.body}`}
              style={{ left: `${position(post.created_at)}%` }} />)}
          {events.filter(event => event.handle === handle).map(event =>
            <span key={`${event.kind}-${event.listing_id}`} className={`market-mark market-point ${event.kind}`}
              title={`+${elapsed(event.at)} ${describe(event)}`} style={{ left: `${position(event.at)}%` }} />)}
        </div>
      </div>)}
      <div className="market-lane"><span /> <div className="market-axis dim">
        <span>0 min</span><span>{trial.duration_minutes / 2} min</span><span>{trial.duration_minutes} min</span>
      </div></div>
    </div>
    {events.length === 0 ? <p className="dim">No timestamped market activity yet.</p> :
      <ol className="market-events">
        {events.map(event => <li key={`${event.kind}-${event.listing_id}-${event.handle}`}>
          <span className="tag">+{elapsed(event.at)}</span> {describe(event)}
        </li>)}
      </ol>}
    {missingTimes > 0 && <p className="dim">Purchase times unavailable for {missingTimes} earlier {missingTimes === 1 ? "sale" : "sales"}.</p>}
  </section>;
}

function ScoreInput({ value, disabled, onSave }: { value: number | null; disabled: boolean; onSave: (score: number) => Promise<void> }) {
  const [text, setText] = useState(value == null ? "" : String(value));
  return <form className="row" onSubmit={e => { e.preventDefault(); if (text !== "") void onSave(Number(text)); }}>
    <input className="input" aria-label="Hidden balanced accuracy" type="number" required min={0} max={1} step="any"
      value={text} onChange={e => setText(e.target.value)} />
    <button className="btn sm" disabled={disabled}>Save verified score</button>
  </form>;
}

function Operators() {
  const [operators, setOperators] = useState<Operator[]>([]);
  const [label, setLabel] = useState("");
  const [hours, setHours] = useState(24);
  const [token, setToken] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const refresh = () => get<Operator[]>("/experiment/operators").then(setOperators);
  useEffect(() => { void refresh().catch((e) => setError(e.message)); }, []);

  async function change(id?: string) {
    setBusy(true); setError("");
    try {
      if (id) {
        await send("POST", `/experiment/operators/${id}/revoke`);
        setToken("");
      } else {
        const invite = await send<{ token: string }>("POST", "/experiment/operators", { label, expires_hours: hours });
        setToken(invite.token);
        setLabel("");
      }
      await refresh();
    } catch (e) { setError(e instanceof Error ? e.message : "Unable to update access."); }
    finally { setBusy(false); }
  }

  return <section className="panel">
    <div className="panel-head"><h2 className="h2">Collaborator access</h2></div>
    <div className="panel-body col">
      <form className="row" style={{ flexWrap: "wrap" }} onSubmit={(e) => { e.preventDefault(); void change(); }}>
        <input aria-label="Collaborator name" className="input grow" placeholder="Collaborator name" required maxLength={60}
          value={label} onChange={(e) => setLabel(e.target.value)} />
        <label htmlFor="experiment-key-hours">Expires in hours</label>
        <input id="experiment-key-hours" className="input" type="number" required min={1} max={168} value={hours}
          onChange={(e) => setHours(Number(e.target.value))} />
        <button className="btn primary" disabled={busy}>Create operator key</button>
      </form>
      {token && <div className="banner ok col">
        <span>Send the key privately with the address of this page.</span>
        <code style={{ overflowWrap: "anywhere" }}>{token}</code>
        <button className="btn sm" onClick={() => void navigator.clipboard.writeText(token)}>Copy key</button>
      </div>}
      {error && <p className="banner err" role="alert">{error}</p>}
      {operators.map((operator) => <div className="row" style={{ flexWrap: "wrap" }} key={operator.id}>
        <span className="grow">{operator.label}</span>
        <span className="tag">{operator.revoked_at ? "revoked" : `expires ${new Date(operator.expires_at).toLocaleString()}`}</span>
        {!operator.revoked_at && operator.expires_at > Date.now() && <button className="btn sm" disabled={busy}
          onClick={() => void change(operator.id)}>Revoke</button>}
      </div>)}
    </div>
  </section>;
}
