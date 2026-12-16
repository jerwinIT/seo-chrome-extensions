// Runs the actual batch-opening loop. This lives in the background service
// worker (not the popup) because popups can be dismissed by Chrome mid-task
// — e.g. when a new tab briefly shifts focus — which would otherwise kill an
// in-progress delay loop after only the first tab opened.

const STORAGE_KEY = "bulkDomainSearchState";
const RUN_KEY = "bulkDomainSearchRun";
const CAPTCHA_KEY = "bulkDomainSearchCaptcha";
const TABS_KEY = "bulkDomainSearchTabs"; // tab IDs this extension opened
const MAX_TRACKED_TABS = 300;

function getLocal(key) {
  return new Promise((resolve) => {
    chrome.storage.local.get([key], (result) => resolve(result[key]));
  });
}

function setLocal(key, value) {
  return new Promise((resolve) => {
    chrome.storage.local.set({ [key]: value }, resolve);
  });
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// Waits up to `ms`, but returns early (true) if a cancel was requested.
async function sleepUnlessCancelled(ms) {
  const step = 250;
  let waited = 0;
  while (waited < ms) {
    const run = await getLocal(RUN_KEY);
    if (run?.cancelRequested) return true;
    const chunk = Math.min(step, ms - waited);
    await sleep(chunk);
    waited += chunk;
  }
  const run = await getLocal(RUN_KEY);
  return !!run?.cancelRequested;
}

async function trackTab(tabId) {
  if (typeof tabId !== "number") return;
  const list = (await getLocal(TABS_KEY)) || [];
  list.push(tabId);
  await setLocal(TABS_KEY, list.slice(-MAX_TRACKED_TABS));
}

async function handleCaptcha(sender, url) {
  const tabId = sender?.tab?.id;
  const tracked = (await getLocal(TABS_KEY)) || [];
  if (!tracked.includes(tabId)) return; // not a tab we opened — ignore

  const existing = await getLocal(CAPTCHA_KEY);
  if (!existing) {
    await setLocal(CAPTCHA_KEY, { detectedAt: Date.now(), url: url || "" });
  }

  const run = await getLocal(RUN_KEY);
  if (run?.running) {
    await setLocal(RUN_KEY, { ...run, cancelRequested: true });
  }
}

function buildQuery(domain, mode) {
  if (mode === "name") {
    const lastDot = domain.lastIndexOf(".");
    return lastDot > 0 ? domain.slice(0, lastDot) : domain;
  }
  if (mode === "site") return `site:${domain}`;
  return domain; // root
}

function searchUrl(query, domain) {
  // The #bds= fragment is never sent to Google and doesn't affect the
  // search — it's only read by content.js to know which domain to
  // highlight on the results page.
  return `https://www.google.com/search?q=${encodeURIComponent(
    query,
  )}#bds=${encodeURIComponent(domain)}`;
}

// function searchUrl(query, domain) {
//   const q = encodeURIComponent(query);
//   const params = [
//     `q=${q}`,
//     `oq=${q}`, // mimic the typed query
//     `source=hp`, // mimic homepage search
//     `sclient=gws-wiz`, // mimic autocomplete-widget search
//     `hl=en`, // fix interface language
//     `gl=ph`, // fix country (change to your region)
//     `pws=0`, // turn off personalized results
//     `nfpr=1`, // don't auto-correct / rewrite the query
//   ].join("&");

//   // The #bds= fragment is never sent to Google; content.js reads it
//   // to know which domain to highlight on the results page.
//   return `https://www.google.com/search?${params}#bds=${encodeURIComponent(domain)}`;
// }

async function runBatch() {
  const existingRun = await getLocal(RUN_KEY);
  if (existingRun?.running) return; // a run is already in progress
  if (await getLocal(CAPTCHA_KEY)) return; // blocked until the user dismisses the CAPTCHA warning

  const state = await getLocal(STORAGE_KEY);
  if (!state || !Array.isArray(state.domains) || state.domains.length === 0) {
    await setLocal(RUN_KEY, { running: false, cancelRequested: false });
    return;
  }

  const total = state.domains.length;
  const mode = state.mode;
  const start = Math.min(state.progress?.[mode] || 0, total);
  const end = Math.min(start + state.batchSize, total);

  if (start >= end) {
    await setLocal(RUN_KEY, { running: false, cancelRequested: false });
    return;
  }

  await setLocal(RUN_KEY, {
    running: true,
    cancelRequested: false,
    mode,
    start,
    end,
  });

  const delayMs = Math.max(0, Number(state.delayPerTab) || 0) * 1000;

  for (let i = start; i < end; i++) {
    const run = await getLocal(RUN_KEY);
    if (run?.cancelRequested) break;

    const domain = state.domains[i];
    const query = buildQuery(domain, mode);
    const tab = await chrome.tabs.create({
      url: searchUrl(query, domain),
      active: false,
    });
    await trackTab(tab?.id);

    state.progress[mode] = i + 1;
    await setLocal(STORAGE_KEY, state);

    // Re-check right after opening: a CAPTCHA may have been reported already.
    if (i < end - 1 && delayMs > 0) {
      const cancelled = await sleepUnlessCancelled(delayMs);
      if (cancelled) break;
    }
  }

  await setLocal(RUN_KEY, { running: false, cancelRequested: false });

  // Bring the popup back up once the batch is done so it's ready for
  // review. This only fires once per batch (not per tab) — Chrome
  // intentionally restricts popups from reopening on every tab switch,
  // since that would hijack whatever the user is doing.
  try {
    await chrome.action.openPopup();
  } catch (e) {
    // No focused window, or the browser declined — non-fatal.
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message?.type === "START_BATCH") {
    runBatch();
    sendResponse({ ok: true });
    return true;
  }
  if (message?.type === "CAPTCHA_DETECTED") {
    handleCaptcha(_sender, message.url);
    sendResponse({ ok: true });
    return true;
  }
  if (message?.type === "CANCEL_BATCH") {
    getLocal(RUN_KEY).then((run) => {
      setLocal(RUN_KEY, {
        ...(run || {}),
        running: run?.running || false,
        cancelRequested: true,
      });
    });
    sendResponse({ ok: true });
    return true;
  }
  return false;
});
