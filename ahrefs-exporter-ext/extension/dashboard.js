// Swarm Exporter dashboard (UI only).
// Talks to the engine (background.js) over the "dash" port with the same messages as before:
//   sends   {type:"start", settings} · {type:"stop"} · {type:"ping"} · {type:"image", id, which}
//   gets    {type:"snapshot", state} · {type:"job", job} · {type:"toast"} · {type:"done"} · {type:"image"}
const $ = (id) => document.getElementById(id);
let state = { running: false, jobs: [], settings: null }, workers = 3, port;
let filter = "all", query = "", drawerDomain = null, stopping = false;
const prevState = new Map(); // job id -> last state (to flash rows that just finished)

// ---------------------------------------------------------------- labels & helpers
const LABEL = { queued: "Waiting", running: "Working", ok: "Done", warn: "Done ⚠", failed: "Failed", retrying: "Retrying", stopped: "Not run" };
const COPY_LABEL = { queued: "Queued", running: "Working", ok: "Done", warn: "Done ⚠", failed: "Failed", retrying: "Retrying", stopped: "Stopped" };
const KIND = { backlinks: "Backlinks", overview: "Overview" };
const DONE = (j) => j.state === "ok" || j.state === "warn";
const ACTIVE = (j) => j.state === "running" || j.state === "retrying";
const ATTN = ["warn", "failed", "stopped"];
const esc = (s) => String(s ?? "").replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));
const fmt = (s) => { s = Math.max(0, Math.round(s)); const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  return h ? `${h}:${String(m).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}` : `${m}:${String(s % 60).padStart(2, "0")}`; };
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
const toast = (m, ms = 3500) => {
  const t = $("toast"); t.textContent = m; t.classList.add("show");
  clearTimeout(t._h); t._h = setTimeout(() => t.classList.remove("show"), ms);
};
const busy = () => { if (state.running) { toast("Change this after the current run finishes"); return true; } return false; };

// ---------------------------------------------------------------- setup controls
for (let i = 1; i <= 8; i++) {
  const b = document.createElement("button");
  b.type = "button"; b.textContent = i; b.setAttribute("role", "radio");
  if (i === 3 || i === 4) { b.classList.add("sweet"); b.title = "Recommended for one account"; }
  b.onclick = () => { if (!busy()) setWorkers(i); };
  $("seg").appendChild(b);
}
function setWorkers(i) {
  workers = i;
  [...$("seg").children].forEach((c) => { const on = +c.textContent === i; c.classList.toggle("on", on); c.setAttribute("aria-checked", on); });
  $("wlabel").textContent = plural(i, "tab");
  $("segHint").textContent = i > 5 ? "That many tabs can slow Ahrefs down or bring “Couldn't fetch data”. 3–4 is the sweet spot."
    : "Tabs working at the same time. 3–4 is the sweet spot for one account.";
  chrome.storage.local.set({ workers: i });
  updPlan();
}

let interval = "Daily";
const setInterval_ = (v) => {
  interval = v === "Weekly" ? "Weekly" : "Daily";
  document.querySelectorAll("#interval button").forEach((b) => { const on = b.dataset.v === interval; b.classList.toggle("on", on); b.setAttribute("aria-checked", on); });
  $("ovDesc").textContent = `Changes: last month · Organic keywords · ${interval}`;
  updPlan();
};
document.querySelectorAll("#interval button").forEach((b) => (b.onclick = () => {
  if (busy()) return;
  setInterval_(b.dataset.v); chrome.storage.local.set({ interval });
}));

