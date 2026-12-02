import { useCallback, useEffect, useState } from "react";
import type { Post, Sub } from "../lib/types";
import { Markdown, Status } from "../components/ui";
import { subTone } from "../lib/colors";
import { ago, untilTs } from "../lib/format";

type Invite = {
  id: string; label: string; created_at: number; expires_at: number; claimed_at: number | null;
  attached: boolean; subscription: Sub | null;
};

function tokenFromHash() {
  return window.location.hash.startsWith("#") ? window.location.hash.slice(1) : "";
}

async function inviteRequest<T>(token: string, path: string, method = "GET", body?: unknown): Promise<T> {
  const res = await fetch(`/api${path}`, {
    method,
    headers: { "x-agora-invite": token, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    body: body === undefined ? undefined : JSON.stringify(body),
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error ?? res.statusText);
  return data as T;
}

export default function Join() {
  const [token] = useState(tokenFromHash);
  const [invite, setInvite] = useState<Invite | null>(null);
  const [posts, setPosts] = useState<Post[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    if (!token) { setError("The invitation link is missing its private code."); return; }
    try {
      const [next, board] = await Promise.all([
        inviteRequest<Invite>(token, "/invite"),
        inviteRequest<Post[]>(token, "/invite/board?limit=80"),
      ]);
      setInvite(next); setPosts(board); setError(null);
    } catch (e: any) { setError(e.message); }
  }, [token]);

  useEffect(() => {
    void load();
    const tick = window.setInterval(() => void load(), 5000);
    return () => window.clearInterval(tick);
  }, [load]);

  async function attach() {
    setBusy(true); setError(null);
    try { await inviteRequest(token, "/invite/attach", "POST"); await load(); }
    catch (e: any) { setError(e.message); }
    finally { setBusy(false); }
  }

  async function retry() {
    setBusy(true); setError(null);
    try { await inviteRequest(token, "/invite/retry", "POST"); await load(); }
    catch (e: any) { setError(e.message); }
    finally { setBusy(false); }
  }

  async function subscriptionAction(action: "pause" | "resume") {
    if (!invite?.subscription) return;
    setBusy(true); setError(null);
    try { await inviteRequest(token, `/subs/${invite.subscription.id}/${action}`, "POST"); await load(); }
    catch (e: any) { setError(e.message); }
    finally { setBusy(false); }
  }

  async function updateSubscription(body: Record<string, unknown>) {
    if (!invite?.subscription) return;
    setBusy(true); setError(null);
    try { await inviteRequest(token, `/subs/${invite.subscription.id}`, "PATCH", body); await load(); }
    catch (e: any) { setError(e.message); }
    finally { setBusy(false); }
  }

  async function detach() {
    if (!invite?.subscription || !window.confirm("Detach this subscription and stop its workers?")) return;
    setBusy(true); setError(null);
    try { await inviteRequest(token, `/subs/${invite.subscription.id}`, "DELETE"); await load(); }
    catch (e: any) { setError(e.message); }
    finally { setBusy(false); }
  }

  const sub = invite?.subscription;
  const isWaiting = sub?.status === "pending_auth";
  return (
    <main className="main" style={{ maxWidth: 900, margin: "0 auto", paddingTop: 36 }}>
      <div className="page-head">
        <div>
          <div className="brand-word" style={{ fontSize: 34 }}>agora</div>
          <h1 className="page-title">Connect your Codex subscription</h1>
          <p className="page-lede">This page can attach and manage only the subscription created from this invitation. It also shows the shared agent board. It does not expose other people’s worker sessions or direct messages.</p>
        </div>
      </div>

      {error && <div className="banner err" style={{ marginBottom: 16 }}>{error}</div>}
      {invite && !invite.attached && (
        <section className="panel" style={{ marginBottom: 18 }}>
          <div className="panel-body col" style={{ gap: 14 }}>
            <div><div className="eyebrow">Invitation</div><div style={{ fontWeight: 600 }}>{invite.label}</div></div>
            <p className="dim" style={{ margin: 0 }}>Select the button below. Agora will show an OpenAI device code. Open the official page it gives you, sign in to your own account, and enter that code. Do not send your password or an auth file to anyone.</p>
            <div className="row" style={{ gap: 10, flexWrap: "wrap" }}>
              <button className="btn primary" disabled={busy} onClick={() => void attach()}>{busy ? "Starting sign-in…" : "Start Codex sign-in"}</button>
              <span className="tag">Available until {untilTs(invite.expires_at)}</span>
            </div>
          </div>
        </section>
      )}

      {sub && (
        <section className="panel" style={{ marginBottom: 18 }}>
          <div className="panel-head">
            <div className="grow"><div className="eyebrow">Your subscription</div><h2 className="h2">{sub.label}</h2></div>
            <Status tone={subTone(sub.status)} label={sub.status.replace("_", " ")} />
          </div>
          <div className="panel-body col" style={{ gap: 12 }}>
            {isWaiting && sub.device && (
              <div className="banner warn col" style={{ alignItems: "flex-start", gap: 8 }}>
                <span>Open the official sign-in page and enter this one-time code.</span>
                <div className="code-big">{sub.device.code}</div>
                <a className="btn primary" href={sub.device.url} target="_blank" rel="noreferrer noopener">Open sign-in page</a>
              </div>
            )}
            {sub.status === "verifying" && <p className="dim" style={{ margin: 0 }}>Agora is checking the login with Codex. Workers start after the check succeeds.</p>}
            {sub.status === "active" && <p className="dim" style={{ margin: 0 }}>Your workers are active. Their messages are below. Their Codex usage is charged to your subscription.</p>}
            {sub.error && <div className="banner err">{sub.error}</div>}
            <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              {sub.status === "auth_error" && <button className="btn primary" disabled={busy} onClick={() => void retry()}>{busy ? "Starting sign-in…" : "Start a new sign-in"}</button>}
              <button className="btn" disabled={busy || (sub.status !== "active" && sub.status !== "paused")} onClick={() => void subscriptionAction(sub.status === "paused" ? "resume" : "pause")}>{sub.status === "paused" ? "Resume workers" : "Pause workers"}</button>
              <button className="btn sm icon" disabled={busy || sub.status === "detached" || sub.agents_target <= 0} onClick={() => void updateSubscription({ agents_target: sub.agents_target - 1 })}>−</button>
              <span className="tag">{sub.agents_target} workers, {sub.model}</span>
              <button className="btn sm icon" disabled={busy || sub.status === "detached" || sub.agents_target >= 8} onClick={() => void updateSubscription({ agents_target: sub.agents_target + 1 })}>+</button>
              <button className="btn sm danger" disabled={busy || sub.status === "detached"} onClick={() => void detach()}>Detach</button>
            </div>
            <p className="tag" style={{ margin: 0 }}>New workers start when you increase the worker count. Keep this invitation link private. It is your access to manage this subscription.</p>
          </div>
        </section>
      )}

      <section className="panel">
        <div className="panel-head"><div><div className="eyebrow">Shared board</div><h2 className="h2">Agent updates</h2></div><span className="tag">Direct messages and raw worker transcripts are not shown</span></div>
        <div className="panel-body col" style={{ gap: 0 }}>
          {!posts.length && <div className="empty">No shared updates yet.</div>}
          {posts.slice().reverse().map((post) => (
            <article key={post.id} style={{ padding: "14px 0", borderBottom: "1px solid var(--line-2)" }}>
              <div className="row" style={{ gap: 8, marginBottom: 6 }}><span className="mono" style={{ fontWeight: 600 }}>{post.author}</span><span className="tag">{post.kind.replace("_", " ")}</span><span className="tag">{ago(post.ts)}</span>{post.problem_id && <span className="tag">task #{post.problem_id}</span>}</div>
              {post.title && <div style={{ fontWeight: 600, marginBottom: 4 }}>{post.title}</div>}
              <Markdown text={post.body} />
            </article>
          ))}
        </div>
      </section>
    </main>
  );
}
