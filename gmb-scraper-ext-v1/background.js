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
    consentChoice: 'reject', // (panel) 'reject' or 'accept' on Google's cookie page
    tabCount: 1            // (panel) parallel worker tabs, 1 to MAX_TABS
};
// Google Maps does not draw a listing in a tab that is not on screen, but the
// listing's data is in the page anyway. The extension reads that data from
// hidden background tabs (collapsed "GMB scraper" tab group), so it never takes
// focus or needs a visible window. With tabCount > 1 each tab is a worker that
// takes the next unclaimed row from the shared queue ("swarm" mode).
const MAX_TABS = 5;
const WORKER_STAGGER_MS = 1500; // gap between worker starts so tabs do not all hit Google at once
const POLL_MS = 700;           // how often the worker tab is checked
const MAX_CONSENT_CLICKS = 3;  // give up on a consent page after this many tries
const STATE_KEY = 'gmbState';
const WATCHDOG_ALARM = 'gmb-watchdog';
// ============================ END OF CONFIG =================================

const CLOSED_STATUS = 'Closed domain'; // must match content.js and sidepanel.js
// Link mode statuses + domain mode row statuses ('Found' rows carry their listings in row.matches).
const DONE_STATUSES = ['OK', 'No reviews', CLOSED_STATUS, 'Found', 'No GMB found'];
const MAX_DOMAIN_CANDIDATES = 5; // listings opened per domain when Google shows a results list