const kindsOn = () => [...document.querySelectorAll(".kind.on")].map((x) => x.dataset.k);
const syncKinds = () => {
  document.querySelectorAll(".kind").forEach((k) => k.setAttribute("aria-checked", k.classList.contains("on")));
  $("ovOpts").classList.toggle("off", !kindsOn().includes("overview"));
  updPlan();
};
document.querySelectorAll(".kind").forEach((t) => {
  const flip = () => {
    if (busy()) return;
    t.classList.toggle("on");
    chrome.storage.local.set({ kinds: kindsOn() });
    syncKinds();
  };
  t.onclick = flip;
  t.onkeydown = (e) => { if (e.key === " " || e.key === "Enter") { e.preventDefault(); flip(); } };
});
$("optShot").onchange = () => { chrome.storage.local.set({ screenshot: $("optShot").checked }); updPlan(); };
$("optBoost").onchange = () => chrome.storage.local.set({ boost: $("optBoost").checked });

// Site: the address Ahrefs is opened on. A pasted link is cut down to its address; empty = app.ahrefs.com.
// Returns null if it isn't a valid address.
const DEFAULT_SITE = "app.ahrefs.com";
function siteOf(text) {
  const h = text.trim().toLowerCase().replace(/^https?:\/\//, "").replace(/[/?#].*$/, "");
  if (!text.trim()) return DEFAULT_SITE;
  return /^[a-z0-9-]+(\.[a-z0-9-]+)+(:\d+)?$/.test(h) ? h : null;
}
function updSite() {
  const site = siteOf($("site").value);
  $("site").classList.toggle("bad", !site);
  $("site").setAttribute("aria-invalid", !site);
  $("siteHint").textContent = site ? `Opens Ahrefs on ${site}` : "Type an address like app.ahrefs.com";
  return site;
}
$("site").oninput = () => { const site = updSite(); if (site) chrome.storage.local.set({ site }); };
$("site").onchange = () => { const site = updSite(); if (site) $("site").value = site; };

// Domains: same cleaning as before (strip http(s)://, trailing /, duplicates incl. www.)
const parse = (s) => {
  const seen = new Set();
  return s.split(/[\s,;]+/).map((d) => d.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, ""))
    .filter((d) => d && !d.startsWith("#"))
    .filter((d) => { const k = d.toLowerCase().replace(/^www\./, ""); if (seen.has(k)) return false; seen.add(k); return true; });
};
const looksLikeDomain = (d) => /^[^\s/]+\.[a-z]{2,}(\/.*)?$/i.test(d);
function updCount() {
  const raw = $("domains").value, list = parse(raw);
  const total = raw.split(/[\s,;]+/).filter((d) => d.trim() && !d.trim().startsWith("#")).length;
  $("dcount").textContent = list.length;
  $("dcount").classList.toggle("zero", !list.length);
  const dupes = total - list.length;
  $("domHint").textContent = list.length
    ? `${plural(list.length, "domain")} ready${dupes > 0 ? ` · ${plural(dupes, "duplicate")} removed` : ""}`
    : "Paste URLs, commas or spaces: it cleans them up and removes duplicates.";
  const odd = list.filter((d) => !looksLikeDomain(d));
  $("badList").classList.toggle("show", !!odd.length);
  $("badList").innerHTML = odd.length ? `⚠ ${odd.length === 1 ? "This doesn't" : "These don't"} look like a domain: <b>${esc(odd.slice(0, 5).join(", "))}${odd.length > 5 ? "…" : ""}</b>` : "";
  chrome.storage.local.set({ domains: raw });
  updPlan();
}
$("domains").oninput = updCount;
$("clearBtn").onclick = () => {
  if (busy() || !$("domains").value.trim()) return;
  $("domains").value = ""; updCount(); $("domains").focus(); toast("List cleared");
};

function updPlan() {
  const n = parse($("domains").value).length, k = kindsOn();
  if (state.running) { $("plan").textContent = "Running… you can keep working in other tabs"; return; }
  if (!n) { $("plan").textContent = "Add domains to begin"; return; }
  if (!k.length) { $("plan").textContent = "Pick at least one export"; return; }
  const files = n * k.length + (k.includes("overview") && $("optShot").checked ? n : 0);
  $("plan").innerHTML = `<b>${plural(n, "domain")}</b> × ${k.map((x) => KIND[x]).join(" + ")}` +
    `${k.includes("overview") ? ` (${interval})` : ""} · <b>${plural(workers, "tab")}</b> · ~${files} files`;
}

