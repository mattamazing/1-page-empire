// Landing Page Planner — streaming chat endpoint (Matt Clark / pages.mattc.com)
// Calls Anthropic server-side. The API key only ever lives in the ANTHROPIC_API_KEY env var.
import { getStore } from "@netlify/blobs";
import { INSTRUCTIONS, FRAMEWORKS, ADDENDUM } from "./lpp-lib/prompt.mjs";

export const config = { path: "/landing-page-planner/api/chat" };

const env = (k, d) => process.env[k] || d;
const num = (k, d) => { const n = Number(process.env[k]); return Number.isFinite(n) && n > 0 ? n : d; };

// Provider: "anthropic" (default) or "gemini". Flip with the LPP_PROVIDER env var.
const PROVIDER = env("LPP_PROVIDER", "anthropic").toLowerCase() === "gemini" ? "gemini" : "anthropic";
const MODELS = [env("LPP_MODEL", "claude-haiku-5-5"), env("LPP_FALLBACK_MODEL", "claude-haiku-4-5")];
// Primary Flash model, then cheaper/other fallbacks tried in order if it is overloaded (503) or over quota (429).
const GEMINI_MODELS = [env("LPP_GEMINI_MODEL", "gemini-3.8-flash"), ...env("LPP_GEMINI_FALLBACK", "gemini-3.5-flash-lite,gemini-3.1-flash-lite").split(",").map((x) => x.trim()).filter(Boolean)];
const GEMINI_THINKING = env("LPP_GEMINI_THINKING", "low"); // minimal | low | medium | high
const MAX_TOKENS = num("LPP_MAX_TOKENS", 4000);
const IP_HOURLY = num("LPP_IP_HOURLY", 40);
const IP_DAILY = num("LPP_IP_DAILY", 150);
const GLOBAL_DAILY = num("LPP_GLOBAL_DAILY", 800);
const MAX_MESSAGES = 60;
const MAX_USER_CHARS = 30000;      // a pasted full page can be long
const MAX_TOTAL_CHARS = 220000;
const MAX_CANVAS_CHARS = 40000;
const WEB_SEARCH = env("LPP_WEB_SEARCH", "on") !== "off";

const ALLOWED_ORIGINS = /^https:\/\/(pages\.mattc\.com|[a-z0-9-]+--vocal-axolotl-09e451\.netlify\.app|vocal-axolotl-09e451\.netlify\.app)$|^http:\/\/localhost(:\d+)?$/;

const mem = new Map(); // fallback counters if Blobs is unavailable
function store() {
  if (typeof globalThis.__LPP_BLOBS === "function") return globalThis.__LPP_BLOBS("lpp-rate");
  return getStore({ name: "lpp-rate", consistency: "strong" });
}
async function bump(key, limit) {
  let s = null;
  try { s = store(); } catch (e) { s = null; console.error("lpp rate-limit store", "store:", e && e.message); }
  let cur;
  try { cur = s ? await s.get(key, { type: "json" }) : null; } catch (e) { s = null; cur = null; console.error("lpp rate-limit store", "get:", e && e.message); }
  if (!s) cur = mem.get(key) || null;
  const n = (cur && cur.n) || 0;
  if (n >= limit) return false;
  const next = { n: n + 1 };
  try { if (s) await s.setJSON(key, next); else mem.set(key, next); } catch (e) { mem.set(key, next); console.error("lpp rate-limit store", "set:", e && e.message); }
  return true;
}

function chicagoParts(d = new Date()) {
  const f = new Intl.DateTimeFormat("en-CA", { timeZone: "America/Chicago", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", hour12: false });
  const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, hour: `${p.year}-${p.month}-${p.day}T${p.hour}` };
}
function ipKey(ip) {
  // IPv6 clients rotate addresses inside their /64, so rate-limit on the /64 prefix.
  if (!ip.includes(":") || ip.includes(".")) return ip;
  const [head, tail = ""] = ip.split("::");
  const h = head ? head.split(":") : [];
  const t = tail ? tail.split(":") : [];
  const groups = ip.includes("::") ? [...h, ...Array(Math.max(0, 8 - h.length - t.length)).fill("0"), ...t] : h;
  return groups.slice(0, 4).map((g) => g.toLowerCase().padStart(4, "0")).join(":");
}
async function hashIp(ip) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("lpp:" + ip));
  return Array.from(new Uint8Array(buf)).slice(0, 8).map((b) => b.toString(16).padStart(2, "0")).join("");
}

