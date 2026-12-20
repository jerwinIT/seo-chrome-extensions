/******************************************************************************
 * GMB Ratings Scraper — side panel
 *
 * Parses the pasted / uploaded CSV, sends commands to background.js, renders
 * progress from chrome.storage.local, and builds the two download files.
 * The panel holds no state of its own: close it any time.
 ******************************************************************************/

const STATE_KEY = 'gmbState';
const RECENT_ROWS = 40; // rows shown in the "Latest" table

// ============================ pure helpers ==================================

/** CSV / TSV parser: quoted fields, escaped quotes, commas and newlines inside quotes, BOM, blank lines. */
function parseDelimited(text) {
    text = String(text || '').replace(/^﻿/, '');
    const firstLine = text.split(/\r?\n/, 1)[0] || '';
    let delim = ',';
    if (!firstLine.includes(',')) {
        if (firstLine.includes('\t')) delim = '\t';       // pasted straight from the Airtable grid
        else if (firstLine.includes(';')) delim = ';';    // some regional CSV exports
    }
    const rows = [];
    let row = [], field = '', inQuotes = false;
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (inQuotes) {
            if (c === '"') {
                if (text[i + 1] === '"') { field += '"'; i++; } else inQuotes = false;
            } else field += c;
        } else if (c === '"' && field === '') {
            inQuotes = true;
        } else if (c === delim) {
            row.push(field); field = '';
        } else if (c === '\n') {
            row.push(field); rows.push(row); row = []; field = '';
        } else if (c !== '\r') {
            field += c;
        }
    }
    row.push(field);
    rows.push(row);
    return rows.map((r) => r.map((f) => f.trim())).filter((r) => r.some((f) => f !== ''));
}

