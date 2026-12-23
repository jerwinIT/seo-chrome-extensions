// Swarm Exporter - background engine.
// Runs N Ahrefs tabs at once in a collapsed "🐝 Swarm" tab group in your window, clicks the exports
// via actions.js, and saves each file into AhrefsSwarm/<run date>/<Backlinks|Overview|Screenshots>/.
//
// Every download is matched to the exact tab that created it (hook.js records the file each tab makes),
// and every file is checked before the domain is marked Done:
//   Backlinks : backlinks header present, every Target URL is this domain, not empty (unless Ahrefs says 0)
//   Overview  : starts with "Metric", has the core columns (brand columns optional)
//   Screenshot: the right Ahrefs tab, showing this domain, nothing on screen still loading
//   Any file  : not byte-identical to another domain's file in this run

const BACKLINKS_URL =
  "https://{site}/site-explorer/backlinks?anchorRules=&bestFilter=nonSpammy&dataMode=text&domainNameRules=&filterLiveOnly=0&followType=all&grouping=one-per-domain&hiddenColumns=&highlightChanges=none&history=all&ipRules=&limit=50&mode=subdomains&offset=0&orgDomainTraffic=100-&refPageAuthorRules=&refPageTitleRules=&refPageUrlRules=&sort=Dr&sortDirection=desc&surroundingRules=&target={domain}&targetUrlRules=";

const OVERVIEW_URL =
  "https://{site}/site-explorer/overview?backlinksChartMode=metrics&backlinksChartPerformanceSources=domainRating%7C%7CurlRating&backlinksCompetitorsSource=%22UrlRating%22&backlinksRefdomainsSource=%22RefDomainsNew%22&bestFilter=all&brandedTrafficChartMetric=organic-traffic&brandedTrafficSource=target-brand&chartGranularity=daily&chartInterval=all&competitors=&competitorsSource=custom&countries=&country=all&dataMode=text&entitiesCategory=organisations&generalChartBrandedTraffic=non-branded%7C%7Cother-brands%7C%7Ctarget-brand&generalChartMode=metrics&generalChartPerformanceSources=crawledPages%7C%7CdomainRating%7C%7Cimpressions%7C%7CorganicPages%7C%7CorganicTraffic%7C%7CorganicTrafficValue%7C%7CpaidTraffic%7C%7CpaidTrafficCost%7C%7CrefDomains%7C%7CurlRating&generalCompetitorsSource=%22OrganicTraffic%22&generalCountriesSource=organic-traffic&generalEntitiesChartMetric=Traffic&generalPagesByTrafficChartMode=Percentage&generalPagesByTrafficSource=Pages%7C%7CTraffic&generalPagesByTypeSource=Pages%7C%7CTraffic&highlightChanges=1m&intentsMainSource=informational&keywordsSource=all&mode=subdomains&organicChartBrandedTraffic=non-branded%7C%7Cother-brands%7C%7Ctarget-brand&organicChartMode=metrics&organicChartPerformanceSources=impressions%7C%7CorganicTraffic%7C%7CorganicTrafficValue&organicCompetitorsSource=%22OrganicTraffic%22&organicCountriesSource=organic-traffic&organicEntitiesChartMetric=Traffic&organicPagesByTrafficChartMode=Percentage&organicPagesByTrafficSource=Pages%7C%7CTraffic&organicPagesByTypeSource=Pages%7C%7CTraffic&overviewSerpChartMode=Own&overviewSerpChartSpec=AIOverview%7C%7CAdwordsBottom%7C%7CAdwordsTop%7C%7CDiscussions%7C%7CFeaturedSnippet%7C%7CImagePack%7C%7CKnowledgeCard%7C%7CKnowledgePanel%7C%7CLocalPack%7C%7CPaidSiteLinks%7C%7CPeopleAlsoAsk%7C%7CShoppingAds%7C%7CShoppingOrganic%7C%7CSitelinks%7C%7CThumbnail%7C%7CTopStories%7C%7CTweets%7C%7CVideoPreview%7C%7CVideos&overviewSerpManyChartSpec=Own%7C%7CTotal&overview_tab=general&paidSearchPaidKeywordsByTopPositionsChartMode=Percentage&paidTrafficSources=cost%7C%7Ctraffic&target={domain}&topLevelDomainFilter=all&topOrganicKeywordsMode=normal&topOrganicPagesMode=normal&trafficType=Organic&volume_type=monthly";

const siteHost = () => S.settings?.site || "app.ahrefs.com"; // the "Site" box in the dashboard

