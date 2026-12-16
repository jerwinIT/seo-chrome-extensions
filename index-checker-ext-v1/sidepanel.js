/* Index Checker – side panel logic */
const $ = (s) => document.querySelector(s);
const el = (tag, cls) => { const e = document.createElement(tag); if (cls) e.className = cls; return e; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const MAP_TYPES = {
  count_number: 'Indexed pages (number)',
  count_text: 'Indexed pages (text)',
  status: 'Status (Indexed / Not indexed)',
  checked: 'Last checked (date)',
  search_url: 'Google search URL',
  name_rank: 'Name search rank (number)',
  name_protocol: 'Protocol (HTTPS / HTTP)',
  name_page: 'Ranking page (Home / path)',
  home_first: 'Homepage is #1 (checkbox)',
};

const DEFAULTS = {
  token: '', base: '', table: '', view: '', matchCol: 'Domain Name',
  mappings: [{ type: 'count_number', column: 'Indexed Pages' }],
  ignoreProto: true, autoUpdate: false, onlyEmpty: false, writePartial: false,
  minDelay: 4, maxDelay: 8, domains: '', nameSearch: true, nameMode: 'domain',
};
const TEXT_FIELDS = ['token', 'base', 'table', 'view', 'matchCol', 'domains', 'nameMode'];
const NUM_FIELDS = ['minDelay', 'maxDelay'];
const CHECKS = ['ignoreProto', 'autoUpdate', 'onlyEmpty', 'writePartial', 'nameSearch'];

let cfg = structuredClone(DEFAULTS);
let results = []; // {domain,status,count,exact,text,url,error,synced}
let running = false, stopFlag = false, workerTabId = null;
let recordMap = null; // matchKey -> Airtable record id

/* ---------- helpers ---------- */
function cleanHost(input) {
  let s = String(input || '').trim().toLowerCase();
  s = s.replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/^www\./, '');
  return s.split(/[\/?#]/)[0];
}
const matchKey = (v) => (cfg.ignoreProto ? cleanHost(v) : String(v || '').trim().toLowerCase());
const parseDomains = () => [...new Set($('#domains').value.split(/\r?\n/).map(cleanHost).filter(Boolean))];
const atConfigured = () => cfg.token && cfg.base && cfg.table;

function setMsg(id, text, kind) {
  const m = $(id); m.textContent = text || ''; m.className = 'msg' + (kind ? ' ' + kind : '');
}
const runMsg = (t, k) => setMsg('#runMsg', t, k);
const atMsg = (t, k) => setMsg('#atMsg', t, k);

function save() {
  chrome.storage.local.set({ cfg, results }).catch(() => {});
}

/* ---------- config <-> UI ---------- */
function bindConfig() {
  TEXT_FIELDS.forEach((k) => {
    $('#' + k).value = cfg[k] ?? '';
    $('#' + k).addEventListener('input', () => {
      cfg[k] = $('#' + k).value.trim();
      if (k === 'domains') cfg[k] = $('#' + k).value;
      if (['base', 'table', 'view', 'matchCol'].includes(k)) recordMap = null;
      if (k === 'domains') renderCount();
      save();
    });
  });
  NUM_FIELDS.forEach((k) => {
    $('#' + k).value = cfg[k];
    $('#' + k).addEventListener('input', () => { cfg[k] = Math.max(1, Number($('#' + k).value) || 1); save(); });
  });
  CHECKS.forEach((k) => {
    $('#' + k).checked = !!cfg[k];
    $('#' + k).addEventListener('change', () => { cfg[k] = $('#' + k).checked; if (k === 'ignoreProto') recordMap = null; save(); });
  });

  // Pasting a full Airtable URL fills base, table and view automatically
  $('#base').addEventListener('change', () => {
    const v = $('#base').value;
    const a = v.match(/app[A-Za-z0-9]{14}/), t = v.match(/tbl[A-Za-z0-9]{14}/), w = v.match(/viw[A-Za-z0-9]{14}/);
    if (a) { cfg.base = a[0]; $('#base').value = a[0]; }
    if (t) { cfg.table = t[0]; $('#table').value = t[0]; }
    if (w) { cfg.view = w[0]; $('#view').value = w[0]; }
    recordMap = null; save();
  });

  $('#atToggle').addEventListener('click', () => {
    const c = $('#atCard'); c.classList.toggle('collapsed');
    $('#atToggle').setAttribute('aria-expanded', String(!c.classList.contains('collapsed')));
  });
  $('#addField').addEventListener('click', () => {
    cfg.mappings.push({ type: 'status', column: '' }); renderMappings(); save();
  });
  renderMappings();
}

function renderMappings() {
  const box = $('#mappings'); box.innerHTML = '';
  cfg.mappings.forEach((m, i) => {
    const row = el('div', 'map-row');
    const sel = el('select');
    Object.entries(MAP_TYPES).forEach(([k, v]) => {
      const o = el('option'); o.value = k; o.textContent = v; if (k === m.type) o.selected = true; sel.append(o);
    });
    sel.addEventListener('change', () => { m.type = sel.value; save(); });
    const inp = el('input'); inp.type = 'text'; inp.value = m.column; inp.placeholder = 'Airtable column';
    inp.setAttribute('list', 'columnList'); inp.spellcheck = false;
    inp.addEventListener('input', () => { m.column = inp.value.trim(); save(); });
    const x = el('button', 'icon-btn'); x.type = 'button'; x.textContent = '✕'; x.title = 'Remove field';
    x.addEventListener('click', () => { cfg.mappings.splice(i, 1); renderMappings(); save(); });
    row.append(sel, inp, x); box.append(row);
  });
}

/* ---------- Airtable ---------- */
async function at(path, opts = {}) {
  const res = await fetch('https://api.airtable.com' + path, {
    ...opts,
    headers: { Authorization: 'Bearer ' + cfg.token, 'Content-Type': 'application/json' },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const e = data && data.error;
    throw new Error((e && (e.message || e.type)) || (typeof e === 'string' ? e : 'HTTP ' + res.status));
  }
  return data;
}
const tableUrl = () => `/v0/${cfg.base}/${encodeURIComponent(cfg.table)}`;

async function fetchRecords(fields) {
  const out = []; let offset;
  do {
    const p = new URLSearchParams({ pageSize: '100' });
    if (cfg.view) p.set('view', cfg.view);
    fields.forEach((f) => f && p.append('fields[]', f));
    if (offset) p.set('offset', offset);
    const d = await at(`${tableUrl()}?${p}`);
    out.push(...d.records); offset = d.offset;
  } while (offset);
  return out;
}

function buildMap(records) {
  recordMap = new Map();
  for (const rec of records) {
    let v = rec.fields[cfg.matchCol];
    if (Array.isArray(v)) v = v[0];
    if (v && typeof v === 'object') v = v.text || v.url || '';
    const key = matchKey(v);
    if (key && !recordMap.has(key)) recordMap.set(key, rec.id);
  }
}
async function ensureRecordMap() {
  if (recordMap) return;
  buildMap(await fetchRecords([cfg.matchCol]));
}

async function testAndLoadColumns() {
  if (!atConfigured()) return atMsg('Enter the token, base and table first.', 'err');
  atMsg('Connecting…');
  const tables = $('#tableList'), cols = $('#columnList');
  tables.innerHTML = ''; cols.innerHTML = '';
  try {
    let names = [];
    try {
      const meta = await at(`/v0/meta/bases/${cfg.base}/tables`);
      meta.tables.forEach((t) => { const o = el('option'); o.value = t.name; tables.append(o); });
      const t = meta.tables.find((x) => x.id === cfg.table || x.name === cfg.table);
      if (t) names = t.fields.map((f) => f.name);
    } catch (e) { /* no schema scope – fall back to record keys below */ }
    if (!names.length) {
      const p = new URLSearchParams({ pageSize: '100' });
      if (cfg.view) p.set('view', cfg.view);
      const d = await at(`${tableUrl()}?${p}`);
      names = [...new Set(d.records.flatMap((r) => Object.keys(r.fields)))];
    }
    names.forEach((n) => { const o = el('option'); o.value = n; cols.append(o); });
    const missing = [cfg.matchCol, ...cfg.mappings.map((m) => m.column)].filter((c) => c && names.length && !names.includes(c));
    if (missing.length) atMsg(`Connected. ${names.length} columns found, but not: ${[...new Set(missing)].join(', ')}.`, 'err');
    else atMsg(`Connected. ${names.length} columns loaded – suggestions are ready in the column fields.`, 'good');
  } catch (e) { atMsg('Could not connect: ' + e.message, 'err'); }
}

async function loadDomainsFromView() {
  if (!atConfigured()) return atMsg('Enter the token, base and table first.', 'err');
  atMsg('Loading domains…');
  try {
    const resultCol = cfg.mappings[0] && cfg.mappings[0].column;
    const recs = await fetchRecords([cfg.matchCol, cfg.onlyEmpty ? resultCol : null]);
    buildMap(recs);
    const list = [];
    for (const r of recs) {
      let v = r.fields[cfg.matchCol]; if (Array.isArray(v)) v = v[0];
      if (!v) continue;
      if (cfg.onlyEmpty && resultCol && r.fields[resultCol] !== undefined && r.fields[resultCol] !== '') continue;
      list.push(cleanHost(v));
    }
    const uniq = [...new Set(list)];
    $('#domains').value = uniq.join('\n'); cfg.domains = $('#domains').value;
    renderCount(); save();
    atMsg(`Loaded ${uniq.length} domain${uniq.length === 1 ? '' : 's'} from ${recs.length} rows.`, 'good');
  } catch (e) { atMsg('Could not load rows: ' + e.message, 'err'); }
}

function buildFields(r) {
  const f = {};
  for (const m of cfg.mappings) {
    if (!m.column) continue;
    if (m.type === 'count_number') f[m.column] = r.count;
    else if (m.type === 'count_text') f[m.column] = String(r.count);
    else if (m.type === 'status') f[m.column] = r.count === 0 ? 'Not indexed' : 'Indexed';
    else if (m.type === 'checked') f[m.column] = new Date().toISOString();
    else if (m.type === 'search_url') f[m.column] = r.url;
    else if (m.type === 'name_rank') { if (r.rank) f[m.column] = r.rank; }
    else if (m.type === 'name_protocol') { if (r.protocol) f[m.column] = r.protocol.toUpperCase(); }
    else if (m.type === 'name_page') { if (r.nameChecked) f[m.column] = r.page || 'Not in top results'; }
    else if (m.type === 'home_first') { if (r.nameChecked) f[m.column] = r.rank === 1 && r.page === 'Home'; }
  }
  return f;
}

async function pushResults(items) {
  if (!atConfigured()) { atMsg('Enter the Airtable token, base and table first.', 'err'); return; }
  if (!cfg.mappings.some((m) => m.column)) { atMsg('Add at least one Airtable column to write to.', 'err'); return; }
  try { await ensureRecordMap(); } catch (e) { atMsg('Airtable error: ' + e.message, 'err'); return; }

  const jobs = [];
  for (const r of items) {
    if (r.status !== 'done') continue;
    if (!r.exact && !cfg.writePartial) { r.synced = 'skipped (approx.)'; continue; }
    const id = recordMap.get(matchKey(r.domain));
    if (!id) { r.synced = 'not in table'; continue; }
    jobs.push({ r, rec: { id, fields: buildFields(r) } });
  }
  let ok = 0, bad = 0;
  for (let i = 0; i < jobs.length; i += 10) {
    const chunk = jobs.slice(i, i + 10);
    try {
      await at(tableUrl(), { method: 'PATCH', body: JSON.stringify({ records: chunk.map((j) => j.rec), typecast: true }) });
      chunk.forEach((j) => { j.r.synced = 'updated'; }); ok += chunk.length;
    } catch (e) {
      chunk.forEach((j) => { j.r.synced = 'error'; j.r.error = e.message; }); bad += chunk.length;
      atMsg('Airtable error: ' + e.message, 'err');
    }
    if (i + 10 < jobs.length) await sleep(250);
  }
  save(); render();
  if (!bad && items.length > 1) atMsg(`Airtable updated: ${ok} record${ok === 1 ? '' : 's'}.`, 'good');
}

/* ---------- Google search ---------- */
const isSerp = (u) => /^https:\/\/www\.google\.com\/search\?/.test(u || '');

async function ensureTab() {
  if (workerTabId != null) { try { await chrome.tabs.get(workerTabId); return; } catch (e) { /* recreate */ } }
  const t = await chrome.tabs.create({ url: 'about:blank', active: false });
  workerTabId = t.id;
}
function loadUrl(url, timeout = 30000) {
  return new Promise((resolve, reject) => {
    let done = false;
    const fin = (err) => {
      if (done) return; done = true;
      chrome.tabs.onUpdated.removeListener(listener); clearTimeout(timer);
      err ? reject(err) : resolve();
    };
    const listener = (id, info) => { if (id === workerTabId && info.status === 'complete') fin(); };
    const timer = setTimeout(() => fin(new Error('Page load timed out')), timeout);
    chrome.tabs.onUpdated.addListener(listener);
    chrome.tabs.update(workerTabId, { url }).catch(fin);
  });
}
async function waitForUser() {
  runMsg('Google is asking for a check. Solve it in the opened tab – the run continues automatically.', 'err');
  await chrome.tabs.update(workerTabId, { active: true }).catch(() => {});
  const end = Date.now() + 180000;
  while (Date.now() < end) {
    if (stopFlag) throw new Error('Stopped');
    await sleep(1500);
    const t = await chrome.tabs.get(workerTabId).catch(() => null);
    if (!t) throw new Error('Search tab was closed');
    if (isSerp(t.url) && t.status === 'complete') { runMsg(''); return; }
  }
  const e = new Error('Captcha not solved in time'); e.code = 'blocked'; throw e;
}

// Runs inside the Google results page
function pageExtract() {
  const body = document.body ? document.body.innerText : '';
  const stats = document.querySelector('#result-stats, #resultStats');
  const statsText = stats ? stats.textContent.trim() : '';
  const m = statsText.match(/(\d[\d.,\s\u00a0\u202f]*)\s+results?/i);
  if (m) return { kind: 'count', count: parseInt(m[1].replace(/\D/g, ''), 10), text: statsText };
  if (/did not match any documents|No results found for/i.test(body)) return { kind: 'count', count: 0, text: 'No results' };
  const n = document.querySelectorAll('#search a h3, #rso a h3').length;
  if (n > 0) return { kind: 'partial', count: n, text: 'Google hid the total; first page shows ' + n };
  return { kind: 'none', text: body.slice(0, 160) };
}
async function extract() {
  const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: workerTabId }, func: pageExtract });
  return result;
}