chrome.storage.local.get(["domains", "workers", "kinds", "screenshot", "boost", "interval", "site"], (s) => {
  $("site").value = s.site || DEFAULT_SITE; updSite();
  setInterval_(s.interval);
  $("domains").value = s.domains || "";
  setWorkers(s.workers || 3);
  if (s.kinds) document.querySelectorAll(".kind").forEach((t) => t.classList.toggle("on", s.kinds.includes(t.dataset.k)));
  $("optShot").checked = s.screenshot !== false;
  $("optBoost").checked = s.boost !== false;
  syncKinds();
  updCount();
});

// ---------------------------------------------------------------- start / stop / top buttons
async function start() {
  if (state.running) return;
  const kinds = kindsOn();
  const domains = parse($("domains").value);
  if (!domains.length) { $("domains").focus(); return toast("Paste at least one domain first"); }
  if (!kinds.length) return toast("Pick Backlinks, Overview or both");
  const site = updSite();
  if (!site) { $("site").focus(); return toast("Fix the Site address first"); }
  const win = await chrome.windows.getCurrent(); // run in the Chrome window you're already using
  const me = await chrome.tabs.getCurrent();     // so the run can bring you back here at the end
  const saved = await chrome.storage.local.get("interval"); // another dashboard tab may have changed it
  if (saved.interval) setInterval_(saved.interval);
  try {
    port.postMessage({ type: "start", settings: { domains, kinds, workers, windowId: win.id, dashTabId: me?.id,
      screenshot: $("optShot").checked, boost: $("optBoost").checked, interval, site, retries: 1, gapMs: 400 } });
  } catch (_) { return toast("Reconnecting to the extension - click Start again in a second"); }
  stopping = false; filter = "all"; query = ""; $("search").value = ""; prevState.clear(); setFilterButtons(); closeDrawer();
  toast(`Swarm launched: ${plural(domains.length, "domain")} × ${kinds.length} export${kinds.length > 1 ? "s" : ""}${kinds.includes("overview") ? ` · Overview ${interval}` : ""}`);
}
$("startBtn").onclick = start;
$("stopBtn").onclick = () => {
  if (stopping) return;
  if (!confirm("Stop the swarm?\n\nExports that already finished stay saved. Unfinished ones are marked “Not run”.")) return;
  stopping = true;
  try { port.postMessage({ type: "stop" }); } catch (_) {}
  toast("Stopping… finishing the current step"); render();
};
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") { closeDrawer(); $("modal").classList.remove("show"); }
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter") start();
});
$("folderBtn").onclick = () => chrome.downloads.showDefaultFolder();
$("ahrefsBtn").onclick = () => {
  const site = updSite();
  if (!site) { $("site").focus(); return toast("Fix the Site address first"); }
  chrome.tabs.create({ url: `https://${site}/dashboard` });
};
$("modal").onclick = () => $("modal").classList.remove("show");

// Results as a table you can paste into Google Sheets / Excel (tab-separated) - same columns as before.
$("copyBtn").onclick = async () => {
  const kinds = state.settings?.kinds || [];
  const domains = [...new Set(state.jobs.map((j) => j.domain))];
  if (!domains.length) return toast("Nothing to copy yet");
  const get = (d, k) => state.jobs.find((j) => j.id === `${d}|${k}`) || {};
  const lines = [["Domain", ...kinds.flatMap((k) => [k, `${k} secs`, `${k} steps`, `${k} note`])].join("\t")];
  domains.forEach((d) => lines.push([d, ...kinds.flatMap((k) => {
    const j = get(d, k);
    return [COPY_LABEL[j.state] || j.state || "", j.secs ?? "", (j.timing || []).join(" · "),
      [j.note, ...(j.warnings || []), j.error, ...(j.files || [])].filter(Boolean).join(" | ").replace(/\s+/g, " ")];
  })].join("\t")));
  try {
    await navigator.clipboard.writeText(lines.join("\n"));
    toast(`${plural(domains.length, "row")} copied — paste into Sheets or Excel`);
  } catch (_) { toast("Couldn't copy — click the page once and try again"); }
};

