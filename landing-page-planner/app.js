(() => {
"use strict";
const API = "api/chat";
const KEY = "lpp.v1";
const $ = (id) => document.getElementById(id);
const el = { scroller: $("scroller"), msgs: $("msgs"), start: $("start"), status: $("status"), errbar: $("errbar"), errtext: $("errtext"), input: $("input"), send: $("send"), stop: $("stop"), composer: $("composer"), canvasBody: $("canvasBody"), canvasCount: $("canvasCount") };

// Canonical canvas order (new-page flow first, then audit sections).
const ORDER = ["Product & Differentiation","Hook & Angle","Headline","Core Benefits","Product Specs & Facts","Subheadline & Hero Bullets","Features → Benefits","Trust Assets","Social Proof","Offer","Scarcity & Urgency","Guarantee","FAQ","Final CTA","Audit Score","Element Coverage","Priority Fixes","Compliance Scan"];

let state = load();      // { messages:[{role,content}], canvas:[{name,content}], picked:{idx:n} }
let busy = false, aborter = null;

function load() {
  try { const s = JSON.parse(localStorage.getItem(KEY) || "null"); if (s && Array.isArray(s.messages)) return { messages: s.messages, canvas: Array.isArray(s.canvas) ? s.canvas : [], picked: s.picked || {} }; } catch {}
  return { messages: [], canvas: [], picked: {} };
}
function save() { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch {} }

/* ---------- tiny safe markdown ---------- */
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
function inline(s) {
  s = esc(s);
  const codes = [];
  s = s.replace(/`([^`]+)`/g, (_, c) => { codes.push(c); return "\u0000" + (codes.length - 1) + "\u0000"; });
  s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
  s = s.replace(/\*\*([^*]+?)\*\*/g, "<strong>$1</strong>");
  s = s.replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\w)/g, "$1<em>$2</em>");
  s = s.replace(/(^|[^\w])_([^_\s][^_]*?)_(?!\w)/g, "$1<em>$2</em>");
  return s.replace(/\u0000(\d+)\u0000/g, (_, i) => "<code>" + codes[+i] + "</code>");
}
function md(src) {
  const lines = src.replace(/\r/g, "").split("\n");
  let out = "", i = 0, para = [];
  const flush = () => { if (para.length) { out += "<p>" + para.map(inline).join("<br>") + "</p>"; para = []; } };
  const isTableSep = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l || "");
  const cells = (l) => l.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
  const listRe = /^(\s*)([-*•]|\d+[.)])\s+(.*)$/;
  while (i < lines.length) {
    const l = lines[i];
    if (/^```/.test(l)) { flush(); let code = []; i++; while (i < lines.length && !/^```/.test(lines[i])) code.push(lines[i++]); i++; out += "<pre><code>" + esc(code.join("\n")) + "</code></pre>"; continue; }
    if (!l.trim()) { flush(); i++; continue; }
    let m;
    if ((m = l.match(/^(#{1,4})\s+(.*)$/))) { flush(); out += `<h${m[1].length}>${inline(m[2])}</h${m[1].length}>`; i++; continue; }
    if (/^\s*([-*_])\1\1+\s*$/.test(l)) { flush(); out += "<hr>"; i++; continue; }
    if (l.includes("|") && isTableSep(lines[i + 1])) {
      flush(); const head = cells(l); i += 2; const rows = [];
      while (i < lines.length && lines[i].includes("|") && lines[i].trim()) rows.push(cells(lines[i++]));
      out += '<div class="tablewrap"><table><thead><tr>' + head.map((c) => "<th>" + inline(c) + "</th>").join("") + "</tr></thead><tbody>" + rows.map((r) => "<tr>" + head.map((_, k) => "<td>" + inline(r[k] || "") + "</td>").join("") + "</tr>").join("") + "</tbody></table></div>";
      continue;
    }
    if (/^\s*>/.test(l)) { flush(); let q = []; while (i < lines.length && /^\s*>/.test(lines[i])) q.push(lines[i++].replace(/^\s*>\s?/, "")); out += "<blockquote>" + md(q.join("\n")) + "</blockquote>"; continue; }
    if ((m = l.match(listRe))) {
      flush();
      const items = []; // {indent, ordered, text}
      while (i < lines.length) {
        const mm = lines[i].match(listRe);
        if (mm) { items.push({ indent: mm[1].replace(/\t/g, "  ").length, ordered: /\d/.test(mm[2]), text: mm[3] }); i++; }
        else if (lines[i].trim() && /^\s{2,}\S/.test(lines[i]) && items.length) { items[items.length - 1].text += " " + lines[i].trim(); i++; }
        else if (!lines[i].trim() && lines[i + 1] && listRe.test(lines[i + 1])) i++;
        else break;
      }
      out += renderList(items);
      continue;
    }
    para.push(l); i++;
  }
  flush();
  return out;
}
function renderList(items) {
  let html = "", stack = []; // {indent, tag}
  for (const it of items) {
    const tag = it.ordered ? "ol" : "ul";
    while (stack.length && it.indent < stack[stack.length - 1].indent) { html += "</li></" + stack.pop().tag + ">"; }
    if (!stack.length || it.indent > stack[stack.length - 1].indent) { html += "<" + tag + "><li>"; stack.push({ indent: it.indent, tag }); }
    else html += "</li><li>";
    html += inline(it.text);
  }
  while (stack.length) html += "</li></" + stack.pop().tag + ">";
  return html;
}

/* ---------- assistant message parsing: locked blocks + option buttons ---------- */
const LOCK_RE = /<locked\s+section\s*=\s*"([^"]+)"\s*>([\s\S]*?)<\/locked>/gi;
function parseAssistant(raw) {
  const locks = [];
  let visible = raw.replace(LOCK_RE, (_, name, body) => { locks.push({ name: name.trim(), content: body.trim() }); return ""; });
  let locking = false;
  const open = visible.search(/<locked\b/i);
  if (open >= 0) { visible = visible.slice(0, open); locking = true; }
  else { const partial = visible.match(/<l(?:o(?:c(?:k(?:e(?:d)?)?)?)?)?$/i); if (partial) visible = visible.slice(0, partial.index); }
  return { visible: visible.trim(), locks, locking };
}
const KEYCAP = "(?:[0-9]\\uFE0F?\\u20E3|\\u{1F51F})";
const OPT_RE = new RegExp("^\\s*(?:[-*]\\s+)?(\\*\\*|__)?\\s*(" + KEYCAP + ")\\s*(\\*\\*|__)?(.*)$", "u");
function parseOpt(line) {
  const m = line.match(OPT_RE); if (!m) return null;
  let rest = m[4].replace(/^\s*[.):\-–—]?\s*/, "");
  const text = m[1] && m[3] ? rest : m[1] ? m[1] + rest : m[3] ? m[3] + rest : rest;
  return { n: keyNum(m[2]), text: text.trim() };
}
function keyNum(k) { return k === "\u{1F51F}" ? 10 : parseInt(k[0], 10); }
function segments(text) {
  const lines = text.split("\n"), segs = [];
  let buf = [], i = 0;
  const flush = () => { if (buf.length) { segs.push({ t: "md", text: buf.join("\n") }); buf = []; } };
  while (i < lines.length) {
    if (!OPT_RE.test(lines[i])) { buf.push(lines[i++]); continue; }
    flush();
    const items = [];
    while (i < lines.length) {
      const mm = parseOpt(lines[i]);
      if (mm) { items.push(mm); i++; continue; }
      if (!lines[i].trim()) { let j = i; while (j < lines.length && !lines[j].trim()) j++; if (j < lines.length && OPT_RE.test(lines[j])) { i = j; continue; } break; }
      const indented = /^\s{2,}\S/.test(lines[i]);
      const closing = /\b(reply|respond|answer|type|pick|choose|select|send)\b[^.\n]*\b(number|digit)/i.test(lines[i]);
      if (!closing && (indented || !/^\s*([#>|]|[-*]\s)/.test(lines[i]))) { // continuation line of previous option
        items[items.length - 1].text += " " + lines[i].trim(); i++; continue;
      }
      break;
    }
    segs.push({ t: "opts", items });
  }
  flush();
  return segs;
}

/* ---------- rendering ---------- */
function renderAssistant(raw, interactive, idx, streaming) {
  const p = parseAssistant(raw);
  const bubble = document.createElement("div");
  bubble.className = "bubble";
  let html = "";
  for (const s of segments(p.visible)) {
    if (s.t === "md") html += md(s.text);
    else {
      const picked = state.picked[idx];
      html += '<div class="opts' + (interactive ? "" : " used") + '" role="group" aria-label="Options">' + s.items.map((it) => '<button type="button" class="opt' + (picked === it.n ? " picked" : "") + '" data-n="' + it.n + '"' + (interactive ? "" : " tabindex=\"-1\" aria-disabled=\"true\"") + '><span class="opt-n">' + it.n + '</span><span class="opt-t">' + inline(it.text) + "</span></button>").join("") + "</div>";
    }
  }
  if (p.locking && streaming) html += '<p class="status" style="margin:0">Locking to the canvas…</p>';
  bubble.innerHTML = html;
  return { bubble, parsed: p };
}
function renderMessages(streamingIdx) {
  el.msgs.innerHTML = "";
  const lastAsst = (() => { for (let k = state.messages.length - 1; k >= 0; k--) if (state.messages[k].role === "assistant") return k; return -1; })();
  const lastIsAsst = state.messages.length && state.messages[state.messages.length - 1].role === "assistant";
  state.messages.forEach((m, idx) => {
    const wrap = document.createElement("div");
    wrap.className = "msg " + m.role;
    if (m.role === "user") { const b = document.createElement("div"); b.className = "bubble"; b.textContent = m.content; wrap.appendChild(b); }
    else {
      const interactive = !busy && idx === lastAsst && lastIsAsst;
      const { bubble } = renderAssistant(m.content, interactive, idx, idx === streamingIdx);
      if (idx === streamingIdx) bubble.classList.add("typing");
      wrap.appendChild(bubble);
    }
    el.msgs.appendChild(wrap);
  });
  el.start.hidden = state.messages.length > 0;
}
function nearBottom() { const s = el.scroller; return s.scrollHeight - s.scrollTop - s.clientHeight < 140; }
function toBottom() { el.scroller.scrollTop = el.scroller.scrollHeight; }

function sortCanvas() {
  const rank = (n) => { const i = ORDER.indexOf(n); return i < 0 ? 999 : i; };
  state.canvas.sort((a, b) => rank(a.name) - rank(b.name));
}
function renderCanvas(flashName) {
  el.canvasCount.textContent = state.canvas.length;
  el.canvasBody.innerHTML = "";
  if (!state.canvas.length) { const p = document.createElement("p"); p.className = "empty"; p.textContent = "Nothing is locked yet. When you confirm a section in the chat, it lands here."; el.canvasBody.appendChild(p); return; }
  for (const s of state.canvas) {
    const d = document.createElement("div");
    d.className = "sec" + (s.name === flashName ? " flash" : "");
    d.innerHTML = '<div class="sec-head"><span class="sec-name"></span><span class="sec-acts"><button class="link-btn" data-act="copy" type="button">Copy</button><button class="link-btn" data-act="del" type="button">Remove</button></span></div><div class="bubble"></div>';
    d.querySelector(".sec-name").textContent = s.name;
    d.querySelector(".bubble").innerHTML = md(s.content);
    d.dataset.name = s.name;
    el.canvasBody.appendChild(d);
  }
  const f = el.canvasBody.querySelector(".flash"); if (f) f.scrollIntoView({ block: "nearest" });
}
function applyLocks(locks) {
  let last = "";
  for (const l of locks) {
    if (!l.name || !l.content) continue;
    const ex = state.canvas.find((s) => s.name === l.name);
    if (ex) ex.content = l.content; else state.canvas.push({ name: l.name, content: l.content });
    last = l.name;
  }
  if (locks.length) { sortCanvas(); save(); renderCanvas(last); }
}
function canvasMarkdown() {
  let t = "# Page canvas\n\n_Planned with the Landing page planner by Matt Clark (https://mattc.com)_\n";
  for (const s of state.canvas) t += "\n## " + s.name + "\n\n" + s.content.trim() + "\n";
  return t;
}
async function copyText(t) { try { await navigator.clipboard.writeText(t); return true; } catch { const ta = document.createElement("textarea"); ta.value = t; document.body.appendChild(ta); ta.select(); let ok = false; try { ok = document.execCommand("copy"); } catch {} ta.remove(); return ok; } }
function flashBtn(b, msg) { const o = b.textContent; b.textContent = msg; setTimeout(() => (b.textContent = o), 1400); }

/* ---------- chat ---------- */
function setBusy(v) { busy = v; el.send.hidden = v; el.stop.hidden = !v; el.input.disabled = false; }
function showErr(msg) { el.errtext.textContent = msg; $("retry").hidden = !(state.messages.length && state.messages[state.messages.length - 1].role === "user"); el.errbar.hidden = false; }
function hideErr() { el.errbar.hidden = true; }
function setStatus(t) { if (t) { el.status.textContent = t; el.status.hidden = false; } else el.status.hidden = true; }

async function run() {
  hideErr(); setStatus("");
  setBusy(true);
  const payloadMsgs = state.messages.map((m) => ({ role: m.role, content: m.content }));
  state.messages.push({ role: "assistant", content: "" });
  const idx = state.messages.length - 1;
  renderMessages(idx); toBottom();
  aborter = new AbortController();
  let gotText = false, gotDone = false, failed = "";
  try {
    const res = await fetch(API, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ messages: payloadMsgs, canvas: state.canvas }), signal: aborter.signal });
    if (!res.ok || !res.body) {
      let msg = "Couldn't get an answer. Please try again.";
      try { const j = await res.json(); if (j && j.error) msg = j.error; } catch {}
      throw Object.assign(new Error(msg), { shown: true });
    }
    const reader = res.body.getReader(), dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl, changed = false;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim(); buf = buf.slice(nl + 1);
        if (!line) continue;
        let ev; try { ev = JSON.parse(line); } catch { continue; }
        if (ev.t === "d") { state.messages[idx].content += ev.text; gotText = true; changed = true; setStatus(""); }
        else if (ev.t === "search") setStatus("Searching the web…");
        else if (ev.t === "err") failed = ev.message || "Couldn't get an answer. Please try again.";
        else if (ev.t === "done" && (gotDone = true) && ev.stop === "max_tokens") { state.messages[idx].content += "\n\n_(The reply hit the length limit. Say “continue” to keep going.)_"; changed = true; }
      }
      if (changed) { const stick = nearBottom(); renderMessages(idx); if (stick) toBottom(); }
    }
  } catch (e) {
    if (e && e.name === "AbortError") { /* user stopped */ }
    else failed = (e && e.shown && e.message) || "Couldn't reach the planner. Check your connection and try again.";
  }
  const wasStopped = aborter && aborter.signal.aborted;
  aborter = null;
  setStatus("");
  if (!failed && !gotDone && !wasStopped && gotText) failed = "The connection dropped before the reply finished. Say “continue” to pick up where it stopped.";
  const content = state.messages[idx].content;
  if (!content.trim()) state.messages.pop();
  else applyLocks(parseAssistant(content).locks);
  setBusy(false);
  save();
  renderMessages(-1);
  if (failed) showErr(failed);
  if (content.trim()) toBottom();
  if (!failed && !isTouch()) el.input.focus();
}
function isTouch() { return window.matchMedia && matchMedia("(pointer:coarse)").matches; }

function submit(text) {
  text = (text || "").trim();
  if (!text || busy) return;
  state.messages.push({ role: "user", content: text });
  save(); el.input.value = ""; autosize();
  renderMessages(-1); toBottom();
  run();
}
function autosize() { el.input.style.height = "auto"; el.input.style.height = Math.min(el.input.scrollHeight, window.innerHeight * 0.4) + "px"; }

/* ---------- events ---------- */
el.composer.addEventListener("submit", (e) => { e.preventDefault(); submit(el.input.value); });
el.input.addEventListener("input", autosize);
el.input.addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.shiftKey && !isTouch() && !e.isComposing) { e.preventDefault(); submit(el.input.value); } });
el.stop.addEventListener("click", () => { if (aborter) aborter.abort(); });
$("retry").addEventListener("click", () => { if (!busy && state.messages.length && state.messages[state.messages.length - 1].role === "user") run(); else hideErr(); });
document.querySelectorAll("[data-start]").forEach((b) => b.addEventListener("click", () => submit(b.dataset.start)));
el.msgs.addEventListener("click", (e) => {
  const b = e.target.closest(".opt"); if (!b || busy) return;
  const g = b.closest(".opts"); if (g.classList.contains("used")) return;
  const n = b.dataset.n; state.picked[state.messages.length - 1] = +n;
  submit(n);
});
$("startOver").addEventListener("click", () => {
  if (state.messages.length || state.canvas.length) { if (!confirm("Start over? This clears the conversation and the page canvas in this browser.")) return; }
  if (aborter) aborter.abort();
  state = { messages: [], canvas: [], picked: {} }; save(); hideErr(); setStatus("");
  setBusy(false); renderMessages(-1); renderCanvas(); document.body.classList.remove("canvas-open"); el.scroller.scrollTop = 0;
});
$("canvasToggle").addEventListener("click", () => document.body.classList.add("canvas-open"));
$("canvasClose").addEventListener("click", () => document.body.classList.remove("canvas-open"));
document.addEventListener("keydown", (e) => { if (e.key === "Escape") document.body.classList.remove("canvas-open"); });
$("copyAll").addEventListener("click", async (e) => { if (!state.canvas.length) return flashBtn(e.target, "Nothing to copy yet"); flashBtn(e.target, (await copyText(canvasMarkdown())) ? "Copied" : "Copy failed"); });
$("dlAll").addEventListener("click", (e) => {
  if (!state.canvas.length) return flashBtn(e.target, "Nothing to download yet");
  const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([canvasMarkdown()], { type: "text/markdown" }));
  a.download = "page-canvas.md"; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 500);
});
el.canvasBody.addEventListener("click", async (e) => {
  const b = e.target.closest("[data-act]"); if (!b) return;
  const name = b.closest(".sec").dataset.name, s = state.canvas.find((x) => x.name === name); if (!s) return;
  if (b.dataset.act === "copy") flashBtn(b, (await copyText(s.content)) ? "Copied" : "Failed");
  else if (confirm("Remove “" + name + "” from the canvas?")) { state.canvas = state.canvas.filter((x) => x.name !== name); save(); renderCanvas(); }
});

/* ---------- init ---------- */
renderMessages(-1); renderCanvas(); toBottom();
const lastM = state.messages[state.messages.length - 1];
if (lastM && lastM.role === "user") showErr("The last message didn't get an answer.");
window.__lpp = { parseAssistant, segments, md, state: () => state }; // for tests
})();