const jsonErr = (status, message) => new Response(JSON.stringify({ error: message }), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

function clean(messages) {
  if (!Array.isArray(messages)) return null;
  const out = [];
  for (const m of messages.slice(-MAX_MESSAGES)) {
    if (!m || (m.role !== "user" && m.role !== "assistant") || typeof m.content !== "string") return null;
    const content = m.content.slice(0, m.role === "user" ? MAX_USER_CHARS : 20000);
    if (!content.trim()) continue;
    out.push({ role: m.role, content });
  }
  // Anthropic needs first=user and alternating roles; merge consecutive same-role turns.
  while (out.length && out[0].role !== "user") out.shift();
  const merged = [];
  for (const m of out) {
    const last = merged[merged.length - 1];
    if (last && last.role === m.role) last.content += "\n\n" + m.content; else merged.push({ ...m });
  }
  if (!merged.length || merged[merged.length - 1].role !== "user") return null;
  return merged;
}

function canvasText(canvas) {
  if (!Array.isArray(canvas) || !canvas.length) return "CURRENT PAGE CANVAS: (empty — nothing is locked yet)";
  let t = "CURRENT PAGE CANVAS (locked sections, in page order):\n";
  for (const s of canvas.slice(0, 30)) {
    if (!s || typeof s.name !== "string" || typeof s.content !== "string") continue;
    t += `\n### ${s.name.slice(0, 80)}\n${s.content.slice(0, 8000)}\n`;
  }
  return t.slice(0, MAX_CANVAS_CHARS);
}


class UpstreamError extends Error {
  constructor(status, detail) { super("upstream " + status); this.status = status; this.detail = detail || ""; }
}

const SYSTEM_TEXT = `${INSTRUCTIONS}\n\n=====\nREFERENCE: UPLOADED COPY FRAMEWORKS (knowledge file — preferred reference for all copy work)\n=====\n\n${FRAMEWORKS}\n\n=====\n${ADDENDUM}`;

async function* sseEvents(res) {
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i).trim();
      buf = buf.slice(i + 1);
      if (!line.startsWith("data:")) continue;
      const raw = line.slice(5).trim();
      if (!raw || raw === "[DONE]") continue;
      try { yield JSON.parse(raw); } catch { /* ignore partial */ }
    }
  }
}

// ---- Anthropic (Claude) ----
async function* anthropicStream({ model, tools, messages, canvas, signal }) {
  const body = {
    model,
    max_tokens: MAX_TOKENS,
    stream: true,
    system: [
      { type: "text", text: SYSTEM_TEXT, cache_control: { type: "ephemeral" } },
      { type: "text", text: canvasText(canvas) },
    ],
    messages,
  };
  if (tools) body.tools = [{ type: "web_search_20250305", name: "web_search", max_uses: 3 }];
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    signal,
    headers: { "content-type": "application/json", "x-api-key": process.env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
    body: JSON.stringify(body),
  });
  if (!res.ok || !res.body) throw new UpstreamError(res.status);
  let stop = "";
  const usage = { in: 0, out: 0, cacheRead: 0, cacheWrite: 0, searches: 0 };
  for await (const ev of sseEvents(res)) {
    if (ev.type === "message_start" && ev.message && ev.message.usage) {
      const u = ev.message.usage;
      usage.in = u.input_tokens || 0; usage.cacheRead = u.cache_read_input_tokens || 0; usage.cacheWrite = u.cache_creation_input_tokens || 0;
    } else if (ev.type === "content_block_delta" && ev.delta && ev.delta.type === "text_delta") yield { t: "d", text: ev.delta.text };
    else if (ev.type === "content_block_start" && ev.content_block && ev.content_block.type === "server_tool_use") { usage.searches++; yield { t: "search" }; }
    else if (ev.type === "message_delta") {
      if (ev.delta && ev.delta.stop_reason) stop = ev.delta.stop_reason;
      if (ev.usage && ev.usage.output_tokens) usage.out = ev.usage.output_tokens;
    } else if (ev.type === "error") throw new UpstreamError(500, "stream error");
  }
  yield { t: "done", stop, usage, model };
}