const EXPORT_TIMEOUT = 150000;     // final Export click -> file must appear within this
const CALL_TIMEOUT = 180000;       // one page step may take at most this
const MAX_URL = 1.9e6;             // Chrome refuses download URLs over ~2 MB
const KEEP_SHOTS = 20;             // screenshots kept in memory for the "view" button
const SHOT_W = 1920, SHOT_H = 1080; // every screenshot is saved at exactly this size
const GROUP_TITLE = "🐝 Swarm";
const OVERVIEW_CORE = ["Referring domains", "Domain Rating", "URL Rating", "Est. organic traffic", "Organic pages", "Est. paid traffic"];

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const within = (p, ms, what) => {
  let t;
  return Promise.race([p, new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what} timed out`)), ms); })])
    .finally(() => clearTimeout(t));
};
const safe = (s) => s.replace(/[^A-Za-z0-9._-]+/g, "_");
const bare = (d) => d.toLowerCase().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/.*$/, "");
const stamp = () => {
  const d = new Date(), p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}_${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};
class CheckError extends Error {} // a file was made but failed a check -> worth retrying

// ------------------------------------------------------------------ state + dashboard link
const S = { running: false, stopping: false, jobs: [], settings: null, windowId: null,
  groupId: null, tabIds: new Set(), runId: null, startedAt: 0, finishedAt: 0, hashes: new Map(), autoMoveUntil: 0 };
const shots = new Map(); // job id -> { shot, debug } (data URLs, capped at KEEP_SHOTS)
const ports = new Set();

const pub = (j) => ({ id: j.id, domain: j.domain, kind: j.kind, state: j.state, secs: j.secs, error: j.error,
  timing: j.timing, warnings: j.warnings, note: j.note, attempt: j.attempt, downloadIds: j.downloadIds, files: j.files,
  hasShot: !!shots.get(j.id)?.shot, hasDebug: !!shots.get(j.id)?.debug });
const snapshot = () => ({ running: S.running, runId: S.runId, startedAt: S.startedAt, finishedAt: S.finishedAt,
  settings: S.settings, jobs: S.jobs.map(pub) });
function emit(ev) { for (const p of ports) { try { p.postMessage(ev); } catch (_) {} } }
function persist() { chrome.storage.session.set({ live: snapshot() }).catch(() => {}); }
const emitJob = (j) => { emit({ type: "job", job: pub(j) }); persist(); };

function keepShot(id, which, url) {
  const e = shots.get(id) || {};
  e[which] = url;
  shots.delete(id); shots.set(id, e); // move to newest
  while (shots.size > KEEP_SHOTS) shots.delete(shots.keys().next().value);
}

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "dash") return;
  ports.add(port);
  port.postMessage({ type: "snapshot", state: snapshot() });
  port.onDisconnect.addListener(() => ports.delete(port));
  port.onMessage.addListener((m) => {
    if (m.type === "start") start(m.settings).catch((e) => emit({ type: "toast", msg: "Error: " + e.message, long: true }));
    if (m.type === "stop") stop();
    if (m.type === "image") {
      const j = S.jobs.find((x) => x.id === m.id);
      port.postMessage({ type: "image", id: m.id, which: m.which, url: shots.get(m.id)?.[m.which] || null, error: j?.error });
    }
  });
});

// Clicking the toolbar icon opens the dashboard in a tab (or jumps to it if it's already open).
chrome.action.onClicked.addListener(async () => {
  const url = chrome.runtime.getURL("dashboard.html");
  const [tab] = await chrome.tabs.query({ url });
  if (tab) {
    await chrome.tabs.update(tab.id, { active: true });
    await chrome.windows.update(tab.windowId, { focused: true });
  } else chrome.tabs.create({ url });
});

chrome.windows.onRemoved.addListener((id) => {
  if (S.running && id === S.windowId) { S.tabIds.clear(); stop("The window the swarm was running in was closed"); }
});

// If Chrome restarted the background worker mid-run, mark that run as interrupted and tidy up its tabs.
(async () => {
  const { live } = await chrome.storage.session.get("live").catch(() => ({}));
  if (!live || !live.running || S.running) return;
  live.running = false;
  live.finishedAt = Date.now();
  live.jobs.forEach((j) => { if (!["ok", "warn", "failed"].includes(j.state)) { j.state = "failed"; j.error = "Interrupted (Chrome restarted the extension) - run these again"; } });
  await chrome.storage.local.set({ lastRun: live });
  await chrome.storage.session.remove("live");
  const groups = await chrome.tabGroups.query({ title: GROUP_TITLE }).catch(() => []);
  for (const g of groups) {
    const tabs = await chrome.tabs.query({ groupId: g.id });
    const ids = tabs.filter((t) => /app\.ahrefs\.com/.test(t.url || t.pendingUrl || "")).map((t) => t.id);
    if (ids.length) await chrome.tabs.remove(ids).catch(() => {});
  }
})();

// ------------------------------------------------------------------ downloads
// Ahrefs downloads are held until the tab that created that exact file claims it (by its unique
// blob/data URL). Nothing is matched by timing or "newest file" any more.
const held = new Map();     // download id -> { item, suggest, timer }
const ownNames = new Map(); // data URL -> filename, for files the extension saves itself
const HOLD_MS = EXPORT_TIMEOUT + 30000;

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  if (item.byExtensionId === chrome.runtime.id) {
    const filename = ownNames.get(item.url);
    ownNames.delete(item.url);
    filename ? suggest({ filename, conflictAction: "uniquify" }) : suggest();
    return;
  }
  const fromAhrefs = /^blob:https:\/\/app\.ahrefs\.com\//.test(item.url)
    || /ahrefs\.com/.test(`${item.finalUrl || ""} ${item.referrer || ""} ${/^data:/.test(item.url) ? "" : item.url}`);
  if (!S.running || !fromAhrefs) { suggest(); return; }
  // never claimed (e.g. you downloaded something from Ahrefs yourself): save it normally later
  const timer = setTimeout(() => { if (held.delete(item.id)) suggest(unclaimedName(item)); }, HOLD_MS);
  held.set(item.id, { item, suggest, timer });
  return true; // we'll call suggest() once the tab claims it
});

const heldByUrl = (url) => [...held.values()].find((h) => h.item.url === url); // oldest first
// A download no tab claimed goes to AhrefsSwarm/<run>/_unclaimed/, never loose in Downloads under a misleading name.
function unclaimedName(item) {
  const base = ((item.filename || "").split(/[\\/]/).pop() || "export.csv").replace(/[^A-Za-z0-9._ -]+/g, "_");
  return { filename: `AhrefsSwarm/${S.runId || "unknown"}/_unclaimed/${base}`, conflictAction: "uniquify" };
}
function releaseHeld() { for (const [id, h] of held) { clearTimeout(h.timer); h.suggest(unclaimedName(h.item)); held.delete(id); } }
// Throw a held download away without it ever touching the disk under a real name.
async function dropHeld(h) {
  clearTimeout(h.timer);
  held.delete(h.item.id);
  await chrome.downloads.cancel(h.item.id).catch(() => {}); // cancel while it's still paused on us
  try { h.suggest(); } catch (_) {}
  chrome.downloads.erase({ id: h.item.id }).catch(() => {});
}

// Wait for a download to finish, so a failed/interrupted download isn't reported as Done.
function downloadFinished(id, timeout = 120000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { done(); resolve(); }, timeout); // very slow file: don't block forever
    const check = (state, error) => {
      if (state === "complete") { done(); resolve(); }
      else if (state === "interrupted") { done(); reject(new Error(`Download failed (${error || "interrupted"})`)); }
    };
    const l = (d) => { if (d.id === id && d.state) check(d.state.current, d.error?.current); };
    const done = () => { clearTimeout(t); chrome.downloads.onChanged.removeListener(l); };
    chrome.downloads.onChanged.addListener(l);
    chrome.downloads.search({ id }).then(([it]) => it && check(it.state, it.error)).catch(() => {});
  });
}

async function saveDataUrl(url, filename) {
  ownNames.set(url, filename);
  try {
    const id = await chrome.downloads.download({ url, filename, conflictAction: "uniquify", saveAs: false });
    await downloadFinished(id);
    return id;
  } finally { ownNames.delete(url); }
}

// Does a server link name exactly this domain (whole word, so news.com never matches foxnews.com)?
const namesDomain = (text, d) => new RegExp(`(^|[^a-z0-9-])${d.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9.-]|$)`).test(text);

// Run the final click, then wait for the file THIS tab created, check it, and save (or drop) it.
// check(rec) returns null if fine, or a problem message.
// keepIf(problem): on the last try, save a file with this problem anyway (it becomes a warning).
async function exportFile(j, tabId, filename, trigger, check, keepIf) {
  const clickedAt = Date.now() - 1000;
  let clickErr = null;
  const clicking = trigger().catch((e) => { clickErr = e; });
  const t0 = Date.now();
  const asked = new Set(), mine = new Set();
  const d = bare(j.domain);
  try {
    while (Date.now() - t0 < EXPORT_TIMEOUT) {
      if (S.stopping) throw new Error("Stopped");
      if (clickErr) throw new CheckError(`Export click failed: ${clickErr.message}`);
      try {
        // Server download link (not made in the page): only if it names THIS domain and no other running one.
        const others = S.jobs.filter((x) => x.state === "running" && bare(x.domain) !== d).map((x) => bare(x.domain));
        for (const h of held.values()) {
          const u = h.item.url, text = `${u} ${h.item.finalUrl || ""} ${h.item.filename || ""}`.toLowerCase();
          if (asked.has(u) || /^(blob|data):/.test(u) || Date.parse(h.item.startTime) < clickedAt) continue;
          if (!namesDomain(text, d) || others.some((o) => namesDomain(text, o))) continue;
          asked.add(u);
          await mainCall(tabId, (u) => window.__swarmAdd && window.__swarmAdd(u), u);
        }
        const recs = await mainCall(tabId, (since) => (window.__swarmExports || []).filter((r) => r.t >= since).map((r) => ({ ...r })), clickedAt) || [];
        for (const r of recs) {
          mine.add(r.url);
          const h = heldByUrl(r.url);
          if (!h || !r.ready) continue;
          clearTimeout(h.timer);
          held.delete(h.item.id);
          let problem = /^(blob|data):/.test(r.url) && (r.size === undefined || r.error)
            ? `Couldn't read the exported file to check it${r.error ? ` (${r.error})` : ""}` : check(r);
          // identical to another domain's file in this run (claimed right now, so two tabs can't both pass)
          const dup = !problem && r.hash && r.rows > 0 && S.hashes.get(r.hash);
          if (dup && dup.domain !== j.domain) problem = `Identical to ${dup.domain}'s ${dup.kind} file`;
          if (problem && !(keepIf && keepIf(problem))) { await dropHeld(h); throw new CheckError(problem); }
          if (r.hash && r.rows > 0) S.hashes.set(r.hash, { domain: j.domain, kind: j.kind });
          // Keep Ahrefs' own file name (only the folder is ours). Fallback: our name, if Ahrefs gave none.
          const orig = (h.item.filename || "").split(/[\\/]/).pop().replace(/[<>:"|?*\x00-\x1f]+/g, "_").trim();
          const ext = (orig.match(/\.[A-Za-z0-9]{1,5}$/) || [".csv"])[0];
          const name = orig && !/^(download|export)?(\.[a-z0-9]+)?$/i.test(orig)
            ? filename.replace(/[^/]*$/, "") + orig : filename + ext;
          h.suggest({ filename: name, conflictAction: "uniquify" });
          try { await downloadFinished(h.item.id); }
          catch (e) { if (r.hash) S.hashes.delete(r.hash); throw new CheckError(e.message); }
          return { id: h.item.id, filename: name, rec: r, problem };
        }
      } catch (e) {
        if (e instanceof CheckError || /Stopped|Tab was closed|No tab with id/.test(e.message)) throw e;
        // a busy page / reload while polling: keep trying until the deadline
      }
      await sleep(400);
    }
    throw new CheckError("Export was clicked but no file arrived (page still loading, or export limit reached?)");
  } finally {
    // this tab's own files that we didn't use: never let them land in Downloads unnamed
    for (const u of mine) { const h = heldByUrl(u); if (h) dropHeld(h); }
    await Promise.race([clicking, sleep(3000)]);
  }
}

