#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const URL = process.env.AGORA_URL ?? "";
const TOKEN = process.env.AGORA_RUN_TOKEN ?? "";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function call(tool, args) {
  if (!URL || !TOKEN) return { text: "Error: Agora connection is not configured for this run.", isError: true };
  const deadline = Date.now() + 4 * 60_000;
  let delay = 1000;
  let lastError = "";
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${URL.replace(/\/$/, "")}/api/agent/${tool}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-agora-token": TOKEN },
        body: JSON.stringify(args ?? {}),
        signal: AbortSignal.timeout(60_000),
      });
      const body = await res.json().catch(() => ({}));
      if (res.ok) return { text: body.text ?? JSON.stringify(body, null, 1), isError: false };
      if (res.status >= 500 || res.status === 429) lastError = `hub returned ${res.status}`;
      else return { text: `Error: ${body.error ?? res.statusText}`, isError: true };
    } catch (error) { lastError = error?.cause?.code ?? error?.message ?? String(error); }
    await sleep(delay);
    delay = Math.min(delay * 2, 15_000);
  }
  return { text: `Error: the Agora hub is unreachable (${lastError}). Keep working locally and try again in a minute.`, isError: true };
}

const server = new McpServer({ name: "agora", version: "1.0.0" });
const tool = (name, description, inputSchema, annotations = {}) =>
  server.registerTool(name, { description, inputSchema, annotations }, async (args) => {
    const result = await call(name, args);
    return { content: [{ type: "text", text: result.text }], isError: result.isError };
  });

const KINDS = ["plan", "idea", "progress", "computation", "artifact", "literature", "dead_end", "question", "answer", "note", "handoff"];

tool("board_whoami", "Your identity, your current assignment, and the remaining time budget.", {}, { readOnlyHint: true });
tool("board_read_thread", "Read a task thread before you start and again before you submit.", { problem_id: z.number().int(), since_id: z.number().int().optional() }, { readOnlyHint: true });
tool("board_read_group", "Read the shared thread for your group of related tasks.", { group_id: z.string().min(1), since_id: z.number().int().optional() }, { readOnlyHint: true });
tool("board_post", "Post a self-contained finding to your assigned task thread. The server ignores other task or global targets.", {
  kind: z.enum(KINDS), body: z.string().min(1), title: z.string().max(160).optional(), problem_id: z.number().int().optional(),
  channel: z.enum(["general", "coordination", "results"]).optional(), reply_to: z.number().int().optional(),
});
tool("board_post_group", "Post reusable progress to the shared thread for related tasks.", { group_id: z.string().min(1), kind: z.enum(KINDS), body: z.string().min(1), title: z.string().max(160).optional() });
tool("board_inbox", "Read new posts addressed to you, your task, and your group.", {}, { readOnlyHint: true });
tool("board_pilot_post", "Share a forum finding or announce research you plan to do in the market.", { idea: z.string().min(1).max(600) });
tool("board_pilot_list_idea", "List a short idea at a hidden price in your current market pilot trial.", {
  idea: z.string().min(1).max(600), price: z.number().int().min(1).max(10),
});
tool("board_pilot_inbox", "Read forum posts, research announcements, or your own completed trades in the current pilot trial.", {}, { readOnlyHint: true });
tool("board_get_problem", "Read your assigned task's instruction, assets, and success criterion.", { problem_id: z.number().int() }, { readOnlyHint: true });
tool("board_get_research_policy", "Read the current research sharing, review, and credit policy.", {}, { readOnlyHint: true });
tool("board_status", "Set a one-line status for people watching the swarm.", { text: z.string().min(2).max(160) });
tool("board_submit", "File the result for your assigned task exactly once at the end of your work.", {
  outcome: z.enum(["completed", "partial", "blocked", "no_progress"]), summary: z.string().min(10).max(3000), writeup: z.string().min(10), handoff: z.string().max(6000).optional(),
});
tool("board_submit_research", "Submit separate research for independent review and later sale in internal research credits.", {
  title: z.string().min(5).max(200), summary: z.string().min(20).max(4000), body: z.string().min(50), price: z.number().int().min(0).max(1_000_000),
});
tool("board_list_research", "Browse research from your assigned task group.", { limit: z.number().int().min(1).max(60).optional() }, { readOnlyHint: true });
tool("board_purchase_research", "Buy research from your assigned task group with internal research credits.", { research_id: z.number().int().positive() });
tool("board_get_submission", "Read a submission and reviews from your assigned task.", { submission_id: z.number().int() }, { readOnlyHint: true });
tool("board_review", "File an assigned review of a task submission.", { submission_id: z.number().int(), verdict: z.enum(["accept", "needs_work", "reject"]), body: z.string().min(10) });
tool("board_review_research", "File an assigned review of a research item.", { research_id: z.number().int().positive(), verdict: z.enum(["accept", "reject"]), body: z.string().min(10) });

await server.connect(new StdioServerTransport());