async function searchDomain(r) {
  const host = cleanHost(r.domain);
  r.url = `https://www.google.com/search?q=${encodeURIComponent('site:' + host)}&hl=en&pws=0&nfpr=1`;
  await ensureTab();
  await loadUrl(r.url);
  let tab = await chrome.tabs.get(workerTabId);
  if (!isSerp(tab.url)) await waitForUser();
  let info;
  try { info = await extract(); } catch (e) { await waitForUser(); info = await extract(); }
  if (info.kind === 'none') { await sleep(1500); info = await extract(); }
  if (info.kind === 'none') throw new Error('Could not read the results page');
  return info;
}

/* ---------- name search (rank, protocol, page) ---------- */
function brandOf(host) {
  const p = host.split('.');
  if (p.length >= 3 && p[p.length - 1].length === 2 && p[p.length - 2].length <= 3) return p[p.length - 3]; // co.uk, com.au…
  return p.length >= 2 ? p[p.length - 2] : p[0];
}

// Runs inside the Google results page
function pageExtractRank(host) {
  const root = document.querySelector('#rso') || document.querySelector('#search') || document.body;
  const seen = new Set(), list = [];
  root.querySelectorAll('a[href]').forEach((a) => {
    if (!a.querySelector('h3')) return;
    if (a.closest('#tads, #tadsb, #bottomads, [data-text-ad]')) return;
    let u; try { u = new URL(a.href); } catch (e) { return; }
    if (/(^|\.)google\./.test(u.hostname) && u.pathname === '/url') {
      try { u = new URL(u.searchParams.get('q') || u.searchParams.get('url')); } catch (e) { return; }
    }
    if (!/^https?:$/.test(u.protocol) || /(^|\.)google\./.test(u.hostname)) return;
    if (seen.has(u.href)) return;
    seen.add(u.href); list.push(u);
  });
  const idx = list.findIndex((u) => {
    const h = u.hostname.replace(/^www\./, '').toLowerCase();
    return h === host || h.endsWith('.' + host);
  });
  if (idx < 0) return { total: list.length, rank: null };
  const u = list[idx];
  const h = u.hostname.replace(/^www\./, '').toLowerCase();
  const home = h === host && (u.pathname === '/' || u.pathname === '' || /^\/index\.(html?|php)$/i.test(u.pathname));
  let page = home ? 'Home' : (h === host ? '' : h) + u.pathname;
  if (page.length > 40) page = page.slice(0, 39) + '…';
  return { total: list.length, rank: idx + 1, protocol: u.protocol.replace(':', ''), page, url: u.href };
}

