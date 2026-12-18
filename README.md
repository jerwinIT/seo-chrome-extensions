# SEO Chrome Extensions

Six Chrome extensions I built to speed up day-to-day domain and SEO work: checking backlinks, researching domains in bulk, auditing registrar accounts, collecting Google Maps ratings, checking how many pages Google has indexed and checking Search Console for security issues.

They're plain JavaScript (Manifest V3) with no build step and no external libraries. Everything runs in the browser; the only outside service is Airtable, and only for the tools that sync with it.

Screenshots use made-up example data.

---

## Backlink Checker

Checks a list of pages that should link to your site. For each page it reports the HTTP status, whether the link is there, the anchor text, `rel` (dofollow / nofollow / sponsored), and whether the link is actually visible.

![Backlink Checker](preview-images/portfolio/backlink-checker.png)

## Bulk Domain Search

Works through a long list of domains on Google in batches of 5–20 tabs. There are three search modes (name, root domain, `site:`), progress is saved between sessions, and the run stops automatically when Google shows a CAPTCHA.

<img src="preview-images/portfolio/bulk-domain-search.png" alt="Bulk Domain Search" width="360">

## Domain Audit

Compares a master domain list (exported from Airtable) with the domain lists from each registrar account, and shows which domains are missing from the master list. It also flags duplicates and lines it can't read.

![Domain Audit](preview-images/portfolio/domain-audit.png)

## GMB Ratings Scraper

Reads the star rating and review count from a list of Google Maps links, with random delays, retries and pause/resume. Exports CSV files ready to import into Airtable.

<img src="preview-images/portfolio/gmb-ratings-scraper.png" alt="GMB Ratings Scraper" width="440">

## GSC Security Issues Checker

Goes through a list of domains in Google Search Console and records what the **Security issues** report shows for each property: *No issues detected*, the issue types found (with review status), or *No access* when the property isn't in the signed-in account. It starts from an open Security issues tab and switches properties the way a person would, through the property dropdown with human-like pauses, then exports to CSV or the clipboard.

<img src="preview-images/portfolio/gsc-security-checker.png" alt="GSC Security Issues Checker" width="520">

## Index Checker

Runs a `site:` search for each domain to get its indexed page count, plus an optional name search to see where the domain ranks and which of its pages comes up. Results can be written straight back to Airtable.

<img src="preview-images/portfolio/index-checker.png" alt="Index Checker" width="520">

---

## Install

1. Download or clone this repo.
2. Open `chrome://extensions` and turn on **Developer mode**.
3. Click **Load unpacked** and select one of the tool folders (for example `backlink-checker-ext`).

Some tool folders have their own README with more detail.
