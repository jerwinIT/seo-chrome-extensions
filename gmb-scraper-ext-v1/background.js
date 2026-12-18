/******************************************************************************
 * GMB Ratings Scraper — background service worker
 *
 * Owns the queue. The side panel only sends commands and renders the state it
 * reads from chrome.storage.local, so closing the panel (or the browser) never
 * loses progress.
 *
 * MV3 note: this worker can be suspended at any time. Everything that matters
 * lives in chrome.storage.local, and a 30 s alarm restarts the queue if the
 * worker was killed while the queue was running.
 ******************************************************************************/

// =============================== CONFIG =====================================
// Defaults. The values marked (panel) can be changed in the side panel.
const DEFAULT_CONFIG = {
    minDelaySec: 3,        // (panel) random wait between lookups, lower bound
    maxDelaySec: 7,        // (panel) upper bound
    pageTimeoutSec: 40,    // (panel) max time per link: redirect + render + scrape
    maxRetries: 2,         // (panel) retries after the first attempt, then "failed"
    consentChoice: 'reject' // (panel) 'reject' or 'accept' on Google's cookie page
};
// Google Maps does not draw a listing in a tab that is not on screen, but the
// listing's data is in the page anyway. The extension reads that data from one
// hidden background tab (collapsed "GMB scraper" tab group), so it never takes
// focus or needs a visible window.
const POLL_MS = 700;           // how often the worker tab is checked
const MAX_CONSENT_CLICKS = 3;  // give up on a consent page after this many tries
const STATE_KEY = 'gmbState';
const WATCHDOG_ALARM = 'gmb-watchdog';
// ============================ END OF CONFIG =================================

const CLOSED_STATUS = 'Closed domain'; // must match content.js and sidepanel.js
// Link mode statuses + domain mode row statuses ('Found' rows carry their listings in row.matches).
const DONE_STATUSES = ['OK', 'No reviews', CLOSED_STATUS, 'Found', 'No GMB found'];
const MAX_DOMAIN_CANDIDATES = 5; // listings opened per domain when Google shows a results list

let pumping = false;      // a queue loop is alive in this worker instance
let abort = false;        // Stop was pressed: drop the current row immediately
let workerTabId = null;   // tab currently being scraped

// ------------------------------ state store ---------------------------------

function freshState() {
    return { rows: [], run: 'idle', config: { ...DEFAULT_CONFIG }, message: '' };
}

async function loadState() {
    const got = await chrome.storage.local.get(STATE_KEY);
    const st = got[STATE_KEY] || freshState();
    st.config = { ...DEFAULT_CONFIG, ...(st.config || {}) };
    return st;
}