let pumping = false;      // the worker pool is alive in this service-worker instance
let abort = false;        // Stop was pressed: drop the rows in progress immediately
const workerTabIds = {};  // slot -> tab id of each worker tab
const inFlight = new Map(); // row n -> "kind|url" of rows a worker tab is busy with
const captchaSlots = new Set(); // worker slots whose tab is on a CAPTCHA page
let captchaOwner = null;  // the one slot whose CAPTCHA tab is shown to you
const tabKey = (slot) => `gmbWorkerTab_${slot}`;
const clampTabs = (n) => Math.min(MAX_TABS, Math.max(1, Math.round(Number(n)) || 1));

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
async function scrapeRow(url, cfg, askType = 'GMB_SCRAPE', slot = 0) {
    let lastUrl = url;
    let inCaptcha = false;
    let waitedBehind = false; // this tab hit a CAPTCHA while another tab's was being shown
    let recheckAt = 0;
    const leaveCaptcha = async () => {
        inCaptcha = false;
        captchaSlots.delete(slot);
        if (captchaOwner === slot) captchaOwner = null;
        if (!captchaSlots.size) {
            chrome.action.setBadgeText({ text: '' });
            await updateState((st) => { if (st.run === 'captcha') { st.run = 'running'; st.message = ''; } });
        }
    };
    try {
        const tabId = await ensureWorkerTab(slot);
        let navAt = Date.now();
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

            // ---- CAPTCHA: the only time a tab is brought to the front ----
            // With several tabs only one CAPTCHA is shown at a time. The other tabs
            // wait, then reload their link once you have solved the shown one.
            if (isCaptchaUrl(u)) {
                if (!inCaptcha) {
                    inCaptcha = true;
                    captchaSlots.add(slot);
                    await updateState((st) => {
                        st.run = 'captcha';
                        st.message = 'Google is asking for a CAPTCHA. Solve it in the "GMB scraper" tab that just opened; the queue continues by itself.';
                    });
                    chrome.action.setBadgeText({ text: '!' });
                    chrome.action.setBadgeBackgroundColor({ color: '#d93025' });
                }
                deadline = Date.now() + cfg.pageTimeoutSec * 1000; // the clock does not run while waiting
                if (Date.now() < recheckAt) continue; // reload in progress, give it a moment
                if (captchaOwner === null) {
                    if (waitedBehind) {
                        // Another tab's CAPTCHA was just solved: try this link again before asking you.
                        waitedBehind = false;
                        navAt = Date.now();
                        recheckAt = navAt + 3000;
                        await chrome.tabs.update(tabId, { url });
                        continue;
                    }
                    captchaOwner = slot;
                    await showWorkerTab(t);
                } else if (captchaOwner !== slot) {
                    waitedBehind = true;
                }
                continue;
            }
            if (inCaptcha) await leaveCaptcha();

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
        if (inCaptcha) {
            captchaSlots.delete(slot);
            if (captchaOwner === slot) captchaOwner = null;
            if (!captchaSlots.size) chrome.action.setBadgeText({ text: '' });
        }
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
 * Rootsearch: the full domain. Namesearch: the name part of the domain. Both always run,
 * so each row says whether its GMB turned up in each one (rootFound / nameFound, 'Yes' or 'No').
 * Either way a listing counts only if its website is exactly the domain.
 * Returns { ok: true, status: 'Found' | 'No GMB found', matches: [...], rootFound, nameFound }
 * or a failure / abort (a failure in either search fails the row, so it is retried).
 */
async function scrapeDomainRow(domain, cfg, slot = 0) {
    const first = await searchForDomain(domain, domain, cfg, slot);
    if (first.aborted || !first.ok) return first;
    const rootFound = first.status === 'Found' ? 'Yes' : 'No';

    const name = domainToName(domain);
    if (!name || name === domain) {
        // No separate name to search: the name search would be the same query.
        return { ...first, rootFound, nameFound: rootFound };
    }
    if (abort) return { aborted: true };
    await sleep(1500 + Math.random() * 1500);

    const second = await searchForDomain(name, domain, cfg, slot);
    if (second.aborted || !second.ok) return second;
    const nameFound = second.status === 'Found' ? 'Yes' : 'No';

    if (rootFound === 'No' && nameFound === 'No') {
        const note = `search "${domain}": ${first.note || 'no match'} | search "${name}": ${second.note || 'no match'}`;
        return { ...second, note, rootFound, nameFound };
    }
    // Merge the listings both searches found, one line per listing.
    const how = rootFound === 'Yes' && nameFound === 'Yes' ? 'found by both searches'
        : rootFound === 'Yes' ? `found by domain search only` : `found by name search "${name}" only`;
    const seen = new Set();
    const matches = [...(first.matches || []), ...(second.matches || [])]
        .filter((m) => !seen.has(m.url) && seen.add(m.url))
        .map((m) => ({ ...m, note: [m.note, how].filter(Boolean).join('; ') }));
    return { ok: true, status: 'Found', matches, note: how, rootFound, nameFound };
}

/** One Google Maps search for `query`, keeping only listings whose website is exactly `domain`. */
async function searchForDomain(query, domain, cfg, slot = 0) {
    const searchUrl = `https://www.google.com/maps/search/${encodeURIComponent(query)}?hl=en`;
    const first = await scrapeRow(searchUrl, cfg, 'GMB_DOMAIN_LOOK', slot);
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
        const res = await scrapeRow(c.url, cfg, 'GMB_DOMAIN_LOOK', slot);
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
        if (res.rootFound) { row.rootFound = res.rootFound; row.nameFound = res.nameFound; } // domain mode: 'Yes' / 'No'
        return;
    }
    row.attempts++;
    row.statusText = res.status;
    if (row.attempts > cfg.maxRetries) row.status = 'failed'; // else stays 'pending' for a retry
}

const rowKey = (r) => `${r.kind}|${r.url}`;

/**
 * One worker tab's loop. Several of these run at once (one per tab), all taking
 * rows from the same queue. A row is claimed in `inFlight` while a tab works on
 * it, and a row whose URL / domain another tab is busy with waits, so the
 * duplicate check below can copy the result instead of visiting it twice.
 */
async function workerLoop(slot) {
    const startAt = Date.now() + slot * WORKER_STAGGER_MS + Math.random() * 1000;
    while (Date.now() < startAt && !abort) await sleep(250);
    while (!abort) {
        const st = await loadState();
        if (st.run !== 'running' && st.run !== 'captcha') break;
        // While a CAPTCHA is open, do not start new lookups in the other tabs.
        if (captchaSlots.size && !captchaSlots.has(slot)) { await sleep(1000); continue; }

        const busy = new Set(inFlight.values());
        const next = pickNext(st.rows.filter((r) => !inFlight.has(r.n) && !busy.has(rowKey(r))));
        if (!next) {
            if (!st.rows.some((r) => r.status === 'pending')) break; // nothing left at all
            if (!inFlight.size) break;  // pending rows exist but none is claimable
            await sleep(1000);          // another tab may hand a row back for a retry
            continue;
        }

        // Same URL / domain already done in this list? Reuse it instead of visiting again.
        const twin = st.rows.find((r) => r.n !== next.n && r.kind === next.kind && r.url === next.url && DONE_STATUSES.includes(r.status));
        if (twin) {
            await updateState((s) => {
                const row = s.rows.find((r) => r.n === next.n);
                if (row && row.status === 'pending') applyResult(row, { ok: true, status: twin.status, rating: twin.rating, reviews: twin.reviews, matches: twin.matches, rootFound: twin.rootFound, nameFound: twin.nameFound, name: twin.name, finalUrl: twin.finalUrl, note: 'copied from duplicate' }, s.config);
            });
            continue;
        }

        inFlight.set(next.n, rowKey(next));
        let res;
        try {
            res = next.kind === 'domain'
                ? await scrapeDomainRow(next.url, st.config, slot)
                : await scrapeRow(next.url, st.config, 'GMB_SCRAPE', slot);
            if (res.aborted) break;
            await updateState((s) => {
                const row = s.rows.find((r) => r.n === next.n);
                if (row && row.status === 'pending') applyResult(row, res, s.config);
            });
        } finally {
            inFlight.delete(next.n);
        }

        // Random pause between lookups, in short slices so Stop/Pause react quickly.
        const lo = Math.max(0, Number(st.config.minDelaySec) || 0);
        const hi = Math.max(lo, Number(st.config.maxDelaySec) || 0);
        const until = Date.now() + (lo + Math.random() * (hi - lo)) * 1000;
        while (Date.now() < until && !abort) {
            await sleep(500);
            const now = await loadState(); // also keeps the service worker awake
            if (now.run !== 'running') break;
        }
    }
}

async function pump() {
    if (pumping) return;
    pumping = true;
    try {
        while (!abort) {
            const st = await loadState();
            if (st.run !== 'running') break;
            const n = clampTabs(st.config.tabCount);
            for (let s = n; s < MAX_TABS; s++) await closeWorkerTab(s); // tab count was lowered
            await Promise.all(Array.from({ length: n }, (_, slot) => workerLoop(slot)));

            const after = await loadState();
            if (abort || after.run !== 'running') break;
            if (!after.rows.some((r) => r.status === 'pending')) {
                await updateState((s) => { s.run = 'done'; s.message = 'Finished. Download the CSV files below.'; });
                await closeWorkerTabs();
                break;
            }
            // Rows are still pending (a retry came back late): run the pool again.
        }
    } finally {
        pumping = false;
        inFlight.clear();
    }
}

// ------------------------------ commands ------------------------------------

/**
 * Worker tabs (1 to MAX_TABS, see tabCount) sit in one collapsed tab group called
 * "GMB scraper" in the window you were last using, so they never take focus and
 * stay out of the way. Each is reused for every link it takes and closed when the
 * run ends. Tab creation is serialised so all tabs land in the same group.
 */
let tabChain = Promise.resolve();
function ensureWorkerTab(slot = 0) {
    const p = tabChain.then(() => openWorkerTab(slot));
    tabChain = p.catch(() => {});
    return p;
}

async function openWorkerTab(slot) {
    const key = tabKey(slot);
    const stored = workerTabIds[slot] || (await chrome.storage.local.get(key))[key];
    if (stored) {
        try { await chrome.tabs.get(stored); workerTabIds[slot] = stored; return stored; } catch (e) { /* user closed it */ }
    }
    let tab;
    // Join the window and group of a sibling worker tab if there is one.
    let sibling = null;
    for (const id of Object.values(workerTabIds)) {
        try { sibling = await chrome.tabs.get(id); break; } catch (e) { /* gone */ }
    }
    const win = sibling ? { id: sibling.windowId } : await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
    if (win) {
        tab = await chrome.tabs.create({ windowId: win.id, url: 'about:blank', active: false });
        try {
            if (sibling && sibling.groupId !== undefined && sibling.groupId !== -1) {
                await chrome.tabs.group({ tabIds: tab.id, groupId: sibling.groupId });
            } else {
                const groupId = await chrome.tabs.group({ tabIds: tab.id, createProperties: { windowId: win.id } });
                await chrome.tabGroups.update(groupId, { title: 'GMB scraper', color: 'grey', collapsed: true });
            }
        } catch (e) { /* tab groups not available: it stays a normal background tab */ }
    } else {
        // No browser window open at all: use a minimized one
        const w = await chrome.windows.create({ url: 'about:blank', state: 'minimized', focused: false });
        tab = w.tabs[0];
    }
    // Keep Chrome's Memory Saver from unloading it between links
    try { await chrome.tabs.update(tab.id, { autoDiscardable: false, muted: true }); } catch (e) { /* older Chrome */ }
    workerTabIds[slot] = tab.id;
    await chrome.storage.local.set({ [key]: tab.id });
    return tab.id;
}

/** Bring a worker tab forward (only for a CAPTCHA, which needs you). */
async function showWorkerTab(t) {
    try {
        if (t.groupId !== undefined && t.groupId !== -1) await chrome.tabGroups.update(t.groupId, { collapsed: false });
        await chrome.tabs.update(t.id, { active: true });
        await chrome.windows.update(t.windowId, { focused: true, state: 'normal' });
    } catch (e) { /* window may be gone */ }
}

async function closeWorkerTab(slot) {
    const key = tabKey(slot);
    const stored = (await chrome.storage.local.get(key))[key];
    for (const id of new Set([workerTabIds[slot], stored])) {
        if (id) { try { await chrome.tabs.remove(id); } catch (e) { /* gone */ } }
    }
    delete workerTabIds[slot];
    await chrome.storage.local.remove(key);
}

async function closeWorkerTabs() {
    for (let s = 0; s < MAX_TABS; s++) await closeWorkerTab(s);
    captchaSlots.clear();
    captchaOwner = null;
    // Leftovers from earlier versions: one worker tab, or a separate worker window.
    const got = await chrome.storage.local.get(['gmbWorkerTab', 'gmbWorkerWin']);
    if (got.gmbWorkerTab) { try { await chrome.tabs.remove(got.gmbWorkerTab); } catch (e) { /* gone */ } }
    if (got.gmbWorkerWin) { try { await chrome.windows.remove(got.gmbWorkerWin); } catch (e) { /* gone */ } }
    await chrome.storage.local.remove(['gmbWorkerTab', 'gmbWorkerWin']);
}

async function handleCommand(msg) {
    switch (msg.cmd) {
        case 'load': // replace the queue with a new list
            abort = true;
            await closeWorkerTabs();
            await updateState((st) => {
                st.rows = msg.rows.map((r, i) => ({
                    n: i, kind: r.kind || 'link', id: r.id, url: r.url, status: 'pending', statusText: '', attempts: 0, matches: null, rootFound: '', nameFound: '',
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
            await closeWorkerTabs();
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
            await closeWorkerTabs();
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
    await closeWorkerTabs();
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
        await closeWorkerTabs();
        abort = false;
        pump();
    } else if (st.run === 'captcha') {
        await updateState((s) => { s.run = 'paused'; s.message = 'Interrupted during a CAPTCHA. Press Resume to continue.'; });
        chrome.action.setBadgeText({ text: '' });
    }
});