// ---- Google Gemini ----
async function* geminiStream({ model, tools, messages, canvas, signal }) {
  // Canvas goes at the END of the last user turn (not into the system prompt) so Gemini's implicit
  // prefix caching can reuse the system prompt + earlier turns.
  const contents = messages.map((m, i) => {
    let text = m.content;
    if (i === messages.length - 1 && m.role === "user") text += `\n\n[APP CONTEXT — not typed by the user]\n${canvasText(canvas)}`;
    return { role: m.role === "assistant" ? "model" : "user", parts: [{ text }] };
  });
  const body = {
    systemInstruction: { parts: [{ text: SYSTEM_TEXT }] },
    contents,
    generationConfig: { maxOutputTokens: MAX_TOKENS, thinkingConfig: { thinkingLevel: GEMINI_THINKING } },
  };
  if (tools) body.tools = [{ google_search: {} }];
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`, {
    method: "POST",
    signal,
    headers: { "content-type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
    body: JSON.stringify(body),
  });
  if (!res.ok || !res.body) {
    let detail = "";
    try { const j = await res.json(); detail = (j && j.error && j.error.status) || ""; } catch {}
    throw new UpstreamError(res.status, detail);
  }
  let stop = "";
  let searched = false;
  const usage = { in: 0, out: 0, thoughts: 0, cached: 0, searches: 0 };
  for await (const ev of sseEvents(res)) {
    if (ev.promptFeedback && ev.promptFeedback.blockReason) throw new UpstreamError(400, "blocked");
    const c = ev.candidates && ev.candidates[0];
    if (c) {
      for (const part of (c.content && c.content.parts) || []) {
        if (part.thought) continue;
        if (typeof part.text === "string" && part.text) yield { t: "d", text: part.text };
      }
      const gm = c.groundingMetadata;
      if (gm && gm.webSearchQueries && gm.webSearchQueries.length && !searched) { searched = true; usage.searches = gm.webSearchQueries.length; yield { t: "search" }; }
      if (c.finishReason) stop = c.finishReason === "MAX_TOKENS" ? "max_tokens" : c.finishReason === "STOP" ? "end_turn" : c.finishReason;
    }
    const u = ev.usageMetadata;
    if (u) { usage.in = u.promptTokenCount || 0; usage.out = u.candidatesTokenCount || 0; usage.thoughts = u.thoughtsTokenCount || 0; usage.cached = u.cachedContentTokenCount || 0; }
  }
  if (stop && stop !== "end_turn" && stop !== "max_tokens") console.error("lpp gemini finishReason", stop);
  yield { t: "done", stop, usage, model };
}

function attemptsFor(provider) {
  if (provider === "gemini") {
    const a = [];
    if (WEB_SEARCH) a.push([GEMINI_MODELS[0], true]);
    a.push([GEMINI_MODELS[0], false]);
    for (const m of GEMINI_MODELS.slice(1)) if (m !== GEMINI_MODELS[0]) a.push([m, false]);
    return a;
  }
  const a = [];
  if (WEB_SEARCH) a.push([MODELS[0], true]);
  a.push([MODELS[0], false], [MODELS[1], false]);
  return a;
}

export default async (req, context) => {
  if (req.method !== "POST") return jsonErr(405, "POST only.");
  const origin = req.headers.get("origin");
  if (origin && !ALLOWED_ORIGINS.test(origin)) return jsonErr(403, "Not allowed.");

  const keyVar = PROVIDER === "gemini" ? "GEMINI_API_KEY" : "ANTHROPIC_API_KEY";
  if (!process.env[keyVar]) return jsonErr(503, "The planner isn't configured yet.");

  let data;
  try { data = await req.json(); } catch { return jsonErr(400, "Bad request."); }
  const messages = clean(data && data.messages);
  if (!messages) return jsonErr(400, "Bad request.");
  if (messages.reduce((n, m) => n + m.content.length, 0) > MAX_TOTAL_CHARS) return jsonErr(413, "This conversation is too long. Please start over.");

  const ip = (context && context.ip) || req.headers.get("x-nf-client-connection-ip") || (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "unknown";
  const id = await hashIp(ipKey(ip));
  const t = chicagoParts();
  if (!(await bump(`g:${t.day}`, GLOBAL_DAILY))) return jsonErr(429, "The planner has hit its daily limit. Please try again tomorrow.");
  if (!(await bump(`h:${id}:${t.hour}`, IP_HOURLY))) return jsonErr(429, "You've sent a lot of messages this hour. Please try again a bit later.");
  if (!(await bump(`d:${id}:${t.day}`, IP_DAILY))) return jsonErr(429, "You've reached today's message limit. Please come back tomorrow.");

  const enc = new TextEncoder();
  const upstream = new AbortController();
  const run = PROVIDER === "gemini" ? geminiStream : anthropicStream;
  const stream = new ReadableStream({
    async start(controller) {
      const send = (o) => controller.enqueue(enc.encode(JSON.stringify(o) + "\n"));
      try {
        let lastStatus = 0;
        let finished = false;
        const queue = attemptsFor(PROVIDER);
        let retried503 = false;
        for (let qi = 0; qi < queue.length; qi++) {
          const [model, tools] = queue[qi];
          let started = false;
          try {
            for await (const ev of run({ model, tools, messages, canvas: data.canvas, signal: upstream.signal })) {
              started = true;
              if (ev.t === "done") console.log("lpp usage", JSON.stringify({ provider: PROVIDER, model: ev.model, stop: ev.stop, ...ev.usage }));
              send(ev);
              if (ev.t === "done") finished = true;
            }
            if (finished) break;
            if (started) { send({ t: "err", message: "Couldn't get an answer. Please try again." }); return; }
            lastStatus = 0;
          } catch (e) {
            if (upstream.signal.aborted) return;
            lastStatus = (e && e.status) || 0;
            console.error("lpp upstream", PROVIDER, model, tools, lastStatus, (e && e.detail) || (e && e.message));
            if (started) { send({ t: "err", message: "Couldn't get an answer. Please try again." }); return; }
            if (lastStatus === 401 || lastStatus === 413) break;
            if (lastStatus === 503 && !retried503) { retried503 = true; await new Promise((r) => setTimeout(r, 1500)); qi--; continue; }
            // Anthropic: a 429 means we're out of capacity, stop. Gemini: 429 can be a per-model quota, so try the next model.
            if (lastStatus === 429 && PROVIDER !== "gemini") break;
          }
        }
        if (!finished) send({ t: "err", message: lastStatus === 429 || lastStatus === 503 ? "The AI service is busy. Please try again in a moment." : "Couldn't get an answer. Please try again." });
      } catch (e) {
        if (!upstream.signal.aborted) {
          console.error("lpp stream error", e && e.message);
          try { send({ t: "err", message: "Couldn't get an answer. Please try again." }); } catch {}
        }
      } finally {
        try { controller.close(); } catch {}
      }
    },
    cancel() { upstream.abort(); },
  });

  return new Response(stream, {
    headers: {
      "content-type": "application/x-ndjson; charset=utf-8",
      "cache-control": "no-store",
      "x-robots-tag": "noindex, nofollow",
      "x-accel-buffering": "no",
    },
  });
};