// Re-run: puts the domains that didn't finish back in the list (you press Start yourself).
function loadForRerun() {
  const kinds = state.settings?.kinds || [];
  const domains = [...new Set(state.jobs.filter((j) => j.state === "failed" || j.state === "stopped").map((j) => j.domain))];
  if (!domains.length || busy()) return;
  $("domains").value = domains.join("\n");
  document.querySelectorAll(".kind").forEach((t) => t.classList.toggle("on", kinds.includes(t.dataset.k)));
  chrome.storage.local.set({ kinds: kindsOn() });
  syncKinds(); updCount();
  $("domains").scrollIntoView({ behavior: "smooth", block: "center" });
  $("domains").animate([{ boxShadow: "0 0 0 4px rgba(245,165,36,.5)" }, { boxShadow: "0 0 0 0 rgba(245,165,36,0)" }], 1400);
  toast(`${plural(domains.length, "domain")} loaded on the left — press Start swarm to run ${domains.length === 1 ? "it" : "them"} again`, 6000);
}

// ---------------------------------------------------------------- filters & search
const matchFilter = (rj, f = filter) => {
  if (f === "attn") return rj.some((j) => ATTN.includes(j?.state));
  if (f === "done") return rj.every((j) => !j || DONE(j));
  if (f === "active") return rj.some((j) => j && (ACTIVE(j) || j.state === "queued"));
  return true;
};
function setFilterButtons() { document.querySelectorAll("#filters .f").forEach((b) => b.classList.toggle("on", b.dataset.f === filter)); }
document.querySelectorAll("#filters .f").forEach((b) => (b.onclick = () => { filter = b.dataset.f; setFilterButtons(); render(); }));
$("search").oninput = () => { query = $("search").value.trim().toLowerCase(); render(); };
const showAttention = () => { filter = "attn"; setFilterButtons(); render(); $("tableWrap").scrollIntoView({ behavior: "smooth", block: "start" }); };

// ---------------------------------------------------------------- rendering
function statusPill(j) {
  if (!j) return `<span class="hint">–</span>`;
  const t = j.secs && j.state !== "queued" ? `<span class="t">${j.secs}s</span>` : "";
  const label = j.state === "running" && j.attempt > 1 ? `Working · try ${j.attempt}` : LABEL[j.state] || j.state;
  return `<span class="st ${esc(j.state)}">${esc(label)}${t ? " " + t : ""}</span>`;
}
function quickActions(j) {
  if (!j) return "";
  const b = [];
  if (DONE(j) && j.hasShot) b.push(`<button data-act="shot" data-id="${esc(j.id)}" title="View the screenshot">View</button>`);
  if (DONE(j) && j.downloadIds?.length) b.push(`<button data-act="open" data-id="${esc(j.id)}" title="Show the file in its folder">File</button>`);
  if (j.state === "failed" || j.state === "retrying") b.push(`<button data-act="why" data-id="${esc(j.id)}" title="See what the page looked like">Why?</button>`);
  return b.length ? `<span class="mini">${b.join("")}</span>` : "";
}
function cellNote(j) {
  if (!j) return "";
  if (j.state === "warn" && j.warnings?.length) return `<div class="cell-note warn">${esc(j.warnings[0])}${j.warnings.length > 1 ? ` (+${j.warnings.length - 1} more)` : ""}</div>`;
  if (j.state === "failed" && j.error) return `<div class="cell-note bad">${esc(j.error)}</div>`;
  if (DONE(j) && j.note) return `<div class="cell-note">${esc(j.note)}</div>`;
  return "";
}

