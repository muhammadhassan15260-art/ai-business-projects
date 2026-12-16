import { getPrisma } from "./db";
import { getSetting } from "./chatbot";
import { ensureDatabaseReady } from "./setup";

// AI for the "Try it live" projects on /projects/<slug>.
// Free Groq plan, same key as the website chatbot, but with its OWN daily limit
// (Setting "projects.dailyLimit", default 250) so the projects can never use up the chatbot's answers.
// Every project has a fixed instruction written here on the server: visitors can only fill in the
// project's form fields, never send their own instructions to the AI.

export const PROJECTS_DAILY_DEFAULT = 250;

const MODELS = () => [(process.env.GROQ_MODEL || "openai/gpt-oss-120b").trim(), "openai/gpt-oss-20b"];

/** Reserves one AI answer for today for the projects (UTC day). In-memory fallback when there is no database. */
const memUse = new Map<string, number>();
export async function takeProjectQuota() {
  const d = new Date().toISOString().slice(2, 10); // "26-12-12"
  const day = `p-${d}`; // fits ChatUsage.day CHAR(10), never collides with the chatbot's "2026-12-12" rows
  let limit = PROJECTS_DAILY_DEFAULT;
  if (await ensureDatabaseReady()) {
    const v = await getSetting("projects.dailyLimit");
    if (v !== null) limit = Math.max(0, Math.min(5000, Number(v) || 0));
    try {
      const prisma = getPrisma()!;
      await prisma.chatUsage.upsert({ where: { day }, create: { day, count: 0 }, update: {} });
      const r = await prisma.chatUsage.updateMany({ where: { day, count: { lt: limit } }, data: { count: { increment: 1 } } });
      return r.count === 1;
    } catch (e) {
      console.error("[projects] quota check failed", (e as Error).message);
    }
  }
  const n = memUse.get(day) ?? 0;
  if (n >= limit) return false;
  memUse.clear();
  memUse.set(day, n + 1);
  return true;
}

/** Pulls the first JSON object out of a model answer. */
export function parseJson(text: string): Record<string, unknown> | null {
  const a = text.indexOf("{");
  const b = text.lastIndexOf("}");
  if (a < 0 || b <= a) return null;
  try {
    const v = JSON.parse(text.slice(a, b + 1));
    return v && typeof v === "object" && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** Asks Groq for a JSON answer. Tries the main model, then the smaller one. Returns null when AI is unavailable. */
export async function askGroqJson(system: string, user: string, history: { role: "user" | "assistant"; content: string }[] = [], maxTokens = 1400) {
  const key = (process.env.GROQ_API_KEY || "").trim();
  if (!key) return null;
  for (const model of [...new Set(MODELS())]) {
    try {
      const res = await fetch(process.env.GROQ_API_URL || "https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({
          model,
          messages: [{ role: "system", content: system }, ...history, { role: "user", content: user }],
          temperature: 0.5,
          max_completion_tokens: maxTokens,
          reasoning_effort: "low",
          include_reasoning: false,
          response_format: { type: "json_object" },
        }),
        signal: AbortSignal.timeout(25000),
      });
      if (!res.ok) {
        if (res.status !== 429 && res.status < 500) console.error("[projects] Groq error", model, res.status, (await res.text()).slice(0, 200));
        continue;
      }
      const j = await res.json();
      const out = parseJson(String(j?.choices?.[0]?.message?.content ?? ""));
      if (out) return out;
    } catch (e) {
      console.error("[projects] Groq request failed", (e as Error).message);
    }
  }
  return null;
}