// ------------------------------------------------------------------ file checks
// emptyOk: Ahrefs confirmed 0 rows, so its empty file (or header-only file) is the right answer.
function checkBacklinks(r, domain, expected, emptyOk) {
  if (r.columns === undefined && r.size === undefined) return "Couldn't read the exported file to check it"; // never accept an unchecked backlinks file
  if (!r.columns || !r.columns.length) {
    if (emptyOk) return null;
    return expected ? `Export came out empty, but Ahrefs shows ${expected} backlinks (page still loading?)` : "Export file is empty (no header, no rows)";
  }
  const cols = r.columns.map((c) => c.toLowerCase());
  if (cols[0] === "metric") return "This is an Overview file, not a backlinks export";
  if (!cols.includes("target url") || !cols.some((c) => c.startsWith("referring page"))) return `Not a backlinks export (header: ${r.columns.slice(0, 4).join(", ")}…)`;
  if (r.rows === 0 && !emptyOk) return expected ? `Export has only the header, but Ahrefs shows ${expected} backlinks` : "Export has only the header (0 rows) and Ahrefs didn't confirm 0";
  const d = bare(domain);
  const wrong = (r.targetHosts || []).filter(([h]) => h && !(h === d || h.endsWith("." + d)));
  if (wrong.length) return `Contains links for another site (${wrong.slice(0, 3).map(([h]) => h).join(", ")}), not ${d}`;
  return null;
}
function checkOverview(r, interval) {
  if (r.columns === undefined && r.size === undefined) return null;
  if (!r.columns || !r.columns.length) return "Overview export is empty";
  if (!/^metric$/i.test(r.columns[0])) {
    return r.columns.some((c) => /^target url$/i.test(c)) ? "This is a backlinks file, not an Overview export" : `Not an Overview export (starts with "${r.columns[0]}")`;
  }
  // Weekly/Monthly exports name columns "Avg. Domain Rating", "Est. avg. organic traffic"...: same columns
  const norm = (c) => c.toLowerCase().replace(/\bavg\.\s*/g, "").replace(/\s+/g, " ").trim();
  const have = new Set(r.columns.map(norm));
  const missing = OVERVIEW_CORE.filter((c) => !have.has(norm(c)));
  if (missing.length) return `Overview CSV is missing columns: ${missing.join(", ")} (chart still loading?)`;
  const got = csvInterval(r.firstCol);
  if (interval && got && got !== interval) return `Overview CSV has ${got.toLowerCase()} rows, but ${interval} was chosen`;
  return null;
}
// Daily / Weekly / Monthly, from the spacing of the most recent dates in the first column (null = can't tell).
function csvInterval(vals) {
  const t = (vals || []).filter((v) => /^\d{4}-\d{2}-\d{2}/.test(v)).map((v) => Date.parse(v.slice(0, 10)))
    .filter((x) => !isNaN(x)).sort((a, b) => a - b).slice(-30);
  if (t.length < 4) return null;
  const gaps = t.slice(1).map((x, i) => (x - t[i]) / 864e5).filter((g) => g > 0.5).sort((a, b) => a - b);
  if (gaps.length < 3) return null;
  const mid = gaps[Math.floor(gaps.length / 2)];
  return mid <= 2 ? "Daily" : mid >= 5 && mid <= 9 ? "Weekly" : mid >= 26 && mid <= 32 ? "Monthly" : null;
}
// ------------------------------------------------------------------ tabs + page scripts
// Reload and wait until the new page has loaded (not the old page that was still "complete").
function reloadTab(tabId, timeout = 60000) {
  return new Promise((resolve, reject) => {
    let sawLoading = false;
    const t = setTimeout(() => { done(); reject(new Error("Page took too long to reload")); }, timeout);
    const l = (id, info, tab) => {
      if (id !== tabId) return;
      if (info.status === "loading") sawLoading = true;
      if (sawLoading && info.status === "complete" && /^https?:/.test(tab.url || "")) { done(); inject(tabId).then(resolve, reject); }
    };
    const gone = (id) => { if (id === tabId) { done(); reject(new Error(S.stopping ? "Stopped" : "Tab was closed")); } };
    const done = () => { clearTimeout(t); chrome.tabs.onUpdated.removeListener(l); chrome.tabs.onRemoved.removeListener(gone); };
    chrome.tabs.onUpdated.addListener(l);
    chrome.tabs.onRemoved.addListener(gone);
    chrome.tabs.reload(tabId, { bypassCache: true }).catch((e) => { done(); reject(e); });
  });
}
function tabLoaded(tabId, timeout = 60000) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => { done(); reject(new Error("Page took too long to load")); }, timeout);
    const l = (id, info, tab) => { if (id === tabId && info.status === "complete" && /^https:/.test(tab.url || "")) { done(); resolve(); } };
    const gone = (id) => { if (id === tabId) { done(); reject(new Error(S.stopping ? "Stopped" : "Tab was closed")); } };
    const done = () => { clearTimeout(t); chrome.tabs.onUpdated.removeListener(l); chrome.tabs.onRemoved.removeListener(gone); };
    chrome.tabs.onUpdated.addListener(l);
    chrome.tabs.onRemoved.addListener(gone);
    chrome.tabs.get(tabId).then((tab) => { if (tab.status === "complete" && /^https:/.test(tab.url || "")) { done(); resolve(); } })
      .catch(() => { done(); reject(new Error("Tab was closed")); });
  });
}

