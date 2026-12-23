// Runs in the Ahrefs page's own JavaScript world (not the extension's).
// Records every file this tab creates for download (Blob URLs, data: links, download links), with a
// summary of its contents (header, columns, row count, target hosts, SHA-256). The extension uses it to
//  - match each download to the exact tab that made it (no mix-ups between parallel tabs), and
//  - check the file (right type, all columns, right domain, not empty) before calling it Done.
(() => {
  if (window.__swarmHook) return;
  window.__swarmHook = true;
  const recs = (window.__swarmExports = []);
  let seq = 0;

  const decode = (buf) => {
    const b = new Uint8Array(buf, 0, Math.min(3, buf.byteLength));
    const enc = b[0] === 0xff && b[1] === 0xfe ? "utf-16le" : b[0] === 0xfe && b[1] === 0xff ? "utf-16be" : "utf-8";
    return new TextDecoder(enc).decode(buf); // strips the BOM
  };

  // Proper CSV/TSV parser (quoted fields, "" escapes, newlines inside quotes).
  function parse(text, d, maxRows) {
    const rows = [];
    let row = [], cur = "", q = false;
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      if (q) {
        if (c === '"') { if (text[i + 1] === '"') { cur += '"'; i++; } else q = false; }
        else cur += c;
        continue;
      }
      if (c === '"' && cur === "") { q = true; continue; }
      if (c === d) { row.push(cur); cur = ""; continue; }
      if (c === "\n" || c === "\r") {
        if (c === "\r" && text[i + 1] === "\n") i++;
        row.push(cur); cur = "";
        if (row.length > 1 || row[0].trim() !== "") rows.push(row);
        row = [];
        if (rows.length > maxRows) break;
        continue;
      }
      cur += c;
    }
    if (cur !== "" || row.length) { row.push(cur); if (row.length > 1 || row[0].trim() !== "") rows.push(row); }
    return rows;
  }

  async function summarize(rec, blob) {
    try {
      const buf = await blob.arrayBuffer();
      rec.size = buf.byteLength;
      const h = await crypto.subtle.digest("SHA-256", buf);
      rec.hash = [...new Uint8Array(h)].map((x) => x.toString(16).padStart(2, "0")).join("");
      if (/^(image|video|audio|font)\//.test(blob.type)) return;
      const text = decode(buf);
      const firstLine = text.split(/\r?\n/, 1)[0] || "";
      const d = firstLine.includes("\t") ? "\t" : ",";
      const rows = parse(text, d, 200000);
      rec.rows = Math.max(0, rows.length - 1);
      if (!rows.length) return;
      rec.columns = rows[0].map((c) => c.trim());
      rec.firstCol = rows.slice(1).slice(-60).map((r) => (r[0] || "").trim()); // e.g. dates: daily vs weekly
      // Dated rows (Overview CSV): which columns never have a value, and the newest date.
      // Used to tell a complete file from one exported while part of the page hadn't loaded.
      const dated = rows.slice(1).filter((r) => /^\d{4}-\d{2}-\d{2}$/.test((r[0] || "").trim()));
      if (dated.length) {
        rec.dated = dated.length;
        rec.lastDate = dated.map((r) => r[0].trim()).sort().pop();
        rec.emptyCols = rec.columns.slice(1).filter((_, i) => dated.every((r) => !(r[i + 1] || "").trim()));
      }
      const ti = rec.columns.findIndex((c) => /^target url$/i.test(c));
      if (ti >= 0) {
        const hosts = new Map();
        for (let i = 1; i < rows.length; i++) {
          const v = (rows[i][ti] || "").trim();
          let host;
          try { host = new URL(v).hostname.toLowerCase(); } catch (_) { host = v.toLowerCase().replace(/^https?:\/\//, "").split("/")[0]; }
          hosts.set(host, (hosts.get(host) || 0) + 1);
          if (hosts.size > 100) break;
        }
        rec.targetHosts = [...hosts.entries()];
      }
    } catch (e) { rec.error = String(e && e.message || e); }
    finally { rec.ready = true; }
  }

  const add = (url, blobOrNull, fetchAny) => {
    if (recs.some((r) => r.url === url)) return;
    const rec = { id: ++seq, t: Date.now(), url, ready: false };
    recs.push(rec);
    if (recs.length > 60) recs.splice(0, recs.length - 60);
    if (blobOrNull) summarize(rec, blobOrNull);
    else if (fetchAny || /^(blob|data):/.test(url)) fetch(url, { credentials: "include" }).then((r) => r.blob()).then((b) => summarize(rec, b)).catch(() => { rec.ready = true; });
    else rec.ready = true; // a normal https download link: can be matched, not checked
  };

  window.__swarmAdd = (url) => add(url, null, true);

  // 1) Files built in the page (the usual way CSV exports are made)
  const origCreate = URL.createObjectURL;
  URL.createObjectURL = function (obj) {
    const url = origCreate.apply(this, arguments);
    try { if (obj instanceof Blob && !/^(image|video|audio|font)\//.test(obj.type)) add(url, obj); } catch (_) {}
    return url;
  };

  // 2) Download links clicked by the page (data:, blob: made elsewhere, or a server link)
  const fromAnchor = (a) => {
    try { if (a && a.href && a.hasAttribute("download")) add(a.href, null); } catch (_) {}
  };
  const origClick = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () { fromAnchor(this); return origClick.apply(this, arguments); };
  document.addEventListener("click", (e) => fromAnchor(e.target && e.target.closest && e.target.closest("a[download]")), true);
})();
