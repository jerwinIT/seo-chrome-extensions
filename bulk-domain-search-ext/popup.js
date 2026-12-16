const STORAGE_KEY = "bulkDomainSearchState";
const RUN_KEY = "bulkDomainSearchRun";
const CAPTCHA_KEY = "bulkDomainSearchCaptcha";

const DEFAULT_STATE = {
  domains: [],
  mode: "name",
  batchSize: 10,
  delayPerTab: 2,
  highlighterEnabled: false,
  progress: { name: 0, root: 0, site: 0 },
};

let state = structuredClone(DEFAULT_STATE);
let run = { running: false, cancelRequested: false };
let captcha = null;

// ---------- storage ----------

function loadLocal(keys) {
  return new Promise((resolve) => {
    chrome.storage.local.get(keys, resolve);
  });
}

function saveState() {
  return new Promise((resolve) => {
    chrome.storage.local.set({ [STORAGE_KEY]: state }, resolve);
  });
}

function mergeState(saved) {
  return {
    ...structuredClone(DEFAULT_STATE),
    ...saved,
    progress: { ...DEFAULT_STATE.progress, ...(saved.progress || {}) },
  };
}

async function loadAll() {
  const result = await loadLocal([STORAGE_KEY, RUN_KEY, CAPTCHA_KEY]);
  const saved = result[STORAGE_KEY];
  if (saved && Array.isArray(saved.domains)) {
    state = mergeState(saved);
  }
  run = result[RUN_KEY] || { running: false, cancelRequested: false };
  captcha = result[CAPTCHA_KEY] || null;
}

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  let shouldRender = false;
  if (changes[STORAGE_KEY]) {
    const saved = changes[STORAGE_KEY].newValue;
    if (saved && Array.isArray(saved.domains)) {
      state = mergeState(saved);
    }
    shouldRender = true;
  }
  if (changes[RUN_KEY]) {
    run = changes[RUN_KEY].newValue || { running: false, cancelRequested: false };
    shouldRender = true;
  }
  if (changes[CAPTCHA_KEY]) {
    captcha = changes[CAPTCHA_KEY].newValue || null;
    shouldRender = true;
  }
  if (shouldRender) render();
});

// ---------- domain cleaning ----------

const DOMAIN_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i;

