# GMB Ratings Scraper (Chrome extension)

Reads a list of Google Maps links, loads each one in a hidden background tab, reads the rating and review count from the page's data, and gives you a CSV to import into Airtable. No Google API key and no cost.

Be aware: automated reading of Google Maps is against Google's terms of service. At a few hundred links with the built-in delays the practical risk is CAPTCHAs, not more, but it is your call. The page layout can also change at any time, which is why failures are reported instead of guessed.

## Files

| File | Job |
|---|---|
| `manifest.json` | Permissions and wiring (Manifest V3) |
| `background.js` | The queue: opens tabs, waits, retries, saves progress |
| `content.js` | Reads the rating, review count and name from the Maps page |
| `sidepanel.html` / `sidepanel.js` | The panel: load list, start/pause/stop, progress, downloads |

## Install (load unpacked)

1. Open `chrome://extensions` in Chrome.
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose this `gmb-scraper-extension` folder.
4. Pin the extension (puzzle icon in the toolbar > pin), then click its icon. The panel opens at the side of the window.

After editing any file, click the reload arrow on the extension's card in `chrome://extensions`.

## Use

### 1. Export from Airtable

1. Add a formula field named `Record ID` with the formula `RECORD_ID()`.
2. In your view, hide every field except `Record ID` and `GMB Maps URL` (optional, but keeps the file small).
3. View menu > **Download CSV**.

### 2. Run the extension

1. Click **Upload CSV…** and pick the file, or paste its contents into the box and click **Load list**. Copy and paste straight from the Airtable grid also works.
2. Click **Start**. One background tab opens in a collapsed tab group called **GMB scraper** and each link loads in it one at a time, with a random 3 to 7 second wait in between. It never takes focus, so you can keep working in other tabs. Roughly 8 to 12 seconds per link, so 500 links takes about 1.5 hours with one tab.
   - **Faster: parallel tabs.** Under **Settings > Parallel tabs** pick 2 to 5. Each tab takes the next link from the same list at the same time, so 5 tabs finish roughly 5 times faster. The tabs start a moment apart, share the same collapsed group, and a link that appears twice is only visited once. The delays count per tab, so more tabs means more traffic to Google and CAPTCHAs sooner: start with 2 or 3. A change applies the next time you press Start or Resume.
3. **Leave the "GMB scraper" tab alone.** It does not need to be visible: Google Maps does not draw a listing in a hidden tab, so the extension reads the listing's data (name, rating, review count, website, closed status) that Maps loads into the page anyway. If you close the tab, the next link opens a new one. Closing the panel does not stop the run. The only time a tab comes to the front is a CAPTCHA, which needs you. With several tabs, only one CAPTCHA is shown at a time and the other tabs pause; once you solve it they reload their link and carry on.
   - **Open Google Maps** (top of the panel) opens Maps in a normal tab, for example to sign in, accept Google's cookie page once, or check a listing by hand.
4. **Pause** finishes the current link and waits. **Stop** drops the current link (it stays in the queue). **Resume** continues. Progress survives closing Chrome: reopen the panel and press Resume.
5. When it finishes, click **Download results.csv** and, if there are any, **Download failures.csv**.

### 3. Import into Airtable

1. Add these fields if they are missing: `GMB Status` (single line text), `GMB Last Checked` (date, include time on).
2. Add the **CSV import** extension (Extensions > Add an extension > CSV import) and drop in `gmb-results-YYYY-MM-DD.csv`.
3. Turn on **Merge with existing records** and choose `Record ID` as the merge field.
4. Map `GMB Ratings`, `GMB Reviews`, `GMB Status`, `GMB Last Checked`. Leave `Resolved Place Name` and `GMB Maps URL` unmapped (they are there for you to check).
5. Turn off anything that would create new records for rows that do not match, then import.

If `Record ID` cannot be picked as the merge field in your version of the import tool, merge on `GMB Maps URL` instead; that column is included in the file for this reason. It only works if every URL is unique in the table.

### 4. Test first

1. Export 5 records only, run them, and open `results.csv`.
2. Compare the rating, review count and `Resolved Place Name` with the live listings.
3. Import those 5 and confirm the right rows changed and no new rows appeared.
4. Then run the full list.

## Output

`gmb-results-*.csv` (only rows that worked):