function render() {
  const jobs = state.jobs || [];
  const kinds = state.settings?.kinds || [];
  const domains = [...new Set(jobs.map((j) => j.domain))];
  const byId = Object.fromEntries(jobs.map((j) => [j.id, j]));
  const okN = jobs.filter((j) => j.state === "ok").length, warnN = jobs.filter((j) => j.state === "warn").length;
  const badN = jobs.filter((j) => j.state === "failed").length, stopN = jobs.filter((j) => j.state === "stopped").length;
  const active = jobs.filter(ACTIVE), left = jobs.filter((j) => j.state === "queued" || ACTIVE(j)).length;
  if (!state.running) stopping = false;

  // top status + buttons
  $("status").dataset.s = stopping ? "stopping" : state.running ? "running" : "ready";
  $("statusText").textContent = stopping ? "Stopping…" : state.running ? `Running · ${plural(active.length, "tab")} busy` : "Ready";
  $("startBtn").hidden = state.running; $("stopBtn").hidden = !state.running;
  $("stopBtn").disabled = stopping;
  $("domains").disabled = $("site").disabled = state.running;
  document.querySelectorAll(".seg,.seg2").forEach((s) => s.classList.toggle("locked", state.running));
  updPlan();
  $("outdir").textContent = state.runId ? `📁 Downloads › AhrefsSwarm › ${state.runId}` : "";

  // KPIs
  const set = (id, v) => { $(id).textContent = v; $(id).closest(".kpi").classList.toggle("zero", !v); };
  set("kDone", okN); set("kWarn", warnN); set("kBad", badN);
  $("kLeft").textContent = left; $("kLeftS").textContent = `of ${plural(jobs.length, "export")}`;
  document.querySelector('.kpi[data-k="warn"]').classList.toggle("clickable", !!warnN);
  document.querySelector('.kpi[data-k="bad"]').classList.toggle("clickable", !!badN);

  // progress bar, coloured by result
  const pct = (n) => (jobs.length ? (n / jobs.length) * 100 : 0) + "%";
  const segs = $("pbar").children;
  segs[0].style.width = pct(okN); segs[1].style.width = pct(warnN); segs[2].style.width = pct(badN + stopN); segs[3].style.width = pct(active.length);

  // tabs at work
  const lanes = state.running ? Math.max(active.length, Math.min(state.settings?.workers || 0, jobs.length)) : 0;
  $("lanes").innerHTML = Array.from({ length: lanes }, (_, i) => {
    const j = active[i];
    return j ? `<div class="lane active"><span class="n">TAB ${i + 1}</span><div class="d"><b title="${esc(j.domain)}">${esc(j.domain)}</b>
      <small>${esc(KIND[j.kind] || j.kind)}${j.attempt > 1 ? ` · try ${j.attempt}` : ""}${j.state === "retrying" ? " · retrying" : ""}</small></div><span class="spin"></span></div>`
      : `<div class="lane"><span class="n">TAB ${i + 1}</span><div class="d"><b style="color:var(--faint)">Idle</b><small>waiting for the next domain</small></div></div>`;
  }).join("");

  renderHero(jobs, domains, { okN, warnN, badN, stopN, left });

  // filter counts
  const rowsFor = (d) => kinds.map((k) => byId[`${d}|${k}`]);
  const count = (f) => domains.filter((d) => matchFilter(rowsFor(d), f)).length;
  const attnN = count("attn");
  $("fAll").textContent = domains.length; $("fDone").textContent = count("done");
  $("fActive").textContent = count("active"); $("fAttn").textContent = attnN;
  const attnBtn = document.querySelector('.f[data-f="attn"]');
  attnBtn.classList.toggle("hot", attnN > 0 && !badN); attnBtn.classList.toggle("hotbad", badN > 0);

  // table: one row per domain, one column per export
  if (domains.length) {
    const shown = domains.map((d, i) => [d, i]).filter(([d]) => (!query || d.toLowerCase().includes(query)) && matchFilter(rowsFor(d)));
    let h = `<table><thead><tr><th>#</th><th>Domain</th>${kinds.map((k) => `<th>${esc(KIND[k] || k)}</th>`).join("")}<th></th></tr></thead><tbody>`;
    shown.forEach(([d, i]) => {
      const rj = rowsFor(d);
      const bad = rj.some((j) => j?.state === "failed"), warn = rj.some((j) => j?.state === "warn" || j?.state === "stopped");
      const justDone = rj.some((j) => j && DONE(j) && prevState.has(j.id) && !["ok", "warn"].includes(prevState.get(j.id)));
      h += `<tr data-dom="${esc(d)}" class="${bad ? "attn bad" : warn ? "attn" : ""}${justDone ? " flash" : ""}" title="Click for details">
        <td class="n">${i + 1}</td><td class="dom">${esc(d)}</td>
        ${rj.map((j) => `<td>${statusPill(j)}${quickActions(j)}${cellNote(j)}</td>`).join("")}
        <td class="more">›</td></tr>`;
    });
    if (!shown.length) h += `<tr><td colspan="${kinds.length + 3}"><div class="empty" style="padding:28px"><b>Nothing here</b><span>No domains match this filter${query ? " and search" : ""}.</span></div></td></tr>`;
    $("tableWrap").innerHTML = h + "</tbody></table>";
  }
  jobs.forEach((j) => prevState.set(j.id, j.state));
  if (drawerDomain) renderDrawer();
  tick();
}

