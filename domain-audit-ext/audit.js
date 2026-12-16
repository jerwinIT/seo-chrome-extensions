"use strict";
const $ = (s) => document.querySelector(s);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

const HEADER_WORDS = new Set(["domain", "domains", "domain name", "domainname", "name", "website", "url"]);
const DOMAIN_RE = /^[\p{L}\p{N}-]+(\.[\p{L}\p{N}-]+)+$/u;

let state = { master: "", registrars: [] };
let lastResult = null;

/* ---------- parsing ---------- */
function normalize(token) {
  let t = token.trim().replace(/^["']+|["']+$/g, "").toLowerCase();
  if (!t) return null;
  t = t.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  t = t.split(/[\/?#]/)[0];
  t = t.replace(/^.*@/, "").replace(/:\d+$/, "").replace(/\.$/, "").replace(/^www\./, "");
  return t;
}

function parseList(text) {
  const domains = [], invalid = [], seen = new Set(), dups = new Set();
  const tokens = text.split(/[\s,;]+/);
  for (const raw of tokens) {
    if (!raw || raw === "/") continue;
    if (HEADER_WORDS.has(raw.toLowerCase())) continue;
    const d = normalize(raw);
    if (!d) continue;
    if (!DOMAIN_RE.test(d)) { invalid.push(raw); continue; }
    if (seen.has(d)) { dups.add(d); continue; }
    seen.add(d);
    domains.push(d);
  }
  return { domains, invalid, dups: [...dups] };
}

/* ---------- state / storage ---------- */
let saveTimer;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => chrome.storage.local.set({ auditState: state }), 300);
}
const uid = () => Math.random().toString(36).slice(2, 9);

async function load() {
  const { auditState } = await chrome.storage.local.get("auditState");
  if (auditState) state = auditState;
  if (!state.registrars.length) state.registrars.push({ id: uid(), name: "", text: "" });
  $("#masterText").value = state.master;
  updateMasterCount();
  renderRegistrars();
}

function updateMasterCount() {
  const { domains } = parseList(state.master);
  $("#masterCount").textContent = `${domains.length.toLocaleString()} unique domains`;
}

/* ---------- inputs ---------- */
function readFile(file) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(String(r.result));
    r.onerror = () => rej(r.error);
    r.readAsText(file);
  });
}

$("#masterText").addEventListener("input", (e) => { state.master = e.target.value; updateMasterCount(); save(); });
$("#masterFile").addEventListener("change", async (e) => {
  const f = e.target.files[0]; if (!f) return;
  state.master = await readFile(f);
  $("#masterText").value = state.master;
  updateMasterCount(); save(); e.target.value = "";
});

function renderRegistrars() {
  const box = $("#registrars");
  box.innerHTML = state.registrars.map((r) => `
    <div class="reg" data-id="${r.id}">
      <input type="text" class="rname" placeholder="Registrar name" value="${esc(r.name)}" aria-label="Registrar name">
      <div class="row">
        <label class="file small">Upload file<input type="file" class="rfile" accept=".txt,.csv,.tsv"></label>
        <span class="count rcount">${parseList(r.text).domains.length.toLocaleString()} domains</span>
        <button class="small danger rremove">Remove</button>
      </div>
      <textarea class="rtext" spellcheck="false" placeholder="One domain per line">${esc(r.text)}</textarea>
    </div>`).join("");
}

const findReg = (el) => state.registrars.find((r) => r.id === el.closest(".reg").dataset.id);

$("#registrars").addEventListener("input", (e) => {
  const r = findReg(e.target);
  if (e.target.classList.contains("rname")) r.name = e.target.value;
  if (e.target.classList.contains("rtext")) {
    r.text = e.target.value;
    e.target.closest(".reg").querySelector(".rcount").textContent = `${parseList(r.text).domains.length.toLocaleString()} domains`;
  }
  save();
});
$("#registrars").addEventListener("change", async (e) => {
  if (!e.target.classList.contains("rfile")) return;
  const f = e.target.files[0]; if (!f) return;
  const r = findReg(e.target);
  r.text = await readFile(f);
  if (!r.name) r.name = f.name.replace(/\.[^.]+$/, "").replace(/[_-]?registrar/i, "").replace(/[_-]+/g, " ").trim();
  save(); renderRegistrars();
});
$("#registrars").addEventListener("click", (e) => {
  if (!e.target.classList.contains("rremove")) return;
  const r = findReg(e.target);
  state.registrars = state.registrars.filter((x) => x !== r);
  if (!state.registrars.length) state.registrars.push({ id: uid(), name: "", text: "" });
  save(); renderRegistrars();
});
$("#addRegistrar").addEventListener("click", () => {
  state.registrars.push({ id: uid(), name: "", text: "" });
  save(); renderRegistrars();
});
$("#clearBtn").addEventListener("click", () => {
  if (!confirm("Clear the master list and all registrar lists?")) return;
  state = { master: "", registrars: [{ id: uid(), name: "", text: "" }] };
  chrome.storage.local.remove("auditState");
  $("#masterText").value = ""; updateMasterCount(); renderRegistrars();
  $("#results").innerHTML = ""; lastResult = null;
});

/* ---------- audit ---------- */
$("#runBtn").addEventListener("click", runAudit);

