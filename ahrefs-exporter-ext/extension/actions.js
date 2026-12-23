// Injected into each Ahrefs tab. Does the same clicks you do by hand.
// Each step finds its element by visible text, so it survives small layout changes.
(() => {
  if (window.__swarm) return;

  const SITE = window.__swarmSite || "app.ahrefs.com"; // the address set in the dashboard
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const txt = (el) => ((el && (el.innerText ?? el.textContent)) || "").replace(/\s+/g, " ").trim();
  const visible = (el) => {
    if (!el || !el.isConnected) return false;
    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) return false;
    const s = getComputedStyle(el);
    return s.visibility !== "hidden" && s.display !== "none";
  };
  const CLICKABLE = 'button,[role=button],[role=menuitem],[role=menuitemradio],[role=option],[role=radio],[role=tab],a,label,[aria-haspopup]';
  const POPUP = '[role=menu],[role=listbox],[role=dialog],[data-radix-popper-content-wrapper]';
  const short = (e) => (e.textContent || "").length < 300; // cheap filter before the costly innerText

  // Deepest visible elements whose text matches.
  function byText(re, root = document) {
    const all = [...root.querySelectorAll("*")].filter((e) => short(e) && re.test(txt(e)) && visible(e));
    return all.filter((e) => !all.some((o) => o !== e && e.contains(o)));
  }
  // Clickable elements (buttons, menu items...) whose text matches.
  function clickables(re, root = document) {
    return [...root.querySelectorAll(CLICKABLE)].filter((e) => short(e) && visible(e) && re.test(txt(e)));
  }
  // true only if b comes after a in the page (a must exist)
  const after = (a, b) => !!a && !!b && !!(a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_FOLLOWING);

  // Re-checks the moment the page changes (MutationObserver), not on a timer: Chrome slows timers
  // in background tabs to once a second, but DOM-change callbacks still fire right away.
  function waitFor(fn, what, timeout = 30000) {
    return new Promise((resolve, reject) => {
      let done = false, last = 0;
      const check = () => {
        if (done) return;
        last = Date.now();
        let v; try { v = fn(); } catch (_) {}
        if (v) { finish(); resolve(v); }
      };
      const mo = new MutationObserver(() => { if (Date.now() - last > 200) check(); }); // at most ~5 checks/sec
      const iv = setInterval(check, 300);  // safety net if the page stops changing
      const to = setTimeout(() => { if (!done) { finish(); reject(new Error(`Couldn't find ${what} (waited ${Math.round(timeout / 1000)}s)`)); } }, timeout);
      const finish = () => { done = true; mo.disconnect(); clearInterval(iv); clearTimeout(to); };
      mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
      check();
    });
  }

  function click(el, what = "element") {
    if (!el) throw new Error(`Couldn't find ${what}`);
    el.scrollIntoView({ block: "center", inline: "nearest" });
    const r = el.getBoundingClientRect();
    const o = { bubbles: true, cancelable: true, composed: true, view: window, button: 0, buttons: 1,
      clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, pointerId: 1, pointerType: "mouse", isPrimary: true };
    el.dispatchEvent(new PointerEvent("pointerdown", o));
    el.dispatchEvent(new MouseEvent("mousedown", o));
    el.dispatchEvent(new PointerEvent("pointerup", { ...o, buttons: 0 }));
    el.dispatchEvent(new MouseEvent("mouseup", { ...o, buttons: 0 }));
    el.dispatchEvent(new MouseEvent("click", { ...o, buttons: 0 }));
  }
  const escape = () => (document.activeElement || document.body).dispatchEvent(
    new KeyboardEvent("keydown", { key: "Escape", code: "Escape", keyCode: 27, bubbles: true }));

  // Open a dropdown and pick an option. Only matches text that appeared AFTER opening,
  // so the same words elsewhere on the page are never clicked.
  async function pick(trigger, optionRe, what) {
    const before = new Set(byText(optionRe));
    click(trigger, what);
    const opt = await waitFor(() => byText(optionRe).find((e) => !before.has(e) && !trigger.contains(e)), what, 10000);
    click(opt.closest(CLICKABLE) || opt, what);
  }

  async function ready() {
    if (/\/user\/login/.test(location.pathname)) throw new Error("Not signed in to Ahrefs in this Chrome");
    await waitFor(() => !/just a moment/i.test(document.title), "page past the Cloudflare check", 25000)
      .catch(() => { throw new Error(`Cloudflare check is showing - open ${SITE} in a normal tab, pass it, then start again`); });
    if (location.host !== SITE) throw new Error(`Redirected away from ${SITE} - signed out?`);
  }

  // Wait until loading spinners are gone.

  // The element that actually scrolls (Ahrefs may scroll an inner container, not the window).
  // The page itself if it scrolls normally; otherwise the biggest inner box with overflow auto/scroll.
  function scroller() {
    const se = document.scrollingElement || document.documentElement;
    const hidden = (e) => /hidden|clip/.test(getComputedStyle(e).overflowY);
    if (se.scrollHeight > se.clientHeight + 100 && !hidden(document.documentElement) && !hidden(document.body)) return se;
    const boxes = [...document.querySelectorAll("main,section,div")].filter((e) =>
      e.scrollHeight > e.clientHeight + 100 && /auto|scroll/.test(getComputedStyle(e).overflowY));
    return boxes.sort((a, b) => b.clientHeight - a.clientHeight)[0] || se;
  }

  // Scroll down step by step until fn() finds something (for lazy-loaded sections).
  async function hunt(fn, what, timeout = 45000) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeout) {
      const v = fn(); if (v) return v;
      const sc = scroller();
      if (sc.scrollTop + sc.clientHeight >= sc.scrollHeight - 5) sc.scrollTop = 0;
      else sc.scrollBy(0, Math.round(sc.clientHeight * 0.6));
      await sleep(500);
    }
    throw new Error(`Couldn't find ${what}`);
  }

  // The export dialog = the nearest box around "Number of rows" that has an Export button.
  function exportDialog() {
    const head = byText(/^Number of rows$/)[0];
    const real = head && head.closest('[role=dialog],[aria-modal="true"],[data-radix-popper-content-wrapper]');
    if (real && clickables(/^Export$/, real).length) return real;
    for (let el = head; el && el !== document.body; el = el.parentElement)
      if (clickables(/^Export$/, el).length) return el;
    return null;
  }

  async function fillExportDialog(dlg) {
    const all = await waitFor(() => clickables(/^All\b/, dlg)[0] || byText(/^All\b/, dlg)[0], 'the "All" rows option', 10000);
    click(all);
    const csv = await waitFor(() => clickables(/^CSV \(UTF-16/, dlg)[0] || byText(/^CSV \(UTF-16/, dlg)[0], 'the "CSV (UTF-16)" option', 10000);
    click(csv);
    await sleep(250);
  }

  const S = (window.__swarm = { _next: null });

  // ---------------- loading / error checks (only what's on screen right now)
  const faded = (e) => {
    for (let a = e, i = 0; a && i < 6; a = a.parentElement, i++) {
      const st = getComputedStyle(a);
      if (parseFloat(st.opacity) < 0.05 || st.visibility === "hidden") return true;
    }
    return false;
  };
  const inView = (e) => {
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < innerHeight && r.right > 0 && r.left < innerWidth;
  };
  // Loading indicators in view: spinner/skeleton/loader elements, plus small endlessly-animated icons.
  function loadingInView() {
    const named = [...document.querySelectorAll('[class*="spinner" i],[class*="loader" i],[class*="loading" i],[class*="skeleton" i],[class*="shimmer" i],[aria-busy="true"],[role="progressbar"]')]
      .filter((e) => {
        if (!inView(e) || !visible(e) || faded(e)) return false;
        const r = e.getBoundingClientRect();
        if (/skeleton|shimmer/i.test(e.className && e.className.baseVal !== undefined ? e.className.baseVal : e.className)) return true;
        // a loader is small and has no real text; a big container that merely has "loading" in its class isn't one
        return r.width <= 300 && r.height <= 300 && (e.innerText || "").trim().length < 30;
      });
    if (named.length) return named.length;
    // unnamed spinners: small, roughly square, round/svg, endlessly animated, not faded out
    return [...document.querySelectorAll("svg,circle,span,div,i")].filter((e) => {
      const r = e.getBoundingClientRect();
      if (!(r.width >= 8 && r.width <= 64 && Math.abs(r.width - r.height) <= 4) || !inView(e)) return false;
      const st = getComputedStyle(e);
      if (st.animationName === "none" || !/infinite/.test(st.animationIterationCount) || st.animationPlayState === "paused" || faded(e)) return false;
      return /svg|circle/i.test(e.tagName) || parseFloat(st.borderRadius) >= r.width / 3;
    }).length;
  }
  const SECTION = /^(AI prompts|Backlink profile|Search|All-channel traffic|Performance|Organic keywords|Organic positions|Organic traffic|Paid search|Referring domains|Top pages|Top countries|Countries|Intents|Locations)$/i;
  // the nearest section title above an element
  function sectionName(el) {
    const heads = byText(SECTION).filter((h) => after(h, el));
    return heads.length ? txt(heads[heads.length - 1]) : "A section";
  }
  // "Couldn't fetch data / Try again" boxes in view
  function failedInView() {
    return byText(/couldn.?t fetch data/i).filter(inView).map((el) => {
      let box = el, retry = null;
      for (let i = 0; i < 6 && box.parentElement && !retry; i++) { box = box.parentElement; retry = clickables(/^Try again$/i, box)[0] || null; }
      return { name: sectionName(el), retry };
    });
  }

  // Wait until nothing on screen is loading (steady for ~1s). If a box says "Couldn't fetch data",
  // click Try again and wait again, up to 3 times. Returns what's still wrong (for warnings).
  // "No data" results (zeros, "doesn't get traffic") are normal and not reported.
  S.ensureLoaded = async (maxMs = 30000) => {
    let timedOut = false, fails = [];
    const deadline = Date.now() + maxMs; // one limit for everything, Try-again rounds included
    for (let round = 0; round <= 3; round++) {
      let calmSince = 0;
      while (true) {
        if (Date.now() > deadline) { timedOut = true; break; }
        if (loadingInView() === 0) { calmSince = calmSince || Date.now(); if (Date.now() - calmSince >= 900) break; }
        else calmSince = 0;
        await sleep(300);
      }
      fails = failedInView();
      if (!fails.length || round === 3 || Date.now() > deadline - 3000) break;
      fails.forEach((f) => { if (f.retry) click(f.retry, "Try again"); });
      await sleep(1500);
    }
    return { timedOut, failed: [...new Set(fails.map((f) => f.name))] };
  };

  // Is this tab really showing this domain? (URL target + the "Overview: domain" header / title)
  S.pageCheck = (domain) => {
    const d = domain.toLowerCase().replace(/^www\./, "");
    const target = (new URLSearchParams(location.search).get("target") || "").toLowerCase()
      .replace(/^https?:\/\//, "").replace(/^www\./, "").replace(/\/+$/, "");
    const head = byText(/^Overview:/)[0];
    const shown = ((head ? txt(head.parentElement) : "") + " " + document.title).toLowerCase();
    const urlOk = target === d;
    const headerOk = !head || shown.includes(d); // the backlinks page has no "Overview:" header
    return { ok: location.host === SITE && urlOk && headerOk, target, header: shown.slice(0, 120) };
  };

  // "All 1,234" / "All 12K" in the export dialog -> number of rows Ahrefs will export
  function dialogCount(dlg) {
    const opt = clickables(/^All\b/, dlg)[0] || byText(/^All\b/, dlg)[0];
    const label = opt ? (opt.closest("label,[role=radio],[role=option],button") || opt) : null;
    const m = ((label && /\d/.test(txt(label)) ? txt(label) : "") || dlg.innerText || "").match(/\bAll\W{0,3}(\d[\d., \u00a0\u202f]*)([KkMm](?![a-z]))?/);
    if (!m) return null;
    const raw = m[1].trim();
    S._approx = !!m[2];
    if (m[2]) { // "1.2K" / "1,2K"
      const n = parseFloat(raw.replace(/\s/g, "").replace(",", ".")) * (/k/i.test(m[2]) ? 1e3 : 1e6);
      return isNaN(n) ? null : Math.round(n);
    }
    const n = parseInt(raw.replace(/[^\d]/g, ""), 10); // "1,234" / "1.234" / "1 234"
    return isNaN(n) ? null : n;
  }

  // ---------------- BACKLINKS: Export -> All -> CSV (UTF-16)   (commit clicks the final Export)
  // Returns { state: "ready", count, empty } where empty = { confirmed, why } when Ahrefs says 0 rows,
  // or { state: "noexport", confirmed, why } when the table is empty and Ahrefs offers no Export at all.
  // "Confirmed" = Ahrefs shows 0 rows with the filters applied, nothing still loading, no fetch errors,
  // and still 0 a few seconds later. An empty file is only ever accepted when this is confirmed.
  S.backlinksPrep = async () => {
    await ready();
    escape();
    const findBtn = () => clickables(/^Export$/).find((e) => !exportDialog()?.contains(e));
    await waitFor(findBtn, "the Export button", 60000);
    const lo = await S.ensureLoaded(30000);
    const problems = () => [...(lo.timedOut ? ["the page was still loading"] : []),
      ...lo.failed.map((n) => `${n}: couldn't fetch data`), ...(failedInView().length ? ["Ahrefs shows \"Couldn't fetch data\""] : []),
      ...(loadingInView() ? ["something is still loading"] : [])];
    // look it up fresh each time: Ahrefs may redraw the toolbar while the table loads
    const disabled = () => { const b = findBtn(); return !b || b.disabled || b.getAttribute("aria-disabled") === "true"; };
    const emptySig = () => /no (backlinks|results|data) found|nothing found|no matching/i.test((document.body.innerText || "").slice(0, 30000));
    if (emptySig() && disabled()) { // make sure it's really empty, not still loading
      await sleep(3000);
      if (emptySig() && disabled()) {
        const why = problems();
        return { state: "noexport", confirmed: !why.length, why: why.join("; ") };
      }
    }
    await waitFor(() => !disabled(), "the Export button to become clickable", 30000)
      .catch(() => { throw new Error("Export button stays disabled (no backlinks, or export limit reached?)"); });
    click(findBtn(), "the Export button");
    const dlg = await waitFor(exportDialog, "the Export dialog", 15000);
    await fillExportDialog(dlg);
    const count = dialogCount(dlg);
    if (count !== 0) return { state: "ready", count, approx: !!S._approx };
    // Ahrefs says 0 rows: double-check before an empty file is allowed
    await sleep(3000);
    const why = problems();
    const again = exportDialog() ? dialogCount(exportDialog()) : null;
    if (again > 0) return { state: "ready", count: again, approx: !!S._approx }; // it was still loading after all
    const tableRows = [...document.querySelectorAll("table tbody tr")].filter((r) => visible(r) && /https?:\/\/|\.[a-z]{2,}\//i.test(txt(r))).length;
    if (tableRows) why.push(`the backlinks table still shows ${tableRows} rows`);
    if (again !== 0) why.push(again === null ? "the row count couldn't be read again" : `the row count changed to ${again}`);
    return { state: "ready", count: again ?? 0, empty: { confirmed: !why.length, why: why.join("; ") } };
  };

  S.backlinksCommit = async () => {
    const dlg = exportDialog();
    if (!dlg) throw new Error("Export dialog closed before the final click");
    click(clickables(/^Export$/, dlg).pop(), "the Export button in the dialog");
    return "clicked";
  };

  // ---------------- OVERVIEW
  const perf = () => byText(/^Performance$/)[0];

  // The chart's interval dropdown ("Daily" / "Weekly" / "Monthly") in the toolbar above "Performance".
  const granBtn = () => {
    // the button itself ("Daily"), or the button around a "Daily" label (when it also holds an arrow)
    const all = [...new Set([...clickables(/^(Daily|Weekly|Monthly)\b/), ...byText(/^(Daily|Weekly|Monthly)$/)]
      .filter((e) => !e.closest(POPUP))
      .map((e) => e.closest("button,[role=button]") || e))]
      .filter((e) => /^(Daily|Weekly|Monthly)\b/.test(txt(e)) && short(e));
    // only the toolbar right above the Performance chart (never another chart's dropdown)
    const p = perf();
    return p ? all.filter((e) => after(e, p)).pop() || null : null;
  };
  // "Daily ⌄" -> "Daily" (the button may also contain an arrow icon or text)
  const granLabel = (g) => ((g ? txt(g) : "").match(/^(Daily|Weekly|Monthly)/) || [])[1] || "";

  // Step 1: Changes = Last month (normally already set by the link), chart = Organic keywords,
  //         and the chart interval (Daily by default, or Weekly when chosen in the dashboard).
  S.overviewSetup = async (interval = "Daily") => {
    await ready();
    const changes = () => clickables(/^Changes:/)[0];
    const ch = await waitFor(changes, 'the "Changes:" dropdown', 60000);
    if (!/Last month/i.test(txt(ch))) {
      await pick(ch, /^Last month$/, 'the "Last month" option');
      await waitFor(() => /Last month/i.test(txt(changes())), "Changes to switch to Last month", 15000);
    }
    // "Organic positions" section below the Performance chart (checked on the real page, Dec 2026):
    //  - it can be collapsed; clicking its header opens/closes it. When open, its title holds a dropdown
    //    button "Organic positions ▾" with the options "Organic positions" / "Organic keywords".
    //  - Picking an option ALSO collapses the section (Ahrefs passes the click to the header), so it has
    //    to be opened again afterwards. Ahrefs remembers open/closed, but resets the mode on every load.
    //  - The "Organic keywords: 1-3 ... 51+" export columns come from this section: open + Organic keywords.
    await hunt(perf, 'the "Performance" chart');
    await hunt(orgSection, 'the "Organic positions" section');
    const openIt = async () => {
      if (sectionOpen()) return;
      click(sectionHeader(), 'the "Organic positions" section header');
      await waitFor(sectionOpen, 'the "Organic positions" section to open', 10000);
    };
    await openIt();
    if (!/keywords/i.test(txt(orgSection()))) {
      const before = new Set(byText(/^Organic keywords$/));
      click(orgSection().querySelector("button"), 'the "Organic positions" dropdown');
      const opt = await waitFor(() => byText(/^Organic keywords$/).find((e) => !before.has(e) && !orgSection()?.contains(e)),
        'the "Organic keywords" option', 10000);
      click(opt.closest("button,[role=option],[role=menuitem]") || opt, 'the "Organic keywords" option');
      await waitFor(() => /keywords/i.test(txt(orgSection())), "the section to switch to Organic keywords", 10000);
      await sleep(400);
    }
    await openIt(); // picking the option collapses it: open it again
    await waitFor(() => sectionOpen() && /keywords/i.test(txt(orgSection())), "the Organic keywords section to stay open", 5000);
    // Daily / Weekly is set by the link itself (chartGranularity=daily|weekly), so nothing is clicked here.
    // The engine checks the exported CSV's dates instead.
    return "ok";
  };

  // The "Organic positions / Organic keywords" section title (a heading after "Performance", never the sidebar link)
  const orgSection = () => {
    const p = perf();
    return p ? [...document.querySelectorAll("h1,h2,h3,h4,h5,h6,[role=heading]")]
      .find((h) => /^Organic (positions|keywords)\W*$/.test(txt(h)) && after(p, h) && visible(h)) || null : null; // "\W*": the open title has an arrow
  };
  // the clickable header row around that title (clicking it opens / closes the section)
  const sectionHeader = () => {
    const h = orgSection();
    let a = h;
    for (let i = 0; a && i < 5; a = a.parentElement, i++) if (/header/i.test(String(a.className))) return a;
    return h;
  };
  // open = the title holds its dropdown button and the 1-3 ... 51+ series are shown
  const sectionOpen = () => { const h = orgSection(); return !!h && !!h.querySelector("button"); };

  // What the chart is set to right now (checked again just before the export click).
  S.chartInterval = () => granLabel(granBtn());
  S.chartState = () => {
    const h = orgSection();
    return { interval: granLabel(granBtn()), keywords: !!h && sectionOpen() && /keywords/i.test(txt(h)) };
  };

  // Step 2: bring the Performance chart into view and wait for it to finish loading.
  //         The export also takes numbers from the cards at the top (Backlink profile, Search,
  //         All-channel traffic), so those must be loaded too.
  S.chartLoaded = async (maxMs = 30000) => {
    scroller().scrollTop = 0; window.scrollTo(0, 0);
    await sleep(200);
    const top = await S.ensureLoaded(maxMs * 0.6);
    const p = await waitFor(perf, 'the "Performance" chart', 15000);
    p.scrollIntoView({ block: "center" });
    await sleep(200);
    const chart = await S.ensureLoaded(maxMs * 0.4);
    return { timedOut: top.timedOut || chart.timedOut, failed: [...new Set([...top.failed, ...chart.failed])] };
  };

  // Step 3: open the ⋮ menu in the chart's toolbar (next to "All time" / "Daily") and find Export.
  S.overviewOpenMenu = async () => {
    escape();
    (await waitFor(perf, 'the "Performance" chart', 15000)).scrollIntoView({ block: "center" }); await sleep(150);
    // The toolbar ("Metrics … All time · Daily · ⋮") sits just above the "Performance" heading:
    // take the last Daily/Weekly/Monthly button before it (or the first one, if the layout differs).
    const g = await waitFor(granBtn, "the Daily/Weekly dropdown", 15000);
    let bar = g.parentElement; // the toolbar row that holds both "All time" and "Daily"
    while (bar && bar !== document.body && !clickables(/^All time$|^Last \d|^\d+ (days|months|years)/i, bar).length) bar = bar.parentElement;
    const cands = [...(bar && bar !== document.body ? bar : document).querySelectorAll("button,[role=button]")]
      .filter((b) => visible(b) && after(g, b) && !g.contains(b) && (!txt(b) || /^[⋮…·.]+$/.test(txt(b))));
    for (const k of cands.slice(0, 4)) {
      const before = new Set(byText(/^Export$/));
      click(k);
      // the right menu has "Update notes" / "In top 10" next to a new "Export" item
      const hit = await waitFor(() => byText(/^Update notes$|^In top 10/).length && byText(/^Export$/).find((e) => !before.has(e)), "", 3000).catch(() => null);
      if (hit) { S._next = hit; return "ready"; }
      escape(); await sleep(150);
    }
    throw new Error("Couldn't find the ⋮ menu next to Daily");
  };

  S.overviewCommit = async () => {
    if (!S._next || !S._next.isConnected) throw new Error("⋮ menu closed before the final click");
    click(S._next.closest(CLICKABLE) || S._next, "the Export item");
    // Some exports open the same "Number of rows / Format" dialog first.
    const dlg = await waitFor(exportDialog, "", 2500).catch(() => null);
    if (dlg) { await fillExportDialog(dlg); click(clickables(/^Export$/, dlg).pop(), "the Export button in the dialog"); }
    return "clicked";
  };

  // Before the screenshot: close any open menu and go back to the top of the page.
  S.toTop = async () => {
    escape();
    const sc = scroller();
    sc.scrollTop = 0;
    window.scrollTo(0, 0);
    await sleep(250);
    return "ok";
  };
})();