// All writes go through this chain so two updates can never overwrite each other.
let writeChain = Promise.resolve();
function updateState(mutator) {
    const p = writeChain.then(async () => {
        const st = await loadState();
        await mutator(st);
        await chrome.storage.local.set({ [STATE_KEY]: st });
        return st;
    });
    writeChain = p.catch(() => {});
    return p;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ------------------------------ URL helpers ---------------------------------

const isCaptchaUrl = (u) => /^https:\/\/[^/]*google\.[^/]+\/sorry\//i.test(u);
const isConsentUrl = (u) => /^https:\/\/consent\.(google|youtube)\.[^/]+\//i.test(u);
const isMapsUrl = (u) => /^https:\/\/(maps\.google\.[^/]+\/|[^/]*google\.[^/]+\/maps)/i.test(u);
const isShortUrl = (u) => /^https?:\/\/(maps\.app\.goo\.gl|goo\.gl)\//i.test(u);

/** Inject content.js (idempotent) and ask it something. */
async function askTab(tabId, message) {
    await chrome.scripting.executeScript({ target: { tabId }, files: ['content.js'] });
    return chrome.tabs.sendMessage(tabId, message);
}

// --------------------------- reading Maps data ------------------------------

/**
 * Runs in the Maps page's own JavaScript world (world: 'MAIN').
 * Google Maps puts the place data in the page as JSON (window.APP_INITIALIZATION_STATE)
 * before it draws anything, so this works in a tab that is never shown on screen.
 * Seen live: place record = array with [10] "0x…:0x…" id, [11] name, [4][7] rating,
 * [4][8] review count, [7][0] website, [88][0] "CLOSED" when permanently closed.
 */
function pageMapsData() {
    const st = window.APP_INITIALIZATION_STATE;
    if (!st) return { ready: false, loadedAt: performance.timeOrigin };
    const blobs = [];
    (function walk(v) {
        if (typeof v === 'string') { if (v.indexOf(")]}'") === 0) blobs.push(v); }
        else if (v && typeof v === 'object') for (const k in v) walk(v[k]);
    })(st);
    const num = (x) => (typeof x === 'number' && isFinite(x) ? x : null);
    const places = [];
    function find(v, depth) {
        if (!Array.isArray(v) || depth > 14) return;
        if (typeof v[10] === 'string' && /^0x[0-9a-f]+:0x[0-9a-f]+$/i.test(v[10]) && typeof v[11] === 'string') {
            const r = Array.isArray(v[4]) ? v[4] : [];
            const json = JSON.stringify(v);
            const p = {
                id: v[10], name: v[11], rating: num(r[7]), reviews: num(r[8]),
                website: Array.isArray(v[7]) && typeof v[7][0] === 'string' ? v[7][0] : '',
                // Seen live: permanently closed listings carry "CLOSED" at [88][0]
                closed: (Array.isArray(v[88]) && v[88][0] === 'CLOSED') || /Permanently closed/i.test(json),
                reviewsText: (json.match(/\d[\d,.]*\s+reviews?\b/i) || [''])[0],
                depth
            };
            const old = places.find((x) => x.id === p.id); // ads repeat a listing with fewer fields
            if (!old) places.push(p);
            else for (const k of ['rating', 'reviews', 'website', 'reviewsText']) if (!old[k] && p[k]) old[k] = p[k];
            return;
        }
        for (const c of v) find(c, depth + 1);
    }
    for (const b of blobs) { try { find(JSON.parse(b.slice(b.indexOf('\n') + 1)), 0); } catch (e) { /* not JSON */ } }
    return { ready: true, loadedAt: performance.timeOrigin, url: location.href, places };
}

/** "0x89c259a9b3117469:0xd134e199a405a163" -> https://maps.google.com/?cid=15074921902713971043 */
function cidLink(id) {
    try { return `https://maps.google.com/?cid=${BigInt(String(id).split(':')[1]).toString()}`; } catch (e) { return ''; }
}

/** The one listing a place link points to (null when the page is a results list). */
function pickPlace(data) {
    const ps = data.places || [];
    if (!ps.length) return null;
    const byId = (id) => ps.find((x) => x.id.toLowerCase() === id.toLowerCase());
    const m = data.url.match(/!1s(0x[0-9a-f]+:0x[0-9a-f]+)/i);
    if (m && byId(m[1])) return byId(m[1]);
    const cid = (data.url.match(/[?&]cid=(\d+)/) || [])[1];
    if (cid) { const p = ps.find((x) => cidLink(x.id).endsWith('=' + cid)); if (p) return p; }
    if (ps.length === 1 || /\/maps\/place\//.test(data.url)) return ps.slice().sort((a, b) => a.depth - b.depth)[0];
    return null;
}

/** One listing -> the same result shape the old on-screen reader returned. */
function placeResult(p, data) {
    const base = { name: p.name, finalUrl: data.url, placeUrl: cidLink(p.id), website: p.website };
    if (p.rating !== null && p.rating >= 1 && p.rating <= 5 && p.reviews > 0) {
        return { ok: true, status: 'OK', rating: Math.round(p.rating * 10) / 10, reviews: p.reviews, ...base, note: p.closed ? 'permanently closed' : '' };
    }
    if (p.closed) return { ok: true, status: CLOSED_STATUS, rating: 0, reviews: 0, ...base, note: '' };
    if (p.reviewsText && !/^0\s/.test(p.reviewsText)) {
        // The listing mentions reviews but the rating field is missing: Google changed the data layout.
        return { ok: false, status: 'Selector not found', ...base, note: `page data shows "${p.reviewsText}" but no rating field` };
    }
    return { ok: true, status: 'No reviews', rating: 0, reviews: 0, ...base, note: '' };
}

// --------------------------- scraping one link ------------------------------

/**
 * Loads the link in the hidden worker tab, waits for redirect + page data, then reads it.
 * askType 'GMB_SCRAPE' (a place link) -> result for one listing.
 * askType 'GMB_DOMAIN_LOOK' (a search) -> { kind: 'place' | 'feed' | 'none', ... }.
 * Returns a { ok: false, status } failure or { aborted: true } otherwise.
 */
async function scrapeRow(url, cfg, askType = 'GMB_SCRAPE') {
    let lastUrl = url;
    let inCaptcha = false;
    try {
        const tabId = await ensureWorkerTab();
        const navAt = Date.now();
        await chrome.tabs.update(tabId, { url }); // stays in the background, never focused

        let deadline = navAt + cfg.pageTimeoutSec * 1000;
        let consentClicks = 0;
        let lastError = '';
        let emptySince = 0;

        while (true) {
            if (abort) return { aborted: true };
            await sleep(POLL_MS);

            let t;
            try { t = await chrome.tabs.get(tabId); }
            catch (e) { return { ok: false, status: 'Failed: worker tab was closed' }; }
            const u = t.url || t.pendingUrl || '';
            if (u) lastUrl = u;

            // ---- CAPTCHA: the only time the tab is brought to the front ----
            if (isCaptchaUrl(u)) {
                if (!inCaptcha) {
                    inCaptcha = true;
                    await updateState((st) => {
                        st.run = 'captcha';
                        st.message = 'Google is asking for a CAPTCHA. Solve it in the "GMB scraper" tab that just opened; the queue continues by itself.';
                    });
                    chrome.action.setBadgeText({ text: '!' });
                    chrome.action.setBadgeBackgroundColor({ color: '#d93025' });
                    await showWorkerTab(t);
                }
                deadline = Date.now() + cfg.pageTimeoutSec * 1000; // the clock does not run while waiting
                continue;
            }
            if (inCaptcha) {
                inCaptcha = false;
                chrome.action.setBadgeText({ text: '' });
                await updateState((st) => { if (st.run === 'captcha') { st.run = 'running'; st.message = ''; } });
            }

            if (Date.now() > deadline) {
                if (isShortUrl(u) || !u) return { ok: false, status: 'Failed: redirect failed', finalUrl: lastUrl };
                return { ok: false, status: `Failed: page timeout${lastError ? ' (' + lastError + ')' : ''}`, finalUrl: lastUrl };
            }
            if (t.status !== 'complete') continue;

            // ---- Consent / cookie page ----
            if (isConsentUrl(u)) {
                if (consentClicks >= MAX_CONSENT_CLICKS) return { ok: false, status: 'Failed: consent page', finalUrl: lastUrl };
                consentClicks++;
                try { await askTab(tabId, { type: 'GMB_CONSENT', choice: cfg.consentChoice }); }
                catch (e) { lastError = String(e.message || e).slice(0, 80); }
                await sleep(1500);
                continue;
            }

            // ---- Google Maps page: read its data ----
            if (isMapsUrl(u)) {
                let data;
                try {
                    const [r] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: pageMapsData });
                    data = r && r.result;
                } catch (e) { lastError = String(e.message || e).slice(0, 80); continue; }
                // Not loaded yet, or still the page from before this link
                if (!data || !data.ready || data.loadedAt < navAt - 1000) { lastError = 'page still loading'; continue; }

                if (askType === 'GMB_SCRAPE') {
                    const p = pickPlace(data);
                    if (p) return placeResult(p, data);
                } else {
                    const p = /\/maps\/place\//.test(data.url) ? pickPlace(data) : null;
                    if (p) return { kind: 'place', ...placeResult(p, data) };
                    if (data.places.length) {
                        return {
                            kind: 'feed', finalUrl: data.url,
                            cards: data.places.map((x) => ({ url: cidLink(x.id), name: x.name, website: x.website, result: placeResult(x, data) }))
                        };
                    }
                }
                // Page loaded but no listing in it (yet). Give it a few seconds before concluding.
                if (!emptySince) emptySince = Date.now();
                if (Date.now() - emptySince > 5000) {
                    if (askType === 'GMB_DOMAIN_LOOK') return { kind: 'none' };
                    if (data.places.length) return { ok: false, status: 'Failed: link opened a results list, not one place', finalUrl: data.url };
                    return { ok: false, status: 'Failed: place data not found in page', finalUrl: data.url };
                }
                lastError = 'no place data yet';
                continue;
            }
            // Anything else (still on the short link, error page): keep waiting until the deadline.
        }
    } catch (e) {
        return { ok: false, status: `Failed: ${String(e.message || e).slice(0, 100)}`, finalUrl: lastUrl };
    } finally {
        if (inCaptcha) chrome.action.setBadgeText({ text: '' });
    }
}

