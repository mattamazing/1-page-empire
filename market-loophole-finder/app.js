// Market Loophole Finder — client app (Matt Clark / pages.mattc.com)
(() => {
  const API_URL = "/market-loophole-finder/api/analyze";
  const STORAGE_KEY = "mlf_history_v1";
  const MAX_HISTORY = 8;

  const $ = (id) => document.getElementById(id);

  const tabQuick = $("tabQuick");
  const tabDeep = $("tabDeep");
  const form = $("mlfForm");
  const productEl = $("product");
  const categoryEl = $("category");
  const priceEl = $("price");
  const notesEl = $("notes");
  const reviewsEl = $("reviews");
  const reviewsGroup = $("reviewsGroup");
  const reviewCounter = $("reviewCounter");
  const submitBtn = $("submitBtn");
  const stopBtn = $("stopBtn");
  const modeNote = $("modeNote");
  const formError = $("formError");
  const statusBar = $("statusBar");
  const statusText = $("statusText");
  const resultWrap = $("resultWrap");
  const resultBadge = $("resultBadge");
  const resultTitle = $("resultTitle");
  const resultMeta = $("resultMeta");
  const reportBody = $("reportBody");
  const howSection = $("howSection");
  const newScanBtn = $("newScanBtn");
  const copyReportBtn = $("copyReportBtn");
  const downloadBtn = $("downloadBtn");
  const copyPromptBtn = $("copyPromptBtn");
  const switchDeepBtn = $("switchDeepBtn");
  const historySection = $("historySection");
  const historyList = $("historyList");
  const clearHistoryBtn = $("clearHistoryBtn");

  let mode = "quick";
  let controller = null;
  let currentReport = "";
  let currentMeta = null;

  function setMode(nextMode) {
    mode = nextMode === "deep" ? "deep" : "quick";
    const isDeep = mode === "deep";
    tabQuick.classList.toggle("active", !isDeep);
    tabQuick.setAttribute("aria-selected", String(!isDeep));
    tabDeep.classList.toggle("active", isDeep);
    tabDeep.setAttribute("aria-selected", String(isDeep));
    reviewsGroup.hidden = !isDeep;
    submitBtn.textContent = isDeep ? "Analyze pasted reviews" : "Find market loopholes";
    modeNote.textContent = isDeep
      ? "Codes the reviews you pasted into ranked personas, exact verbatim quotes, top complaints, and your winning Category-of-One angle."
      : "Maps likely buyer personas, core desires, top 5 competitor blindspots, your winning loophole, and a prompt to verify with real Amazon reviews.";
    clearError();
  }

  tabQuick.addEventListener("click", () => setMode("quick"));
  tabDeep.addEventListener("click", () => setMode("deep"));

  document.querySelectorAll(".chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      productEl.value = chip.dataset.product || "";
      categoryEl.value = chip.dataset.category || "";
      priceEl.value = chip.dataset.price || "";
      productEl.focus();
      clearError();
    });
  });

  reviewsEl.addEventListener("input", () => {
    const len = reviewsEl.value.length;
    const estReviews = reviewsEl.value.trim() ? reviewsEl.value.split(/\n\s*\n+/).filter((b) => b.trim().length > 20).length : 0;
    reviewCounter.textContent = estReviews > 0
      ? `${len.toLocaleString()} chars · ~${estReviews} blocks`
      : `${len.toLocaleString()} chars`;
  });

  function showError(msg) {
    formError.textContent = msg;
    formError.hidden = false;
  }
  function clearError() {
    formError.textContent = "";
    formError.hidden = true;
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function formatInline(raw) {
    const codes = [];
    let s = escapeHtml(raw).replace(/`([^`]+)`/g, (_, c) => {
      codes.push(`<code>${c}</code>`);
      return `\u0000${codes.length - 1}\u0000`;
    });
    s = s.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>');
    s = s.replace(/\*\*([^*]+?)\*\*/g, "<strong>$1</strong>");
    s = s.replace(/(^|[^*\w])\*([^*\s][^*]*?)\*(?!\w)/g, "$1<em>$2</em>");
    return s.replace(/\u0000(\d+)\u0000/g, (_, i) => codes[Number(i)] || "");
  }

  function renderMarkdown(md) {
    const lines = String(md || "").replace(/\r\n/g, "\n").split("\n");
    const out = [];
    let i = 0;

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();

      if (!trimmed) { i++; continue; }

      // Fenced code block
      if (trimmed.startsWith("```")) {
        const buf = [];
        i++;
        while (i < lines.length && !lines[i].trim().startsWith("```")) {
          buf.push(lines[i]);
          i++;
        }
        i++;
        out.push(`<div class="code-block-wrap"><button type="button" class="code-copy-btn">Copy prompt</button><pre>${escapeHtml(buf.join("\n"))}</pre></div>`);
        continue;
      }

      // Headings
      const hm = trimmed.match(/^(#{1,4})\s+(.+)$/);
      if (hm) {
        const level = hm[1].length <= 2 ? 2 : 3;
        out.push(`<h${level}>${formatInline(hm[2].trim())}</h${level}>`);
        i++;
        continue;
      }

      // Markdown table
      if (trimmed.startsWith("|") && i + 1 < lines.length && /^\|[\s|:-]+\|$/.test(lines[i + 1].trim())) {
        const parseRow = (r) => r.trim().replace(/^\|/, "").replace(/\|$/, "").split("|").map((c) => c.trim());
        const headers = parseRow(lines[i]);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim().startsWith("|")) {
          rows.push(parseRow(lines[i]));
          i++;
        }
        const thead = `<thead><tr>${headers.map((h) => `<th>${formatInline(h)}</th>`).join("")}</tr></thead>`;
        const tbody = `<tbody>${rows.map((r) => `<tr>${headers.map((_, ci) => `<td>${formatInline(r[ci] || "")}</td>`).join("")}</tr>`).join("")}</tbody>`;
        out.push(`<div class="table-wrap"><table>${thead}${tbody}</table></div>`);
        continue;
      }

      // Blockquote
      if (trimmed.startsWith(">")) {
        const buf = [];
        while (i < lines.length && lines[i].trim().startsWith(">")) {
          buf.push(lines[i].trim().replace(/^>\s?/, ""));
          i++;
        }
        out.push(`<blockquote>${buf.map(formatInline).join("<br>")}</blockquote>`);
        continue;
      }

      // Unordered list
      if (/^[-*]\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^[-*]\s+/.test(lines[i].trim())) {
          items.push(`<li>${formatInline(lines[i].trim().replace(/^[-*]\s+/, ""))}</li>`);
          i++;
        }
        out.push(`<ul>${items.join("")}</ul>`);
        continue;
      }

      // Ordered list
      if (/^\d+\.\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
          items.push(`<li>${formatInline(lines[i].trim().replace(/^\d+\.\s+/, ""))}</li>`);
          i++;
        }
        out.push(`<ol>${items.join("")}</ol>`);
        continue;
      }

      // Horizontal rule
      if (/^---+$/.test(trimmed)) { i++; continue; }

      // Paragraph
      const p = [];
      while (i < lines.length) {
        const t = lines[i].trim();
        if (!t || t.startsWith("#") || t.startsWith("```") || t.startsWith(">") || /^[-*]\s+/.test(t) || /^\d+\.\s+/.test(t) || (t.startsWith("|") && lines[i + 1] && /^\|[\s|:-]+\|$/.test(lines[i + 1].trim()))) break;
        p.push(t);
        i++;
      }
      out.push(`<p>${formatInline(p.join(" "))}</p>`);
    }

    return out.join("");
  }

  function wireCodeCopyButtons() {
    reportBody.querySelectorAll(".code-copy-btn").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const pre = btn.parentElement.querySelector("pre");
        if (!pre) return;
        try {
          await navigator.clipboard.writeText(pre.textContent || "");
          btn.textContent = "Copied!";
          setTimeout(() => { btn.textContent = "Copy prompt"; }, 1800);
        } catch {
          btn.textContent = "Select & copy";
        }
      });
    });
  }

  function buildDeepDivePrompt(product) {
    const p = product || productEl.value.trim() || "[your product idea]";
    return `Analyze the real customer reviews below for "${p}" using Matt Clark's review-analysis framework.

Rules:
- Use ONLY the reviews I paste below. Quote verbatim and never invent quotes or percentages.
- Plain, direct English. Sentence case headings.

Give me:
1. Sample snapshot (review count, positive vs negative mix, and data limits).
2. Top 2–5 buyer personas ranked by review share (count & %), with triggers, priorities, objections, and verbatim quotes.
3. What buyers actually want (desired outcomes + exact reusable buyer phrases).
4. Top recurring 1–3 star complaints & competitor blindspots, ranked by count, with verbatim evidence.
5. One winning market loophole (Category-of-One positioning statement + concrete product/offer tweak + 3 listicle headline hooks: "[N] reasons why [buyer] are switching to [angle]").
6. Any risky groups or claims to avoid.

Here are the raw reviews:
[PASTE 30–100+ MIXED 1–3 STAR AND 4–5 STAR AMAZON/COMPETITOR REVIEWS HERE]`;
  }

  function renderReport(md, meta) {
    currentReport = md;
    currentMeta = meta;
    resultBadge.textContent = meta.mode === "deep" ? "Deep review analyzer" : "Quick loophole scan";
    resultTitle.textContent = meta.product;
    const parts = [];
    if (meta.category) parts.push(meta.category);
    if (meta.price) parts.push(`Target price: ${meta.price}`);
    if (meta.createdAt) parts.push(new Date(meta.createdAt).toLocaleString());
    resultMeta.textContent = parts.join(" · ");
    reportBody.innerHTML = renderMarkdown(md);
    wireCodeCopyButtons();
    resultWrap.hidden = false;
    howSection.hidden = true;
    newScanBtn.hidden = false;
    switchDeepBtn.hidden = meta.mode === "deep";
  }

  function loadHistory() {
    try {
      const raw = localStorage.getItem(STORAGE_KEY);
      const arr = raw ? JSON.parse(raw) : [];
      return Array.isArray(arr) ? arr : [];
    } catch { return []; }
  }

  function saveHistoryItem(item) {
    try {
      const list = loadHistory().filter((x) => !(x.product === item.product && x.mode === item.mode));
      list.unshift(item);
      localStorage.setItem(STORAGE_KEY, JSON.stringify(list.slice(0, MAX_HISTORY)));
      renderHistory();
    } catch {}
  }

  function renderHistory() {
    const list = loadHistory();
    if (!list.length) {
      historySection.hidden = true;
      return;
    }
    historySection.hidden = false;
    historyList.innerHTML = "";
    list.forEach((item) => {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "history-item";
      const dateStr = item.createdAt ? new Date(item.createdAt).toLocaleDateString() : "";
      btn.innerHTML = `<span class="history-item-title">${escapeHtml(item.product)}</span><span class="history-item-meta">${item.mode === "deep" ? "Deep review analysis" : "Quick scan"}${dateStr ? " · " + escapeHtml(dateStr) : ""}</span>`;
      btn.addEventListener("click", () => {
        productEl.value = item.product || "";
        categoryEl.value = item.category || "";
        priceEl.value = item.price || "";
        renderReport(item.report, item);
        resultWrap.scrollIntoView({ behavior: "smooth", block: "start" });
      });
      historyList.appendChild(btn);
    });
  }

  clearHistoryBtn.addEventListener("click", () => {
    try { localStorage.removeItem(STORAGE_KEY); } catch {}
    renderHistory();
  });

  newScanBtn.addEventListener("click", () => {
    productEl.focus();
    window.scrollTo({ top: 0, behavior: "smooth" });
  });

  copyReportBtn.addEventListener("click", async () => {
    if (!currentReport) return;
    try {
      await navigator.clipboard.writeText(currentReport);
      copyReportBtn.textContent = "Copied!";
      setTimeout(() => { copyReportBtn.textContent = "Copy report"; }, 1800);
    } catch {
      copyReportBtn.textContent = "Copy failed";
    }
  });

  copyPromptBtn.addEventListener("click", async () => {
    const prompt = buildDeepDivePrompt(currentMeta && currentMeta.product);
    try {
      await navigator.clipboard.writeText(prompt);
      copyPromptBtn.textContent = "Prompt copied!";
      setTimeout(() => { copyPromptBtn.textContent = "Copy deep-dive prompt"; }, 1800);
    } catch {
      copyPromptBtn.textContent = "Copy failed";
    }
  });

  downloadBtn.addEventListener("click", () => {
    if (!currentReport) return;
    const slug = ((currentMeta && currentMeta.product) || "market-loophole")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "") || "market-loophole";
    const blob = new Blob([`# Market loophole report — ${currentMeta ? currentMeta.product : ""}\n\n${currentReport}\n`], { type: "text/markdown;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = `${slug}-loophole-report.md`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
  });

  switchDeepBtn.addEventListener("click", () => {
    setMode("deep");
    reviewsGroup.scrollIntoView({ behavior: "smooth", block: "center" });
    setTimeout(() => reviewsEl.focus(), 350);
  });

  stopBtn.addEventListener("click", () => {
    if (controller) controller.abort();
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    clearError();

    const product = productEl.value.trim();
    const category = categoryEl.value.trim();
    const price = priceEl.value.trim();
    const notes = notesEl.value.trim();
    const reviews = reviewsEl.value.trim();

    if (!product) {
      showError("Please enter a product idea first.");
      productEl.focus();
      return;
    }
    if (mode === "deep" && reviews.length < 40) {
      showError("Please paste at least a few real customer reviews to analyze (mix of 1–3 star and 4–5 star works best).");
      reviewsEl.focus();
      return;
    }

    if (controller) controller.abort();
    controller = new AbortController();

    const meta = { mode, product, category, price, createdAt: Date.now() };
    submitBtn.disabled = true;
    stopBtn.hidden = false;
    statusBar.hidden = false;
    statusText.textContent = mode === "deep"
      ? "Coding your pasted reviews for personas, verbatim quotes, and loopholes…"
      : "Running Matt’s review-analysis framework…";
    resultWrap.hidden = false;
    howSection.hidden = true;
    newScanBtn.hidden = false;
    resultBadge.textContent = mode === "deep" ? "Deep review analyzer" : "Quick loophole scan";
    resultTitle.textContent = product;
    resultMeta.textContent = [category, price ? `Target price: ${price}` : ""].filter(Boolean).join(" · ");
    reportBody.innerHTML = "";
    switchDeepBtn.hidden = mode === "deep";

    statusBar.scrollIntoView({ behavior: "smooth", block: "nearest" });

    let acc = "";
    let sawDone = false;

    try {
      const res = await fetch(API_URL, {
        method: "POST",
        headers: { "content-type": "application/json" },
        signal: controller.signal,
        body: JSON.stringify({ mode, product, category, price, notes, reviews }),
      });

      if (!res.ok) {
        let msg = "Something went wrong. Please try again.";
        try {
          const j = await res.json();
          if (j && j.error) msg = j.error;
        } catch {}
        throw new Error(msg);
      }

      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";

      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          let ev;
          try { ev = JSON.parse(line); } catch { continue; }
          if (ev.t === "search") {
            statusText.textContent = "Checking category signals…";
          } else if (ev.t === "d" && typeof ev.text === "string") {
            acc += ev.text;
            statusText.textContent = mode === "deep" ? "Writing your evidence-backed loophole report…" : "Writing your market loophole report…";
            reportBody.innerHTML = renderMarkdown(acc);
          } else if (ev.t === "err") {
            throw new Error(ev.message || "Couldn't complete the analysis. Please try again.");
          } else if (ev.t === "done") {
            sawDone = true;
          }
        }
      }

      if (acc.trim()) {
        renderReport(acc, meta);
        if (sawDone) saveHistoryItem({ ...meta, report: acc });
      } else {
        throw new Error("No analysis came back. Please try again.");
      }
    } catch (err) {
      if (err && err.name === "AbortError") {
        if (acc.trim()) {
          renderReport(acc, meta);
        } else {
          resultWrap.hidden = true;
          howSection.hidden = false;
        }
      } else {
        showError((err && err.message) || "Something went wrong. Please try again.");
        if (!acc.trim()) {
          resultWrap.hidden = true;
          howSection.hidden = false;
        }
      }
    } finally {
      submitBtn.disabled = false;
      stopBtn.hidden = true;
      statusBar.hidden = true;
      controller = null;
    }
  });

  renderHistory();
})();