async function inject(tabId) {
  await chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", files: ["hook.js"] });
  await chrome.scripting.executeScript({ target: { tabId }, func: (h) => { window.__swarmSite = h; }, args: [siteHost()] });
  await chrome.scripting.executeScript({ target: { tabId }, files: ["actions.js"] });
}

// Run a small function in the page's own world (where hook.js keeps its records).
async function mainCall(tabId, func, ...args) {
  const [r] = await within(chrome.scripting.executeScript({ target: { tabId }, world: "MAIN", func, args }), 20000, "Page check");
  return r && r.result;
}

async function call(tabId, fn, ...args) {
  for (let attempt = 0; ; attempt++) {
    if (S.stopping) throw new Error("Stopped");
    const [r] = await within(chrome.scripting.executeScript({
      target: { tabId },
      func: async (fn, args) => {
        try {
          if (!window.__swarm) return { ok: false, noHelper: true };
          return { ok: true, value: await window.__swarm[fn](...args) };
        } catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
      },
      args: [fn, args],
    }), CALL_TIMEOUT, `Page step "${fn}"`);
    const res = r && r.result;
    // Ahrefs reloaded the page and the helpers are gone: put them back and try again once.
    if (res && res.noHelper && attempt === 0) { await inject(tabId); continue; }
    if (!res || !res.ok) throw new Error((res && res.error) || "Page script failed (page reloaded?)");
    return res.value;
  }
}

