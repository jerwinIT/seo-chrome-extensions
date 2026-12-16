/******************************************************************************
 * GMB Ratings Scraper — content script
 *
 * Injected by background.js into the worker tab only. Answers two messages:
 *   GMB_SCRAPE  -> wait for the place panel, return rating / reviews / name
 *   GMB_CONSENT -> click "Reject all" / "Accept all" on Google's cookie page
 *
 * Nothing here depends on Google's obfuscated class names. The rating is read
 * from the header block around the place name (the <h1>), using aria-labels
 * first and the visible text "4.5 (1,152)" as a fallback.
 ******************************************************************************/
(() => {
    if (window.__gmbScraperLoaded) return; // injected once per page
    window.__gmbScraperLoaded = true;

    // ============================= CONFIG ===================================
    const CONFIG = {
        POLL_MS: 400,          // how often the page is re-checked while it renders
        SETTLE_MS: 3500,       // place name must be visible this long before concluding "No reviews"
        HEADER_LEVELS: 4,      // how many ancestors of the <h1> count as "the header"
        HIDDEN_CHECK_AFTER_MS: 4000, // no place name after this long -> check the page is being painted
        FRAME_WAIT_MS: 1500,   // no animation frame within this time = window hidden

        // Where the place name lives, first match with text wins.
        NAME_SELECTORS: ['div[role="main"] h1', 'h1'],

        // aria-label patterns (English UI). Examples seen live: "4.7 stars ", "500,474 reviews".
        STAR_LABEL: /(\d(?:[.,]\d)?)\s*stars?/i,
        REVIEWS_LABEL: /(\d[\d.,\s  ]*)\s*reviews?/i,

        // Language-neutral fallback on the header's text, e.g. "4.7(500,474)".
        HEADER_TEXT: /([1-5][.,]\d)\s*\(\s*(\d[\d.,\s  ]*)\)/,

        // Positive evidence that a listing simply has no reviews yet.
        NO_REVIEWS_TEXT: /no reviews|be the first to review|write a review/i,
        // ...and evidence against it: the "5 stars, 400,836 reviews" histogram rows only exist on rated places.
        // If these are present but the header could not be read, the layout changed -> "Selector not found".
        HISTOGRAM_LABEL: /\d\s*stars?,\s*\d[\d.,]*\s*reviews?/i,

        // Closed businesses. Seen live: header text "Sears3.7(1,226)Permanently closed·".
        CLOSED_TEXT: /permanently closed/i,
        CLOSED_STATUS: 'Closed domain', // written to GMB Status; must match CLOSED_STATUS in background.js and sidepanel.js

        // Domain search. Seen live: listing website = a[data-item-id="authority"],
        // results-list card website = a[data-value="Website"].
        PLACE_WEBSITE_SELECTOR: 'a[data-item-id="authority"]',
        CARD_WEBSITE_SELECTOR: 'a[data-value="Website"]',
        NO_RESULTS_TEXT: /can['’]t find|cannot find|no results found/i,
        FEED_SCROLLS: 2,          // scroll the results list this many times to load more cards
        FEED_SCROLL_WAIT_MS: 1500,

        CAPTCHA_TEXT: /unusual traffic|not a robot/i,

        CONSENT_REJECT: /reject all|decline all|refuse all/i,
        CONSENT_ACCEPT: /accept all|i agree|agree to all/i
    };
    // ========================== END OF CONFIG ===============================

    const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
    const toRating = (s) => Math.round(parseFloat(String(s).replace(',', '.')) * 10) / 10;
    const toCount = (s) => parseInt(String(s).replace(/[^\d]/g, ''), 10);

    function findNameElement() {
        for (const sel of CONFIG.NAME_SELECTORS) {
            for (const el of document.querySelectorAll(sel)) {
                if (el.textContent.trim()) return el;
            }
        }
        return null;
    }

    /** Try to read rating + review count inside one container. */
    function readBlock(root) {
        let rating = null, reviews = null, method = '';

        // 1. aria-labels ("4.7 stars", "500,474 reviews")
        for (const el of root.querySelectorAll('[aria-label]')) {
            const label = el.getAttribute('aria-label') || '';
            if (rating === null) {
                const m = label.match(CONFIG.STAR_LABEL);
                if (m) { rating = toRating(m[1]); method = 'aria'; }
            }
            if (reviews === null) {
                const m = label.match(CONFIG.REVIEWS_LABEL);
                if (m) reviews = toCount(m[1]);
            }
        }

        // 2. visible text "4.7(500,474)"
        if (rating === null || reviews === null) {
            const m = (root.textContent || '').match(CONFIG.HEADER_TEXT);
            if (m) {
                if (rating === null) { rating = toRating(m[1]); method = 'text'; }
                if (reviews === null) { reviews = toCount(m[2]); method += '+text'; }
            }
        }
        const valid = rating !== null && rating >= 1 && rating <= 5 && Number.isFinite(reviews) && reviews > 0;
        return { rating, reviews, method, valid };
    }

    /** One attempt at reading the page. */
    function extractOnce() {
        const nameEl = findNameElement();
        if (!nameEl) return { nameEl: null };
        const name = nameEl.textContent.trim();

        // Walk up from the name: the smallest ancestor that yields a rating is the header.
        let el = nameEl, partial = null, headerText = '';
        for (let i = 0; i < CONFIG.HEADER_LEVELS && el.parentElement; i++) {
            el = el.parentElement;
            const r = readBlock(el);
            if (r.valid) return { nameEl, name, ...r };
            if (!partial && (r.rating !== null || r.reviews !== null)) partial = r;
            headerText = (el.textContent || '').trim();
        }
        return { nameEl, name, valid: false, partial, headerText };
    }

    /** "Permanently closed" shown in the header block next to the place name. */
    function headerIsClosed(nameEl) {
        let el = nameEl;
        for (let i = 0; i < CONFIG.HEADER_LEVELS && el.parentElement; i++) el = el.parentElement;
        return CONFIG.CLOSED_TEXT.test(el.textContent || '');
    }

    function looksLikeCaptcha() {
        if (location.pathname.startsWith('/sorry')) return true;
        return !!document.querySelector('iframe[src*="recaptcha"]') && CONFIG.CAPTCHA_TEXT.test(document.body.innerText || '');
    }

    /** False when the page is not being painted (window minimized / fully covered). Maps does not render then. */
    function framesRunning() {
        return Promise.race([
            new Promise((r) => requestAnimationFrame(() => r(true))),
            sleep(CONFIG.FRAME_WAIT_MS).then(() => false)
        ]);
    }

    async function scrape(timeoutMs) {
        const started = Date.now();
        const deadline = started + timeoutMs;
        let nameSeenAt = 0;
        let last = {};

        while (Date.now() < deadline) {
            if (looksLikeCaptcha()) return { captcha: true };

            last = extractOnce();
            if (!last.nameEl && Date.now() - started > CONFIG.HIDDEN_CHECK_AFTER_MS && !(await framesRunning())) {
                return { hidden: true };
            }
            if (last.valid) {
                // A rating was found -> "OK", even when the listing is permanently closed
                // ("Closed domain" is only for closed listings without a rating).
                const notes = [];
                if (headerIsClosed(last.nameEl)) notes.push('permanently closed');
                if (last.method !== 'aria') notes.push(`read via ${last.method}`);
                return {
                    ok: true, status: 'OK', rating: last.rating, reviews: last.reviews,
                    name: last.name, finalUrl: location.href, note: notes.join('; ')
                };
            }
            if (last.nameEl) {
                if (!nameSeenAt) nameSeenAt = Date.now();
                // Panel has been up for a while, the header has no rating at all, and the page says so.
                const settled = Date.now() - nameSeenAt >= CONFIG.SETTLE_MS;
                if (settled && !last.partial && headerIsClosed(last.nameEl)) {
                    // Closed and no rating shown. Closed listings have no "Write a review" button,
                    // so without this check they would end up as "Selector not found".
                    return { ok: true, status: CONFIG.CLOSED_STATUS, rating: 0, reviews: 0, name: last.name, finalUrl: location.href, note: '' };
                }
                if (settled && !last.partial) {
                    const main = document.querySelector('div[role="main"]') || document.body;
                    const hasHistogram = [...main.querySelectorAll('[aria-label]')]
                        .some((e) => CONFIG.HISTOGRAM_LABEL.test(e.getAttribute('aria-label') || ''));
                    if (!hasHistogram && CONFIG.NO_REVIEWS_TEXT.test(main.textContent || '')) {
                        return { ok: true, status: 'No reviews', rating: 0, reviews: 0, name: last.name, finalUrl: location.href, note: '' };
                    }
                }
            }
            await sleep(CONFIG.POLL_MS);
        }

        // Timed out: say why as precisely as possible.
        if (last.nameEl) {
            const stars = [...document.querySelectorAll('[aria-label]')]
                .map((e) => e.getAttribute('aria-label')).filter((l) => CONFIG.STAR_LABEL.test(l)).slice(0, 3);
            return {
                ok: false, status: 'Selector not found', name: last.name, finalUrl: location.href,
                note: `header="${(last.headerText || '').slice(0, 160)}" partial=${JSON.stringify(last.partial || null)} starLabels=${JSON.stringify(stars)}`
            };
        }
        if (document.querySelector('div[role="feed"]')) {
            return { ok: false, status: 'Failed: link opened a results list, not one place', finalUrl: location.href };
        }
        return { ok: false, status: 'Failed: place panel not found', finalUrl: location.href, note: `title="${document.title.slice(0, 80)}"` };
    }

    // ======================= DOMAIN SEARCH MODE ==============================

    /** Website shown on an open listing ("" when it has none). */
    function placeWebsite() {
        const main = document.querySelector('div[role="main"]') || document;
        const a = main.querySelector(CONFIG.PLACE_WEBSITE_SELECTOR);
        return a ? a.href : '';
    }

    /** Each card in a results list: { url, name, website }. */
    function readFeedCards(feed) {
        const cards = [];
        for (const link of feed.querySelectorAll('a[href*="/maps/place/"]')) {
            // Widest ancestor that still holds only this one listing = the card.
            let card = link;
            for (let i = 0; i < 6 && card.parentElement && card.parentElement !== feed; i++) {
                if (card.parentElement.querySelectorAll('a[href*="/maps/place/"]').length > 1) break;
                card = card.parentElement;
            }
            const site = card.querySelector(CONFIG.CARD_WEBSITE_SELECTOR);
            cards.push({ url: link.href, name: link.getAttribute('aria-label') || '', website: site ? site.href : '' });
        }
        return cards;
    }

    /**
     * On a Maps search page: one listing ({kind:'place', website, ...scrape result}),
     * a results list ({kind:'feed', cards}) or nothing ({kind:'none'}).
     */
    async function domainLook(timeoutMs) {
        const started = Date.now();
        const deadline = started + timeoutMs;
        let nameSeenAt = 0;

        while (Date.now() < deadline) {
            if (looksLikeCaptcha()) return { captcha: true };

            const feed = document.querySelector('div[role="feed"]');
            if (feed && feed.querySelector('a[href*="/maps/place/"]')) {
                for (let i = 0; i < CONFIG.FEED_SCROLLS; i++) { // load a few more results
                    feed.scrollTop = feed.scrollHeight;
                    await sleep(CONFIG.FEED_SCROLL_WAIT_MS);
                }
                return { kind: 'feed', cards: readFeedCards(feed) };
            }

            const nameEl = location.pathname.includes('/maps/place/') ? findNameElement() : null;
            if (nameEl) {
                if (!nameSeenAt) nameSeenAt = Date.now();
                const website = placeWebsite();
                // Website link renders with the panel; give listings without one a moment before concluding.
                if (website || Date.now() - nameSeenAt >= CONFIG.SETTLE_MS) {
                    const res = await scrape(Math.max(3000, deadline - Date.now()));
                    if (res.captcha || res.hidden) return res;
                    return { kind: 'place', website: website || placeWebsite(), ...res };
                }
            } else if (Date.now() - started > CONFIG.HIDDEN_CHECK_AFTER_MS) {
                const main = document.querySelector('div[role="main"]') || document.body;
                if (CONFIG.NO_RESULTS_TEXT.test(main.innerText || '')) return { kind: 'none' };
                if (!(await framesRunning())) return { hidden: true };
            }
            await sleep(CONFIG.POLL_MS);
        }
        return { ok: false, status: 'Failed: search page did not load', note: `title="${document.title.slice(0, 80)}"` };
    }

    function clickConsent(choice) {
        const first = choice === 'accept' ? CONFIG.CONSENT_ACCEPT : CONFIG.CONSENT_REJECT;
        const second = choice === 'accept' ? CONFIG.CONSENT_REJECT : CONFIG.CONSENT_ACCEPT;
        const buttons = [...document.querySelectorAll('button, input[type="submit"], [role="button"]')];
        const label = (el) => (el.innerText || el.value || el.getAttribute('aria-label') || '').trim();
        const target = buttons.find((b) => first.test(label(b))) || buttons.find((b) => second.test(label(b)));
        if (target) target.click();
        return { clicked: !!target };
    }

    if (typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.onMessage) {
        chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
            if (!msg) return false;
            if (msg.type === 'GMB_SCRAPE') {
                scrape(msg.timeoutMs || 20000).then(sendResponse, (e) => sendResponse({ ok: false, status: `Failed: ${String(e.message || e).slice(0, 100)}` }));
                return true; // async response
            }
            if (msg.type === 'GMB_DOMAIN_LOOK') {
                domainLook(msg.timeoutMs || 20000).then(sendResponse, (e) => sendResponse({ ok: false, status: `Failed: ${String(e.message || e).slice(0, 100)}` }));
                return true;
            }
            if (msg.type === 'GMB_CONSENT') {
                sendResponse(clickConsent(msg.choice));
                return false;
            }
            return false;
        });
    }
})();
