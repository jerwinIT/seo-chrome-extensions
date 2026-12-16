# Bulk Domain Search

A Chrome extension (Manifest V3) for working through large domain lists with Google search — in batches, with progress saved between sessions.

## Install (load unpacked)

1. Unzip this folder somewhere permanent (don't delete it after installing — Chrome loads the extension from these files).
2. Open `chrome://extensions` in Chrome.
3. Turn on **Developer mode** (top right).
4. Click **Load unpacked** and select the `bulk-domain-search` folder.
5. Pin the extension from the puzzle-piece icon in the toolbar for quick access.

## How to use it

1. Click the extension icon to open the panel.
2. Paste your domains into the text box — one per line, or separated by commas/spaces. `https://`, `www.`, and paths are stripped automatically, and duplicates are removed.
3. Click **Add to list**. You can paste more domains later and they'll be merged in without disturbing your progress.
4. Pick a search mode:
   - **Name** — searches the domain without its TLD (`example.com` → `example`)
   - **Root** — searches the full domain (`example.com`)
   - **Site** — searches `site:example.com`
5. Pick a batch size (5, 10, 15, or 20) and, if you want, a **delay between tabs** (in seconds) so the tabs open one at a time with a pause instead of all at once.
6. Turn on **Enable highlighter** if you want the domain itself highlighted in yellow directly on every Google results page this extension opens — the same idea as pressing Ctrl+F for it, just automatic. It only highlights matching text that's already visible on the page; it doesn't read, extract, or evaluate anything about the results.
7. Click **Open next batch** — it opens that many Google search tabs (spaced out by your delay, if set) and advances that mode's progress bar. While it's working, the button shows "Opening…" and a **Stop** button appears if you want to cancel partway through. A background task does the actual opening, so the batch keeps running even if the popup closes.
8. Once a batch finishes opening, the popup automatically pops back up so you can see the result — you don't have to click the toolbar icon yourself. (It only does this once per finished batch, not every time you switch tabs — see the note below.)
9. Between batches, once you've opened at least one and there's more of the list left, an amber reminder appears above **Open next batch**: check your last batch of tabs for a CAPTCHA before continuing, and slow things down (bigger delay, smaller batch) if you see one.
10. Progress for Name, Root, and Site is tracked separately, so you can run all three passes over the same list independently. Progress is saved automatically (`chrome.storage.local`), so closing the popup or restarting Chrome picks up right where you left off.
11. **Reset progress** clears the three progress counters but keeps your domain list. **Clear domains** wipes everything. Both are disabled while a batch is running — click **Stop** first.

### Why the popup doesn't reopen on every tab switch

Chrome deliberately restricts extensions from popping their UI open every time you switch tabs — allowed without limit, that pattern is exactly how hostile extensions hijack your browsing. So instead the popup auto-opens once, right when a batch finishes, and stays out of your way while you're clicking through the individual result tabs.

### CAPTCHA auto-stop

If Google redirects one of the tabs this extension opened to its CAPTCHA / "unusual traffic" page (or shows a reCAPTCHA on the results page), the running batch stops immediately, the popup opens with a red warning, and **Open next batch** stays locked until you click **I've handled it — dismiss**. Detection only checks whether a CAPTCHA is present (the `/sorry/` page or a reCAPTCHA element); it doesn't read or extract search results, and it ignores tabs the extension didn't open. Note that progress counts tabs *opened*, so the tab(s) that hit the CAPTCHA are counted — re-check them, and use **Reset progress** or a larger delay/smaller batch as needed.

Rankings, HTTPS status, and indexed-page counts are still not read or evaluated. The highlighter just visually marks text that's already on the page, like Ctrl+F.

### About the Google permission

Turning on the highlighter adds a small script (`content.js`) that runs only on `https://www.google.com/search*` pages this extension opens, to do the highlighting described above. Chrome will show a permission for "your data on google.com" because of this — the script only touches the page's own visible text to add `<mark>` highlights and never sends anything anywhere.

## What it does and doesn't do

- It only builds a normal `https://www.google.com/search?q=...` URL and opens it in a new tab — the same as typing a search into the address bar. The per-tab delay just paces how quickly those normal tabs open.
- It does not read, scrape, or parse Google's results, does not automate clicking or scrolling through results, and does not attempt to bypass CAPTCHAs or rate limits — it stops when it sees one. Reviewing each batch of results is up to you.
- The only permission requested is `storage`, used to save your domain list and progress locally on your machine. Nothing is sent anywhere else.