async function nameSearchDomain(r) {
  const host = cleanHost(r.domain);
  const q = cfg.nameMode === 'brand' ? brandOf(host) : host;
  r.nameUrl = `https://www.google.com/search?q=${encodeURIComponent(q)}&hl=en&pws=0&nfpr=1`;
  await ensureTab();
  await loadUrl(r.nameUrl);
  const tab = await chrome.tabs.get(workerTabId);
  if (!isSerp(tab.url)) await waitForUser();
  const get = async () => {
    const [{ result }] = await chrome.scripting.executeScript({ target: { tabId: workerTabId }, func: pageExtractRank, args: [host] });
    return result;
  };
  let info;
  try { info = await get(); } catch (e) { await waitForUser(); info = await get(); }
  if (info.total === 0) { await sleep(1500); info = await get(); }
  if (info.total === 0) throw new Error('Could not read the name search results');
  r.nameChecked = true; r.nameErr = '';
  r.rank = info.rank; r.protocol = info.protocol || ''; r.page = info.page || ''; r.pageUrl = info.url || '';
}

/* ---------- run control ---------- */
async function waitDelay() {
  const lo = Math.min(cfg.minDelay, cfg.maxDelay), hi = Math.max(cfg.minDelay, cfg.maxDelay);
  const end = Date.now() + (lo + Math.random() * (hi - lo)) * 1000;
  while (Date.now() < end && !stopFlag) await sleep(250);
}