// ------------------------------------------------------------------ visible-tab work
// Anything that needs the swarm tab to be the *visible* tab (screenshots, or a page step that
// won't render in the background) runs here, one at a time.
let showLock = Promise.resolve();
let showing = false; // tab cycling pauses while this is true
function whileShown(tabId, fn) {
  const run = showLock.then(async () => {
    const [prev] = await chrome.tabs.query({ windowId: S.windowId, active: true });
    showing = true;
    try {
      await chrome.tabs.update(tabId, { active: true });
      await sleep(600); // give Chrome a moment to paint the tab
      return await fn();
    } finally {
      showing = false;
      // If you were on a non-swarm tab, go back to it (only if you didn't change tabs meanwhile).
      if (prev && prev.id !== tabId && !S.tabIds.has(prev.id)) {
        const now = await chrome.tabs.get(tabId).catch(() => null);
        if (now?.active) await chrome.tabs.update(prev.id, { active: true }).catch(() => {});
        const [act] = await chrome.tabs.query({ windowId: S.windowId, active: true }).catch(() => []);
        if (S.groupId !== null && act && act.groupId !== S.groupId) chrome.tabGroups.update(S.groupId, { collapsed: true }).catch(() => {});
      }
    }
  });
  showLock = run.then(() => sleep(550), () => sleep(550)); // captureVisibleTab is limited to ~2/sec
  return run;
}

// Speed boost: Chrome throttles tabs you aren't looking at (timers ~1/sec, no drawing). This shows
// each working swarm tab in turn. It pauses when you pick some other tab yourself (incl. the dashboard).
let rotTimer = null, rotIdx = 0, rotStarted = false;
function startCycling() {
  stopCycling();
  rotStarted = false;
  rotTimer = setInterval(async () => {
    if (showing || S.stopping || !S.windowId) return;
    const ids = [...S.tabIds];
    if (!ids.length) return;
    const [act] = await chrome.tabs.query({ windowId: S.windowId, active: true }).catch(() => []);
    const mine = act && (S.tabIds.has(act.id) || (!rotStarted && act.id === S.settings.dashTabId) || Date.now() < S.autoMoveUntil);
    if (!mine || showing) return;
    rotStarted = true;
    rotIdx = (rotIdx + 1) % ids.length;
    chrome.tabs.update(ids[rotIdx], { active: true }).catch(() => {});
  }, 1500);
}
function stopCycling() { if (rotTimer) clearInterval(rotTimer); rotTimer = null; }

// Is tabId the visible tab of the swarm window right now?
async function isShown(tabId) {
  const [act] = await chrome.tabs.query({ windowId: S.windowId, active: true }).catch(() => []);
  return act && act.id === tabId;
}

// Overview screenshot: checked to be the right tab showing the right domain, fully loaded,
// then saved at a fixed SHOT_W x SHOT_H.
// Returns { shot, warnings }.
async function overviewShot(j, tabId) {
  // most of the waiting happens before taking the shared "visible tab" turn, so other tabs aren't held up
  await call(tabId, "toTop");
  await call(tabId, "ensureLoaded", 20000);
  return whileShown(tabId, async () => {
    await call(tabId, "toTop");
    const warnings = [];
    addLoadWarnings(warnings, await call(tabId, "ensureLoaded", 12000), "screenshot");
    let lastErr = "";
    for (let i = 0; i < 4; i++) {
      if (!(await isShown(tabId))) { await chrome.tabs.update(tabId, { active: true }).catch(() => {}); await sleep(600); }
      const pc = await call(tabId, "pageCheck", j.domain);
      if (!pc.ok) throw new CheckError(`Screenshot check: this tab doesn't show ${bare(j.domain)} (shows "${pc.target}")`);
      let shot = null;
      try { shot = await chrome.tabs.captureVisibleTab(S.windowId, { format: "png" }); } catch (e) { lastErr = e.message; }
      if (shot && (await isShown(tabId))) return { shot: await normalizeShot(shot), warnings }; // still the right tab after capturing
      await sleep(1200);
    }
    throw new Error(`Screenshot failed (is the Chrome window minimized?) ${lastErr}`);
  });
}

// raw capture of whatever the tab shows (for the "why?" view on failures)
function debugShot(tabId) {
  return whileShown(tabId, async () => {
    const shot = await chrome.tabs.captureVisibleTab(S.windowId, { format: "png" });
    return (await fitForSave(shot)).url;
  });
}

