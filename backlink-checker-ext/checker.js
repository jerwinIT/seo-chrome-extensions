const $ = (id) => document.getElementById(id);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tabInfo = new Map(); // tabId -> navigation info captured from webRequest
let stopFlag = false;
let results = [];

/* ---------- HTTP status capture (main frame only) ---------- */
const F = { urls: ["<all_urls>"], types: ["main_frame"] };
chrome.webRequest.onBeforeRedirect.addListener((d) => {
  const i = tabInfo.get(d.tabId);
  if (!i) return;
  if (i.first === null) i.first = d.statusCode;
  i.redirects++;
}, F);
chrome.webRequest.onCompleted.addListener((d) => {
  const i = tabInfo.get(d.tabId);
  if (!i) return;
  if (i.first === null) i.first = d.statusCode;
  i.final = d.statusCode;
  i.finalUrl = d.url;
}, F);
chrome.webRequest.onErrorOccurred.addListener((d) => {
  const i = tabInfo.get(d.tabId);
  if (i) i.error = d.error;
}, F);

const LABELS = { 200: "OK", 201: "Created", 202: "Accepted", 204: "No Content", 301: "Moved Permanently", 302: "Found",
  303: "See Other", 307: "Temporary Redirect", 308: "Permanent Redirect", 400: "Bad Request", 401: "Unauthorized",
  403: "Forbidden", 404: "Not Found", 405: "Method Not Allowed", 410: "Gone", 429: "Too Many Requests",
  500: "Server Error", 502: "Bad Gateway", 503: "Service Unavailable", 504: "Gateway Timeout" };
const label = (c) => LABELS[c] || (c >= 500 ? "Server Error" : c >= 400 ? "Client Error" : c >= 300 ? "Redirect" : c >= 200 ? "Success" : "");

/* ---------- Injected into the page (runs in every frame) ---------- */
function scanPage(target, keyword) {
  const norm = (u) => u.toLowerCase().trim().replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/+$/, "");
  const t = norm(target);
  const hasPath = t.includes("/");
  const host = t.split("/")[0];
  const kw = keyword.trim().toLowerCase();

  try { window.scrollTo(0, document.body.scrollHeight); } catch (e) {}

  const anchors = [];
  const collect = (root) => {
    root.querySelectorAll("a[href]").forEach((a) => anchors.push(a));
    root.querySelectorAll("*").forEach((el) => { if (el.shadowRoot) collect(el.shadowRoot); });
  };
  collect(document);

  const links = [];
  for (const a of anchors) {
    let u;
    try { u = new URL(a.href); } catch (e) { continue; }
    if (!/^https?:$/.test(u.protocol)) continue;
    const n = norm(a.href);
    const h = u.hostname.toLowerCase().replace(/^www\./, "");
    const match = hasPath ? n.startsWith(t) : (h === host || h.endsWith("." + host));
    if (!match) continue;
    const text = (a.innerText || a.textContent || "").trim().replace(/\s+/g, " ");
    const imgAlt = Array.from(a.querySelectorAll("img")).map((i) => i.alt || "").join(" ").trim();
    const title = a.getAttribute("title") || "";
    const aria = a.getAttribute("aria-label") || "";
    const rel = (a.getAttribute("rel") || "").toLowerCase();
    const kwMatch = !!kw && [text, imgAlt, title, aria].some((s) => s.toLowerCase().includes(kw));
    links.push({
      href: a.href,
      anchor: text || (imgAlt ? "[image] " + imgAlt : "") || title || aria || "",
      rel,
      relType: /nofollow|sponsored|ugc/.test(rel) ? rel.split(/\s+/).filter((r) => /nofollow|sponsored|ugc/.test(r)).join(", ") : "dofollow",
      visible: a.getClientRects().length > 0 && getComputedStyle(a).visibility !== "hidden",
      kwMatch,
    });
  }

  const isTop = window === window.top;
  const robots = document.querySelector('meta[name="robots" i]');
  const canon = document.querySelector('link[rel="canonical"]');
  return {
    isTop,
    links,
    title: isTop ? document.title : "",
    noindex: isTop && !!robots && /noindex/i.test(robots.content),
    canonical: isTop && canon ? canon.href : "",
    pageHasKeyword: isTop && !!kw && (document.body?.innerText || "").toLowerCase().includes(kw),
    url: location.href,
  };
}