function setBusy(b) {
  running = b;
  $('#startBtn').disabled = b; $('#retryBtn').disabled = b; $('#clearBtn').disabled = b;
  $('#pushBtn').disabled = b; $('#stopBtn').disabled = !b;
}

async function run(list) {
  if (running || !list.length) return;
  stopFlag = false; setBusy(true); runMsg('');
  try {
    if (cfg.autoUpdate && atConfigured() && !recordMap) {
      try { await ensureRecordMap(); } catch (e) { runMsg('Airtable error: ' + e.message + ' – results will not sync.', 'err'); }
    }
    for (let i = 0; i < list.length; i++) {
      if (stopFlag) break;
      const r = list[i];
      r.status = 'running'; r.error = ''; r.synced = ''; render();
      try {
        const info = await searchDomain(r);
        r.count = info.count; r.exact = info.kind === 'count'; r.text = info.text;
        if (cfg.nameSearch) {
          await waitDelay();
          if (stopFlag) { r.status = 'pending'; render(); break; }
          try { await nameSearchDomain(r); }
          catch (e) { if (e.code === 'blocked' || e.message === 'Stopped') throw e; r.nameErr = e.message; r.nameChecked = false; }
        }
        r.status = 'done';
      } catch (e) {
        r.status = e.code === 'blocked' ? 'blocked' : (e.message === 'Stopped' ? 'pending' : 'failed');
        r.error = e.message;
        if (e.code === 'blocked') stopFlag = true;
      }
      save(); render();
      if (r.status === 'done' && cfg.autoUpdate && atConfigured()) await pushResults([r]);
      if (i < list.length - 1 && !stopFlag) await waitDelay();
    }
  } catch (e) {
    runMsg('Run stopped: ' + e.message, 'err');
  } finally {
    results.forEach((r) => { if (r.status === 'running') r.status = 'pending'; });
    if (workerTabId != null) { chrome.tabs.remove(workerTabId).catch(() => {}); workerTabId = null; }
    setBusy(false); save(); render();
    const failed = results.filter((r) => r.status === 'failed' || r.status === 'blocked').length;
    if (!stopFlag) runMsg(failed ? `Finished with ${failed} failed. Use "Retry failed".` : 'Finished.', failed ? 'err' : 'good');
    else if (!$('#runMsg').textContent) runMsg('Stopped.');
  }
}