// Every screenshot at the same size: the whole tab, scaled to fit SHOT_W x SHOT_H (centred, nothing cut off).
async function normalizeShot(dataUrl) {
  const bmp = await createImageBitmap(await (await fetch(dataUrl)).blob());
  const c = new OffscreenCanvas(SHOT_W, SHOT_H);
  const g = c.getContext("2d");
  g.fillStyle = "#1e1e1e";
  g.fillRect(0, 0, SHOT_W, SHOT_H);
  g.imageSmoothingQuality = "high";
  const k = Math.min(SHOT_W / bmp.width, SHOT_H / bmp.height);
  const w = Math.round(bmp.width * k), h = Math.round(bmp.height * k);
  g.drawImage(bmp, Math.round((SHOT_W - w) / 2), Math.round((SHOT_H - h) / 2), w, h);
  return blobToDataUrl(await c.convertToBlob({ type: "image/png" }));
}

// Make sure an image fits Chrome's download URL limit: PNG if it fits, else JPEG.
async function fitForSave(dataUrl) {
  if (dataUrl.length <= MAX_URL) return { url: dataUrl, ext: ".png" };
  const bmp = await createImageBitmap(await (await fetch(dataUrl)).blob());
  for (let scale = 1; scale > 0.2; scale *= 0.75) {
    const w = Math.round(bmp.width * scale), h = Math.round(bmp.height * scale);
    const c = new OffscreenCanvas(w, h);
    c.getContext("2d").drawImage(bmp, 0, 0, w, h);
    const url = await blobToDataUrl(await c.convertToBlob({ type: "image/jpeg", quality: 0.92 }));
    if (url.length <= MAX_URL) return { url, ext: ".jpg" };
  }
  throw new Error("Screenshot too large to save");
}

async function blobToDataUrl(b) {
  const buf = new Uint8Array(await b.arrayBuffer());
  let s = "";
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
  return `data:${b.type};base64,` + btoa(s);
}

// Keep swarm tabs tidy in one collapsed group in your window.
let groupLock = Promise.resolve();
function addToGroup(tabId) {
  const run = groupLock.then(async () => {
    try {
      if (S.groupId !== null) { await chrome.tabs.group({ tabIds: tabId, groupId: S.groupId }); return; }
    } catch (_) { S.groupId = null; } // group vanished when its last tab closed
    S.groupId = await chrome.tabs.group({ tabIds: tabId, createProperties: { windowId: S.windowId } });
    await chrome.tabGroups.update(S.groupId, { title: GROUP_TITLE, color: "orange", collapsed: true });
  });
  groupLock = run.catch(() => {});
  return run.catch(() => {}); // grouping is cosmetic; never fail a job over it
}

// What's missing from an exported Overview CSV, judged from the file itself (empty = complete).
function overviewGaps(rec, interval) {
  const gaps = [];
  if (rec.emptyCols?.length) gaps.push(`no data at all in ${rec.emptyCols.slice(0, 4).join(", ")}${rec.emptyCols.length > 4 ? ` (+${rec.emptyCols.length - 4} more)` : ""}`);
  if (rec.lastDate) {
    const age = (Date.now() - Date.parse(rec.lastDate + "T00:00:00Z")) / 86400000;
    if (age > (interval === "Weekly" ? 15 : 4)) gaps.push(`the newest date is only ${rec.lastDate}`);
  } else if (rec.columns) gaps.push("no dated rows");
  return gaps;
}

// fileGaps: for an export, what the file itself is missing. A page that was still loading only
// earns a warning when the file shows a gap; a complete file means the wait was harmless.
function addLoadWarnings(list, lo, where, fileGaps) {
  if (!lo) return;
  if (lo.timedOut && (!fileGaps || fileGaps.length))
    list.push(`${where}: page was still loading after waiting${fileGaps?.length ? ` - and the file shows it: ${fileGaps.join("; ")}` : ""}`);
  for (const name of lo.failed || []) list.push(`${name}: couldn't fetch data (Try again didn't help)`);
}

