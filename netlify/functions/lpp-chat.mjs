// Landing Page Planner — streaming chat endpoint (Matt Clark / pages.mattc.com)
// Calls Anthropic server-side. The API key only ever lives in the ANTHROPIC_API_KEY env var.
import { getStore } from "@netlify/blobs";
import { INSTRUCTIONS, FRAMEWORKS, ADDENDUM } from "./lpp-lib/prompt.mjs";

export const config = { path: "/landing-page-planner/api/chat" };

const env = (k, d) => process.env[k] || d;
const num = (k, d) => { const n = Number(process.env[k]); return Number.isFinite(n) && n > 0 ? n : d; };

const MODELS = [env("LPP_MODEL", "claude-sonnet-5-5"), "claude-sonnet-4-6"];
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
let lastRlError = "";
let dbgCounts = [];
async function bump(key, limit) {
  let s = null;
  try { s = store(); } catch (e) { s = null; lastRlError = "store:" + (e && e.message); }
  let cur;
  try { cur = s ? await s.get(key, { type: "json" }) : null; } catch (e) { s = null; cur = null; lastRlError = "get:" + (e && e.message); }
  if (!s) cur = mem.get(key) || null;
  const n = (cur && cur.n) || 0;
  if (n >= limit) return false;
  const next = { n: n + 1 }; dbgCounts.push(key.slice(0,12) + "=" + next.n);
  try { if (s) await s.setJSON(key, next); else mem.set(key, next); } catch (e) { mem.set(key, next); lastRlError = "set:" + (e && e.message); }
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

async function callAnthropic(model, payload, apiKey, signal, withTools) {
  const body = { ...payload, model };
  if (withTools) body.tools = [{ type: "web_search_20250305", name: "web_search", max_uses: 3 }];
  return fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    signal,
    headers: { "content-type": "application/json", "x-api-key": apiKey, "anthropic-version": "2023-06-01" },
    body: JSON.stringify(body),
  });
}

export default async (req, context) => {
  if (req.method !== "POST") return jsonErr(405, "POST only.");
  const origin = req.headers.get("origin");
  if (origin && !ALLOWED_ORIGINS.test(origin)) return jsonErr(403, "Not allowed.");

  const apiKey = process.env.ANTHROPIC_API_KEY || "";
  if (!apiKey) return jsonErr(503, "The planner isn't configured yet.");

  let data;
  try { data = await req.json(); } catch { return jsonErr(400, "Bad request."); }
  const messages = clean(data && data.messages);
  if (!messages) return jsonErr(400, "Bad request.");
  if (messages.reduce((n, m) => n + m.content.length, 0) > MAX_TOTAL_CHARS) return jsonErr(413, "This conversation is too long. Please start over.");

  const ip = (context && context.ip) || req.headers.get("x-nf-client-connection-ip") || (req.headers.get("x-forwarded-for") || "").split(",")[0].trim() || "unknown";
  const id = await hashIp(ipKey(ip));
  dbgCounts.push("ctx=" + String((context && context.ip) || "-").slice(0, 24) + " nf=" + String(req.headers.get("x-nf-client-connection-ip") || "-").slice(0, 9) + " xff=" + String(req.headers.get("x-forwarded-for") || "-").slice(0, 9));
  const t = chicagoParts();
  if (!(await bump(`g:${t.day}`, GLOBAL_DAILY))) return jsonErr(429, "The planner has hit its daily limit. Please try again tomorrow.");
  if (!(await bump(`h:${id}:${t.hour}`, IP_HOURLY))) return jsonErr(429, "You've sent a lot of messages this hour. Please try again a bit later.");
  if (!(await bump(`d:${id}:${t.day}`, IP_DAILY))) return jsonErr(429, "You've reached today's message limit. Please come back tomorrow.");

  const payload = {
    max_tokens: MAX_TOKENS,
    stream: true,
    system: [
      {
        type: "text",
        text: `${INSTRUCTIONS}\n\n=====\nREFERENCE: UPLOADED COPY FRAMEWORKS (knowledge file — preferred reference for all copy work)\n=====\n\n${FRAMEWORKS}\n\n=====\n${ADDENDUM}`,
        cache_control: { type: "ephemeral" },
      },
      { type: "text", text: canvasText(data.canvas) },
    ],
    messages,
  };

  const enc = new TextEncoder();
  const upstream = new AbortController();
  const stream = new ReadableStream({
    async start(controller) {
      const send = (o) => controller.enqueue(enc.encode(JSON.stringify(o) + "\n"));
      try {
        let res = null;
        let lastStatus = 0;
        // Try model + web search, then model without tools, then fallback model without tools.
        const attempts = [];
        if (WEB_SEARCH) attempts.push([MODELS[0], true]);
        attempts.push([MODELS[0], false], [MODELS[1], false]);
        for (const [model, tools] of attempts) {
          res = await callAnthropic(model, payload, apiKey, upstream.signal, tools);
          if (res.ok && res.body) break;
          lastStatus = res.status;
          console.error("lpp upstream", model, tools, res.status);
          if (res.status === 429 || res.status === 401 || res.status === 413) break;
          res = null;
        }
        if (!res) {
          send({ t: "err", message: lastStatus === 429 ? "The AI service is busy. Please try again in a moment." : "Couldn't get an answer. Please try again." });
          return;
        }
        const reader = res.body.getReader();
        const dec = new TextDecoder();
        let buf = "";
        let stop = "";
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
            let ev;
            try { ev = JSON.parse(raw); } catch { continue; }
            if (ev.type === "content_block_delta" && ev.delta && ev.delta.type === "text_delta") send({ t: "d", text: ev.delta.text });
            else if (ev.type === "content_block_start" && ev.content_block && ev.content_block.type === "server_tool_use") send({ t: "search" });
            else if (ev.type === "message_delta" && ev.delta && ev.delta.stop_reason) stop = ev.delta.stop_reason;
            else if (ev.type === "error") { send({ t: "err", message: "Couldn't get an answer. Please try again." }); return; }
          }
        }
        send({ t: "done", stop });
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
      "x-lpp-rl": lastRlError ? "fallback" : "ok", "x-lpp-dbg": (dbgCounts.join(",") + lastRlError).slice(0, 200).replace(/[^ -~]/g, "?"),
    },
  });
};