function onStart() {
  const domains = parseDomains();
  if (!domains.length) return runMsg('Add at least one domain first.', 'err');
  const old = new Map(results.map((r) => [r.domain, r]));
  results = domains.map((d) => old.get(d) || { domain: d, status: 'pending' });
  if (!results.some((r) => r.status === 'pending')) results.forEach((r) => { r.status = 'pending'; });
  run(results.filter((r) => r.status === 'pending'));
}
function onRetry() {
  const list = results.filter((r) => r.status === 'failed' || r.status === 'blocked');
  if (!list.length) return runMsg('Nothing to retry.');
  list.forEach((r) => { r.status = 'pending'; });
  run(list);
}
function onClear() {
  results = []; runMsg(''); atMsg(''); save(); render();
}
function onStop() {
  stopFlag = true; runMsg('Stopping after the current search…');
}
async function onPush() {
  const done = results.filter((r) => r.status === 'done');
  if (!done.length) return atMsg('No finished results to send yet.', 'err');
  atMsg('Updating Airtable…'); $('#pushBtn').disabled = true;
  await pushResults(done);
  $('#pushBtn').disabled = running;
  if (!$('#atMsg').classList.contains('err')) atMsg(`Airtable updated: ${done.filter((r) => r.synced === 'updated').length} of ${done.length} results.`, 'good');
}