// --------------------------- domain search mode -----------------------------

/** "https://www.JoesPizza.com/menu?x=1" -> "joespizza.com". Unwraps google.com/url?q= redirects. */
function normDomain(s) {
    let v = String(s || '').trim();
    const wrapped = v.match(/^https?:\/\/[^/]*google\.[^/]+\/url\?(?:.*&)?q=([^&]+)/i);
    if (wrapped) { try { v = decodeURIComponent(wrapped[1]); } catch (e) { /* keep */ } }
    v = v.toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
    v = v.split(/[/?#]/)[0].replace(/:\d+$/, '').replace(/\.$/, '').replace(/^www\./, '');
    return v;
}

/** Permanent link to one listing, built from the place's feature id in its Maps URL. */
function placeLinkFromUrl(url) {
    const m = String(url || '').match(/!1s0x[0-9a-f]+:(0x[0-9a-f]+)/i);
    if (m) {
        try { return `https://maps.google.com/?cid=${BigInt(m[1]).toString()}`; } catch (e) { /* fall through */ }
    }
    return String(url || '').split('?')[0];
}

/** One listing whose website matched -> a result line. Closed + no rating = "Closed domain" (0 / 0). */
function toMatch(res) {
    return {
        url: res.placeUrl || placeLinkFromUrl(res.finalUrl),
        status: res.status,
        rating: res.status === 'OK' ? res.rating : 0,
        reviews: res.status === 'OK' ? res.reviews : 0,
        name: res.name || '',
        note: res.note || ''
    };
}

/**
 * Name part of a domain for the second search:
 * "elmntlounge.com" -> "elmntlounge", "best-plumber.com" -> "best plumber",
 * "shop.joespizza.com" -> "joespizza", "joespizza.co.uk" -> "joespizza".
 */
function domainToName(domain) {
    const labels = domain.split('.');
    labels.pop(); // ending: .com, .org, .paris ...
    if (labels.length >= 2 && SECOND_LEVEL_ENDINGS.includes(labels[labels.length - 1])) labels.pop(); // .co.uk, .com.au ...
    const name = labels[labels.length - 1] || '';
    return name.replace(/[-_]+/g, ' ').trim();
}
const SECOND_LEVEL_ENDINGS = ['co', 'com', 'org', 'net', 'gov', 'edu', 'ac', 'or', 'ne', 'go'];

/**
 * Search 1: the full domain. Search 2 (only if search 1 found no listing with this website):
 * the name part of the domain. Either way a listing counts only if its website is exactly the domain.
 * Returns { ok: true, status: 'Found' | 'No GMB found', matches: [...] } or a failure / abort.
 */
async function scrapeDomainRow(domain, cfg) {
    const first = await searchForDomain(domain, domain, cfg);
    if (first.aborted || !first.ok || first.status === 'Found') return first;

    const name = domainToName(domain);
    if (!name || name === domain) return first;
    if (abort) return { aborted: true };
    await sleep(1500 + Math.random() * 1500);

    const second = await searchForDomain(name, domain, cfg);
    if (second.aborted || !second.ok) return second;
    const note = `search "${domain}": ${first.note || 'no match'} | search "${name}": ${second.note || (second.status === 'Found' ? 'found' : 'no match')}`;
    if (second.status === 'Found') {
        const how = `found by name search "${name}"`;
        return { ...second, note: how, matches: second.matches.map((m) => ({ ...m, note: [m.note, how].filter(Boolean).join('; ') })) };
    }
    return { ...second, note };
}

/** One Google Maps search for `query`, keeping only listings whose website is exactly `domain`. */
async function searchForDomain(query, domain, cfg) {
    const searchUrl = `https://www.google.com/maps/search/${encodeURIComponent(query)}?hl=en`;
    const first = await scrapeRow(searchUrl, cfg, 'GMB_DOMAIN_LOOK');
    if (first.aborted) return first;
    if (!first.kind) return { ok: false, status: first.status || 'Failed: search page did not load', note: first.note || '' };

    if (first.kind === 'none') return { ok: true, status: 'No GMB found', matches: [], note: 'Google Maps found nothing' };

    if (first.kind === 'place') {
        // Google jumped straight to one listing.
        const site = normDomain(first.website);
        if (site !== domain) {
            return { ok: true, status: 'No GMB found', matches: [], note: `top listing "${first.name || ''}" has website "${site || 'none'}"` };
        }
        if (!first.ok) return { ok: false, status: first.status, note: first.note || '' };
        return { ok: true, status: 'Found', matches: [toMatch(first)] };
    }

    // Results list: keep the cards whose website button points to the domain, then open each one.
    const candidates = (first.cards || []).filter((c) => normDomain(c.website) === domain).slice(0, MAX_DOMAIN_CANDIDATES);
    if (!candidates.length) {
        return { ok: true, status: 'No GMB found', matches: [], note: `${(first.cards || []).length} results checked, none with this website` };
    }
    const matches = [];
    for (const c of candidates) {
        if (abort) return { aborted: true };
        // The results list already holds each listing's rating and website: no need to open it.
        if (c.result && c.result.ok) { if (normDomain(c.result.website) === domain) matches.push(toMatch(c.result)); continue; }
        await sleep(1500 + Math.random() * 1500);
        const res = await scrapeRow(c.url, cfg, 'GMB_DOMAIN_LOOK');
        if (res.aborted) return res;
        if (res.kind !== 'place' || !res.ok) return { ok: false, status: res.status || 'Failed: listing did not load', note: `while opening "${c.name}"` };
        if (normDomain(res.website) !== domain) continue; // re-checked on the listing itself
        matches.push(toMatch(res));
    }
    // De-duplicate (the same listing can appear twice in a results list).
    const seen = new Set();
    const unique = matches.filter((m) => !seen.has(m.url) && seen.add(m.url));
    return unique.length ? { ok: true, status: 'Found', matches: unique } : { ok: true, status: 'No GMB found', matches: [] };
}

// ------------------------------ queue loop ----------------------------------

function pickNext(rows) {
    // Fewest attempts first, so a retry waits until fresh rows have had their turn.
    let best = null;
    for (const r of rows) {
        if (r.status !== 'pending') continue;
        if (!best || r.attempts < best.attempts) best = r;
    }
    return best;
}

function applyResult(row, res, cfg) {
    row.checkedAt = new Date().toISOString();
    row.finalUrl = res.finalUrl || row.finalUrl || '';
    row.name = res.name || row.name || '';
    row.note = res.note || '';
    if (res.ok) {
        row.status = res.status;          // one of DONE_STATUSES
        row.statusText = res.status;
        row.rating = res.rating;
        row.reviews = res.reviews;
        if (res.matches) row.matches = res.matches; // domain mode: one entry per listing found
        return;
    }
    row.attempts++;
    row.statusText = res.status;
    if (row.attempts > cfg.maxRetries) row.status = 'failed'; // else stays 'pending' for a retry
}

async function pump() {
    if (pumping) return;
    pumping = true;
    try {
        while (true) {
            const st = await loadState();
            if (st.run !== 'running') break;
            const next = pickNext(st.rows);
            if (!next) {
                await updateState((s) => { s.run = 'done'; s.message = 'Finished. Download the CSV files below.'; });
                await closeWorkerTab(true);
                break;
            }

            // Same URL / domain already done in this list? Reuse it instead of visiting again.
            const twin = st.rows.find((r) => r.n !== next.n && r.kind === next.kind && r.url === next.url && DONE_STATUSES.includes(r.status));
            if (twin) {
                await updateState((s) => {
                    const row = s.rows.find((r) => r.n === next.n);
                    if (row) applyResult(row, { ok: true, status: twin.status, rating: twin.rating, reviews: twin.reviews, matches: twin.matches, name: twin.name, finalUrl: twin.finalUrl, note: 'copied from duplicate' }, s.config);
                });
                continue;
            }

            const res = next.kind === 'domain'
                ? await scrapeDomainRow(next.url, st.config)
                : await scrapeRow(next.url, st.config);
            if (res.aborted) break;
            await updateState((s) => {
                const row = s.rows.find((r) => r.n === next.n);
                if (row && row.status === 'pending') applyResult(row, res, s.config);
            });

            // Random pause between lookups, in short slices so Stop/Pause react quickly.
            const lo = Math.max(0, Number(st.config.minDelaySec) || 0);
            const hi = Math.max(lo, Number(st.config.maxDelaySec) || 0);
            const until = Date.now() + (lo + Math.random() * (hi - lo)) * 1000;
            while (Date.now() < until && !abort) {
                await sleep(500);
                const now = await loadState(); // also keeps the worker awake
                if (now.run !== 'running') break;
            }
        }
    } finally {
        pumping = false;
    }
}

// ------------------------------ commands ------------------------------------

/**
 * One background tab does all the work. It sits in a collapsed tab group called
 * "GMB scraper" in the window you were last using, so it never takes focus and
 * stays out of the way. It is reused for every link and closed when the run ends.
 */
async function ensureWorkerTab() {
    const stored = (await chrome.storage.local.get('gmbWorkerTab')).gmbWorkerTab;
    if (stored) {
        try { await chrome.tabs.get(stored); workerTabId = stored; return stored; } catch (e) { /* user closed it */ }
    }
    let tab;
    const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
    if (win) {
        tab = await chrome.tabs.create({ windowId: win.id, url: 'about:blank', active: false });
        try {
            const groupId = await chrome.tabs.group({ tabIds: tab.id, createProperties: { windowId: win.id } });
            await chrome.tabGroups.update(groupId, { title: 'GMB scraper', color: 'grey', collapsed: true });
        } catch (e) { /* tab groups not available: it stays a normal background tab */ }
    } else {
        // No browser window open at all: use a minimized one
        const w = await chrome.windows.create({ url: 'about:blank', state: 'minimized', focused: false });
        tab = w.tabs[0];
    }
    // Keep Chrome's Memory Saver from unloading it between links
    try { await chrome.tabs.update(tab.id, { autoDiscardable: false, muted: true }); } catch (e) { /* older Chrome */ }
    workerTabId = tab.id;
    await chrome.storage.local.set({ gmbWorkerTab: tab.id });
    return tab.id;
}

/** Bring the worker tab forward (only for a CAPTCHA, which needs you). */
async function showWorkerTab(t) {
    try {
        if (t.groupId !== undefined && t.groupId !== -1) await chrome.tabGroups.update(t.groupId, { collapsed: false });
        await chrome.tabs.update(t.id, { active: true });
        await chrome.windows.update(t.windowId, { focused: true, state: 'normal' });
    } catch (e) { /* window may be gone */ }
}

async function closeWorkerTab() {
    const got = await chrome.storage.local.get(['gmbWorkerTab', 'gmbWorkerWin']);
    for (const id of [workerTabId, got.gmbWorkerTab]) {
        if (id) { try { await chrome.tabs.remove(id); } catch (e) { /* gone */ } }
    }
    workerTabId = null;
    await chrome.storage.local.remove('gmbWorkerTab');
    if (got.gmbWorkerWin) { // separate worker window from the earlier version
        try { await chrome.windows.remove(got.gmbWorkerWin); } catch (e) { /* gone */ }
        await chrome.storage.local.remove('gmbWorkerWin');
    }
}

async function handleCommand(msg) {
    switch (msg.cmd) {
        case 'load': // replace the queue with a new list
            abort = true;
            await closeWorkerTab();
            await updateState((st) => {
                st.rows = msg.rows.map((r, i) => ({
                    n: i, kind: r.kind || 'link', id: r.id, url: r.url, status: 'pending', statusText: '', attempts: 0, matches: null,
                    rating: null, reviews: null, name: '', finalUrl: '', checkedAt: '', note: ''
                }));
                st.run = 'idle';
                st.message = '';
            });
            return { ok: true };

        case 'start': // also used for resume
            for (let i = 0; i < 30 && pumping; i++) await sleep(100); // let a just-stopped loop wind down
            abort = false;
            await updateState((st) => { st.run = 'running'; st.message = ''; });
            pump();
            return { ok: true };

        case 'pause': // finishes the link in progress, then waits
            await updateState((st) => { if (st.run === 'running') { st.run = 'paused'; st.message = 'Paused.'; } });
            return { ok: true };

        case 'stop': // drops the link in progress (it stays pending)
            abort = true;
            await updateState((st) => { st.run = 'stopped'; st.message = 'Stopped. Finished rows are kept.'; });
            await closeWorkerTab(true);
            chrome.action.setBadgeText({ text: '' });
            return { ok: true };

        case 'retryFailed':
            await updateState((st) => {
                for (const r of st.rows) if (r.status === 'failed') { r.status = 'pending'; r.attempts = 0; }
                if (st.run === 'done') st.run = 'stopped';
            });
            return { ok: true };

        case 'clear':
            abort = true;
            await closeWorkerTab(true);
            await updateState((st) => { st.rows = []; st.run = 'idle'; st.message = ''; });
            return { ok: true };

        case 'config':
            await updateState((st) => { st.config = { ...st.config, ...msg.config }; });
            return { ok: true };

        default:
            return { ok: false, error: 'unknown command' };
    }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
    if (!msg || !msg.cmd) return false;
    handleCommand(msg).then(sendResponse, (e) => sendResponse({ ok: false, error: String(e.message || e) }));
    return true; // async response
});

// --------------------------- lifecycle / watchdog ---------------------------

chrome.runtime.onInstalled.addListener(() => {
    chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true }).catch(() => {});
});

// After a browser restart do not start opening tabs unasked: wait for Resume.
chrome.runtime.onStartup.addListener(async () => {
    await closeWorkerTab(true);
    await updateState((st) => {
        if (st.run === 'running' || st.run === 'captcha') { st.run = 'paused'; st.message = 'Browser was restarted. Press Resume to continue.'; }
    });
});

chrome.alarms.create(WATCHDOG_ALARM, { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(async (alarm) => {
    if (alarm.name !== WATCHDOG_ALARM || pumping) return;
    const st = await loadState();
    if (st.run === 'running') {
        // The worker was suspended mid-queue: tidy up and carry on.
        await closeWorkerTab();
        abort = false;
        pump();
    } else if (st.run === 'captcha') {
        await updateState((s) => { s.run = 'paused'; s.message = 'Interrupted during a CAPTCHA. Press Resume to continue.'; });
        chrome.action.setBadgeText({ text: '' });
    }
});