/* ---------- Check one URL ---------- */
async function checkOne(url, cfg) {
  const res = { url, status: "", statusClass: "none", result: "", resultClass: "none", anchor: "", href: "", rel: "", visible: "", notes: [] };
  const info = { first: null, final: null, finalUrl: "", redirects: 0, error: "" };
  let tab;
  try {
    tab = await chrome.tabs.create({ url: "about:blank", active: false });
    tabInfo.set(tab.id, info);
    await chrome.tabs.update(tab.id, { url });

    const start = Date.now();
    let timedOut = false;
    while (true) {
      await sleep(400);
      if (stopFlag) { res.result = "Stopped"; return res; }
      const t = await chrome.tabs.get(tab.id);
      if ((info.final !== null || info.error) && t.status === "complete") break;
      if (Date.now() - start > cfg.timeout) { timedOut = true; break; }
    }

    // Status
    if (info.final !== null) {
      const code = info.final;
      const chain = info.redirects > 0 && info.first !== code ? `${info.first} → ${code}` : `${code}`;
      res.status = `${chain} ${label(code)}`;
      res.statusClass = code < 300 ? "ok" : code < 400 ? "warn" : "bad";
      if (info.redirects > 0) res.notes.push(`Redirected to ${info.finalUrl}`);
      if ([403, 429, 503].includes(code)) res.notes.push("May be blocking automated visits (rate limit / Cloudflare)");
    } else if (info.error) {
      res.status = "Error: " + info.error.replace("net::", "");
      res.statusClass = "bad";
      res.result = "Unreachable"; res.resultClass = "bad";
      return res;
    } else if (timedOut) {
      res.status = "Timeout"; res.statusClass = "bad";
      res.notes.push("Page did not finish loading in time; scanning what loaded");
    }

    await sleep(cfg.settle); // let JS-injected links appear

    let frames;
    try {
      const out = await chrome.scripting.executeScript({
        target: { tabId: tab.id, allFrames: true },
        func: scanPage,
        args: [cfg.target, cfg.keyword],
      });
      frames = out.map((o) => o.result).filter(Boolean);
    } catch (e) {
      res.result = "Could not scan"; res.resultClass = "bad";
      res.notes.push("Page blocked scripting or failed to load");
      return res;
    }

    const top = frames.find((f) => f.isTop) || {};
    if (/just a moment|attention required|verify you are human|captcha|access denied|are you a robot/i.test(top.title || "")) {
      res.notes.push(`Possible bot challenge page ("${top.title}")`);
    }
    if (top.noindex) res.notes.push("Page has noindex");
    if (top.canonical && top.canonical.replace(/\/+$/, "") !== (info.finalUrl || url).replace(/\/+$/, "")) {
      res.notes.push("Canonical points elsewhere: " + top.canonical);
    }

    const links = frames.flatMap((f) => f.links);
    if (!links.length) {
      res.result = "Not found"; res.resultClass = "bad";
      if (cfg.keyword && top.pageHasKeyword) res.notes.push("Keyword exists on page but not as a link to your target");
      return res;
    }
    const best = (cfg.keyword ? links.find((l) => l.kwMatch) : null) || links[0];
    res.anchor = best.anchor; res.href = best.href; res.rel = best.relType; res.visible = best.visible ? "Yes" : "No (hidden)";
    if (links.length > 1) res.notes.push(`${links.length} matching links on page`);
    if (cfg.keyword && !best.kwMatch) {
      res.result = "Link found, keyword missing"; res.resultClass = "warn";
    } else {
      res.result = "Found"; res.resultClass = "ok";
    }
    return res;
  } catch (e) {
    res.result = "Error"; res.resultClass = "bad"; res.notes.push(String(e.message || e));
    return res;
  } finally {
    if (tab) { tabInfo.delete(tab.id); chrome.tabs.remove(tab.id).catch(() => {}); }
  }
}