function renderHero(jobs, domains, { okN, warnN, badN, stopN, left }) {
  const hero = $("hero"), done = okN + warnN;
  let s = "idle", icon = "🐝", title = "Ready when you are", extra = "",
    sub = "Paste your domains on the left, pick the exports, and press Start swarm.", acts = "";
  if (state.running) {
    s = "running";
    title = stopping ? "Stopping…" : `Exporting ${plural(domains.length, "domain")}`;
    sub = stopping ? "Finishing the step in progress, then stopping. Finished files stay saved."
      : `${done} of ${jobs.length} exports done${left ? ` · ${left} to go` : ""}. Leave the 🐝 Swarm tabs alone; you can use other tabs.`;
  } else if (jobs.length && state.finishedAt) {
    const secs = (state.finishedAt - state.startedAt) / 1000;
    const when = new Date(state.finishedAt).toLocaleString([], { dateStyle: "medium", timeStyle: "short" });
    const meta = `${fmt(secs)} total · ${domains.length ? Math.round(secs / domains.length) : 0}s per domain` +
      `${state.settings?.kinds?.includes("overview") ? ` · Overview ${esc(state.settings.interval || "Daily")}` : ""} · ${esc(when)}`;
    const notDone = new Set(jobs.filter((j) => j.state === "failed" || j.state === "stopped").map((j) => j.domain)).size;
    if (stopN && !badN) {
      s = "stopped"; icon = "⏹"; title = "Run stopped";
      sub = `${done} saved${warnN ? ` (${warnN} to check)` : ""}, ${stopN} not run. ${meta}`;
      acts = `<button class="btn sm primary" data-hero="rerun">Load the ${plural(notDone, "unfinished domain")}</button>`;
    } else if (badN) {
      s = "failed"; icon = "✕";
      title = `${plural(badN + stopN, "export")} didn't finish`;
      sub = `${done} saved${warnN ? ` (${warnN} to check)` : ""}. Failed exports saved no file. ${meta}`;
      acts = `<button class="btn sm" data-hero="attn">Show them</button><button class="btn sm primary" data-hero="rerun">Re-run ${plural(notDone, "domain")}</button>`;
    } else if (warnN) {
      s = "attention"; icon = "⚠";
      title = `Done · ${plural(warnN, "file")} to check`;
      sub = `All ${jobs.length} exports saved; ${warnN} came with a note worth a look. ${meta}`;
      acts = `<button class="btn sm" data-hero="attn">Show them</button>`;
    } else {
      s = "clean"; icon = "✓";
      title = `All ${jobs.length} exports done`;
      sub = `Every file passed its checks. ${meta}`;
    }
    acts += `<button class="btn sm ghost" data-hero="folder">Open downloads</button>`;
    // average time per step (where the time goes)
    const avg = {};
    jobs.filter(DONE).forEach((j) => (j.timing || []).forEach((t) => {
      const m = t.match(/^(.*) ([\d.]+)s$/); if (!m) return;
      (avg[`${KIND[j.kind] || j.kind}: ${m[1]}`] ||= []).push(+m[2]);
    }));
    const steps = Object.entries(avg).map(([k, v]) => `${k} ${(v.reduce((a, b) => a + b, 0) / v.length).toFixed(1)}s`);
    if (steps.length) extra = `<br><span class="hint" style="font-size:12px">Avg per step — ${esc(steps.join(" · "))}</span>`;
  }
  hero.dataset.s = s; $("heroIcon").textContent = s === "running" ? "🐝" : icon; $("heroTitle").textContent = title;
  $("heroSub").innerHTML = sub + extra; $("heroActions").innerHTML = acts;
}
$("heroActions").onclick = (e) => {
  const a = e.target.closest("[data-hero]")?.dataset.hero; if (!a) return;
  if (a === "attn") showAttention();
  if (a === "rerun") loadForRerun();
  if (a === "folder") chrome.downloads.showDefaultFolder();
};
document.querySelectorAll('.kpi[data-k="warn"],.kpi[data-k="bad"]').forEach((k) =>
  (k.onclick = () => { if (k.classList.contains("clickable")) showAttention(); }));