function runAudit() {
  const master = parseList(state.master);
  const out = $("#results");
  if (!master.domains.length) { out.innerHTML = `<div class="empty">Add your master list first.</div>`; return; }
  const masterSet = new Set(master.domains);
  const used = state.registrars.filter((r) => r.text.trim());
  if (!used.length) { out.innerHTML = `<div class="empty">Add at least one registrar list.</div>`; return; }

  const allRegistrar = new Set();
  const perReg = used.map((r, i) => {
    const p = parseList(r.text);
    p.domains.forEach((d) => allRegistrar.add(d));
    return { name: r.name.trim() || `Registrar ${i + 1}`, ...p, missing: p.domains.filter((d) => !masterSet.has(d)) };
  });
  const notInAny = master.domains.filter((d) => !allRegistrar.has(d));
  lastResult = { perReg, notInAny, master };
  renderResults();
}

const btns = (key) => `<div class="actions">
  <button class="small" data-act="copy" data-key="${key}">Copy list</button>
  <button class="small" data-act="csv" data-key="${key}">Download CSV</button></div>`;

function renderResults() {
  const { perReg, notInAny, master } = lastResult;
  const totalMissing = perReg.reduce((n, r) => n + r.missing.length, 0);
  const totalChecked = perReg.reduce((n, r) => n + r.domains.length, 0);

  let html = `<div class="result"><div class="result-head">
    <h2>Summary</h2>
    <span class="badge ${totalMissing ? "bad" : "ok"}">${totalMissing ? `${totalMissing.toLocaleString()} missing from master list` : "Nothing missing"}</span></div>
    <p class="stats">${totalChecked.toLocaleString()} registrar domains checked against ${master.domains.length.toLocaleString()} in the master list.</p>
    <table class="summary-table"><thead><tr><th>Registrar</th><th>Domains</th><th>Missing</th></tr></thead><tbody>
    ${perReg.map((r) => `<tr><td>${esc(r.name)}</td><td>${r.domains.length.toLocaleString()}</td><td>${r.missing.length.toLocaleString()}</td></tr>`).join("")}
    </tbody></table>
    ${totalMissing ? `<div class="actions"><button class="small" data-act="csv" data-key="all">Download all missing (CSV)</button></div>` : ""}
  </div>`;

  perReg.forEach((r, i) => {
    html += `<div class="result"><div class="result-head"><h2>${esc(r.name)}</h2>
      <span class="badge ${r.missing.length ? "bad" : "ok"}">${r.missing.length ? `${r.missing.length.toLocaleString()} missing` : `All ${r.domains.length.toLocaleString()} present`}</span></div>`;
    if (r.missing.length) html += `<div class="list">${esc(r.missing.join("\n"))}</div>${btns(i)}`;
    const notes = [];
    if (r.dups.length) notes.push(`${r.dups.length} duplicate${r.dups.length > 1 ? "s" : ""} in this list`);
    if (r.invalid.length) notes.push(`${r.invalid.length} unreadable entr${r.invalid.length > 1 ? "ies" : "y"} skipped`);
    if (notes.length) html += `<p class="stats">${notes.join(" · ")}</p>`;
    if (r.invalid.length) html += `<details><summary>Show unreadable entries</summary><div class="list">${esc(r.invalid.join("\n"))}</div></details>`;
    html += `</div>`;
  });

  html += `<div class="result"><div class="result-head"><h2>Master list checks</h2>
    <span class="badge ${master.dups.length ? "warn" : "ok"}">${master.dups.length ? `${master.dups.length} duplicate${master.dups.length > 1 ? "s" : ""}` : "No duplicates"}</span></div>
    <p class="stats">${notInAny.length.toLocaleString()} master list domains do not appear in any registrar list above. This is expected if they sit at registrars you haven't added yet.</p>`;
  if (master.dups.length) html += `<details><summary>Show duplicates in master list</summary><div class="list">${esc(master.dups.join("\n"))}</div></details>`;
  if (master.invalid.length) html += `<details><summary>Show ${master.invalid.length} unreadable master list entries</summary><div class="list">${esc(master.invalid.join("\n"))}</div></details>`;
  if (notInAny.length) html += `<details><summary>Show master list domains not in any registrar list</summary><div class="list">${esc(notInAny.join("\n"))}</div>${btns("notInAny")}</details>`;
  html += `</div>`;
  $("#results").innerHTML = html;
}

/* ---------- export ---------- */
function rowsFor(key) {
  const { perReg, notInAny } = lastResult;
  if (key === "all") return [["registrar", "domain"], ...perReg.flatMap((r) => r.missing.map((d) => [r.name, d]))];
  if (key === "notInAny") return [["domain"], ...notInAny.map((d) => [d])];
  const r = perReg[Number(key)];
  return [["registrar", "domain"], ...r.missing.map((d) => [r.name, d])];
}
function listFor(key) {
  const { perReg, notInAny } = lastResult;
  return key === "notInAny" ? notInAny : perReg[Number(key)].missing;
}

$("#results").addEventListener("click", async (e) => {
  const act = e.target.dataset.act; if (!act) return;
  const key = e.target.dataset.key;
  if (act === "copy") {
    await navigator.clipboard.writeText(listFor(key).join("\n"));
    const old = e.target.textContent; e.target.textContent = "Copied";
    setTimeout(() => (e.target.textContent = old), 1200);
  } else {
    const csv = rowsFor(key).map((r) => r.map((c) => `"${String(c).replace(/"/g, '""')}"`).join(",")).join("\r\n");
    const a = document.createElement("a");
    a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
    a.download = key === "all" ? "missing-domains-all.csv" : key === "notInAny" ? "not-in-registrars.csv" : `missing-${lastResult.perReg[Number(key)].name.replace(/\W+/g, "-").toLowerCase()}.csv`;
    a.click(); URL.revokeObjectURL(a.href);
  }
});

load();