// ------------------------------------------------------------------ one job
// Steps that already succeeded (j.done) are skipped on a retry, so nothing is exported twice.
async function runJob(j) {
  const interval = S.settings.interval === "Weekly" ? "Weekly" : "Daily";
  const url = (j.kind === "backlinks" ? BACKLINKS_URL : OVERVIEW_URL.replace(/chartGranularity=\w+/, `chartGranularity=${interval.toLowerCase()}`))
    .replace("{site}", siteHost()).replace("{domain}", encodeURIComponent(j.domain));
  const run = `AhrefsSwarm/${S.runId}`, d = safe(j.domain);
  const path = { backlinks: `${run}/Backlinks/${d}_backlinks`, overview: `${run}/Overview/${d}_overview`,
    shot: `${run}/Screenshots/${d}_overview` };
  const tab = await chrome.tabs.create({ windowId: S.windowId, url, active: false });
  S.tabIds.add(tab.id);
  chrome.tabs.update(tab.id, { autoDiscardable: false }).catch(() => {}); // Memory Saver must not unload it
  await addToGroup(tab.id);
  let mark = Date.now();
  const lap = (name) => { const now = Date.now(); j.timing.push(`${name} ${((now - mark) / 1000).toFixed(1)}s`); mark = now; };
  try {
    await tabLoaded(tab.id);
    await inject(tab.id);
    const pc = await call(tab.id, "pageCheck", j.domain);
    if (!pc.ok && pc.target !== bare(j.domain)) throw new Error(`Ahrefs opened "${pc.target}" instead of ${bare(j.domain)}`);
    lap("load");

    if (j.kind === "backlinks" && !j.done.csv) {
      // An empty backlinks file tells your marketplace "clear this domain's links", so an empty file is
      // only saved when Ahrefs itself confirms 0 rows - and never once Ahrefs has shown rows for this
      // domain in this run (j.seenRows survives retries). Ahrefs' file is always saved exactly as downloaded.
      // Normal problems get 3 tries; an unconfirmed "0 rows" gets 1 retry, then Failed with no file.
      let unconfirmed = 0;
      for (let k = 1; k <= 3 && !j.done.csv; k++) {
        const info = await call(tab.id, "backlinksPrep");
        lap(k > 1 ? `prep (try ${k})` : "prep");
        if (info.count > 0) j.seenRows = Math.max(j.seenRows || 0, info.count);
        try {
          if (info.state === "noexport") {
            throw new CheckError(`Ahrefs shows no backlinks but offers no file to export${info.confirmed ? "" : ` (and that couldn't be confirmed: ${info.why})`}`);
          }
          const empty = info.empty;
          if (empty && j.seenRows) throw new CheckError(`Ahrefs shows 0 backlinks now, but showed ${j.seenRows} earlier in this run - not trusting the 0`);
          if (empty && !empty.confirmed) throw new CheckError(`Ahrefs shows 0 backlinks, but that couldn't be confirmed (${empty.why})`);
          const exact = !empty && Number.isInteger(info.count) && !info.approx ? info.count : null;
          const res = await exportFile(j, tab.id, path.backlinks, () => call(tab.id, "backlinksCommit"),
            (r) => checkBacklinks(r, j.domain, info.count, !!empty)
              || (exact && r.rows < exact ? `Export has ${r.rows} of the ${exact} backlinks Ahrefs shows (partial export)` : null),
            k === 3 ? (p) => /partial export/.test(p) : null);
          if (res.rec.rows > 0) j.seenRows = Math.max(j.seenRows || 0, res.rec.rows);
          const w = res.problem ? [`${res.problem} - saved anyway after 3 tries`] : [];
          if (empty && res.rec.rows > 0) w.push(`Ahrefs showed 0, but the file has ${res.rec.rows} rows`);
          j.done.csv = { ...res, warnings: w };
          j.note = res.rec.rows > 0 ? `${res.rec.rows} backlinks` : res.rec.rows === 0 ? "0 backlinks match the export filters" : "file saved";
        } catch (e) {
          if (!(e instanceof CheckError)) throw e;
          if (/couldn't be confirmed|not trusting the 0|came out empty|only the header|file is empty|offers no file|Couldn't read/.test(e.message)) unconfirmed++;
          if (k === 3 || unconfirmed >= 2) { const f = new Error(e.message); f.noRetry = unconfirmed >= 2; throw f; }
          j.timing.push(`retry: ${e.message}`);
          await reloadTab(tab.id); // fresh page for the retry
        }
        lap("export");
      }
    }

    if (j.kind === "overview") {
      // Chart = Organic keywords + chosen interval. Some chart controls only render in a visible tab:
      // if the hidden try can't find or switch them, redo just that shown. Returns true if it changed anything.
      const setupChart = async () => {
        // Daily/Weekly comes from the link (chartGranularity=...): only Organic keywords needs a click
        const st = await call(tab.id, "chartState").catch(() => null);
        if (st && st.keywords) return false;
        try { await call(tab.id, "overviewSetup", interval); }
        catch (e) {
          if (S.stopping || !/Couldn't (find|switch)|Organic|Daily|Weekly|Performance/.test(e.message)) throw e;
          lap(`setup (hidden, failed: ${e.message.slice(0, 80)})`);
          await whileShown(tab.id, () => call(tab.id, "overviewSetup", interval));
        }
        return true;
      };
      if (!j.done.csv) {
        await setupChart();
        lap("chart setup");
        for (let k = 1; k <= 3 && !j.done.csv; k++) {
          try {
            let lo = await call(tab.id, "chartLoaded", 30000);
            lap(k > 1 ? `chart loading (try ${k})` : "chart loading");
            // right before exporting: still Organic keywords + the chosen interval? if not, fix and let it reload
            if (await setupChart()) lo = await call(tab.id, "chartLoaded", 30000);
            await call(tab.id, "overviewOpenMenu");
            const res = await exportFile(j, tab.id, path.overview, () => call(tab.id, "overviewCommit"), (r) => checkOverview(r, interval),
              k === 3 ? (p) => /missing columns/.test(p) : null);
            const w = [];
            if (res.problem) w.push(`${res.problem.replace(/ \(chart still loading\?\)/, "")} - still missing after 3 tries`);
            if (!res.rec.columns?.some((c) => /^organic keywords:/i.test(c)))
              w.push('The "Organic keywords: 1-3 ... 51+" columns are missing (the Organic keywords section under the chart was not open) - compare with a manual export');
            if (interval !== "Daily" && !csvInterval(res.rec.firstCol)) w.push(`Couldn't tell from the CSV dates whether it is ${interval.toLowerCase()} - double-check`);
            addLoadWarnings(w, lo, "chart", overviewGaps(res.rec, interval));
            j.done.csv = { ...res, warnings: w };
          } catch (e) {
            const wrongInterval = /rows, but \w+ was chosen/.test(e.message);
            if (k === 3) { const f = new Error(e.message); f.noRetry = wrongInterval; throw f; }
            if (!(e instanceof CheckError) && !/Couldn't find|Couldn't switch|Page step/.test(e.message)) throw e;
            j.timing.push(`retry: ${e.message}`);
            await reloadTab(tab.id); // fresh page (its link already carries the interval)
            await setupChart();
          }
          lap("export");
        }
      } else if (!j.done.shot && S.settings.screenshot !== false) {
        await setupChart().catch(() => {}); // a retry tab: show the same chart setup in the screenshot
      }
      if (!j.done.shot && S.settings.screenshot !== false) {
        const { shot, warnings } = await overviewShot(j, tab.id);
        lap("screenshot");
        keepShot(j.id, "shot", shot);
        const { url: saveUrl, ext } = await fitForSave(shot);
        const filename = `${path.shot}${ext}`;
        j.done.shot = { id: await saveDataUrl(saveUrl, filename), filename, warnings };
      }
    }
  } catch (e) {
    if (!S.stopping && (S.settings.boost || (await isShown(tab.id)))) { try { keepShot(j.id, "debug", await debugShot(tab.id)); } catch (_) {} }
    throw e;
  } finally {
    S.tabIds.delete(tab.id);
    const t = await chrome.tabs.get(tab.id).catch(() => null);
    if (t?.active) S.autoMoveUntil = Date.now() + 3000; // Chrome will jump to a neighbour tab: not your choice
    chrome.tabs.remove(tab.id).catch(() => {});
  }
}

function syncFiles(j) {
  const parts = [j.done.csv, j.done.shot].filter((p) => p && p.filename);
  j.files = parts.map((p) => p.filename);
  j.downloadIds = parts.map((p) => p.id).filter((x) => x !== undefined);
}

async function runWithRetry(j) {
  const tries = (S.settings.retries ?? 1) + 1;
  for (let a = 1; a <= tries && S.running && !S.stopping; a++) {
    const t0 = Date.now();
    Object.assign(j, { state: "running", attempt: a, error: null, warnings: [], timing: [] });
    emitJob(j);
    try {
      await runJob(j);
      syncFiles(j);
      // warnings belong to the step that saw them, so they survive a retry that skips that step
      j.warnings = [...new Set([...j.warnings, ...(j.done.csv?.warnings || []), ...(j.done.shot?.warnings || [])])];
      Object.assign(j, { state: j.warnings.length ? "warn" : "ok", secs: +((Date.now() - t0) / 1000).toFixed(1) });
      emitJob(j);
      return;
    } catch (e) {
      syncFiles(j);
      j.error = String(e.message || e).slice(0, 300);
      j.secs = +((Date.now() - t0) / 1000).toFixed(1);
      const fatal = /Not signed in|Cloudflare|signed out/i.test(j.error);
      j.state = S.stopping ? "stopped" : a < tries && !fatal && !e.noRetry ? "retrying" : "failed";
      if (j.state === "failed" && e.noRetry && j.kind === "backlinks") j.error += " - no backlinks file saved";
      if (j.state === "failed" && j.kind === "overview" && j.done.csv?.filename) j.error += " (the Overview CSV WAS saved; only the screenshot is missing)";
      emitJob(j);
      if (fatal) { stop(`Ahrefs isn't signed in / verified in this Chrome. Open ${siteHost()} in a normal tab, then start again.`); return; }
    }
  }
}

// ------------------------------------------------------------------ batch
async function start(settings) {
  if (S.running) return;
  const { domains, kinds } = settings;
  if (!domains?.length || !kinds?.length) return emit({ type: "toast", msg: "Add at least one domain and one export type" });
  Object.assign(S, { running: true, stopping: false, settings, runId: stamp(), startedAt: Date.now(), finishedAt: 0,
    groupId: null, tabIds: new Set(), windowId: null, hashes: new Map(), autoMoveUntil: 0 });
  shots.clear();
  S.jobs = domains.flatMap((d) => kinds.map((k) => ({ id: `${d}|${k}`, domain: d, kind: k, state: "queued",
    files: [], downloadIds: [], done: {}, warnings: [], timing: [] })));
  const keepAlive = setInterval(() => chrome.runtime.getPlatformInfo(), 20000);
  try {
    // Run in the window the dashboard is in (fallback: the last focused normal window).
    const win = settings.windowId ? await chrome.windows.get(settings.windowId).catch(() => null) : null;
    S.windowId = (win || await chrome.windows.getLastFocused({ windowTypes: ["normal"] })).id;
    emit({ type: "snapshot", state: snapshot() });
    persist();
    if (settings.boost) startCycling();

    const queue = [...S.jobs];
    const workers = Math.max(1, Math.min(8, parseInt(settings.workers, 10) || 3));
    await Promise.all(Array.from({ length: Math.min(workers, queue.length) }, async (_, i) => {
      await sleep(i * 700); // stagger the tabs a little so they don't all load in the same instant
      while (S.running && !S.stopping && queue.length) {
        await runWithRetry(queue.shift());
        if (settings.gapMs) await sleep(settings.gapMs);
      }
    }));
  } finally {
    clearInterval(keepAlive);
    stopCycling();
    S.jobs.forEach((j) => { if (["queued", "running", "retrying"].includes(j.state)) j.state = "stopped"; });
    await closeSwarmTabs();
    releaseHeld();
    if (settings.dashTabId) chrome.tabs.update(settings.dashTabId, { active: true }).catch(() => {});
    Object.assign(S, { running: false, finishedAt: Date.now(), windowId: null });
    const ok = S.jobs.filter((j) => j.state === "ok" || j.state === "warn").length;
    await chrome.storage.local.set({ lastRun: snapshot() }).catch(() => {}); // results survive a Chrome restart
    await chrome.storage.session.remove("live").catch(() => {});
    emit({ type: "snapshot", state: snapshot() });
    emit({ type: "done", ok, total: S.jobs.length, secs: Math.round((S.finishedAt - S.startedAt) / 1000), stopped: S.stopping });
  }
}

function stop(reason) {
  if (!S.running || S.stopping) return;
  S.stopping = true;
  if (reason) emit({ type: "toast", msg: reason, long: true });
  closeSwarmTabs();
}

async function closeSwarmTabs() {
  if (S.tabIds.size) await chrome.tabs.remove([...S.tabIds]).catch(() => {});
}