function tick() {
  if (!state.startedAt) { $("kTime").textContent = "0:00"; $("kEta").textContent = "–"; return; }
  const end = state.running ? Date.now() : state.finishedAt || Date.now();
  const el = (end - state.startedAt) / 1000;
  $("kTime").textContent = fmt(el);
  const jobs = state.jobs || [], done = jobs.filter((j) => DONE(j) || j.state === "failed").length;
  $("kEta").textContent = state.running ? (done ? `~${fmt((el / done) * (jobs.length - done))} left` : "estimating…") : "finished";
}

// ---------------------------------------------------------------- table clicks & detail drawer
function act(name, id) {
  const j = state.jobs.find((x) => x.id === id); if (!j) return;
  if (name === "open") chrome.downloads.show(j.downloadIds[0]);
  if (name === "shot") port.postMessage({ type: "image", id: j.id, which: "shot" });
  if (name === "why") port.postMessage({ type: "image", id: j.id, which: "debug" });
}
$("tableWrap").addEventListener("click", (e) => {
  const b = e.target.closest("[data-act]");
  if (b) { e.stopPropagation(); return act(b.dataset.act, b.dataset.id); }
  const tr = e.target.closest("tr[data-dom]"); if (tr) openDrawer(tr.dataset.dom);
});
$("dBody").addEventListener("click", (e) => { const b = e.target.closest("[data-act]"); if (b) act(b.dataset.act, b.dataset.id); });

function openDrawer(d) { drawerDomain = d; renderDrawer(); $("drawer").classList.add("show"); $("drawerBack").classList.add("show"); $("drawer").setAttribute("aria-hidden", "false"); }
function closeDrawer() { drawerDomain = null; $("drawer").classList.remove("show"); $("drawerBack").classList.remove("show"); $("drawer").setAttribute("aria-hidden", "true"); }
$("dClose").onclick = closeDrawer; $("drawerBack").onclick = closeDrawer;

