// Runs on Google search result pages (and Google's /sorry/ CAPTCHA page).
// 1) CAPTCHA guard: if the page is a CAPTCHA / "unusual traffic" block, tell
//    the background worker so it can stop the batch. This only checks whether
//    a CAPTCHA is present; it never reads or extracts results, and the
//    background worker ignores reports from tabs this extension didn't open.
// 2) Highlighter (gated behind the popup toggle): visually highlights the
//    domain text on the page, like the browser's own Ctrl+F.

(function () {
  const STORAGE_KEY = "bulkDomainSearchState";
  const HIGHLIGHT_CLASS = "bds-domain-highlight";

  function getDomainFromHash() {
    const hash = window.location.hash || "";
    const match = hash.match(/(?:^#|&)bds=([^&]+)/);
    return match ? decodeURIComponent(match[1]) : null;
  }

  function escapeRegex(str) {
    return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function highlightTextNode(node, regex) {
    const text = node.nodeValue;
    regex.lastIndex = 0;
    if (!regex.test(text)) return;
    regex.lastIndex = 0;

    const frag = document.createDocumentFragment();
    let lastIndex = 0;
    let m;
    while ((m = regex.exec(text))) {
      if (m.index > lastIndex) {
        frag.appendChild(document.createTextNode(text.slice(lastIndex, m.index)));
      }
      const mark = document.createElement("mark");
      mark.className = HIGHLIGHT_CLASS;
      mark.textContent = m[0];
      mark.style.background = "#ffe066";
      mark.style.color = "#1c222b";
      mark.style.padding = "0 1px";
      mark.style.borderRadius = "0";
      frag.appendChild(mark);
      lastIndex = m.index + m[0].length;
      if (m[0].length === 0) regex.lastIndex++;
    }
    if (lastIndex < text.length) {
      frag.appendChild(document.createTextNode(text.slice(lastIndex)));
    }
    node.parentNode.replaceChild(frag, node);
  }

  function collectTextNodes(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(n) {
        const parent = n.parentNode;
        if (!parent) return NodeFilter.FILTER_REJECT;
        const tag = parent.nodeName;
        if (["SCRIPT", "STYLE", "NOSCRIPT", "TEXTAREA", "INPUT", "MARK"].includes(tag)) {
          return NodeFilter.FILTER_REJECT;
        }
        if (parent.closest && parent.closest("." + HIGHLIGHT_CLASS)) {
          return NodeFilter.FILTER_REJECT;
        }
        if (!n.nodeValue || !n.nodeValue.trim()) return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    });
    const nodes = [];
    let current;
    while ((current = walker.nextNode())) nodes.push(current);
    return nodes;
  }

  function run(domain) {
    const regex = new RegExp(escapeRegex(domain), "gi");
    try {
      collectTextNodes(document.body).forEach((node) => highlightTextNode(node, regex));
    } catch (e) {
      // Non-fatal — leave the page as-is if anything goes wrong.
    }
  }

  // ---------- CAPTCHA guard (always on) ----------
  function looksLikeCaptcha() {
    if (location.pathname.startsWith("/sorry/")) return true;
    return !!document.querySelector(
      'iframe[src*="recaptcha"], #captcha-form, form[action*="/sorry/"], div.g-recaptcha'
    );
  }

  let captchaReported = false;
  function checkCaptcha() {
    if (captchaReported || !looksLikeCaptcha()) return;
    captchaReported = true;
    try {
      chrome.runtime.sendMessage({ type: "CAPTCHA_DETECTED", url: location.href });
    } catch (e) {
      // Extension context may be gone (e.g. reloaded) — non-fatal.
    }
  }

  checkCaptcha();
  [1000, 3000, 6000].forEach((ms) => setTimeout(checkCaptcha, ms));

  // The /sorry/ page is only a CAPTCHA page — nothing to highlight.
  if (location.pathname.startsWith("/sorry/")) return;

  // ---------- Highlighter ----------
  const domain = getDomainFromHash();
  if (!domain) return;

  chrome.storage.local.get([STORAGE_KEY], (result) => {
    const state = result[STORAGE_KEY];
    if (!state || !state.highlighterEnabled) return;

    const start = () => setTimeout(() => run(domain), 300);
    if (document.readyState === "complete" || document.readyState === "interactive") {
      start();
    } else {
      window.addEventListener("DOMContentLoaded", start);
    }

    // Google sometimes hydrates parts of the results after initial load;
    // catch that without running forever.
    let debounceTimer = null;
    const observer = new MutationObserver(() => {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(() => run(domain), 400);
    });
    observer.observe(document.body, { childList: true, subtree: true });
    setTimeout(() => observer.disconnect(), 8000);
  });
})();
