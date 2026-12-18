/* GSC Security Issues Checker – side panel logic
 * Works like a person: for every domain it opens the property dropdown, types the
 * domain into "Search property", picks the matching property and reads the
 * Security issues report. It never changes the address bar itself.
 */
const $ = (s) => document.querySelector(s);
const el = (tag, cls) => { const e = document.createElement(tag); if (cls) e.className = cls; return e; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const rand = (lo, hi) => lo + Math.random() * (hi - lo);

// A Search Console "Security issues" page, optionally for a second Google account (/u/1/ …)
const GSC_RE = /^https:\/\/search\.google\.com\/(?:u\/(\d+)\/)?search-console\/security-issues/;
const GSC_ANY = /^https:\/\/search\.google\.com\/(?:u\/\d+\/)?search-console/;
const GSC_HOME = 'https://search.google.com/search-console/security-issues';

const DEFAULTS = { domains: '', propMode: 'auto', minDelay: 6, maxDelay: 12, breakEvery: 15, breakMin: 45, breakMax: 90 };
const NUM_FIELDS = ['minDelay', 'maxDelay', 'breakEvery', 'breakMin', 'breakMax'];
let cfg = { ...DEFAULTS };
let results = []; // {domain,status,result,text,issues,review,property,url,error,checkedAt}
let running = false, stopFlag = false, workTabId = null, accountPath = '';

/* ---------- helpers ---------- */
function cleanHost(input) {
  let s = String(input || '').trim().toLowerCase();
  s = s.replace(/^sc-domain:/, '').replace(/^[a-z][a-z0-9+.-]*:\/\//, '').replace(/^www\./, '');
  return s.split(/[\/?#\s]/)[0];
}
const parseDomains = () => [...new Set($('#domains').value.split(/\r?\n|,/).map(cleanHost).filter((d) => d.includes('.')))];

function setMsg(id, text, kind) {
  const m = $(id); m.textContent = text || ''; m.className = 'msg' + (kind ? ' ' + kind : '');
}
const runMsg = (t, k) => setMsg('#runMsg', t, k);
const save = () => chrome.storage.local.set({ cfg, results }).catch(() => {});

// Link shown in the results table (only opened if you click it yourself)
const pageUrl = (resource) =>
  `https://search.google.com${accountPath}/search-console/security-issues?resource_id=${encodeURIComponent(resource)}`;

function blockedError(msg) { const e = new Error(msg); e.code = 'blocked'; return e; }

// Wait that can be interrupted by Stop
async function pause(ms) {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (stopFlag) throw new Error('Stopped'); await sleep(Math.min(200, end - Date.now())); }
}

/* ---------- pre-condition: a Security issues tab must be open ---------- */
async function activeTab() {
  const [t] = await chrome.tabs.query({ active: true, currentWindow: true });
  return t || null;
}
async function checkPrecondition() {
  if (running) return true;
  const t = await activeTab();
  const ok = !!(t && GSC_RE.test(t.url || ''));
  $('#preState').textContent = ok ? 'Ready' : 'Not ready';
  $('#preState').className = 'badge ' + (ok ? 'b-done' : 'b-warn');
  setMsg('#preMsg', ok
    ? 'Search Console is open on the Security issues page. Press Start.'
    : 'Open Google Search Console on the Security issues page in the current tab (any property), then press Start.', ok ? 'good' : 'err');
  return ok;
}

/* ---------- code that runs inside the Search Console page ---------- */
// It only FINDS things and reads them. All clicks, the paste and Enter are sent by Chrome
// itself (chrome.debugger), so the page gets the same real input as when you do it by hand.
function pageQuery(action) {
  const visible = (e) => { if (!e) return false; const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
  const text = (e) => (e.innerText || e.textContent || '').trim();
  const rect = (e) => { e.scrollIntoView({ block: 'nearest' }); const r = e.getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; };
  const looksLikeProperty = (s) => /^(sc-domain:)?(https?:\/\/)?[a-z0-9-]+(\.[a-z0-9-]+)+\/?/i.test(s);
  const attrs = (i) => (i.getAttribute('placeholder') || '') + ' ' + (i.getAttribute('aria-label') || '');

  // The "Search property" box inside the open dropdown (empty, or pre-filled with the current property)
  const searchBox = () => {
    const ins = [...document.querySelectorAll('input')].filter((i) => visible(i) && !/Inspect any URL/i.test(attrs(i)));
    const labelled = (i) => { let p = i.parentElement; for (let n = 0; p && n < 3; n++, p = p.parentElement) if (/Search property/i.test(text(p))) return true; return false; };
    return ins.find((i) => /search property/i.test(attrs(i)))
      || ins.find((i) => i.getAttribute('role') === 'combobox' && labelled(i))
      || ins.find((i) => i.getAttribute('role') === 'combobox' && i.getAttribute('aria-expanded') === 'true');
  };
  const inspectBox = () => [...document.querySelectorAll('input')].map(attrs).find((p) => /Inspect any URL in/i.test(p));
  const currentProperty = () => { const b = inspectBox(); return (b && (b.match(/["“](.+?)["”]/) || [])[1]) || ''; };

  // The property button: <div role="button" aria-haspopup="menu" aria-label="Search property">
  function pickerButton() {
    const exact = [...document.querySelectorAll('[role="button"][aria-label*="Search property" i]')].find(visible);
    if (exact) return exact;
    const cands = [...document.querySelectorAll('[role="button"],[aria-haspopup],button')]
      .filter(visible).filter((e) => { const r = e.getBoundingClientRect(); return r.top < 170 && r.left < 360 && r.width > 120; });
    const short = currentProperty().toLowerCase().replace(/^sc-domain:/, '').slice(0, 12);
    return cands.find((e) => short && text(e).toLowerCase().includes(short)) || cands.find((e) => looksLikeProperty(text(e)));
  }
  // Rows of the open list: "example.com / Domain property", "https://example.com/ / URL prefix"
  function options(box) {
    const listId = box.getAttribute('aria-controls') || box.getAttribute('aria-owns');
    const listEl = listId && document.getElementById(listId);
    let root = listEl && listEl.querySelector('*') ? listEl : null;
    if (!root) { root = box; for (let i = 0; i < 15 && root.parentElement; i++) { root = root.parentElement; if (/Add property/i.test(text(root))) break; } }
    const TYPE = /^(Domain property|URL[- ]prefix(?: property)?)$/i;
    let rows = [...root.querySelectorAll('[role="option"],[role="menuitem"],[role="menuitemradio"],li')].filter(visible);
    if (!rows.length) {
      rows = [...root.querySelectorAll('*')].filter((e) => visible(e) && e.children.length && (() => {
        const ls = text(e).split('\n').map((s) => s.trim()).filter(Boolean);
        return ls.length >= 2 && ls.length <= 4 && looksLikeProperty(ls[ls.length - 2]) && TYPE.test(ls[ls.length - 1]);
      })());
      rows = rows.filter((e) => !rows.some((o) => o !== e && e.contains(o))); // innermost only
    }
    const activeId = box.getAttribute('aria-activedescendant');
    return rows.map((e, i) => {
      const t = text(e); const ls = t.split('\n').map((s) => s.trim()).filter(Boolean);
      return {
        name: ls.find((l) => looksLikeProperty(l)) || '',
        type: /Domain property/i.test(t) ? 'domain' : /URL[- ]prefix/i.test(t) ? 'url' : '',
        active: !!activeId && (e.id === activeId || !!e.querySelector('#' + CSS.escape(activeId)) || !!e.closest('#' + CSS.escape(activeId))),
        index: i, rect: rect(e),
      };
    }).filter((o, i, all) => o.name && all.findIndex((x) => x.name === o.name) === i);
  }
  function blockedText() {
    const b = document.body ? document.body.innerText : '';
    const m = b.match(/[^\n]*(unusual traffic|automated (?:queries|requests)|too many requests|detected (?:multiple|many|unusual)[^\n]*requests?|Quota exceeded|rate limit)[^\n]*/i);
    return m ? m[0].trim().slice(0, 200) : '';
  }

  if (action === 'state') return { property: currentProperty(), blocked: blockedText() };
  if (action === 'button') { const b = pickerButton(); return b ? rect(b) : null; }
  if (action === 'search') {
    const b = searchBox(); if (!b) return null;
    return { rect: rect(b), value: b.value, focused: document.activeElement === b };
  }
  if (action === 'options') { const b = searchBox(); return b ? options(b) : null; }
  if (action === 'mark') { // tag what is on screen now, so the old report is never read as the new one
    document.querySelectorAll('body *').forEach((e) => e.setAttribute('data-gscchk-old', ''));
    return true;
  }
  if (action === 'nav') {
    const l = [...document.querySelectorAll('a,[role="link"],[role="menuitem"],[role="button"]')].find((e) => visible(e) && /^Security issues$/i.test(text(e)));
    return l ? rect(l) : null;
  }
  return null;
}

// Runs inside the Search Console page. Returns what the Security issues report shows.
function pageExtract(resource) {
  const body = document.body ? document.body.innerText : '';
  const lines = body.split('\n').map((s) => s.trim()).filter(Boolean);
  const norm = (s) => String(s || '').toLowerCase().trim().replace(/^sc-domain:/, '').replace(/\/+$/, '');
  const want = norm(resource);

  const blocked = lines.find((l) => /unusual traffic|automated (?:queries|requests)|too many requests|detected (?:multiple|many|unusual).*requests?|Quota exceeded|rate limit/i.test(l));
  if (blocked) return { state: 'blocked', text: blocked.slice(0, 200) };

  const denied = lines.find((l) => /(?:don['’]t|do not) have (?:access|permission)|not (?:a )?verified owner|property (?:is )?not (?:found|verified)|You are not (?:an )?(?:owner|user)/i.test(l));
  if (denied) return { state: 'noaccess', text: denied.slice(0, 160) };

  // Which property is open? Several signs, any one of them is enough:
  //  - the address bar's resource_id   - the "Inspect any URL in "…"" box   - the property button
  const signs = [];
  try { signs.push(new URLSearchParams(location.search).get('resource_id') || ''); } catch (e) { /* ignore */ }
  const inspect = [...document.querySelectorAll('input, [role="combobox"], [role="search"], [aria-label], [placeholder], [data-placeholder]')]
    .map((e) => [e.getAttribute('placeholder'), e.getAttribute('aria-label'), e.getAttribute('data-placeholder'), e.tagName === 'INPUT' ? '' : (e.innerText || '').slice(0, 120)].join(' '))
    .concat(lines.filter((l) => /Inspect any URL in/i.test(l)))
    .map((t) => (t.match(/Inspect any URL in\s*["“'](.+?)["”']/i) || [])[1]).filter(Boolean);
  signs.push(...inspect);
  const btn = [...document.querySelectorAll('[role="button"][aria-label*="Search property" i]')][0];
  if (btn) signs.push((btn.innerText || '').split('\n')[0]);
  const shown = signs.map(norm).filter(Boolean);
  const confirmed = shown.includes(want);
  if (!confirmed) return { state: 'mismatch', shown: [...new Set(shown)].join(' / '), text: 'Search Console shows ' + ([...new Set(shown)].join(' / ') || 'no property yet') };
  if (!/\/search-console\/security-issues/.test(location.pathname)) return { state: 'otherpage' };

  const ISSUE_RE = /^(Hacked\b|Malware\b|Social engineering|Deceptive\b|Harmful\b|Uncommon downloads|Unclear mobile billing|Cross-site\b|Unwanted software|Malicious\b|Linking to harmful)/i;
  function judge(ls) {
    if (ls.some((l) => /No issues detected/i.test(l))) return { state: 'clean', text: 'No issues detected', property: resource };
    const issues = [...new Set(ls.filter((l) => l.length < 100 && ISSUE_RE.test(l)))];
    const headline = ls.find((l) => /\b\d+\s+(?:security\s+)?issues?\b|issues? detected|security issues? (?:detected|found)/i.test(l) && !/^No issues/i.test(l));
    const review = ls.find((l) => /review (?:requested|in progress|pending|approved|rejected|denied)|request (?:a )?review/i.test(l));
    if (issues.length || headline) {
      return { state: 'issues', text: headline || `${issues.length} issue${issues.length === 1 ? '' : 's'} detected`, issues, review: review || '', property: resource };
    }
    return null;
  }
  // Text that appeared after the switch (elements tagged before it are old)
  const fresh = [...document.querySelectorAll('body *')]
    .filter((e) => !e.hasAttribute('data-gscchk-old') && e.getClientRects().length)
    .map((e) => [...e.childNodes].filter((n) => n.nodeType === 3).map((n) => n.textContent).join(' ').trim())
    .filter(Boolean);
  return judge(fresh) || { state: 'loading', stale: judge(lines), text: 'waiting for the report' };
}

/* ---------- real input through Chrome (chrome.debugger) ---------- */
let attached = false;
const target = () => ({ tabId: workTabId });
async function attach() {
  if (attached) return;
  try { await chrome.debugger.attach(target(), '1.3'); }
  catch (e) { if (!/already attached/i.test(e.message)) throw blockedError('Could not control the tab: ' + e.message); }
  attached = true;
}
async function detach() {
  if (!attached) return;
  attached = false;
  await chrome.debugger.detach(target()).catch(() => {});
}
chrome.debugger.onDetach.addListener((src, reason) => {
  if (src.tabId === workTabId && attached) {
    attached = false;
    if (running) { stopFlag = true; runMsg('Chrome stopped the tab control (' + reason + '). Press Start to continue.', 'err'); }
  }
});
const cdp = (method, params = {}) => chrome.debugger.sendCommand(target(), method, params);

async function mouseClick(r) {
  const x = r.x + r.w * rand(0.3, 0.7), y = r.y + r.h * rand(0.3, 0.7);
  await cdp('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
  await pause(rand(80, 220));
  await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button: 'left', buttons: 1, clickCount: 1 });
  await pause(rand(50, 130));
  await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button: 'left', buttons: 0, clickCount: 1 });
}
const KEYS = { Enter: [13, '\r'], Escape: [27], Backspace: [8], a: [65] };
async function pressKey(key, extra = {}) {
  const [vk, txt] = KEYS[key];
  const code = key.length === 1 ? 'Key' + key.toUpperCase() : key;
  const base = { key, code, windowsVirtualKeyCode: vk, nativeVirtualKeyCode: vk, ...extra };
  await cdp('Input.dispatchKeyEvent', { type: txt ? 'keyDown' : 'rawKeyDown', ...(txt ? { text: txt, unmodifiedText: txt } : {}), ...base });
  await pause(rand(40, 110));
  await cdp('Input.dispatchKeyEvent', { type: 'keyUp', ...base });
}
const paste = (text) => cdp('Input.insertText', { text }); // like Ctrl+V: the whole domain at once

/* ---------- driving the tab ---------- */
// Run a function in the page, but never wait more than `ms` (a page that is busy switching
// property can leave the call hanging – it is simply tried again)
const withTimeout = (p, ms, msg) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error(msg)), ms))]);
async function inPage(func, ...args) {
  const t = await chrome.tabs.get(workTabId).catch(() => null);
  if (!t) throw new Error('Search Console tab was closed');
  if (/^https:\/\/accounts\.google\.com\//.test(t.url || '')) throw blockedError('Google asked you to sign in. Sign in, open the Security issues page again and press Start.');
  if (!GSC_ANY.test(t.url || '')) throw blockedError('The tab left Search Console. Open the Security issues page again and press Start.');
  const res = await withTimeout(chrome.scripting.executeScript({ target: { tabId: workTabId }, func, args }), 5000, 'page busy');
  return res && res[0] ? res[0].result : null;
}
const q = (action) => inPage(pageQuery, action);
async function waitFor(action, ok, timeout = 6000) {
  const end = Date.now() + timeout; let v = null;
  while (Date.now() < end) { try { v = await q(action); } catch (e) { if (e.code) throw e; v = null; } if (ok(v)) return v; await pause(200); }
  return v;
}

// Poll the report until it shows a result for `resource`. A result has to be seen twice in a
// row. Text that appeared after the switch is used straight away; if Search Console kept the
// same element (same text as before), it is accepted once the property has been open for 4 s.
async function readReport(resource, domain, timeout = 35000) {
  const start = Date.now(), end = start + timeout;
  let last = null, navTried = false, info = null, switchedAt = 0;
  while (Date.now() < end) {
    if (stopFlag) throw new Error('Stopped');
    try { info = await inPage(pageExtract, resource); } catch (e) { if (e.code || /closed/.test(e.message)) throw e; info = { state: 'loading', text: 'page busy' }; }
    if (!info) info = { state: 'loading', text: 'page busy' };
    if (info.state === 'blocked') throw blockedError('Google is limiting requests: "' + info.text + '". The run stopped – wait a while before trying again.');
    if (info.state !== 'mismatch' && info.text !== 'page busy' && !switchedAt) switchedAt = Date.now();
    if (info.state === 'loading' && info.stale && switchedAt && Date.now() - switchedAt > 4000) info = info.stale;
    if (info.state === 'otherpage' && !navTried) {
      navTried = true; await pause(rand(600, 1200));
      const r = await q('nav').catch(() => null); if (r) { await q('mark').catch(() => {}); await mouseClick(r); }
    }
    runMsg(`Checking ${domain}… ${Math.round((Date.now() - start) / 1000)} s – ${info.text || info.state}`);
    if (['clean', 'issues', 'noaccess'].includes(info.state)) {
      const sig = info.state + '|' + info.text;
      if (last === sig) return info;
      last = sig;
    } else last = null;
    await pause(rand(700, 1100));
  }
  if (info && info.state === 'mismatch') throw new Error(`Search Console did not switch to ${resource} (${info.text})`);
  throw new Error('The Security issues report did not show a result (' + ((info && info.text) || 'no answer from the page') + ')');
}

// Pick the best row for the domain from what the dropdown shows
function chooseOption(opts, domain) {
  const mine = opts.filter((o) => cleanHost(o.name) === domain);
  const dom = mine.find((o) => o.type === 'domain' || (!/^https?:\/\//i.test(o.name) && o.type !== 'url'));
  if (dom || cfg.propMode === 'domain') return dom || null;
  const order = [`https://${domain}/`, `https://www.${domain}/`, `http://${domain}/`, `http://www.${domain}/`];
  const norm = (s) => s.toLowerCase().replace(/\/?$/, '/');
  return order.map((u) => mine.find((o) => norm(o.name) === u)).find(Boolean) || mine[0] || null;
}

async function closeDropdown() {
  try { await pressKey('Escape'); await sleep(rand(300, 600)); } catch (e) { /* tab gone or stopped */ }
}

// Same steps as by hand: click the dropdown, paste the domain, press Enter
async function checkDomain(r) {
  const before = await q('state');
  if (before && before.blocked) throw blockedError('Google is limiting requests: "' + before.blocked + '". The run stopped – wait a while before trying again.');

  // 1. click the property dropdown
  await pause(rand(800, 1800));
  let box = await q('search');
  if (!box) {
    const btn = await q('button');
    if (!btn) { const e = new Error('Could not find the property dropdown'); e.code = 'structure'; throw e; }
    await mouseClick(btn);
    box = await waitFor('search', Boolean);
    if (!box) { const e = new Error('The property dropdown did not open'); e.code = 'structure'; throw e; }
  }

  // 2. paste the domain into "Search property"
  await pause(rand(300, 700));
  if (!box.focused) { await mouseClick(box.rect); await pause(rand(150, 300)); }
  if (box.value) { // clear anything already in the box
    await pressKey('a', { modifiers: 2, commands: ['selectAll'] });
    await pressKey('Backspace');
    await pause(rand(150, 300));
  }
  await paste(r.domain);

  // 3. wait for the list to filter down, then pick the property
  let opts = [], prev = '';
  for (let i = 0; i < 12; i++) {
    await pause(rand(400, 650));
    opts = (await q('options')) || [];
    const sig = opts.map((o) => o.name + o.active).join('|');
    if (sig === prev && (opts.length || i >= 5)) break;
    prev = sig;
  }
  const pick = chooseOption(opts, r.domain);
  if (!pick) {
    await closeDropdown();
    Object.assign(r, { result: 'noaccess', text: 'Property not found in this Google account', issues: [], review: '',
      property: '', url: '', checkedAt: new Date().toISOString() });
    return;
  }
  const resource = pick.type === 'domain' || !/^https?:\/\//i.test(pick.name) ? 'sc-domain:' + cleanHost(pick.name) : pick.name;
  const same = (s) => String(s || '').toLowerCase().replace(/^sc-domain:/, '').replace(/\/+$/, '');

  await pause(rand(400, 1000));
  if (same(before && before.property) === same(pick.name)) {
    await closeDropdown(); // that property is already open
  } else {
    await q('mark');
    // Enter picks the highlighted row (the first one); only click when the right row is further down
    const enterPicksIt = pick.active || (pick.index === 0 && !opts.some((o) => o.active));
    if (enterPicksIt) await pressKey('Enter');
    else await mouseClick(pick.rect);
  }

  // 4. Search Console stays on Security issues – read the report
  const info = await readReport(resource, r.domain);
  Object.assign(r, {
    result: info.state, text: info.state === 'noaccess' ? 'No access to this property' : info.text,
    issues: info.issues || [], review: info.review || '', property: resource, url: pageUrl(resource), checkedAt: new Date().toISOString(),
  });
}

function setBusy(b) {
  running = b;
  $('#startBtn').disabled = b; $('#retryBtn').disabled = b; $('#clearBtn').disabled = b; $('#stopBtn').disabled = !b;
}

async function run(list) {
  if (running || !list.length) return;
  const t = await activeTab();
  const m = t && (t.url || '').match(GSC_RE);
  if (!m) { await checkPrecondition(); return runMsg('Open the Security issues page in Search Console first.', 'err'); }
  workTabId = t.id; accountPath = m[1] ? `/u/${m[1]}` : '';
  stopFlag = false; setBusy(true); runMsg('');
  try { await attach(); } catch (e) { setBusy(false); return runMsg(e.message, 'err'); }
  let structureFails = 0;
  try {
    for (let i = 0; i < list.length; i++) {
      if (stopFlag) break;
      const r = list[i];
      r.status = 'running'; r.error = ''; render();
      runMsg(`Checking ${r.domain} (${i + 1} of ${list.length})…`);
      try {
        await checkDomain(r);
        r.status = 'done'; structureFails = 0;
      } catch (e) {
        r.status = e.code === 'blocked' ? 'blocked' : (e.message === 'Stopped' ? 'pending' : 'failed');
        r.error = e.message;
        if (e.code === 'structure' && ++structureFails >= 2) { stopFlag = true; runMsg(e.message + '. The run stopped – Search Console\'s layout may have changed.', 'err'); }
        if (e.code === 'blocked' || /tab was closed/.test(e.message)) { stopFlag = true; runMsg(e.message, 'err'); }
        if (r.status === 'failed' && attached) await closeDropdown();
      }
      save(); render();
      if (i < list.length - 1 && !stopFlag) {
        try {
          if (cfg.breakEvery > 0 && (i + 1) % cfg.breakEvery === 0) {
            const s = Math.round(rand(Math.min(cfg.breakMin, cfg.breakMax), Math.max(cfg.breakMin, cfg.breakMax)));
            runMsg(`Taking a ${s} s break after ${i + 1} domains…`);
            await pause(s * 1000);
          } else {
            await pause(rand(Math.min(cfg.minDelay, cfg.maxDelay), Math.max(cfg.minDelay, cfg.maxDelay)) * 1000);
          }
        } catch (e) { /* stopped */ }
      }
    }
  } finally {
    results.forEach((r) => { if (r.status === 'running') r.status = 'pending'; });
    await detach();
    setBusy(false); save(); render();
    const failed = results.filter((r) => r.status === 'failed' || r.status === 'blocked').length;
    const withIssues = results.filter((r) => r.result === 'issues' && r.status === 'done').length;
    if (!stopFlag) {
      runMsg(`Finished. ${withIssues ? withIssues + ' domain(s) have security issues.' : 'No security issues found.'}${failed ? ` ${failed} failed – use "Retry failed".` : ''}`,
        failed || withIssues ? 'err' : 'good');
    } else if (!$('#runMsg').classList.contains('err')) runMsg('Stopped.');
  }
}

function onStart() {
  const domains = parseDomains();
  if (!domains.length) return runMsg('Paste at least one domain first.', 'err');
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
function onClear() { results = []; runMsg(''); save(); render(); }
function onStop() { stopFlag = true; runMsg('Stopping after the current step…'); }

/* ---------- output ---------- */
function resultText(r) {
  if (r.status !== 'done') return r.status === 'failed' || r.status === 'blocked' ? 'Error: ' + (r.error || r.status) : '';
  if (r.result === 'issues') return [r.text, r.issues.join('; '), r.review].filter(Boolean).join(' – ');
  return r.text;
}
async function copyResults() {
  if (!results.length) return runMsg('No results to copy.', 'err');
  const tsv = ['Domain\tSecurity issues\tProperty', ...results.map((r) => [r.domain, resultText(r), r.property || ''].join('\t'))].join('\n');
  try { await navigator.clipboard.writeText(tsv); }
  catch (e) { const ta = el('textarea'); ta.value = tsv; document.body.append(ta); ta.select(); document.execCommand('copy'); ta.remove(); }
  runMsg('Results copied – paste them into a sheet.', 'good');
}
function exportCsv() {
  if (!results.length) return runMsg('No results to export.', 'err');
  const q = (v) => '"' + String(v ?? '').replace(/"/g, '""') + '"';
  const rows = [['domain', 'result', 'security_issues', 'issue_types', 'review', 'property', 'status', 'checked_at', 'url'].join(',')];
  results.forEach((r) => rows.push([r.domain, r.result || '', r.text || r.error || '', (r.issues || []).join('; '), r.review || '',
    r.property || '', r.status, r.checkedAt || '', r.url || ''].map(q).join(',')));
  const a = el('a');
  a.href = URL.createObjectURL(new Blob([rows.join('\n')], { type: 'text/csv' }));
  a.download = 'gsc-security-issues.csv'; a.click(); URL.revokeObjectURL(a.href);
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

    const res = el('td', 'res');
    if (r.status === 'done') {
      const label = r.result === 'clean' ? 'No issues detected' : r.result === 'issues' ? r.text : 'No access';
      res.append(badge(label, 'b-' + r.result));
      const extra = r.result === 'issues' ? [...(r.issues || []), r.review].filter(Boolean)
        : r.result === 'noaccess' ? ['Property not found in this Google account'] : [];
      extra.forEach((x) => { const s = el('span', 'detail'); s.textContent = x; res.append(s); });
    } else res.textContent = '–';

    const p = el('td', 'prop'); p.textContent = r.property || '–';
    const s = el('td'); s.title = r.error || ''; s.append(badge(r.status, 'b-' + r.status));
    tr.append(d, res, p, s); rows.append(tr);
  });
  const total = results.length, done = results.filter((r) => r.status === 'done').length;
  const failed = results.filter((r) => r.status === 'failed' || r.status === 'blocked').length;
  const issues = results.filter((r) => r.result === 'issues' && r.status === 'done').length;
  const noacc = results.filter((r) => r.result === 'noaccess' && r.status === 'done').length;
  $('#summary').textContent = total
    ? `${done}/${total} done${issues ? ` · ${issues} with issues` : ''}${noacc ? ` · ${noacc} no access` : ''}${failed ? ` · ${failed} failed` : ''}` : '';
  $('#bar').style.width = total ? Math.round(((done + failed) / total) * 100) + '%' : '0';
}

/* ---------- init ---------- */
(async function init() {
  const saved = await chrome.storage.local.get(['cfg', 'results']);
  if (saved.cfg) {
    // settings from the first (address-bar) version used shorter delays – move them to the safer defaults
    const old = !('breakEvery' in saved.cfg);
    cfg = { ...DEFAULTS, ...saved.cfg };
    if (old) { cfg.minDelay = DEFAULTS.minDelay; cfg.maxDelay = DEFAULTS.maxDelay; }
  }
  if (Array.isArray(saved.results)) results = saved.results.map((r) => (r.status === 'running' ? { ...r, status: 'pending' } : r));

  $('#domains').value = cfg.domains;
  $('#domains').addEventListener('input', () => { cfg.domains = $('#domains').value; renderCount(); save(); });
  $('#propMode').value = cfg.propMode;
  $('#propMode').addEventListener('change', () => { cfg.propMode = $('#propMode').value; save(); });
  NUM_FIELDS.forEach((k) => {
    $('#' + k).value = cfg[k];
    $('#' + k).addEventListener('input', () => { cfg[k] = Math.max(k === 'breakEvery' ? 0 : 1, Number($('#' + k).value) || 0); save(); });
  });

  $('#startBtn').addEventListener('click', onStart);
  $('#stopBtn').addEventListener('click', onStop);
  $('#retryBtn').addEventListener('click', onRetry);
  $('#clearBtn').addEventListener('click', onClear);
  $('#copyBtn').addEventListener('click', copyResults);
  $('#csvBtn').addEventListener('click', exportCsv);
  $('#openGscBtn').addEventListener('click', () => chrome.tabs.create({ url: GSC_HOME, active: true }));

  chrome.tabs.onActivated.addListener(() => checkPrecondition());
  chrome.tabs.onUpdated.addListener((id, info) => { if (info.url || info.status === 'complete') checkPrecondition(); });

  renderCount(); render(); setBusy(false); checkPrecondition();
})();