`Record ID, GMB Ratings, GMB Reviews, GMB Status, GMB Last Checked, Resolved Place Name, GMB Maps URL`

- Ratings use a dot decimal (`4.5`), reviews are plain integers (`1152`).
- `GMB Status` is one of:
  - `OK`: rating and reviews read. This includes permanently closed businesses that still show a rating (the `Debug Note` in the "all" file says "permanently closed").
  - `No reviews`: open business with no reviews yet. Rating 0, reviews 0.
  - `Closed domain`: Google marks the business "Permanently closed" and shows no rating. Rating 0, reviews 0.

`gmb-all-*.csv` (**Download all (original order)**): every row, failed and unchecked ones included, in exactly the order of the list you loaded. Same columns as results plus `Debug Note`. Failed rows have blank `GMB Ratings` / `GMB Reviews` and the failure reason in `GMB Status`. Use it for review or to paste back next to your sheet. If you import it into Airtable, do not map the ratings and reviews columns for failed rows, or those cells will be cleared; `results.csv` is the safe file to import.
- `GMB Last Checked` is an ISO timestamp.

`gmb-failures-*.csv` (everything that failed after 2 retries):

`Record ID, GMB Maps URL, GMB Status, Attempts, GMB Last Checked, Resolved Place Name, Resolved URL, Debug Note`

Fix the links, then load that file back into the extension (it has the two columns needed) or press **Retry failed**.

## Find GMB by domain

The same extension can start from website domains instead of Maps links.

**Input:** a CSV with `Record ID` and `Domain` (or `Website`) columns. Values like `joespizza.com`, `www.joespizza.com` or `https://joespizza.com/menu` all work. Load it the same way; the panel says "Loaded N domains (find GMB by domain)".

**What it does for each domain:**

1. Runs two Google Maps searches for every domain: the **Rootsearch** for the full domain (`elmntlounge.com`), and the **Namesearch** for the name part of the domain (`elmntlounge`; hyphens become spaces, so `best-plumber.com` searches `best plumber`). Listings found by either search are combined, and the `GMB (Rootsearch)` and `GMB (Namesearch)` columns say `Yes` or `No` for whether the GMB turned up in each one. A domain with no separate name part gets the same answer in both columns.
2. In each search: if Google opens one listing, reads that listing's **Website**. If Google shows a results list, reads the Website button on each result (the first ones, after scrolling the list twice) and opens every result whose website matches (up to 5).
3. A listing counts only if its website is **exactly** your domain. Ignored: `http`/`https`, `www.`, capital letters, and anything after the domain (`/menu`, `?utm=...`). Not ignored: a different subdomain (`shop.joespizza.com`) or ending (`joespizza.co.uk`). A matching business name with a different website, or no website, is not a match.

**Output** (results, all, failures files, one line per listing found):

`Record ID, Domain, GMB Maps URL, GMB Ratings, GMB Reviews, GMB Status, GMB (Rootsearch), GMB (Namesearch), GMB Last Checked, Resolved Place Name`

`GMB (Rootsearch)` / `GMB (Namesearch)` are `Yes` or `No` for every checked domain, including `No GMB found` rows (`No` / `No`). They are blank only for failed or unchecked domains.

| GMB Status | GMB Maps URL | Ratings / Reviews |
|---|---|---|
| `OK` (open, or permanently closed but still rated) | the listing | real values |
| `No reviews` | the listing | 0.0 / 0 |
| `Closed domain` (permanently closed, no rating) | the listing | 0.0 / 0 |
| `No GMB found` | blank | blank |

`GMB Maps URL` is the listing's permanent link, `https://maps.google.com/?cid=...`. Import it into your existing `GMB Maps URL` field (merge on `Record ID`); the link-list mode can then refresh those records later.

If a domain has several listings (rare), each gets its own line with the same Record ID, and Airtable keeps only one of them on import. The `Debug Note` in the "all" file says "N listings use this domain" so you can spot them.

`No GMB found` rows are in `results.csv` too, with blank link and ratings. Importing them writes `No GMB found` to `GMB Status` and clears those three fields on that record, which is what you want if they were empty. Remove those lines first if some records already had a link you want to keep.

**Limits:**