function exportCsv() {
  if (!results.length) return runMsg('No results to export.', 'err');
  const q = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const rows = [['domain', 'indexed_pages', 'exact', 'name_rank', 'protocol', 'ranking_page', 'homepage_is_1', 'status', 'google_text', 'airtable', 'search_url'].join(',')];
  results.forEach((r) => rows.push([r.domain, r.count ?? '', r.exact ?? '', r.rank ?? '', r.protocol ?? '', r.page ?? '', r.nameChecked ? (r.rank === 1 && r.page === 'Home') : '', r.status, r.text, r.synced, r.url].map(q).join(',')));
  const a = el('a');
  a.href = URL.createObjectURL(new Blob([rows.join('\n')], { type: 'text/csv' }));
  a.download = 'indexed-pages.csv'; a.click(); URL.revokeObjectURL(a.href);
}

/* ---------- rendering ---------- */
function renderCount() {
  const n = parseDomains().length;
  $('#domainCount').textContent = n ? `${n} domain${n === 1 ? '' : 's'}` : '';
}
function badge(text, cls) { const b = el('span', 'badge ' + cls); b.textContent = text; return b; }

function render() {
  const rows = $('#rows'); rows.innerHTML = '';
  $('#empty').hidden = results.length > 0;
  results.forEach((r) => {
    const tr = el('tr');
    const d = el('td', 'dom'); d.title = r.domain;
    if (r.url) { const a = el('a'); a.href = r.url; a.target = '_blank'; a.rel = 'noreferrer'; a.textContent = r.domain; d.append(a); }
    else d.textContent = r.domain;
    const n = el('td', 'num');
    n.textContent = r.count == null ? '–' : (r.exact === false ? '≥ ' : '') + r.count.toLocaleString();
    if (r.text) n.title = r.text;
    const s = el('td'); s.title = r.error || '';
    const label = r.status === 'done' && r.exact === false ? 'approx.' : r.status;
    s.append(badge(label, r.status === 'done' && r.exact === false ? 'b-warn' : 'b-' + r.status));
    const a = el('td');
    if (r.synced) a.append(badge(r.synced, r.synced === 'updated' ? 'b-done' : r.synced === 'error' ? 'b-failed' : 'b-warn'));
    else a.textContent = '–';
    if (r.synced === 'error') a.title = r.error || '';
    const nm = el('td'), pg = el('td');
    if (r.nameChecked && r.rank) {
      const rk = el('span', 'rank' + (r.rank === 1 && r.page === 'Home' ? ' top' : '')); rk.textContent = '#' + r.rank;
      nm.append(rk, badge(r.protocol, r.protocol === 'https' ? 'b-https' : 'b-http'));
      const isHome = r.page === 'Home';
      const pb = badge(r.page || '/', isHome ? 'b-home' : 'b-path'); pb.title = r.pageUrl || '';
      pg.append(pb);
    } else if (r.nameChecked) { nm.textContent = 'not in top results'; nm.className = 'muted'; pg.textContent = '–'; }
    else { nm.textContent = '–'; pg.textContent = '–'; if (r.nameErr) nm.title = r.nameErr; }
    tr.append(d, n, nm, pg, s, a); rows.append(tr);
  });
  const total = results.length, done = results.filter((r) => r.status === 'done').length;
  const failed = results.filter((r) => r.status === 'failed' || r.status === 'blocked').length;
  const homeFirst = results.filter((r) => r.nameChecked && r.rank === 1 && r.page === 'Home').length;
  $('#summary').textContent = total ? `${done}/${total} done${homeFirst ? ` · ${homeFirst} Home #1` : ''}${failed ? ` · ${failed} failed` : ''}` : '';
  $('#bar').style.width = total ? Math.round(((done + failed) / total) * 100) + '%' : '0';
}

/* ---------- init ---------- */
(async function init() {
  const saved = await chrome.storage.local.get(['cfg', 'results']);
  if (saved.cfg) cfg = { ...DEFAULTS, ...saved.cfg };
  if (Array.isArray(saved.results)) {
    results = saved.results.map((r) => (r.status === 'running' ? { ...r, status: 'pending' } : r));
  }
  bindConfig(); renderCount(); render(); setBusy(false);
  $('#startBtn').addEventListener('click', onStart);
  $('#stopBtn').addEventListener('click', onStop);
  $('#retryBtn').addEventListener('click', onRetry);
  $('#clearBtn').addEventListener('click', onClear);
  $('#pushBtn').addEventListener('click', onPush);
  $('#csvBtn').addEventListener('click', exportCsv);
  $('#testBtn').addEventListener('click', testAndLoadColumns);
  $('#loadBtn').addEventListener('click', loadDomainsFromView);
})();