/* ---------- UI ---------- */
function badge(text, cls) {
  const s = document.createElement("span");
  s.className = "badge " + cls; s.textContent = text || "—";
  return s;
}
function renderRow(i, r) {
  const tr = $("rows").children[i];
  tr.innerHTML = "";
  const cell = (cls) => { const td = document.createElement("td"); if (cls) td.className = cls; tr.appendChild(td); return td; };
  cell().textContent = i + 1;
  cell("url").textContent = r.url;
  cell().appendChild(badge(r.status || "Pending…", r.statusClass));
  cell().appendChild(badge(r.result || "Checking…", r.resultClass));
  cell().textContent = r.anchor;
  cell("href").textContent = r.href;
  cell().textContent = r.rel;
  cell().textContent = r.visible;
  const n = cell("notes"); n.textContent = r.notes.join(" • ");
}

function parseUrls(text) {
  const seen = new Set();
  return text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
    .map((s) => (/^https?:\/\//i.test(s) ? s : "https://" + s))
    .filter((s) => (seen.has(s) ? false : seen.add(s)));
}

function csvEscape(v) { return '"' + String(v ?? "").replace(/"/g, '""') + '"'; }
function exportCsv() {
  const head = ["Page", "HTTP Status", "Result", "Anchor Text", "Link Href", "Rel", "Visible", "Notes"];
  const lines = [head.map(csvEscape).join(",")].concat(
    results.map((r) => [r.url, r.status, r.result, r.anchor, r.href, r.rel, r.visible, r.notes.join(" | ")].map(csvEscape).join(","))
  );
  const blob = new Blob(["\ufeff" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `backlink-check-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

async function start() {
  const target = $("target").value.trim();
  const urls = parseUrls($("urls").value);
  if (!target) return alert("Enter a target domain or URL.");
  if (!urls.length) return alert("Paste at least one page URL to check.");

  const cfg = {
    target,
    keyword: $("keyword").value.trim(),
    conc: Math.min(3, Math.max(1, +$("conc").value || 2)),
    delay: Math.max(0, +$("delay").value || 0),
    settle: Math.max(0, +$("settle").value || 0),
    timeout: Math.max(5, +$("timeout").value || 25) * 1000,
  };
  chrome.storage.local.set({ saved: { target, keyword: cfg.keyword, urls: $("urls").value, conc: cfg.conc, delay: cfg.delay, settle: cfg.settle, timeout: cfg.timeout / 1000 } });

  stopFlag = false;
  results = urls.map((url) => ({ url, status: "", statusClass: "none", result: "", resultClass: "none", anchor: "", href: "", rel: "", visible: "", notes: [] }));
  $("rows").innerHTML = "";
  results.forEach(() => $("rows").appendChild(document.createElement("tr")));
  results.forEach((r, i) => renderRow(i, r));
  $("start").disabled = true; $("stop").disabled = false; $("csv").disabled = true;

  let next = 0, done = 0;
  const worker = async () => {
    while (!stopFlag) {
      const i = next++;
      if (i >= urls.length) return;
      const r = await checkOne(urls[i], cfg);
      results[i] = r; renderRow(i, r);
      $("progress").textContent = `${++done} / ${urls.length} checked`;
      if (!stopFlag && cfg.delay) await sleep(cfg.delay);
    }
  };
  await Promise.all(Array.from({ length: Math.min(cfg.conc, urls.length) }, worker));

  $("progress").textContent = stopFlag ? `Stopped — ${done} / ${urls.length} checked` : `Done — ${urls.length} checked`;
  $("start").disabled = false; $("stop").disabled = true; $("csv").disabled = false;
}

$("start").onclick = start;
$("stop").onclick = () => { stopFlag = true; $("stop").disabled = true; };
$("csv").onclick = exportCsv;

chrome.storage.local.get("saved").then(({ saved }) => {
  if (!saved) return;
  $("target").value = saved.target || ""; $("keyword").value = saved.keyword || ""; $("urls").value = saved.urls || "";
  $("conc").value = saved.conc ?? 2; $("delay").value = saved.delay ?? 1500;
  $("settle").value = saved.settle ?? 2500; $("timeout").value = saved.timeout ?? 25;
});