- About 35 to 65 seconds per domain (both searches plus each matching listing). Use parallel tabs to speed this up.
- Results lists follow the map area Google picks, usually near your location. For a chain with many branches, only branches in that area are found.
- A business whose Google profile has no website, or a different one, comes back `No GMB found` even if it has a profile.

## Troubleshooting

| What you see | Cause and fix |
|---|---|
| Red banner, a Google "unusual traffic" tab comes to the front | CAPTCHA. Solve it in that tab; the queue continues by itself. If it keeps happening, raise the delays in Settings (for example 8 to 15 s) and run smaller batches. |
| `Selector not found` on a few rows | The place page opened, but the header next to the name had no rating and the page gave no sign of "no reviews". Common causes: a closed business (now reported as `Closed domain`), or a listing that is not a business, such as a bus stop, landmark or address, which never has ratings. Open the link to check. |
| `Selector not found` on most rows | Google changed the page layout. Open `content.js` and adjust the `CONFIG` block at the top: `NAME_SELECTORS`, `STAR_LABEL`, `REVIEWS_LABEL`, `HEADER_LEVELS`. The `Debug Note` column in failures.csv shows the header text and aria-labels the page actually had. |
| `Selector not found` on every row and Chrome is not in English | The aria-label patterns expect "stars" and "reviews". Set Chrome's language to English (Settings > Languages), or translate the two patterns in `content.js`. |
| `Failed: consent page` | The cookie page was in a language the script does not recognise. Open any Google Maps link by hand once and answer the cookie prompt, then retry. Or add your language's button text to `CONSENT_REJECT` / `CONSENT_ACCEPT` in `content.js`. |
| `Failed: redirect failed` | The short link is dead or mistyped. Open it by hand to confirm. |
| `Failed: place data not found in page` | The page loaded but held no listing data (a removed listing or a changed page layout). Open the link with **Open Google Maps** to check it, then press **Retry failed**. |
| `Failed: page timeout` or `Failed: place panel not found` on many rows | The page rendered too slowly. In Settings raise the timeout to 60 s. |
| `Failed: page timeout (Cannot access contents of the page...)` | The link redirected to a regional Google domain (for example google.co.uk). Add that domain to `host_permissions` in `manifest.json`, e.g. `"https://www.google.co.uk/maps/*"`, and reload the extension. |
| `Failed: link opened a results list, not one place` | The link is a search, not a single listing. Replace it with the listing's own share link. |
| A listing shows `No reviews` but has reviews | Report of a layout change the safety check did not catch. Treat `No reviews` rows as worth a quick manual look the first time you run a batch. |
| Nothing happens after Start | Reload the extension in `chrome://extensions` and press Resume. Click "service worker" on the extension card to see errors. |

## Settings

In the panel under **Settings**: parallel tabs (1 to 5), delays, timeout per link, number of retries, and cookie choice. Deeper settings (selectors and text patterns) are in the `CONFIG` block at the top of `content.js`; queue internals at the top of `background.js`.

The default is one tab on purpose: parallel tabs trigger CAPTCHAs much sooner. Use 2 to 5 tabs when speed matters more, and go back to 1 if CAPTCHAs keep coming.

## No-code fallback

If the extension stops working and you need numbers today:

**Option A: a Google Maps scraper that accepts a list of links** (Outscraper and similar services have a small free tier). Upload your `GMB Maps URL` column as the query list. The export typically has `query`, `name`, `rating`, `reviews`. Before importing to Airtable rename the columns:

| Their column | Rename to | Use |
|---|---|---|
| `query` | `GMB Maps URL` | merge field |
| `rating` | `GMB Ratings` | map |
| `reviews` | `GMB Reviews` | map |
| `name` | `Resolved Place Name` | leave unmapped, for checking |

Column names vary by tool, so check the header row of your export.

**Option B: Instant Data Scraper** (free Chrome extension). It reads a results list, not individual links, so it only suits businesses that all show up in one Maps search (for example one category in one city). Search in Google Maps, scroll the list to the end, run Instant Data Scraper, export CSV. Then in a spreadsheet:

1. Keep three columns and rename them `Business Name`, `GMB Ratings`, `GMB Reviews` (use your real business name field's name for the first).
2. The review count arrives as text like `(1,152)`: remove the brackets and comma so it reads `1152`.
3. Import with the CSV import extension, merging on the business name field.

Matching on names is less exact than Record ID, so check for duplicates and near-identical names before importing.
