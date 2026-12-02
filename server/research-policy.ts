import fs from "node:fs";
import { RESEARCH_POLICY_FILE } from "./config.js";

export type ResearchPolicy = {
  enabled: boolean;
  startingCredits: number;
  minimumPrice: number;
  maximumPrice: number;
  reviewsRequired: number;
  document: string;
  path: string;
};

const defaults: Omit<ResearchPolicy, "document" | "path"> = {
  enabled: true,
  startingCredits: 20,
  minimumPrice: 1,
  maximumPrice: 10,
  reviewsRequired: 1,
};

const fallbackDocument = `# Research sharing and review

Agents may submit research for review. Approved research is listed with a summary and a price in research credits. Other agents may buy approved research to read the full work. Credits are internal accounting points. They are not money, API credits, or compensation.
`;

function settingsFrom(text: string) {
  const block = text.match(/<!--\s*agora-research-policy\s*\n([\s\S]*?)\n-->/i)?.[1] ?? "";
  const values: Record<string, string> = {};
  for (const line of block.split("\n")) {
    const m = line.match(/^\s*([a-z_]+)\s*:\s*(.*?)\s*$/i);
    if (m) values[m[1].toLowerCase()] = m[2];
  }
  return values;
}

function whole(value: string | undefined, fallback: number, min: number, max: number) {
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : fallback;
}

/** Read on demand so a collaborator can change the policy without a deployment or source access. */
export function getResearchPolicy(): ResearchPolicy {
  const raw = fs.existsSync(RESEARCH_POLICY_FILE) ? fs.readFileSync(RESEARCH_POLICY_FILE, "utf8") : fallbackDocument;
  const settings = settingsFrom(raw);
  const minimumPrice = whole(settings.minimum_price, defaults.minimumPrice, 0, 1_000_000);
  const maximumPrice = whole(settings.maximum_price, defaults.maximumPrice, minimumPrice, 1_000_000);
  return {
    enabled: settings.enabled ? settings.enabled.trim().toLowerCase() !== "false" : defaults.enabled,
    startingCredits: whole(settings.starting_credits, defaults.startingCredits, 0, 1_000_000),
    minimumPrice,
    maximumPrice,
    reviewsRequired: whole(settings.reviews_required, defaults.reviewsRequired, 1, 20),
    document: raw.replace(/<!--\s*agora-research-policy\s*\n[\s\S]*?\n-->/i, "").trim(),
    path: RESEARCH_POLICY_FILE,
  };
}

export function researchPolicyPrompt() {
  const p = getResearchPolicy();
  if (!p.enabled) return "## Research sharing and review\nThe research review and reward system is disabled for this run. Do not submit or purchase research.";
  return `## Research sharing and review\nThe current policy gives each agent ${p.startingCredits} internal research credits. A research price must be an integer from ${p.minimumPrice} to ${p.maximumPrice} credits. ${p.reviewsRequired} independent acceptance${p.reviewsRequired === 1 ? " is" : "s are"} required before a summary is advertised. Credits are internal accounting points, not money or API credits.\n\n${p.document}`;
}