/** "https://www.JoesPizza.com/menu?x=1" -> "joespizza.com" (same rule as background.js). */
function normDomain(s) {
    let v = String(s || '').trim();
    const wrapped = v.match(/^https?:\/\/[^/]*google\.[^/]+\/url\?(?:.*&)?q=([^&]+)/i);
    if (wrapped) { try { v = decodeURIComponent(wrapped[1]); } catch (e) { /* keep */ } }
    v = v.toLowerCase().replace(/^[a-z][a-z0-9+.-]*:\/\//, '');
    v = v.split(/[/?#]/)[0].replace(/:\d+$/, '').replace(/\.$/, '').replace(/^www\./, '');
    return v;
}
const isUrl = (s) => /^https?:\/\//i.test(s || '');
const isMapsLink = (s) => isUrl(s) && /(google\.[^/]+\/maps|maps\.google\.|goo\.gl\/)/i.test(s);
const looksLikeDomain = (s) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(normDomain(s)) && !/\s/.test(String(s).trim());

/**
 * Turn parsed rows into queue items. Two kinds of list:
 *   Record ID + GMB Maps URL  -> kind 'link'   (read rating from each link)
 *   Record ID + Domain/Website -> kind 'domain' (find the GMB whose website is that domain)
 * Finds the columns by header name, or by content if there is no header.
 */
function toQueue(table) {
    const out = { rows: [], skipped: 0, error: '', kind: '' };
    if (!table.length) { out.error = 'Nothing to load.'; return out; }

    let idCol = -1, valCol = -1, kind = '', start = 0;
    const hasHeader = !table[0].some((c) => isUrl(c) || looksLikeDomain(c));
    if (hasHeader) {
        const header = table[0].map((h) => h.toLowerCase());
        start = 1;
        idCol = header.findIndex((h) => /record\s*_?id/.test(h));
        valCol = header.findIndex((h) => /maps\s*url/.test(h));
        if (valCol >= 0) kind = 'link';
        else {
            valCol = header.findIndex((h) => /domain|website/.test(h));
            if (valCol >= 0) kind = 'domain';
            else {
                valCol = header.findIndex((h) => /url|link/.test(h));
                if (valCol >= 0) kind = isMapsLink((table[1] || [])[valCol]) ? 'link' : 'domain';
            }
        }
    }
    if (valCol < 0) { // no usable header: decide from the first data row
        const probe = table[start] || [];
        valCol = probe.findIndex(isMapsLink);
        if (valCol >= 0) kind = 'link';
        else {
            valCol = probe.findIndex((c) => (isUrl(c) || looksLikeDomain(c)) && !/^rec[a-z0-9]{14}$/i.test(c));
            if (valCol >= 0) kind = 'domain';
        }
    }
    if (valCol < 0) { out.error = 'No link or domain column found. Paste one domain or Maps link per line, optionally with a Record ID column.'; return out; }
    if (idCol < 0 && !hasHeader) {
        // No header: use another column only if it holds Airtable record IDs (recXXXXXXXXXXXXXX).
        const probe = table[start] || [];
        idCol = probe.findIndex((c, i) => i !== valCol && /^rec[a-z0-9]{14}$/i.test(c));
    }
    // Record ID is optional: a plain list of domains or links works; the CSV then has a blank Record ID.

    for (let i = start; i < table.length; i++) {
        const id = idCol >= 0 ? (table[i][idCol] || '') : '';
        const raw = table[i][valCol] || '';
        if (kind === 'link') {
            if (!isUrl(raw)) { out.skipped++; continue; }
            out.rows.push({ id, url: raw, kind });
        } else {
            const domain = normDomain(raw);
            if (!looksLikeDomain(domain)) { out.skipped++; continue; }
            out.rows.push({ id, url: domain, kind });
        }
    }
    out.kind = kind;
    out.hasIds = idCol >= 0;
    if (!out.rows.length) out.error = `No valid ${kind === 'domain' ? 'domains' : 'links'} found.`;
    return out;
}

function csvCell(v) {
    const s = v === null || v === undefined ? '' : String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

function toCsv(header, rows) {
    return '﻿' + [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

const CLOSED_STATUS = 'Closed domain'; // must match content.js and background.js
const DONE_STATUSES = ['OK', 'No reviews', CLOSED_STATUS, 'Found', 'No GMB found'];
const isDone = (r) => DONE_STATUSES.includes(r.status);
const isDomainList = (rows) => rows.length > 0 && rows[0].kind === 'domain';
const fmtRating = (v) => Number(v).toFixed(1);
const fmtCount = (v) => String(Math.trunc(Number(v)));

function rowStatusText(r) {
    if (r.status === 'failed') return r.statusText || 'Failed';
    if (r.status === 'pending') return r.statusText ? `Not finished (last try: ${r.statusText})` : 'Not checked yet';
    return r.status;
}

/**
 * Domain lists: one CSV line per GMB found (rare, but a domain can have several listings).
 * "No GMB found", failed and unchecked domains get one line with blank link / rating / reviews.
 */
function domainLines(r, withNote) {
    // Rootsearch / Namesearch: 'Yes' / 'No' once the domain is checked, blank while failed or unchecked.
    const root = isDone(r) ? (r.rootFound || '') : '';
    const byName = isDone(r) ? (r.nameFound || '') : '';
    const base = (url, rating, reviews, status, name, note) =>
        withNote ? [r.id, r.url, url, rating, reviews, status, root, byName, r.checkedAt, name, note]
                 : [r.id, r.url, url, rating, reviews, status, root, byName, r.checkedAt, name];
    if (r.status === 'Found' && r.matches && r.matches.length) {
        const multi = r.matches.length > 1 ? `${r.matches.length} listings use this domain` : '';
        return r.matches.map((m) => base(m.url, fmtRating(m.rating), fmtCount(m.reviews), m.status, m.name, [m.note, multi].filter(Boolean).join('; ')));
    }
    return [base('', '', '', rowStatusText(r), r.name || '', r.note || '')];
}
const DOMAIN_HEADER = ['Record ID', 'Domain', 'GMB Maps URL', 'GMB Ratings', 'GMB Reviews', 'GMB Status', 'GMB (Rootsearch)', 'GMB (Namesearch)', 'GMB Last Checked', 'Resolved Place Name'];

/** Main file: only finished rows (OK / No reviews / Closed domain). Dot decimal, no thousands separators. */
function buildResultsCsv(rows) {
    const done = rows.filter(isDone);
    if (isDomainList(rows)) {
        return toCsv(DOMAIN_HEADER, [...done].sort((a, b) => a.n - b.n).flatMap((r) => domainLines(r, false)));
    }
    return toCsv(
        ['Record ID', 'GMB Ratings', 'GMB Reviews', 'GMB Status', 'GMB Last Checked', 'Resolved Place Name', 'GMB Maps URL'],
        done.map((r) => [r.id, Number(r.rating).toFixed(1), String(Math.trunc(r.reviews)), r.status, r.checkedAt, r.name, r.url])
    );
}

/** Every row, in the same order as the CSV you loaded. Failed / unchecked rows have blank rating and reviews. */
function buildAllCsv(rows) {
    const ordered = [...rows].sort((a, b) => a.n - b.n);
    if (isDomainList(rows)) {
        return toCsv([...DOMAIN_HEADER, 'Debug Note'], ordered.flatMap((r) => domainLines(r, true)));
    }
    return toCsv(
        ['Record ID', 'GMB Ratings', 'GMB Reviews', 'GMB Status', 'GMB Last Checked', 'Resolved Place Name', 'GMB Maps URL', 'Debug Note'],
        ordered.map((r) => {
            const done = isDone(r);
            let status = r.status;
            if (r.status === 'failed') status = r.statusText || 'Failed';
            else if (r.status === 'pending') status = r.statusText ? `Not finished (last try: ${r.statusText})` : 'Not checked yet';
            return [
                r.id,
                done ? Number(r.rating).toFixed(1) : '',
                done ? String(Math.trunc(r.reviews)) : '',
                status, r.checkedAt, r.name, r.url, r.note
            ];
        })
    );
}

function buildFailuresCsv(rows) {
    const bad = rows.filter((r) => r.status === 'failed');
    if (isDomainList(rows)) {
        return toCsv(
            ['Record ID', 'Domain', 'GMB Status', 'Attempts', 'GMB Last Checked', 'Debug Note'],
            bad.map((r) => [r.id, r.url, r.statusText, r.attempts, r.checkedAt, r.note])
        );
    }
    return toCsv(
        ['Record ID', 'GMB Maps URL', 'GMB Status', 'Attempts', 'GMB Last Checked', 'Resolved Place Name', 'Resolved URL', 'Debug Note'],
        bad.map((r) => [r.id, r.url, r.statusText, r.attempts, r.checkedAt, r.name, r.finalUrl, r.note])
    );
}

function countRows(rows) {
    const c = { total: rows.length, ok: 0, failed: 0, pending: 0 };
    for (const r of rows) {
        if (isDone(r)) c.ok++;
        else if (r.status === 'failed') c.failed++;
        else c.pending++;
    }
    c.processed = c.ok + c.failed;
    return c;
}

// ================================= UI =======================================

document.addEventListener('DOMContentLoaded', () => {
    const $ = (id) => document.getElementById(id);
    const send = (msg) => chrome.runtime.sendMessage(msg);
    let state = { rows: [], run: 'idle', config: {}, message: '' };

    const RUN_LABEL = {
        idle: 'Ready.', running: 'Running…', paused: 'Paused.', stopped: 'Stopped.',
        captcha: 'Waiting for you to solve a CAPTCHA.', done: 'Finished.'
    };

    function render() {
        const c = countRows(state.rows);
        $('cTotal').textContent = c.total;
        $('cProcessed').textContent = c.processed;
        $('cOk').textContent = c.ok;
        $('cFailed').textContent = c.failed;
        $('cPending').textContent = c.pending;
        $('barFill').style.width = c.total ? `${Math.round((c.processed / c.total) * 100)}%` : '0';
        $('runState').textContent = RUN_LABEL[state.run] || state.run;

        const banner = $('banner');
        banner.className = state.run === 'captcha' ? 'captcha' : (state.message ? 'info' : '');
        banner.textContent = state.message || '';

        const running = state.run === 'running' || state.run === 'captcha';
        $('startBtn').textContent = c.processed > 0 && c.pending > 0 ? 'Resume' : 'Start';
        $('startBtn').disabled = running || c.pending === 0;
        $('pauseBtn').disabled = state.run !== 'running';
        $('stopBtn').disabled = !running;
        $('retryBtn').disabled = running || c.failed === 0;
        $('clearBtn').disabled = c.total === 0;
        $('dlOk').disabled = c.ok === 0;
        $('dlFail').disabled = c.failed === 0;
        $('dlAll').disabled = c.total === 0;

        // Settings (do not overwrite the field being edited)
        for (const key of ['tabCount', 'minDelaySec', 'maxDelaySec', 'pageTimeoutSec', 'maxRetries', 'consentChoice']) {
            if (document.activeElement !== $(key) && state.config[key] !== undefined) $(key).value = state.config[key];
        }

        // Latest results, newest first
        const recent = state.rows.filter((r) => r.checkedAt).sort((a, b) => (a.checkedAt < b.checkedAt ? 1 : -1)).slice(0, RECENT_ROWS);
        const body = $('recent');
        body.textContent = '';
        for (const r of recent) {
            const tr = document.createElement('tr');
            const done = isDone(r);
            let cells;
            if (r.kind === 'domain') {
                const m = r.status === 'Found' && r.matches && r.matches[0];
                const searches = done && r.rootFound ? ` · Root: ${r.rootFound}, Name: ${r.nameFound}` : '';
                cells = [
                    m ? `${m.name} (${r.url})` : r.url,
                    m ? fmtRating(m.rating) : '',
                    m ? fmtCount(m.reviews) : '',
                    r.status === 'pending' ? `Retrying: ${r.statusText}`
                        : m ? (r.matches.length > 1 ? `${m.status} (+${r.matches.length - 1} more)` : m.status)
                        : (r.statusText || r.status)
                ];
                cells[3] += searches;
            } else {
                cells = [
                    r.name || r.url,
                    done ? fmtRating(r.rating) : '',
                    done ? String(r.reviews) : '',
                    r.status === 'pending' ? `Retrying: ${r.statusText}` : (r.statusText || r.status)
                ];
            }
            cells.forEach((text, i) => {
                const td = document.createElement('td');
                td.textContent = text;
                if (i === 1 || i === 2) td.className = 'num';
                if (i === 3) td.className = done ? 'ok' : (r.status === 'failed' ? 'bad' : 'warn');
                tr.appendChild(td);
            });
            body.appendChild(tr);
        }
    }

    async function refresh() {
        const got = await chrome.storage.local.get(STATE_KEY);
        if (got[STATE_KEY]) state = { ...state, ...got[STATE_KEY] };
        render();
    }
    chrome.storage.onChanged.addListener((changes, area) => {
        if (area === 'local' && changes[STATE_KEY]) { state = { ...state, ...changes[STATE_KEY].newValue }; render(); }
    });

    // ---- loading a list ----
    async function loadText(text) {
        const q = toQueue(parseDelimited(text));
        if (q.error) { $('loadMsg').textContent = q.error; return; }
        const c = countRows(state.rows);
        if (c.total && !confirm(`Replace the current list (${c.processed} of ${c.total} processed)? Download your results first if you need them.`)) return;
        await send({ cmd: 'load', rows: q.rows });
        const what = q.kind === 'domain' ? 'domains (find GMB by domain)' : 'Maps links';
        $('loadMsg').textContent = `Loaded ${q.rows.length} ${what}${q.skipped ? `, skipped ${q.skipped} rows without a valid ${q.kind === 'domain' ? 'domain' : 'link'}` : ''}` +
            `${q.hasIds ? '' : ' (no Record ID column, so the CSV will have a blank Record ID)'}.`;
        $('paste').value = '';
    }
    $('loadBtn').addEventListener('click', () => loadText($('paste').value));
    $('fileBtn').addEventListener('click', () => $('file').click());
    $('file').addEventListener('change', async (e) => {
        const f = e.target.files[0];
        if (f) await loadText(await f.text());
        e.target.value = '';
    });

    // ---- queue controls ----
    $('mapsBtn').addEventListener('click', () => chrome.tabs.create({ url: 'https://www.google.com/maps?hl=en', active: true }));
    $('startBtn').addEventListener('click', () => send({ cmd: 'start' }));
    $('pauseBtn').addEventListener('click', () => send({ cmd: 'pause' }));
    $('stopBtn').addEventListener('click', () => send({ cmd: 'stop' }));
    $('retryBtn').addEventListener('click', () => send({ cmd: 'retryFailed' }));
    $('clearBtn').addEventListener('click', () => {
        if (confirm('Remove the list and all results?')) send({ cmd: 'clear' });
    });

    // ---- settings ----
    for (const key of ['minDelaySec', 'maxDelaySec', 'pageTimeoutSec', 'maxRetries']) {
        $(key).addEventListener('change', () => {
            const v = Number($(key).value);
            if (Number.isFinite(v) && v >= 0) send({ cmd: 'config', config: { [key]: v } });
        });
    }
    $('tabCount').addEventListener('change', () => send({ cmd: 'config', config: { tabCount: Number($('tabCount').value) } }));
    $('consentChoice').addEventListener('change', () => send({ cmd: 'config', config: { consentChoice: $('consentChoice').value } }));

    // ---- downloads ----
    function download(filename, csv) {
        const url = URL.createObjectURL(new Blob([csv], { type: 'text/csv;charset=utf-8' }));
        chrome.downloads.download({ url, filename, saveAs: false }, () => setTimeout(() => URL.revokeObjectURL(url), 10000));
    }
    const stamp = () => new Date().toISOString().slice(0, 10);
    $('dlOk').addEventListener('click', () => download(`gmb-results-${stamp()}.csv`, buildResultsCsv(state.rows)));
    $('dlFail').addEventListener('click', () => download(`gmb-failures-${stamp()}.csv`, buildFailuresCsv(state.rows)));
    $('dlAll').addEventListener('click', () => download(`gmb-all-${stamp()}.csv`, buildAllCsv(state.rows)));

    refresh();
});