function cleanDomainLine(raw) {
  let d = raw.trim().toLowerCase();
  if (!d) return null;

  d = d.replace(/^[a-z]+:\/\//, ""); // drop protocol
  d = d.replace(/^[^@/]+@/, ""); // drop userinfo
  d = d.split(/[/?#]/)[0]; // drop path/query/hash
  d = d.split(":")[0]; // drop port
  d = d.replace(/^www\./, ""); // drop leading www.
  d = d.replace(/^[.,;]+|[.,;]+$/g, ""); // stray punctuation

  if (!d || !DOMAIN_RE.test(d)) return null;
  return d;
}

function parseDomainBlock(text) {
  const lines = text.split(/[\n\r,;\t ]+/);
  const cleaned = [];
  for (const line of lines) {
    const d = cleanDomainLine(line);
    if (d) cleaned.push(d);
  }
  return cleaned;
}

function dedupe(list) {
  return Array.from(new Set(list));
}

// ---------- DOM ----------

const el = {
  input: document.getElementById("domainInput"),
  loadBtn: document.getElementById("loadBtn"),
  loadHint: document.getElementById("loadHint"),
  totalCount: document.getElementById("totalCount"),
  modeChips: document.getElementById("modeChips"),
  batchChips: document.getElementById("batchChips"),
  delayInput: document.getElementById("delayInput"),
  highlighterToggle: document.getElementById("highlighterToggle"),
  checkpointHint: document.getElementById("checkpointHint"),
  captchaBanner: document.getElementById("captchaBanner"),
  captchaDismissBtn: document.getElementById("captchaDismissBtn"),
  openBatchBtn: document.getElementById("openBatchBtn"),
  stopBtn: document.getElementById("stopBtn"),
  resetBtn: document.getElementById("resetBtn"),
  clearBtn: document.getElementById("clearBtn"),
  rows: {
    name: document.querySelector('.progress-row[data-mode="name"]'),
    root: document.querySelector('.progress-row[data-mode="root"]'),
    site: document.querySelector('.progress-row[data-mode="site"]'),
  },
  counts: {
    name: document.getElementById("countName"),
    root: document.getElementById("countRoot"),
    site: document.getElementById("countSite"),
  },
  bars: {
    name: document.getElementById("barName"),
    root: document.getElementById("barRoot"),
    site: document.getElementById("barSite"),
  },
};

const MODE_NOUN = {
  name: "name searches",
  root: "domain searches",
  site: "site searches",
};

// ---------- rendering ----------

function render() {
  const total = state.domains.length;
  const isOpening = !!run.running;

  el.totalCount.textContent = total.toLocaleString();

  el.modeChips.querySelectorAll(".chip").forEach((chip) => {
    chip.classList.toggle("active", chip.dataset.mode === state.mode);
    chip.disabled = isOpening;
  });

  el.batchChips.querySelectorAll(".chip").forEach((chip) => {
    chip.classList.toggle(
      "active",
      Number(chip.dataset.size) === state.batchSize
    );
    chip.disabled = isOpening;
  });

  el.delayInput.value = state.delayPerTab;
  el.delayInput.disabled = isOpening;

  for (const m of ["name", "root", "site"]) {
    const done = Math.min(state.progress[m], total);
    const pct = total === 0 ? 0 : Math.round((done / total) * 100);
    el.counts[m].textContent = `${done} / ${total}`;
    el.bars[m].style.width = `${pct}%`;
    el.rows[m].classList.toggle("is-active", state.mode === m);
  }

  const done = Math.min(state.progress[state.mode], total);
  const remaining = total - done;

  el.stopBtn.classList.toggle("hidden", !isOpening);
  el.captchaBanner.classList.toggle("hidden", !captcha);

  if (isOpening) {
    el.openBatchBtn.textContent = "Opening…";
    el.openBatchBtn.disabled = true;
  } else if (captcha) {
    el.openBatchBtn.textContent = "Resolve CAPTCHA first";
    el.openBatchBtn.disabled = true;
  } else if (total === 0) {
    el.openBatchBtn.textContent = "Add domains to get started";
    el.openBatchBtn.disabled = true;
  } else if (remaining <= 0) {
    el.openBatchBtn.textContent = `All ${MODE_NOUN[state.mode]} done`;
    el.openBatchBtn.disabled = true;
  } else {
    const n = Math.min(state.batchSize, remaining);
    el.openBatchBtn.textContent = `Open next ${n} ${MODE_NOUN[state.mode]}`;
    el.openBatchBtn.disabled = false;
  }

  const showCheckpoint = !isOpening && !captcha && total > 0 && done > 0 && remaining > 0;
  el.checkpointHint.classList.toggle("visible", showCheckpoint);
  if (showCheckpoint) {
    el.checkpointHint.textContent =
      "Before continuing: check your last batch of tabs for a CAPTCHA or unusual Google page, and slow down (bigger delay, smaller batch) if you see one.";
  }

  el.highlighterToggle.checked = state.highlighterEnabled;
}

// ---------- actions ----------

async function handleLoad() {
  const parsed = dedupe(parseDomainBlock(el.input.value));
  if (parsed.length === 0) {
    el.loadHint.textContent = el.input.value.trim()
      ? "No valid domains found"
      : "";
    return;
  }
  const before = state.domains.length;
  const merged = dedupe([...state.domains, ...parsed]);
  const added = merged.length - before;
  state.domains = merged;
  await saveState();
  el.input.value = "";
  el.loadHint.textContent =
    added > 0
      ? `Added ${added} new domain${added === 1 ? "" : "s"}`
      : "Those domains are already in the list";
  render();
}

function handleOpenBatch() {
  if (run.running) return;
  chrome.runtime.sendMessage({ type: "START_BATCH" });
}

function handleDismissCaptcha() {
  chrome.storage.local.remove(CAPTCHA_KEY);
}

function handleStop() {
  chrome.runtime.sendMessage({ type: "CANCEL_BATCH" });
}

async function handleReset() {
  if (run.running) return;
  const ok = confirm(
    "Reset progress for Name, Root, and Site search? Your domain list stays."
  );
  if (!ok) return;
  state.progress = { name: 0, root: 0, site: 0 };
  await saveState();
  render();
}

async function handleClear() {
  if (run.running) return;
  const ok = confirm(
    "Clear the entire domain list and all progress? This can't be undone."
  );
  if (!ok) return;
  state = structuredClone(DEFAULT_STATE);
  await saveState();
  el.input.value = "";
  el.loadHint.textContent = "";
  render();
}

// ---------- wiring ----------

el.loadBtn.addEventListener("click", handleLoad);
el.openBatchBtn.addEventListener("click", handleOpenBatch);
el.stopBtn.addEventListener("click", handleStop);
el.captchaDismissBtn.addEventListener("click", handleDismissCaptcha);
el.resetBtn.addEventListener("click", handleReset);
el.clearBtn.addEventListener("click", handleClear);

el.modeChips.addEventListener("click", async (e) => {
  if (run.running) return;
  const chip = e.target.closest(".chip");
  if (!chip) return;
  state.mode = chip.dataset.mode;
  await saveState();
  render();
});

el.batchChips.addEventListener("click", async (e) => {
  if (run.running) return;
  const chip = e.target.closest(".chip");
  if (!chip) return;
  state.batchSize = Number(chip.dataset.size);
  await saveState();
  render();
});

el.delayInput.addEventListener("change", async () => {
  if (run.running) return;
  const v = Math.max(0, Math.min(30, Number(el.delayInput.value)));
  state.delayPerTab = Number.isFinite(v) ? v : 0;
  await saveState();
  render();
});

el.highlighterToggle.addEventListener("change", async () => {
  state.highlighterEnabled = el.highlighterToggle.checked;
  await saveState();
  render();
});

(async function init() {
  await loadAll();
  render();
})();