const MEANING = {
  ok: "Saved and passed every check.",
  warn: "Saved, but something looked unusual. Read the note and check the file by hand.",
  failed: "Nothing reliable was saved for this export. Run the domain again.",
  stopped: "Not run: the swarm was stopped before this export finished.",
  queued: "Waiting for a free tab.", running: "A swarm tab is working on it now.", retrying: "Something went wrong; trying again.",
};
function renderDrawer() {
  const kinds = state.settings?.kinds || [];
  const jobs = kinds.map((k) => state.jobs.find((j) => j.id === `${drawerDomain}|${k}`)).filter(Boolean);
  if (!jobs.length) return closeDrawer();
  $("dTitle").textContent = drawerDomain;
  $("dSub").textContent = state.runId ? `Run ${state.runId}` : "";
  $("dBody").innerHTML = jobs.map((j) => {
    const msgs = [
      ...(j.warnings || []).map((w) => `<div class="msg warn">⚠ ${esc(w)}</div>`),
      j.error ? `<div class="msg bad">✕ ${esc(j.error)}</div>` : "",
      j.note ? `<div class="msg info">${esc(j.note)}</div>` : "",
    ].join("");
    const acts = [
      DONE(j) && j.downloadIds?.length ? `<button class="btn sm" data-act="open" data-id="${esc(j.id)}">Show file</button>` : "",
      DONE(j) && j.hasShot ? `<button class="btn sm" data-act="shot" data-id="${esc(j.id)}">View screenshot</button>` : "",
      j.state === "failed" || j.state === "retrying" ? `<button class="btn sm" data-act="why" data-id="${esc(j.id)}">What the page looked like</button>` : "",
    ].join("");
    return `<div class="dcard">
      <div class="dcard-h"><b>${esc(KIND[j.kind] || j.kind)}</b>${statusPill(j)}</div>
      <div class="row">${esc(MEANING[j.state] || "")}</div>
      ${msgs}
      ${j.files?.length ? `<div class="row"><b>Saved</b></div><div class="files">${j.files.map(esc).join("<br>")}</div>` : ""}
      ${j.timing?.length ? `<div class="row"><b>Steps</b>${j.secs ? ` · ${j.secs}s total` : ""}</div><div class="steps">${j.timing.map((t) => `<span>${esc(t)}</span>`).join("")}</div>` : ""}
      ${j.attempt > 1 ? `<div class="row">Tries: <b>${j.attempt}</b></div>` : ""}
      ${acts ? `<div class="acts">${acts}</div>` : ""}
    </div>`;
  }).join("");
}

// ---------------------------------------------------------------- live link to the background engine
function connect() {
  try { port = chrome.runtime.connect({ name: "dash" }); }
  catch (_) { toast("The extension was updated — reload this tab (F5)", 600000); return; }
  port.onMessage.addListener((m) => {
    if (m.type === "snapshot") {
      state = m.state;
      if (!state.running && !state.jobs.length) // background restarted: show the last finished run
        chrome.storage.local.get("lastRun", ({ lastRun }) => {
          if (lastRun && !state.running && !state.jobs.length) { state = lastRun; render(); }
        });
      render();
    }
    if (m.type === "job") {
      const i = state.jobs.findIndex((j) => j.id === m.job.id);
      if (i >= 0) state.jobs[i] = m.job; else state.jobs.push(m.job);
      render();
    }
    if (m.type === "toast") toast(m.msg, m.long ? 9000 : 3500);
    if (m.type === "done") toast(m.stopped ? "Swarm stopped" : `Finished: ${m.ok}/${m.total} exports in ${fmt(m.secs)}`, 8000);
    if (m.type === "image") {
      // Run restored after a restart: the picture isn't in memory any more, so open the saved file.
      const j = state.jobs.find((x) => x.id === m.id);
      if (!m.url && m.which === "shot" && j?.downloadIds?.length) { chrome.downloads.show(j.downloadIds.at(-1)); return; }
      $("modalErr").textContent = (m.which === "debug" ? m.error || "" : "") +
        (m.url ? "" : " (The screenshot isn't in memory any more — Chrome restarted since that run.)");
      $("modalImg").src = m.url || "";
      $("modalImg").style.display = m.url ? "" : "none";
      $("modal").classList.add("show");
    }
  });
  port.onDisconnect.addListener(() => setTimeout(connect, 500));
}
connect();
setInterval(() => { tick(); try { port.postMessage({ type: "ping" }); } catch (_) {} }, 1000);
