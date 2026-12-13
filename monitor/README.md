# SIF Competitor Monitor: data pipeline

Dashboard: https://claude.ai/artifact/JV7Nfc4mBAcneR8yVgjjqp

## Refresh

```
python3 monitor/run.py        # fetch NAVs, portfolios, rebuild everything (about 1 minute)
```

Outputs land in `data/monitor/dash/`. Upload the seven CSVs to the dashboard. In Claude Code, ask: "refresh the SIF monitor". Run it after 11 pm IST on business days, once AMFI has the day's NAVs.

Needs Python 3.10+, pandas, numpy, openpyxl and yfinance (all already installed here).

## Where each number comes from

| Data | Source | How it is fetched | Frequency |
|---|---|---|---|
| SIF universe (every strategy, AMC, category, ISIN) | AMFI `portal.amfiindia.com/spages/SIF_NAVAll.txt` | Plain download | Daily, by 11 pm IST |
| SIF daily NAV since launch | AMFI SIF NAV history API: `amfiindia.com/api/sif-nav-history?query_type=historical_period&from_date=..&to_date=..&sd_id=SIF-n` (the service behind amfiindia.com/sif/latest-nav/nav-history; 5 years per call) | One call per strategy | Daily |
| SIF daily NAV, second source | Groww `groww.in/v1/api/data/mf/web/v1/scheme/SIF-n/graph` (same AMFI code) | One call per strategy; compared date by date with AMFI (`raw/nav_check.csv`); fills only a date AMFI has not published yet | Daily |
| Nifty 50 price | Yahoo Finance `^NSEI` | yfinance | Daily |
| Nifty 50 TRI proxy, arbitrage, liquid | AMFI MF NAV history API: `amfiindia.com/api/nav-history?...&sd_id=120716 / 119771 / 119091` | One call each | Daily |
| Strategy documents, launch date, exit load | AMFI `api/investment-strategy-detail?sif_id=..&scheme_id=S-n`, `api/sif-schemes/S-n/documents` | Not yet used | On change |
| Portfolio holdings | AMC portfolio disclosure (.xlsx, SEBI format) | Arudha, iSIF, Infinity, qsif, Prism, Platinum, Eminence: automatic. Altiva, Magnum, Apex, Titanium: in a browser, then drop into the inbox. RedHex publishes none | SEBI minimum: every alternate month (May, Jul, Sep, Nov, Jan, Mar), within 10 days. Some AMCs monthly |
| Portfolio holdings, all hybrid funds | Groww scheme record `groww.in/v1/api/data/mf/web/v4/scheme/search/<id>`: every line of the latest disclosure (value in Rs cr, % of NAV) plus net assets | Automatic; each new disclosure saved as `portfolios/<fund>/groww_<date>.json`, so history builds up from 30 Sep 2026. No ISINs, quantities or ratings; an AMC file for the same month wins | As the AMCs disclose |
| Fund AUM | Net assets of each disclosed portfolio (AMC file or Groww's copy); each run also logs Groww's AUM to `raw/groww_aum.csv` | With holdings | Monthly / alternate months |
| Category AUM | AMFI monthly SIF data (via press) | By hand in `build.py` | Monthly |
| Market-cap bands | AMFI average market cap list, Jan–Jun 2026 (`portal.amfiindia.com/spages/AverageMarketCapitalization30Jun2026.xlsx`) | Saved in `data/monitor/ref/` | Every six months (next: Dec 2026 list, out early Jan) |

SEBI's SIF FAQ (Sep 2026), A26: "The SIF is required to disclose the portfolio of each investment strategy, including derivative positions, as at the end of every alternate month - May, July, September, November, January and March. Such disclosures are also made available on the AMC's and AMFI's websites within 10 calendar days after the end of the relevant month."

Not public anywhere: daily holdings, daily AUM and option strikes in a usable form. The NAV-implied 60-day beta is the closest daily read of each fund's actual market exposure.

## Official portfolio files: where they come from

AMFI lists each SIF's disclosure page at amfiindia.com/sif/sif-online-center/portfolio-disclosure (checked 10 Dec 2026). Four AMCs serve their files to scripts and are fetched each run (`fetch_portfolios.amc_files()`); for the rest, save the AMC's Excel file as `data/monitor/portfolios/<fund>/<fund>_hybrid_<YYYY-MM>.xlsx`, for example `altiva/altiva_hybrid_2026-11.xlsx`, then run `python3 monitor/run.py`. The parser reads any SEBI-format sheet (header row with "Name of the Instrument" and "% to Net Assets") plus the ICICI and Kotak layouts below. If an AMC's layout breaks it, the run prints the file name.

| Fund | Disclosure page (AMFI's link) | Status (10 Dec 2026) |
|---|---|---|
| Altiva (Edelweiss) | edelweissmf.com/altivasif/statutory/portfolio-of-schemes | Site returns 403 to scripts. By hand, in a normal browser: pick year and month, download, drop into the inbox's Altiva folder. Oct 2025 to May 2026: one 'Portfolio Monthly Notes' file (options named by NSE contract, e.g. OPTSTKCIPLA25-Nov-2025CE1700). From Jun 2026: one 'SIF_Edelweiss_MF_Monthly_Portfolio_Report' workbook for all strategies (hybrid sheet AEHYLS); its main table gives one 'Short' option line per stock, and note (g) gives each contract's call/put. All 14 months held (Oct 2025 to Nov 2026) |
| Apex (Aditya Birla SL) | apexsif.adityabirlacapital.com/download-resource?tab=portfolio (zip or .xls per month; take sheet SIFAHLS; save .xls as .xlsx) | Site firewall rejects scripts ('Request Rejected', 9 Dec 2026). Mar–Nov 2026 added by hand. Derivatives are only in note (3) below GRAND TOTAL; `derivative_notes()` reads them |
| Arudha (Bandhan) | arudhasif.com/downloads/ | Automatic. Latest monthly file 30 Sep 2026; Oct is Groww's copy |
| Infinity (Kotak) | kotakmf.com/sif/ (Radware bot check) → infinitysif.kotakmf.com | Automatic: the site's public forms API (`sif-forms/user/getsubheaderList/15`). Discloses every two months: Jul, Sep, Nov 2026. Kotak's layout (`parse_kotak`): names in column C; futures in the main table; options only in notes 9 (puts bought) and 10 (written; no long/short given, all written on Groww's 30 Sep copy), as underlying, call/put and contracts, so they carry a negligible premium |
| iSIF (ICICI Pru) | isif.icicipruamc.com/media-center/downloads | Automatic: the site's public downloads API (`nms/v1/downloads/files`), one zip per month, Feb–Nov 2026. ICICI's layout (`parse_icici`): headings carry subtotals; written options and short futures are valued inside the equity block and count in the 100%; long futures are listed after Total Net Assets |
| Magnum (SBI) | sbimf.com/magnumsif-portfolios | Encrypted, token-gated list API. By hand, in a normal browser: pick year, download. Oct 2025 to Aug 2026: 'SIF SBI MF Monthly Portfolio Report' (hybrid only); from Sep 2026: 'All Schemes SIF Portfolio Report' (hybrid sheet SIFMHLSF). Options sit in the main table under 'Stock Options' (puts bought, calls written: collars); futures in a 'Stock Futures' table after Grand Total; '#' = under 0.01%. All 14 months held |
| Platinum (Mirae Asset) | platinumsif.miraeassetmf.co.in/forms-downloads/regulatory/portfolio | The page fills its list from a public JSON call (/api/sif-dynamic-get?endpoint=download-forms-sub...); `platinum()` uses it. Monthly from Jun 2026, sheet SIFLS. Derivatives only in the notes after GRAND TOTAL ('A. Hedging Positions through Futures' with quantity, value, %; 'C./D.' options with Call/Put and contracts, no Long/Short: read as calls written, puts bought, as Groww shows for 30 Sep 2026). Automatic |
| Prism (Jio BlackRock) | jioblackrockamc.com/prismsif/statutory-disclosure/disclosures/monthly-portfolio-disclosure | The page fills its list from a Next.js server action (getDisclosureL3Data) with fiscal year and month; `prism()` calls it the same way, reading the action id from the page scripts. Automatic (Jul–Nov 2026) |
| qsif (quant) | qsif.com/statutory-disclosures | Automatic: the page's own list call (`statutorydisclosures.aspx/displaydisclouser`, 'MONTHLY PORTFOLIO'). Discloses every two months: Jan–Sep 2026 (Nov not yet posted on 10 Dec). One workbook holds all qsif strategies; the hybrid sheet is read |
| RedHex (HSBC) | assetmanagement.hsbc.co.in/en/redhex-sif/investor-resources (AMFI lists it for factsheets only) | No monthly portfolio file in HSBC's RedHex document library (checked 11 Dec 2026: factsheets, ISSD, ISID, KIM, forms, notices). Its monthly factsheet carries the full holdings as % of NAV (no quantities) |
| Titanium (Tata) | tatamutualfund.com/titanium-sif/schemes-related (Downloads: Portfolio tab) | Full portfolio every two months (Jan, Mar, May, Jul, Sep, Nov 2026); the list shows only in a browser, so download there and drop in. Hybrid sheet THLSFSIF (from Jul 2026) or the fund's named sheet; values in Rs (Jan, May) or Rs lakh; option rows say Long/Short and get Call/Put from the notes. `titanium()` still fetches the half-yearly file from the statutory page |
| Eminence (AlphaGrep) | eminencesif.ai/disclosures.html | The page reads docs/portfolio/files.json (key 01_MM_YYYY -> .xls); `eminence()` fetches and converts it. Launched 9 Nov 2026; first file Nov 2026, sheet EHLSF. All derivatives are after GRAND TOTAL ('Index Options', 'Stock Futures', 'Stock Options'; '(Covered Call)' = calls written, untagged Long options = puts bought where the notes list a put). No factsheet published yet (11 Dec 2026). Automatic. Note: on 11 Dec 2026 one office network's FortiGate firewall replaced this site's certificate; on another network it shows a normal Let's Encrypt certificate |

**Attribution view extras (static, rebuilt with the master workbook):** `ref/attr_monthly.csv` (fund x month: special opportunities documented and estimated, fixed income, other, fund size) drives the "Does it last as the fund grows?" chart. `ref/filings/<Fund>.pdf` (plus `index.csv`) are the filing-reading PDFs: every documented QIP and IPO anchor allotment with its NSE link; `build_site.py` seals them into the locked bundle, so on the site they open only with the access code (the files themselves are in this repository).

**AUM shown on the site:** for each fund, net assets ('Grand Total' / 'Net Assets') in its latest monthly portfolio disclosure from the AMC (`families.csv`: aum_disc_cr, aum_disc_date, aum_disc_file; the Monthly view uses each month's file). Where no AMC file is held, Groww's latest figure, marked * and labelled as Groww's. Industry totals (all SIFs; Hybrid Long-Short) come from AMFI's monthly SIF report and are marked Official. Check: where every scheme's file is held, the funds add up to AMFI's category total (Mar 2026: Rs 7,995 cr vs 8,016 cr; May 2026: 9,677 vs 9,709).

**AMFI monthly SIF report:** `fetch_portfolios.amfi_monthly()` (nightly) saves AMFI's monthly SIF report (amfiindia.com/sif/sif-monthly; one .xls per month) to `data/monitor/raw/amfi_monthly/` and rebuilds `data/monitor/raw/amfi_sif_monthly.csv`: per month and SIF category, schemes, folios, funds mobilised, redemptions, net flow, AUM and average AUM (Rs crore). The .xls is converted with LibreOffice, so a month that arrives in CI waits for a local run.

**Factsheets:** `monitor/factsheets.py --dir <folder>` keeps each fund's monthly factsheet PDFs in a local folder (not in this repo), named by data month, and writes a STATUS.md. Automatic: Arudha, qsif (named by publishing month; shifted back one), Infinity (Kotak forms API header 7), Prism (list action, list 'factsheet'), RedHex (HSBC document library; RedHex publishes no monthly portfolio file, but its factsheet carries the full holdings as % of NAV). Also automatic: Platinum (JSON list; named by publishing month), iSIF ('Monthly Product Notes', named by publishing month). In a browser: Altiva, Magnum, Apex ('Empower', named by publishing month; Jun and Jul 2026 buttons do nothing), Titanium. Eminence: see its row above.

**Portfolio inbox (`monitor/inbox.py --inbox <folder>`):** keeps one folder per hybrid fund outside the repo. Each run fetches the automatic sources, imports any file dropped into a fund's folder (any name; .xlsx, .xls or the AMC's .zip; dated from its own 'as on' line; a month already held is kept), copies every official month back as `<Fund>_<YYYY-MM>.xlsx`, and writes `STATUS.md` (months held, how each arrived, months missing since launch). How each file arrived is logged in `data/monitor/portfolios/inbox_log.json`.

The Monthly view starts from the research workbook's months (`ref/monthly_portfolios.csv`) and adds every later month the monitor holds (AMC file or Groww copy), read the same way. For a month read from an AMC file, the asset buckets come from that file too, so they agree with its net equity (the workbook had counted Infinity's REITs as equity in Sep 2026). T-bills are told apart from other money market by Groww's instrument label, the AMC's Sovereign rating or the line name.

Until an official file is added, a fund shows Groww's copy of its latest disclosure (all lines and AUM, no quantities, so no trades). Checked against Arudha's official 30 Sep file: AUM identical, every asset class within 0.04 points. Groww shows some stocks under former names; `holdings.py` maps them (`ALIAS`, `GROWW_RENAME`).

Groww vs AMFI NAVs (Nov 2026): 4,884 of 4,893 shared dates identical. AMFI has dates Groww lacks (Altiva's first 3, RedHex's first 16, 8 May 2026). The 9 differing dates (Titanium 27 Jan, Prism 23–30 Jul, qsif 4 Nov 2025) are stale or revised values on Groww; AMFI's are consistent with the market and are kept.

## Where the return came from (view #attribution)

Strategy-by-strategy attribution since launch for Altiva, Apex, Prism, Infinity, iSIF and qsif: groups, special opportunities split into documented and estimated, every deal, and the trade log behind each number. Section 2 is a tree of drawers: a row opens in place (group → strategy → stock or deal → its trades), several can be open at once, and each drawer's bars add up to the row it opened from. Clicking a number in the heatmap or the tables opens the matching drawers. Static data: `data/monitor/ref/attr_{meta,strat,deals,log}.csv`, written by `sif_project/scripts/master/export_monitor.py` after the master workbook is rebuilt (it writes to both this repo and the dev copy). `build_site.py` copies them into the site.

## Files

- `sources.py`: fetchers (AMFI, Yahoo)
- `fetch_nav.py`: universe, NAV history, benchmarks → `data/monitor/raw/`
- `fetch_portfolios.py`: new official portfolio files (Arudha, iSIF, Infinity, qsif)
- `inbox.py`: the portfolio inbox (fetch, import dropped files, mirror, status)
- `analytics.py`: rolling 30/91/182/365-day returns (the Rolling returns panel), returns, volatility, beta (OLS and lag-adjusted), alpha, drawdown, capture → `data/monitor/out/`
- `holdings.py`: portfolio parser, construction, cap split, concentration, trades
- `build.py`: dashboard CSVs → `data/monitor/dash/`
- `dashboard/`: the dashboard page (`index.html`, `sif.js`, `fonts.css`)
