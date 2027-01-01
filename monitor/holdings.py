"""Portfolio construction, concentration, market-cap split and month-on-month trades for the hybrid long-short SIFs.

Sources, in order of preference (each output row says which one it used):
  1. official   The AMC's own portfolio disclosure (.xlsx, SEBI format: section headings, ISIN, industry/rating,
                quantity, market value in Rs lakh, % to net assets). SEBI makes it mandatory as at the end of every
                alternate month (May, Jul, Sep, Nov, Jan, Mar), on the AMC's and AMFI's sites within 10 calendar days;
                some AMCs (Arudha, Altiva) publish monthly. Files live in data/monitor/portfolios/<fund>/, named
                <fund>_hybrid_<YYYY-MM>.xlsx. Arudha's, iSIF's, Infinity's and qsif's are downloaded automatically
                (fetch_portfolios.py); for the rest, drop the AMC's file in that folder. ICICI (iSIF) and Kotak
                (Infinity) layouts have their own readers, parse_icici() and parse_kotak().
  2. groww      Groww's scheme record (JSON, same AMFI code), snapshotted by fetch_portfolios.groww() into
                data/monitor/portfolios/<fund>/groww_<date>.json: every line of the latest disclosed portfolio with
                market value (Rs cr) and % of NAV, plus AUM. No ISINs, quantities or debt ratings, so no trades.
  3. groww_page Older hand transcription of Groww's page, data/holdings/<fund>.txt; used only if 1 and 2 are absent.

Market-cap bands: AMFI's official list of average market cap for Jan-Jun 2026 (ranks 1-100 large, 101-250 mid,
251+ small), matched by ISIN, or by name for Groww rows. Shorts count in the band of the stock shorted; Nifty and
Bank Nifty count as large, Midcap Select as mid.

Outputs in data/monitor/out/: hold_summary.csv, hold_lines.csv, hold_changes.csv, hold_sources.csv
"""
from __future__ import annotations

import csv
import re
from collections import defaultdict
from datetime import datetime
from pathlib import Path

import openpyxl

ROOT = Path(__file__).resolve().parent.parent
PORT = ROOT / "data" / "monitor" / "portfolios"
GROWW = ROOT / "data" / "holdings"
REF = ROOT / "data" / "monitor" / "ref" / "amfi_mcap_jun2026.xlsx"
OUT = ROOT / "data" / "monitor" / "out"

# hybrid long-short funds: AMFI strategy code of the Direct Growth class, brand, official disclosure page
FUNDS = {
    "altiva": ("SIF-9", "Altiva", "https://www.edelweissmf.com/altivasif/statutory/portfolio-of-schemes"),
    "apex": ("SIF-79", "Apex", "https://apexsif.adityabirlacapital.com/forms-and-downloads/portfolio"),
    "arudha": ("SIF-54", "Arudha", "https://arudhasif.com/downloads/"),
    "eminence": ("SIF-181", "Eminence", ""),
    "infinity": ("SIF-145", "Infinity", "https://www.kotakmf.com/sif/"),
    "isif": ("SIF-36", "iSIF", "https://www.isif.icicipruamc.com/media-center/downloads"),
    "magnum": ("SIF-14", "Magnum", "https://www.sbimf.com/magnumsif-portfolios"),
    "platinum": ("SIF-134", "Platinum", ""),
    "prism": ("SIF-139", "Prism", "https://www.jioblackrockamc.com/prismsif/statutory-disclosure/disclosures/monthly-portfolio-disclosure"),
    "qsif": ("SIF-5", "qsif", "https://www.qsif.com/statutory-disclosures"),
    "redhex": ("SIF-129", "RedHex", "https://www.assetmanagement.hsbc.co.in/en/redhex-sif"),
    "titanium": ("SIF-32", "Titanium", "https://www.tatamutualfund.com/titanium-sif/statutory-disclosures"),
}

HYBRID = "Hybrid long-short"


def all_funds() -> dict:
    """Hybrid funds (named keys, AMC pages) plus every other SIF strategy, keyed by its AMFI code (e.g. 'sif-120')."""
    out = {k: (*v, HYBRID) for k, v in FUNDS.items()}
    sp = ROOT / "data" / "monitor" / "raw" / "strategies.csv"
    if sp.exists():
        import csv
        for r in csv.DictReader(sp.open()):
            if r["category"] != HYBRID and r["code"] not in {v[0] for v in FUNDS.values()}:
                out[r["code"].lower()] = (r["code"], r["brand"], "", r["category"])
    return out


STOP = {"ltd", "limited", "the", "co", "company", "corporation", "corp", "of", "india", "and", "inc", "plc", "pvt"}
# Former names (as Groww still lists some holdings) -> current names on AMFI's list. Keys and values are norm() forms.
ALIAS = {
    "zomato": "eternal", "adani transmission": "adani energy solutions",
    "shriram transport finance": "shriram finance", "tata global beverages": "tata consumer products",
    "bharti infratel": "indus towers", "larsen toubro infotech": "ltm", "ltimindtree": "ltm",
    "iifl wealth management": "360 one wam", "ge t d": "ge vernova t d", "macrotech developers": "lodha developers",
    "sbi cards payments services": "sbi cards payment services", "l t finance holdings": "l t finance",
    "rural electrification corpn": "rec", "national thermal power": "ntpc",
    "idea cellular": "vodafone idea", "l i c housing finance": "lic housing finance",
    "icici prudential life insrnce": "icici prudential life insurance",
    "sun pharmaceuticals industries": "sun pharmaceutical industries",
    "apollo hospitals enterprise": "apollo hospitals enterprises", "shree cement": "shree cements",
    "akzo nobel": "jsw dulux",
    # NSE bhavcopy archive, same ISIN under the new symbol: CADILAHC -> ZYDUSLIFE (INE010B01027, 7 Mar 2022),
    # NIITTECH -> COFORGE (INE591G01017, 20 Aug 2020), GMRINFRA -> GMRAIRPORT (INE776C01039, 11 Dec 2024);
    # REC (RECLTD, INE020B01018) was Rural Electrification Corporation; KPRMILL is 'K.P.R. Mill Ltd.' on AMFI's list
    "cadila healthcare": "zydus lifesciences", "n i i t technologies": "coforge", "niit technologies": "coforge",
    "gmr infrastructure": "gmr airports", "rural electrification": "rec", "g a i l": "gail", "kpr mills": "k p r mill",
    "kpr mill": "k p r mill",
}
# Former NSE symbols -> current ones on AMFI's list (NSE archive: INE214T01019 traded as LTIM to 26 Feb 2026, LTM after)
SYMBOL_ALIAS = {"LTIM": "LTM"}
# Option lines that carry an NSE symbol instead of a name: 'AMBERONNSEDEC2026OPT C 6600.000' (WSIF, The Wealth Company Mutual Fund per its Groww scheme record, 30 Nov 2026)
NSE_CODE = re.compile(r"^\s*([A-Z0-9&-]+?)ONNSE(?:JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)\d{4}(?:OPT|FUT)\b", re.I)
DERIV_WORD = re.compile(r"\b(CALL|PUT|CE|PE|FUT|FUTURES?|OPTIONS?)\b", re.I)
# Groww shows ISIN INE155A01022 (now Tata Motors Passenger Vehicles, after the Oct 2025 demerger) as "Tata Motors Ltd";
# checked against Arudha's official Sep 2026 file. Applied to Groww lines only, since "Tata Motors Ltd" is also the
# listed commercial-vehicle company.
GROWW_RENAME = {"tata motors": "Tata Motors Passenger Vehicles Ltd"}


def norm(name: str) -> str:
    n = name.lower().replace("&", " and ").replace("'", "").replace("\u2019", "")
    n = re.sub(r"\s+eq\s*$", "", n.strip())                        # 'LTD. EQ' suffix in some AMC files
    n = re.sub(r"\d{1,2}[/-]\d{1,2}[/-]\d{2,4}", " ", n)          # expiry dates
    n = re.sub(r"\b\d{1,2}[- ]?[a-z]{3}[- ]?\d{2,4}\b", " ", n)    # 27-Oct-2026
    n = re.sub(r"[^a-z0-9 ]", " ", n)
    n = " ".join({"inds": "industries"}.get(w, w) for w in n.split() if w not in STOP)
    return ALIAS.get(n, n)


def ukey(name: str) -> str:
    """Matching key for a stock, a future or an option on it: name without expiry, strike, option words."""
    return norm(underlying_name(name))


# ---------- reference: AMFI market-cap list ----------
def load_caps():
    wb = openpyxl.load_workbook(REF, read_only=True, data_only=True)
    by_isin, by_name = {}, {}
    for row in wb.worksheets[0].iter_rows(min_row=3, values_only=True):
        if not row or not isinstance(row[0], (int, float)):
            continue
        rank, name, isin, cat, mcap = int(row[0]), row[1], row[2], row[10], row[9]
        band = {"Large Cap": "Large", "Mid Cap": "Mid", "Small Cap": "Small"}.get(cat, "Small")
        nse = row[5] if isinstance(row[5], str) and row[5].strip() not in ("", "-") else ""
        bse = row[3] if isinstance(row[3], str) and row[3].strip() not in ("", "-") else ""
        rec = dict(rank=rank, name=name, band=band, mcap_cr=mcap, nse=nse.strip(), bse=bse.strip())
        by_isin[isin] = rec
        by_name.setdefault(norm(name), rec)
    return by_isin, by_name


def _llm_aliases() -> None:
    """Matches settled by llm_assist.py (holding name -> AMFI list name), each checked against a candidate list."""
    import json
    f = ROOT / "data" / "monitor" / "ref" / "llm_aliases.json"
    if f.exists():
        for holding, d in json.loads(f.read_text()).items():
            if d.get("amfi"):
                ALIAS.setdefault(norm(holding), norm(d["amfi"]))   # ALIAS values are norm() forms, like the table above


_llm_aliases()
CAP_ISIN, CAP_NAME = load_caps()


def _symbols() -> dict:
    """NSE symbol (BSE symbol where AMFI gives no NSE one, e.g. MCX) -> AMFI record; '&' and '-' dropped ('GVT&D' -> 'GVTD')."""
    key = lambda s: re.sub(r"[^A-Z0-9]", "", s.upper())
    out = {key(r["nse"]): r for r in CAP_ISIN.values() if r["nse"]}
    for r in CAP_ISIN.values():
        if not r["nse"] and r["bse"]:
            out.setdefault(key(r["bse"]), r)
    return out


CAP_SYM = _symbols()


def symbol_name(sym: str) -> str:
    """AMFI company name for an NSE symbol, else the symbol itself."""
    s = re.sub(r"[^A-Z0-9]", "", sym.upper())
    rec = CAP_SYM.get(SYMBOL_ALIAS.get(s, s))
    return rec["name"] if rec else sym


def _listing() -> tuple[dict, dict]:
    """name -> Yahoo symbol and symbol -> first trading date, written by prices.py (empty before its first run)."""
    import json
    ref = ROOT / "data" / "monitor" / "ref"
    ns = json.loads((ref / "name_symbol.json").read_text()) if (ref / "name_symbol.json").exists() else {}
    ld = json.loads((ref / "listing_dates.json").read_text()) if (ref / "listing_dates.json").exists() else {}
    return ns, ld


NAME_SYM, LISTED = _listing()

# ---------- F&O universe: stocks with NSE stock futures at each month-end (ref/fno_universe.csv) ----------
FNO_FIELDS = ("fno_large", "fno_mid", "fno_small", "fno_unclassified", "nonfno_large", "nonfno_mid", "nonfno_small",
              "nonfno_unclassified", "fno_strategy", "fno_plain")
FNO_FILE = ROOT / "data" / "monitor" / "ref" / "fno_universe.csv"


def _fno() -> dict:
    import csv
    out: dict[str, set] = {}
    if FNO_FILE.exists():
        for r in csv.DictReader(FNO_FILE.open()):
            out.setdefault(r["month"], set()).add(r["symbol"].strip().upper())
    return out


FNO = _fno()


def nse_symbol(name: str, isin: str = "") -> str:
    rec = CAP_ISIN.get(isin) if isin else None
    rec = rec or cap_by_name(name)
    if rec and rec.get("nse"):
        return rec["nse"].upper()
    y = NAME_SYM.get(name) or NAME_SYM.get(norm(name)) or ""
    return y.split(".")[0].upper() if y else ""


def is_fno(name: str, isin: str, asof: str) -> bool:
    """On NSE's stock-futures list at the portfolio's month-end (latest list on or before it; earliest if before)."""
    if not FNO:
        return False
    months = sorted(FNO)
    m = max([x for x in months if x <= (asof or "")[:7]] or [months[0]])
    sym = nse_symbol(name, isin)
    return bool(sym) and sym in FNO[m]


def listed_on(name: str) -> str:
    """First trading day of a stock (ISO date), 'before 2025', or '' if unknown."""
    return LISTED.get(NAME_SYM.get(name, ""), "")


def _ipo_master():
    """Verified IPO/InvIT/REIT universe from exchange anchor letters and Chittorgarh (ref/ipo_master_15m.csv):
    Index allotment and listing dates by ISIN and normalised company name."""
    import csv
    f = ROOT / "data" / "monitor" / "ref" / "ipo_master_15m.csv"
    by_isin, by_name, start = {}, {}, ""
    if f.exists():
        for r in csv.DictReader(f.open()):
            d = (r.get("listing_date") or "")[:10]
            if not d[:4].isdigit():
                continue
            allotment = (r.get("allotment_date") or "")[:10]
            first_holdable = allotment if allotment[:4].isdigit() and allotment <= d else d
            dates = (first_holdable, d)
            if r.get("isin"):
                by_isin[r["isin"].strip()] = dates
            by_name[norm(r.get("company") or "")] = dates
            start = min(start, d) if start else d
    return by_isin, by_name, start


IPO_ISIN, IPO_NAME, IPO_FROM = _ipo_master()


def ipo_dates(name: str, isin: str = "") -> tuple[str, str] | None:
    """First holdable date and listing date for a verified issue."""
    if isin and isin in IPO_ISIN:
        return IPO_ISIN[isin]
    n = norm(name)
    if n in IPO_NAME:
        return IPO_NAME[n]
    for k, d in IPO_NAME.items():
        if n and k and (k.startswith(n + " ") or n.startswith(k + " ")) and len(min(k, n, key=len)) >= 6:
            return d
    return None


def is_ipo(name: str, asof: str, isin: str = "") -> bool:
    """A verified public issue held from allotment through one year after listing.

    For earlier issues outside the verified universe, use the first trading day on record.
    """
    if not asof:
        return False
    from datetime import date, timedelta
    cut = (date.fromisoformat(asof) - timedelta(days=365)).isoformat()
    dates = ipo_dates(name, isin)
    if dates:
        allotment, listing = dates
        return allotment <= asof and cut <= listing
    d = listed_on(name)
    if not d or not d[:4].isdigit():
        return False
    # first-trade fallback only for listings older than the verified universe (spin-offs inside it are excluded)
    return cut <= d <= asof and (not IPO_FROM or d < IPO_FROM)


def cap_by_name(name: str):
    n = norm(name)
    if n in CAP_NAME:
        return CAP_NAME[n]
    for k, rec in CAP_NAME.items():  # prefix match either way, longest key first would be slower; ranks break ties
        if n and (k.startswith(n + " ") or n.startswith(k + " ")) and len(min(k, n, key=len)) >= 5:
            return rec
    return None


# ---------- line classification ----------
def index_band(name: str):
    n = name.lower()
    if "nifty" not in n and "sensex" not in n and "bankex" not in n:
        return None
    if "midcap" in n or "mid cap" in n or "midcpnifty" in n:
        return "Mid"
    if "smallcap" in n:
        return "Small"
    return "Large"


def opt_type(name: str):
    n = " " + name.upper() + " "
    if re.search(r"\bCALL\b|\bCE\b|\d\s*CE\b", n):
        return "C"
    if re.search(r"\bPUT\b|\bPE\b|\d\s*PE\b", n):
        return "P"
    return None


def underlying_name(name: str) -> str:
    m = NSE_CODE.match(name)
    if m:                                                                              # AMBERONNSEDEC2026OPT C 6600
        return symbol_name(m.group(1))
    n = _underlying(name)
    if DERIV_WORD.search(name) and re.fullmatch(r"[A-Z][A-Z0-9&-]{1,19}", n):           # CALL AXISBANK 29-Dec-2026 1520
        return symbol_name(n)
    return n


def _underlying(name: str) -> str:
    n = re.sub(r"\b(CALL|PUT|CE|PE|FUT|FUTURES?|OPTIONS?|COVERED)\b", " ", name, flags=re.I)
    n = re.sub(r"\d{1,2}[./-]\d{1,2}[./-]\d{2,4}.*$", "", n)                       # 27.10.2026, 27/10/26
    n = re.sub(r"\d{1,2}[- ]?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[- ]?\d{2,4}.*$", "", n, flags=re.I)
    n = re.sub(r"\b(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)\d{2}\b", " ", n, flags=re.I)  # Dec24
    n = re.sub(r"[- ]+(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s*\d{0,4}\s*$", "", n, flags=re.I)  # -OCT2026
    n = re.sub(r"[*$]+", " ", n)
    n = re.sub(r"\b\d+(\.\d+)?\b", " ", n)
    return " ".join(n.split())


# ---------- official SEBI-format parser ----------
SECTION_RULES = [  # (regex on a heading row, section)
    (r"^equity|equity & equity|equity and equity", "equity"),
    (r"^derivative", "deriv"),
    (r"futures", "fut"),
    (r"options?", "opt"),
    (r"^debt instrument|^bonds?|non.convertible|^corporate", "debt"),
    (r"money market|certificate of deposit|commercial paper", "mm"),
    (r"treasury bill|t-bill", "tbill"),
    (r"government securit|state development|^g-?sec", "gsec"),
    (r"reverse repo|treps|tri-party|cblo", "treps"),
    (r"reit|invit|real estate investment|infrastructure investment trust", "reit"),
    (r"mutual fund units?|units of mutual|investment funds", "mf"),
    (r"interest rate swap", "irs"),
    (r"preference", "pref"),
    (r"margin|cash and cash|net receivable|net current|others", "cash"),
]


def find_header(ws_rows):
    for i, row in enumerate(ws_rows[:40]):
        cells = [str(c).lower() if c is not None else "" for c in row]
        if any("name of" in c or "instrument" in c for c in cells) and any("net asset" in c or "% to" in c for c in cells):
            col = {}
            for j, c in enumerate(cells):
                if "name" in c or ("instrument" in c and "name" not in col):
                    col.setdefault("name", j)
                elif "isin" in c:
                    col["isin"] = j
                elif "industry" in c or "rating" in c:
                    col["ind"] = j
                elif "quantity" in c or "qty" in c:
                    col["qty"] = j
                elif "market" in c or "fair value" in c:
                    col["mv"] = j
                elif "net asset" in c or "% to" in c:
                    col["pct"] = j
            return i, col
    raise ValueError("header row not found")


def is_tbill(l: dict) -> bool:
    """Treasury bill: Groww's instrument label, the AMC's 'Sovereign' rating on a money-market line, or the name."""
    return (l.get("inst") == "Treasury Bills" or "SOVEREIGN" in (l.get("ind") or "").upper()
            or bool(re.search(r"t-?bill|treasury bill|\bdtb\b|\b\d{2,3}-d\b", l.get("name", ""), re.I)))


def num(x):
    if x is None:
        return None
    if isinstance(x, (int, float)):
        return float(x)
    s = str(x).replace(",", "").replace("%", "").strip()
    try:
        return float(s)
    except ValueError:
        return None


ASOF_RX = re.compile(r"(?:as on|nav to|period ended)\s+([0-9]{1,2}(?:st|nd|rd|th)?[ /-][A-Za-z0-9]+[ /,-]+\d{4}|[A-Za-z]{3,9}\s*\d{1,2}\s*,\s*\d{4})",
                     re.I)


def _asof(texts) -> str | None:
    """First date found after 'as on' / 'NAV To' / 'period ended' in the given cell texts."""
    for t in texts:
        m = ASOF_RX.search(str(t))
        if not m:
            continue
        s = re.sub(r"(\d)(st|nd|rd|th)\b", r"\1", m.group(1).strip().rstrip("."), flags=re.I)
        s = re.sub(r"\s*,\s*", ", ", s)
        for fmt in ("%d %B, %Y", "%d %B %Y", "%d/%m/%Y", "%d-%m-%Y", "%d-%b-%Y", "%b %d, %Y", "%B %d, %Y"):
            try:
                return datetime.strptime(s, fmt).date().isoformat()
            except ValueError:
                pass
    return None


ICICI_SEC = [  # heading text -> section, for ICICI Prudential's layout (iSIF)
    (r"stock options?|index options?", "opt"), (r"stock futures?|index futures?|stock / index futures", "fut"),
    (r"^equity", "equity"), (r"government securit|state development", "gsec"),
    (r"debentures|bonds|securiti[sz]ed|debt instruments|zero coupon|privately placed", "debt"),
    (r"treasury bill", "tbill"), (r"money market|certificate of deposit|commercial paper", "mm"),
    (r"reit|invit|investment trust", "reit"), (r"mutual fund|alternative investment fund", "mf"),
    (r"^others$|deposits", "cash"),
]


def parse_icici(rows: list[tuple], path: Path, fund: str) -> dict:
    """ICICI Prudential (iSIF): section headings carry their subtotal, so a heading is a row with no ISIN and no
    quantity. Options and short futures sit in the equity block ('Stock options', 'Stock Future'), signed, with
    % to NAV as a fraction. Long stock/index futures are listed after 'Total Net Assets' ('Details of Stock
    Future / Index Future', Note 1). TREPS, cash margin and net current assets are single rows with no quantity."""
    h, col = find_header(rows)
    asof = _asof(c for r in rows[:6] for c in r if isinstance(c, str))
    lines, section, net_assets, tail = [], None, None, False
    for r in rows[h + 1:]:
        name = r[col["name"]] if col["name"] < len(r) else None
        if name is None or not str(name).strip():
            continue
        name = str(name).strip()
        low = name.lower()
        if low.startswith("total net assets"):
            net_assets = num(r[col["mv"]])
            tail = True
            continue
        if tail:
            if low.startswith("details of stock future"):
                section = "fut"
            elif low.startswith(("note", "notes", "interest rate swap")):
                section = None if low.startswith("note") else "irs_tail"
            elif section == "fut" and num(r[col["qty"]]) is not None:
                lines.append(dict(name=name, isin="", ind=str(r[col["ind"]] or "").strip(), qty=num(r[col["qty"]]),
                                  mv_lakh=num(r[col["mv"]]), pct=num(r[col["pct"]]), section="fut"))
            if low.startswith("notes"):
                break
            continue
        isin = str(r[col["isin"]] or "").strip() if "isin" in col else ""
        qty = num(r[col["qty"]]) if "qty" in col else None
        pct, mv = num(r[col["pct"]]), num(r[col["mv"]])
        cashlike = re.search(r"treps|tri-?party|reverse repo|cash margin|net current|net receivable", low)
        if not isin and qty is None and not cashlike:  # heading (with or without a subtotal)
            for rx, sec in ICICI_SEC:
                if re.search(rx, low):
                    section = sec
                    break
            continue
        if pct is None and mv is None:
            continue
        sec = ("treps" if re.search(r"treps|tri-?party|reverse repo", low) else "cash") if cashlike else section
        lines.append(dict(name=name, isin=isin if re.match(r"^IN[A-Z0-9]{10}$", isin) else "",
                          ind=str(r[col["ind"]] or "").strip() if "ind" in col else "", qty=qty, mv_lakh=mv, pct=pct,
                          section=sec))
    seen = {(underlying_name(l["name"]).lower(), l["qty"]) for l in lines if l["section"] == "fut" and l["qty"]}
    lines = [l for i, l in enumerate(lines) if not (l["section"] == "fut" and l["qty"] and
             sum(1 for x in lines[:i] if x["section"] == "fut" and (underlying_name(x["name"]).lower(), x["qty"]) ==
                 (underlying_name(l["name"]).lower(), l["qty"])))]  # a future listed twice counts once
    scale = 100.0 if sum(abs(l["pct"] or 0) for l in lines) < 5 else 1.0
    for l in lines:
        l["pct"] = (l["pct"] or 0) * scale
    return dict(fund=fund, asof=asof, net_assets_cr=(net_assets or 0) / 100, lines=[classify(l) for l in lines],
                source="official", file=path.name)


KOTAK_OPT = re.compile(r"\s*-\s*\d*\s*O?PT\s+([CP])\b.*$|\s+-\s+[A-Za-z]+\s+\d{4}\s+-\s+Options?\s*$", re.I)
# Kotak option lines in the main table: 'HDFC Bank Ltd.-6OPT C', 'Bajaj Auto Ltd.-PT C 10' (Nov 2026), or
# 'HDFC Bank Ltd. - August 2026 - Option' (Jul 2026, no call/put: the type comes from the notes)
KOTAK_SEC = [  # heading text -> section, for Kotak Mahindra's layout (Infinity)
    (r"^futures", "fut"), (r"^equity", "equity"), (r"mutual fund", "mf"),
    (r"investment trust|^reit|^invit", "reit"), (r"treasury bill", "tbill"),
    (r"money market|commercial paper|certificate of dep", "mm"), (r"government securit|state development", "gsec"),
    (r"debt instrument|debentures|bonds|securiti[sz]ed", "debt"), (r"triparty|treps|reverse repo|cblo", "treps"),
]


def parse_kotak(rows: list[tuple], path: Path, fund: str) -> dict:
    """Kotak Mahindra (Infinity): headings in columns A-B, instrument names in column C (column B holds a sub-type
    such as REIT, TB, CD or a coupon), % to net assets in percent. Futures are in the main table, signed.
    Options are only in the notes: (9) hedging positions through put options = puts bought; (10) other than hedging
    positions through options = options written (Kotak gives no long/short; all of Infinity's options on Groww's
    30 Sep 2026 copy are written). Each note line gives underlying, call or put and contracts, not % of NAV, so
    option lines get a negligible premium (0.0001% of NAV), as for Apex's notes."""
    hdr = next(i for i, r in enumerate(rows[:10]) if r and str(r[0] or "").strip().lower().startswith("name of instrument"))
    H = [str(c or "").lower() for c in rows[hdr]]
    ci = {k: next(j for j, c in enumerate(H) if s in c) for k, s in
          (("isin", "isin"), ("ind", "industry"), ("qty", "quantity"), ("mv", "market value"), ("pct", "% to net"))}
    lines, section, net_assets, end = [], None, None, len(rows)
    for k, r in enumerate(rows[hdr + 1:], start=hdr + 1):
        r = tuple(r) + (None,) * 10
        a, b, c = (str(x).strip() if x is not None else "" for x in r[:3])
        pct, mv = num(r[ci["pct"]]), num(r[ci["mv"]])
        if str(r[4] or "").strip().lower() == "grand total":
            net_assets, end = mv, k
            break
        if str(r[4] or "").strip().lower() == "total":
            continue
        if c:  # an instrument
            if pct is None and mv is None:
                continue
            sec = ("reit" if b.upper() in ("REIT", "INVIT") else
                   "treps" if re.search(r"triparty|tri-party|treps|reverse repo|cblo", c, re.I) else
                   "cash" if re.search(r"margin|net current|net receivable|payable", c, re.I) else section)
            isin = str(r[ci["isin"]] or "").strip()
            lines.append(dict(name=c, isin=isin if re.match(r"^IN[A-Z0-9]{10}$", isin) else "",
                              ind=str(r[ci["ind"]] or "").strip(), qty=num(r[ci["qty"]]), mv_lakh=mv, pct=pct, section=sec))
            continue
        text = a or b
        if not text:
            continue
        if pct is not None or mv is not None:  # single-row item, e.g. Net Current Assets/(Liabilities), TREPS
            sec = "treps" if re.search(r"treps|triparty|tri-party|reverse repo", text, re.I) else "cash"
            lines.append(dict(name=text, isin="", ind="", qty=None, mv_lakh=mv, pct=pct, section=sec))
            continue
        for rx, sec in KOTAK_SEC:
            if re.search(rx, text, re.I):
                section = sec
                break
    # From Nov 2026 the main table also lists the options, inside its Futures block, under truncated contract codes
    # ('HDFC Bank Ltd.-6OPT C', 'Bajaj Auto Ltd.-PT C 10', 'CNX NIFTY-PT P 26'): quantity in shares, value = premium.
    main_opt = {}
    for l in lines:
        m = KOTAK_OPT.search(l["name"])
        if m:
            under = KOTAK_OPT.sub("", l["name"]).strip()
            cp_ = (m.group(1) or "").upper()   # '' when the line does not say call or put
            main_opt.setdefault((ukey(under), cp_), []).append(l)
            l.update(section="opt", name=f"{under} {'Call' if cp_ == 'C' else 'Put' if cp_ == 'P' else ''} Option".replace("  ", " "),
                     _under=under)
    asof, osec, legs = None, None, []
    for r in rows[end:]:
        r = tuple(r) + (None,) * 10
        texts = [str(x) for x in r if x is not None and str(x).strip()]
        if not texts:
            continue
        asof = asof or _asof(texts)
        t = " ".join(texts[:2])
        if re.search(r"positions through (put )?options", t, re.I):
            osec = "bought" if re.search(r"^\s*\d*\s*hedging positions through put", t, re.I) else "written"
            continue
        if re.search(r"positions through futures|portfolio turnover", t, re.I):
            osec = None
            continue
        # two layouts: hedging table (underlying, contracts, price bought, current) has the type in the underlying
        # text or column 3; other-than-hedging table has Call/Put in column 3, contracts in 4, current price in 6
        typ = str(r[3] or "").strip().lower()
        if osec and typ in ("call", "put"):
            under = re.split(r"\s+-\s+", str(r[2]).strip())[0]
            mon = re.search(r"-\s*([A-Za-z]+ \d{4})\s*-", str(r[2]))
            nums_ = [num(x) for x in r[4:8] if num(x) is not None]
            legs.append(dict(under=under, cp="C" if typ == "call" else "P", side=osec, n=num(r[4]) or 0,
                             px=nums_[-1] if len(nums_) >= 3 else None, month=mon.group(1) if mon else ""))
    used = set()
    for (k, cp), mls in main_opt.items():
        lg = [x for x in legs if ukey(x["under"]) == k and (x["cp"] == cp or not cp)]
        if not lg:
            for l in mls:
                l.pop("_under", None)
            continue
        used.update(id(x) for x in lg)
        Q = sum(abs(l["qty"] or 0) for l in mls)
        V = sum(abs(l["mv_lakh"] or 0) for l in mls)
        N = sum(x["n"] for x in lg)
        side = -1 if lg[0]["side"] == "written" else 1
        if len({x["side"] for x in lg}) > 1:   # bought and written legs on one untyped line: cannot split by value
            lg = [x for x in lg if x["side"] == lg[0]["side"]]
        fit = N > 0 and all(x["px"] for x in lg) and V > 0 and \
            abs(sum(Q * x["n"] / N * x["px"] for x in lg) / 1e5 - V) <= 0.03 * V
        if not fit:   # keep the main lines, signed by the note's side
            for l in mls:
                l.pop("_under", None)
                l["qty"], l["mv_lakh"] = side * abs(l["qty"] or 0), side * abs(l["mv_lakh"] or 0)
                l["pct"] = side * abs(l["pct"] or 0)
            continue
        under = mls[0]["_under"]
        for l in mls:
            lines.remove(l)
        for x in lg:   # one line per note leg: shares pro rata to contracts, value at the leg's own current price
            q = Q * x["n"] / N
            mv = q * x["px"] / 1e5
            lines.append(dict(name=f"{under} {'Call' if x['cp'] == 'C' else 'Put'} Option {x['month']}".strip(), isin=mls[0]["isin"],
                              ind="", qty=side * q, mv_lakh=side * mv, pct=side * mv / net_assets * 100 if net_assets else 0.0,
                              section="opt"))
    for x in legs:   # options only in the notes (files before Nov 2026): negligible premium, contracts as quantity
        if id(x) in used:
            continue
        lines.append(dict(name=f"{x['under']} {'Call' if x['cp'] == 'C' else 'Put'} Option", isin="", ind="", qty=x["n"],
                          mv_lakh=None, pct=1e-4 * (-1 if x["side"] == "written" else 1), section="opt"))
    for l in lines:  # a line with a market value but a blank % cell: % from net assets
        if l["pct"] is None:
            l["pct"] = 100 * l["mv_lakh"] / net_assets if net_assets and l["mv_lakh"] is not None else 0.0
    return dict(fund=fund, asof=asof, net_assets_cr=(net_assets or 0) / 100, lines=[classify(l) for l in lines],
                source="official", file=path.name)


PRISM_SEC = [  # heading text -> section, for Jio BlackRock's layout (Prism)
    (r"^(index|stock) options?", "opt"), (r"^(index|stock) futures?", "fut"), (r"^equity", "equity"),
    (r"government securit|state development", "gsec"), (r"treasury bill", "tbill"),
    (r"money market|certificate of deposit|commercial paper", "mm"),
    (r"debentures|bonds|securiti[sz]ed|debt instruments|zero coupon", "debt"),
    (r"real estate investment|infrastructure investment|reit|invit", "reit"), (r"mutual fund", "mf"),
]


def parse_prism(rows: list[tuple], path: Path, fund: str) -> dict:
    """Jio BlackRock (Prism): options sit in the main table under 'Index Options' / 'Stock Options', signed
    (bought positive, written negative), inside the 100%. TREPS, margin and net receivables are single rows with
    no heading. Futures are in a separate 'Derivatives' table after 'Grand Total' (columns: name, Long/Short,
    industry, quantity, value, % to net assets), outside the 100%."""
    h, col = find_header(rows)
    asof = _asof(c for r in rows[:6] for c in r if isinstance(c, str))
    lines, section, net_assets, k = [], None, None, h + 1
    while k < len(rows):
        r = tuple(rows[k]) + (None,) * 10
        k += 1
        name = str(r[col["name"]] or "").strip()
        low = name.lower()
        if not name:
            continue
        if low.startswith("grand total"):
            net_assets = num(r[col["mv"]])
            break
        if low.startswith(("sub total", "subtotal", "total", "(b) unlisted", "(b) privately")):
            continue
        isin = str(r[col["isin"]] or "").strip() if "isin" in col else ""
        qty, mv, pct = num(r[col["qty"]]), num(r[col["mv"]]), num(r[col["pct"]])
        if mv is None and pct is None:  # heading
            for rx, sec in PRISM_SEC:
                if re.search(rx, low):
                    section = sec
                    break
            continue
        sec = ("treps" if re.search(r"treps|tri-?party|reverse repo", low) else
               "cash" if re.search(r"margin|net receivable|net current|payable", low) else section)
        lines.append(dict(name=name, isin=isin if re.match(r"^IN[A-Z0-9]{10}$", isin) else "",
                          ind=str(r[col["ind"]] or "").strip() if "ind" in col else "", qty=qty, mv_lakh=mv, pct=pct,
                          section=sec))
    # the derivatives table after Grand Total: futures only (options are already in the main table)
    hdr = next((i for i in range(k, len(rows)) if rows[i] and any("long / short" in str(c or "").lower() for c in rows[i])), None)
    if hdr is not None:
        H = [str(c or "").lower() for c in rows[hdr]]
        ci = {key: next(j for j, c in enumerate(H) if s in c) for key, s in
              (("name", "name of"), ("ls", "long / short"), ("ind", "industry"), ("qty", "quantity"), ("mv", "value"),
               ("pct", "net asset"))}
        for r in rows[hdr + 1:]:
            r = tuple(r) + (None,) * 10
            name = str(r[ci["name"]] or "").strip()
            low = name.lower()
            if low.startswith("total") or low.startswith("*") or low.startswith("("):
                break
            ls = str(r[ci["ls"]] or "").strip().lower()
            if ls not in ("long", "short"):
                continue
            sign = -1 if ls == "short" else 1
            qty, mv, pct = num(r[ci["qty"]]), num(r[ci["mv"]]), num(r[ci["pct"]])
            lines.append(dict(name=name, isin="", ind=str(r[ci["ind"]] or "").strip(),
                              qty=sign * abs(qty or 0), mv_lakh=sign * abs(mv or 0), pct=sign * abs(pct or 0),
                              section="fut"))
    scale = 100.0 if sum(abs(l["pct"] or 0) for l in lines) < 5 else 1.0
    for l in lines:
        l["pct"] = (l["pct"] or 0) * scale
    lines = [classify(l) for l in lines]
    _match_abbrev(lines)
    return dict(fund=fund, asof=asof, net_assets_cr=(net_assets or 0) / 100, lines=lines,
                source="official", file=path.name)


def _match_abbrev(lines: list[dict]) -> None:
    """Futures and options named with NSE's contract abbreviations ('Life Insurance Corpora', 'Ultra Tech Cement
    Ltd', 'Steel Author Of Ind Ltd', 'Hdfc Life Insurance Coltd') are pointed at the one equity line in the same
    file whose name they abbreviate: every word a prefix of the matching word, or the whole name, spaces removed,
    a prefix. Left alone when no line or more than one line fits."""
    def words(n):
        w = re.sub(r"[^a-z0-9 ]", " ", n.lower()).split()
        w = [re.sub(r"ltd$", "", x) for x in w if x not in ("ltd", "limited", "the")]
        return [x for x in w if x]
    eq = [l["name"] for l in lines if l["kind"] == "EQ"]
    keys = {ukey(n) for n in eq}
    for l in lines:
        if l["kind"] not in ("FUT", "OPT") or ukey(l["under"]) in keys:
            continue
        fw = words(l["under"])
        if len("".join(fw)) < 6:
            continue
        hits = [n for n in eq if (len(fw) <= len(words(n)) and all(b.startswith(a) for a, b in zip(fw, words(n))))
                or "".join(words(n)).startswith("".join(fw))]
        if len(set(hits)) == 1:
            l["under"] = hits[0]


TATA_SEC = [  # heading text -> section, for Tata's half-yearly layout (Titanium)
    (r"stock future|index future", "fut"), (r"stock option|index option", "opt"), (r"^equity", "equity"),
    (r"real estate investment|infrastructure investment|reit|invit", "reit"),
    (r"government securities", "gsec"), (r"debentures|bonds|^debt instruments", "debt"), (r"money market", "mm"),
    # Titanium asset allocator (Nov 2026): physical gold and silver held, hedged by short MCX futures, in two blocks
    # with no ISIN and no Long/Short cell: quantity, market value, % are the last three numbers
    (r"commodity derivative", "commfut"), (r"commodit", "comm"),
]


def parse_tata(rows: list[tuple], path: Path, fund: str) -> dict:
    """Tata (Titanium). Monthly portfolio from Jan 2026 (alternate months) and the half-yearly file: columns name,
    yield, industry/rating, ISIN, quantity, market value, % to NAV. The name column is read from the header (from
    Jul 2026 column A is an index link and names are in B). Market value is in Rs lakh, or in rupees where the header
    says 'MKT VAL(Rs.)' / 'MKT VAL' (Jan, May 2026). Derivative rows carry a Long/Short or Call/Put Option cell and
    sometimes no ISIN, so they are read from that cell onwards: quantity, value, % (the last three numbers). May 2026
    states options at notional value; where the other lines already add to 100%, options keep only their sign
    (0.0001% of NAV), as for Apex. Repo and net current assets are single rows. Ends at 'Net Assets'."""
    asof = _asof(c for r in rows[:14] for c in r if isinstance(c, str))
    if asof is None:
        for r in rows[:14]:
            for c in r:
                m = re.search(r"as on\s+(\d{1,2})-(\d{1,2})-(\d{2})\b", str(c or ""), re.I)
                if m:
                    asof = f"20{m.group(3)}-{int(m.group(2)):02d}-{int(m.group(1)):02d}"
    hdr = next((i for i, r in enumerate(rows[:30]) if any(isinstance(c, str) and "NAME OF THE INSTRUMENT" in c.upper()
                                                           for c in r)), 0)
    H = [str(c or "").upper() for c in rows[hdr]]
    nc = next((j for j, c in enumerate(H) if "NAME OF THE INSTRUMENT" in c), 0)
    mvh = next((c for c in H if "MKT VAL" in c), "")
    unit = 1.0 if ("LAC" in mvh or "LAKH" in mvh) else 1e-5  # Rs -> Rs lakh
    lines, section, net_assets = [], None, None
    for r in rows[hdr + 1:]:
        cells = list(r) + [None] * 4
        name = str(cells[nc] or "").strip()
        low = name.lower()
        if not name:
            continue
        nums = [num(c) for c in cells[nc + 1:] if num(c) is not None]
        if low.startswith("net assets"):
            net_assets = nums[0] * unit if nums else None
            break
        if low.startswith(("portfolio total", "total", "sub total")) or low.endswith(" total"):
            continue
        tag_i = next((i for i, c in enumerate(cells) if isinstance(c, str) and re.match(
            r"^(long|short|call option|put option)$", c.strip(), re.I)), None)
        isin_i = next((i for i, c in enumerate(cells) if isinstance(c, str) and re.match(r"^IN[A-Z0-9]{10}$", c.strip())), None)
        if tag_i is not None and section in ("fut", "opt") and len(nums) >= 3:
            tag = cells[tag_i].strip().lower()
            after = [num(c) for c in cells[tag_i + 1:] if num(c) is not None]
            if len(after) < 3:
                continue
            qty, mv, pct = after[:3]  # quantity, value, % follow the tag; later columns are not positions
            sec = "opt" if "option" in tag else section
            nm = name + (" Call Option" if tag.startswith("call") else " Put Option" if tag.startswith("put")
                         else " FUT" if sec == "fut" else "")
            if sec == "fut":  # sign from Long/Short
                sgn = -1 if tag == "short" else 1
                qty, mv, pct = sgn * abs(qty), sgn * abs(mv), sgn * abs(pct)
            lines.append(dict(name=nm, isin="", ind="", qty=qty, mv_lakh=mv * unit, pct=pct, section=sec))
            continue
        if isin_i is None:
            if section in ("comm", "commfut") and len(nums) >= 3:
                qty, mv, pct = nums[-3:]
                lines.append(dict(name=name, isin="", ind="", qty=qty, mv_lakh=mv * unit, pct=pct, section=section))
                continue
            if re.search(r"repo|treps|tri-?party|net current|net receivable|cash", low) and len(nums) >= 2:
                lines.append(dict(name=name, isin="", ind="", qty=None, mv_lakh=nums[-2] * unit, pct=nums[-1],
                                  section="treps" if re.search(r"repo|treps|tri-?party", low) else "cash"))
                continue
            if not nums:  # heading
                for rx, sec in TATA_SEC:
                    if re.search(rx, low):
                        section = sec
                        break
            continue
        qty, mv, pct = (num(cells[isin_i + j]) if isin_i + j < len(cells) else None for j in (1, 2, 3))
        isin = cells[isin_i].strip()
        lines.append(dict(name=name, isin=isin, ind=str(cells[nc + 2] or "").strip(), qty=qty,
                          mv_lakh=mv * unit if mv is not None else None, pct=pct,
                          section="mf" if isin.startswith("INF") else section))   # INF... = mutual fund units
    base = sum(l["pct"] or 0 for l in lines if l["section"] not in ("fut", "opt"))
    if abs(base - 100) < 0.5:  # options stated at notional (May 2026): keep the sign only
        for l in lines:
            if l["section"] == "opt" and abs(l["pct"] or 0) > 0.05:
                l["pct"] = -1e-4 if (l["qty"] or 0) < 0 else 1e-4
    lines = [classify(l) for l in lines]
    _match_abbrev(lines)
    _option_detail(lines, rows)  # Long/Short option rows get Call/Put from the notes (Jul 2026 on)
    return dict(fund=fund, asof=asof, net_assets_cr=(net_assets or 0) / 100, lines=lines,
                source="official", file=path.name)


def sheet_for(wb, want: str):
    """The worksheet whose first rows name the wanted strategy (and that has a portfolio header), else None."""
    for w in wb.worksheets:
        top = " ".join(str(c) for r in w.iter_rows(max_row=6, values_only=True) for c in r if c)
        if re.search(want, top, re.I) and not re.match(r"index\b", w.title, re.I):
            try:
                find_header([tuple(r) for r in w.iter_rows(max_row=40, values_only=True)])
            except ValueError:
                continue
            return w
    return None


def parse_official(path: Path, fund: str, want: str | None = None):
    """want: regex naming another strategy's sheet in a multi-strategy AMC workbook (default: the hybrid fund)."""
    wb = openpyxl.load_workbook(path, read_only=True, data_only=True)
    top = [tuple(r) for r in wb.worksheets[0].iter_rows(max_row=6, values_only=True)]
    toptext = " ".join(str(c) for r in top for c in r if c)
    if want:
        ws_ = sheet_for(wb, want)
        if ws_ is None:
            raise ValueError(f"no sheet for /{want}/")
        if re.search(r"titanium", want, re.I):
            ws_.reset_dimensions()
            return parse_tata([tuple(r) for r in ws_.iter_rows(values_only=True)], path, fund)
        return _parse_generic(ws_, path, fund)
    tsheet = ("THLSFSIF" if "THLSFSIF" in wb.sheetnames else
              next((n for n in wb.sheetnames if re.search(r"titanium hybrid", n, re.I)), None) or
              (wb.sheetnames[0] if re.search(r"Titanium Hybrid", toptext, re.I) else None))
    if tsheet:  # Tata (Titanium): monthly from Jan 2026 (alternate months), half-yearly 31 Mar 2026; one layout
        ws_ = wb[tsheet]
        ws_.reset_dimensions()
        return parse_tata([tuple(r) for r in ws_.iter_rows(values_only=True)], path, fund)
    if re.match(r"Prism Hybrid", toptext.strip(), re.I):
        return parse_prism([tuple(r) for r in wb.worksheets[0].iter_rows(values_only=True)], path, fund)
    if re.search(r"ICICI Prudential", toptext, re.I):
        return parse_icici([tuple(r) for r in wb.worksheets[0].iter_rows(values_only=True)], path, fund)
    if any(r and str(r[0] or "").strip().lower().startswith("name of instrument") for r in top) and \
            re.search(r"portfolio of infinity", toptext, re.I):
        return parse_kotak([tuple(r) for r in wb.worksheets[0].iter_rows(values_only=True)], path, fund)
    ws = wb.worksheets[0]
    for w in wb.worksheets:  # multi-strategy files (e.g. Apex: Index, SIFAHLS, SIFAE100, SIFAELS): take the hybrid sheet
        top = " ".join(str(c) for r in w.iter_rows(max_row=4, values_only=True) for c in r if c)
        if re.search(r"hybrid\s+long", top, re.I):
            try:  # an index sheet can name the fund too; require a portfolio header row
                find_header([tuple(r) for r in w.iter_rows(max_row=40, values_only=True)])
            except ValueError:
                continue
            ws = w
            break
    return _parse_generic(ws, path, fund)


def _parse_generic(ws, path: Path, fund: str):
    rows = [tuple(r) for r in ws.iter_rows(values_only=True)]
    asof = None
    for r in rows[:8]:
        for c in r:
            if isinstance(c, str):
                m = re.search(r"as on\s+(.+)$", c, re.I)
                if m:
                    for fmt in ("%d %B, %Y", "%d %B %Y", "%d-%m-%Y", "%d/%m/%Y", "%d-%b-%Y", "%B %d, %Y", "%d %b %Y", "%d %b, %Y"):
                        try:
                            asof = datetime.strptime(re.sub(r",\s*", ", ", m.group(1).strip().rstrip(".")), fmt).date()  # 'May 31,2026'
                            break
                        except ValueError:
                            pass
    if asof is None:  # 'PORTFOLIO STATEMENT AS ON :' followed by a date cell (SBI, Magnum)
        for r in rows[:8]:
            for j, c in enumerate(r):
                if isinstance(c, str) and re.search(r"as on\s*:?\s*$", c, re.I):
                    d = next((x for x in r[j + 1:] if isinstance(x, datetime)), None)
                    if d:
                        asof = d.date()
    h, col = find_header(rows)
    lines, section, net_assets, scale = [], None, None, None
    end = len(rows)
    for k, r in enumerate(rows[h + 1:], start=h + 1):
        nm = r[col["name"]] if col.get("name") is not None and col["name"] < len(r) else None
        if nm is not None and str(nm).strip().lower().startswith(("grand total", "net assets")):
            end = k
            break
    for r in rows[h + 1:]:
        name = r[col["name"]] if col.get("name") is not None and col["name"] < len(r) else None
        if name is None:
            continue
        name = str(name).strip()
        low = name.lower()
        if low.startswith("grand total") or low.startswith("net assets"):
            net_assets = num(r[col["mv"]])
            break
        if low.startswith(("sub total", "subtotal", "total")) or low.startswith(("(b) unlisted", "(b) privately")):
            continue
        pct, mv = num(r[col["pct"]]) if "pct" in col else None, num(r[col["mv"]]) if "mv" in col else None
        if pct is None and mv is None:  # heading row
            explicit = re.match(r"^(stock|index)(\s*/\s*(stock|index))?\s+(options?|futures?)$", low)
            for rx, sec in SECTION_RULES:
                if re.search(rx, low):
                    if sec in ("fut", "opt") and section not in ("deriv", "fut", "opt") and not explicit:
                        break
                    section = sec
                    break
            continue
        if "net receivable" in low or "net current" in low or "payable" in low or "margin" in low or "cash" == low:
            sec = "cash"
        else:
            sec = section
        isin = r[col["isin"]] if "isin" in col and col["isin"] < len(r) else None
        isin = str(isin).strip() if isin and re.match(r"^IN[A-Z0-9]{10}$", str(isin).strip()) else ""
        lines.append(dict(name=name, isin=isin, ind=str(r[col["ind"]]).strip() if "ind" in col and r[col["ind"]] else "",
                          qty=num(r[col["qty"]]) if "qty" in col else None, mv_lakh=mv, pct=pct, section=sec))
        if "hedging positions" in low:
            break
    # percent scale: fractions (0.0077) or percent (0.77)?
    tot = sum(abs(l["pct"] or 0) for l in lines)
    scale = 100.0 if tot < 5 else 1.0
    have_fut = any(l["section"] == "fut" for l in lines)
    have_opt = any(l["section"] == "opt" for l in lines)
    if not (have_fut and have_opt):
        # derivative tables after Grand Total: 'Stock Futures' (SBI/Magnum), and 'Index Options' / 'Stock Futures' /
        # 'Stock Options' (AlphaGrep/Eminence). Each row: name, Long/Short, quantity, value, %. The % is taken from
        # value / net assets in the main table's units, as the AMCs state it in percent even where the main table
        # uses fractions. Option type: '(Covered Call)' -> call; an untagged Long option -> put, but only where the
        # file's own options note lists a put on that stock (Eminence, Nov 2026); otherwise left untyped.
        puts_noted = set()
        for r in rows[end + 1:]:
            c_ = [str(c).strip().lower() if c is not None else "" for c in r]
            if "put" in c_:
                puts_noted.add(ukey(str(next(c for c in r if c not in (None, "")))))
        tail_sec = None
        for r in rows[end + 1:]:
            cells = [c for c in r]
            txt = [str(c).strip() for c in cells if c not in (None, "")]
            if not txt:
                continue
            hm = re.match(r"^(stock|index)(\s*/\s*(stock|index))?\s+(futures?|options?)$", txt[-1] if len(txt) <= 2 else "", re.I)
            if hm and len(txt) <= 2 and not any(num(c) is not None for c in cells):
                tail_sec = "fut" if hm.group(4).lower().startswith("future") else "opt"
                continue
            if tail_sec is None:
                continue
            k = next((i for i, c in enumerate(cells) if isinstance(c, str) and c.strip().lower() in ("long", "short")), None)
            if k is None or k == 0:  # the table ends at its first row without Long / Short (sub total, notes)
                tail_sec = None
                continue
            nums_ = [num(c) for c in cells[k + 1:] if num(c) is not None]
            if len(nums_) < 2:
                continue
            side = cells[k].strip().lower()
            sign = -1 if side == "short" else 1
            qty, mv = abs(nums_[0]) * sign, abs(nums_[1]) * sign
            pct = (mv / net_assets * (100 if scale == 1 else 1)) if net_assets else None
            name = str(cells[k - 1]).strip()
            if tail_sec == "opt":
                base = re.sub(r"\s*\([^)]*\)\s*$", "", name)
                if re.search(r"call", name, re.I):
                    name = base + " Call Option"
                elif re.search(r"\bput\b", name, re.I) or (side == "long" and ukey(underlying_name(base)) in puts_noted):
                    name = base + " Put Option"
                else:
                    name = base
            if (tail_sec == "fut" and have_fut) or (tail_sec == "opt" and have_opt):
                continue  # the main table already lists this kind
            lines.append(dict(name=name, isin="", ind="", qty=qty, mv_lakh=mv, pct=pct, section=tail_sec))
    if not any(l["section"] in ("deriv", "fut", "opt") for l in lines):
        lines += derivative_notes(rows[end + 1:], scale)
    for l in lines:
        if l["pct"] is None and l["mv_lakh"] and net_assets:  # '#' = under 0.01% (SBI): from value / net assets
            l["pct"] = l["mv_lakh"] / net_assets * 100 / scale
        l["pct"] = (l["pct"] or 0) * scale
    lines = [classify(l) for l in lines]
    _option_detail(lines, rows)
    return dict(fund=fund, asof=asof.isoformat() if asof else None, net_assets_cr=(net_assets or 0) / 100,
                lines=lines, source="official", file=path.name)


def _option_detail(lines: list[dict], rows: list[tuple]) -> None:
    """Edelweiss (Altiva) option lines, two layouts.
    Oct 2025 - May 2026: options are named by NSE contract ('OPTSTKASHOKLEY24-Feb-2026CE'); the symbol is pointed
    at the stock or future in the same file with that NSE symbol.
    Jun 2026 on: the main table has one 'Short' line per underlying with no call/put; note (g) ('Other than hedging
    positions through options') lists each contract: underlying, Call/Put, number of contracts, current price. Each
    main-table line is split across its note lines, quantity by contracts and value by contracts x current price.
    Does nothing to files without these patterns."""
    sym = {}
    for l in lines:
        if l["kind"] in ("EQ", "FUT"):
            s_ = nse_symbol(l["name"], l.get("isin", ""))
            if s_:
                sym.setdefault(s_, l["name"])
    for l in lines:
        m = re.match(r"OPT(STK|IDX)([A-Z0-9&\-]+?)\d{2}-[A-Za-z]{3}-\d{4}(CE|PE)(\d+(\.\d+)?)?$", l["name"].replace(" ", ""))
        if m and l["kind"] in ("OPT", "IDXOPT"):  # contract name, strike optional ('...CE1700')
            l["opt"] = "C" if m.group(3) == "CE" else "P"
            l["under"] = sym.get(m.group(2), m.group(2)) if m.group(1) == "STK" else m.group(2)
            if not l["pct"]:  # premium rounds to 0.00% in the file: keep the sign
                l["pct"] = -1e-4 if (l["qty"] or 0) < 0 else 1e-4
    hdrs = [i for i, r in enumerate(rows) if r and sum(1 for c in r if isinstance(c, str) and re.match(
        r"^\s*(underlying|call\s*/\s*put|number of contracts)", c, re.I)) == 3]
    if not hdrs or not any(l["kind"] in ("OPT", "IDXOPT") and not l["opt"] for l in lines):
        return
    note = defaultdict(list)
    for hdr in hdrs:  # every table: hedging and other-than-hedging positions through options
        H = [str(c or "").lower().strip() for c in rows[hdr]]
        ci = {k: next((j for j, c in enumerate(H) if c.startswith(s_)), None) for k, s_ in
              (("u", "underlying"), ("cp", "call"), ("n", "number of contracts"), ("px", "current"))}
        for r in rows[hdr + 1:]:
            r = tuple(r) + (None,) * 10
            cp = str(r[ci["cp"]] or "").strip().lower()
            if cp not in ("call", "put"):
                break
            u = re.sub(r"-OPT-.*$", "", str(r[ci["u"]] or "").strip())  # 'ICICI BANK LTD.-OPT-27...' (Tata)
            px = num(r[ci["px"]]) if ci["px"] is not None else None
            note[ukey(u)].append((u, "C" if cp == "call" else "P", num(r[ci["n"]]) or 0, px or 0))
    for k, legs in note.items():  # one line per underlying and call/put
        agg = {}
        for u, cp, n, px in legs:
            a = agg.setdefault(cp, [u, cp, 0.0, 0.0])
            a[2] += n
            a[3] += n * px
        note[k] = [(u, cp, n, (v / n if n else 0)) for u, cp, n, v in agg.values()]
    out, merged = [], {}
    for l in lines:  # one main-table line per underlying (the file can list one per expiry)
        if l["kind"] in ("OPT", "IDXOPT") and not l["opt"]:
            l["under"] = l["name"]  # the stock's own name ('One 97 Communications Ltd.'), not the cleaned one
            m_ = merged.get(ukey(l["name"]))
            if m_:
                for f_ in ("qty", "mv_lakh", "pct"):
                    m_[f_] = (m_[f_] or 0) + (l[f_] or 0)
                continue
            merged[ukey(l["name"])] = l
        out.append(l)
    lines[:], out = out, []
    for l in lines:
        if l["kind"] not in ("OPT", "IDXOPT") or l["opt"]:
            out.append(l)
            continue
        key = ukey(l["under"])
        if key not in note and l["kind"] == "IDXOPT" or (key not in note and "index" in (l.get("ind") or "").lower()):
            key = next((k for k in note if index_band(note[k][0][0])), key)
        legs = note.get(key)
        n_tot = sum(x[2] for x in legs) if legs else 0
        if not legs or n_tot <= 0:
            out.append(l)
            continue
        w_tot = sum(x[2] * x[3] for x in legs)
        for u, cp, n, px in legs:
            w = (n * px / w_tot) if w_tot > 0 else n / n_tot
            under = u if index_band(u) else l["under"]
            nl = dict(l, name=f"{under} {'Call' if cp == 'C' else 'Put'} Option", qty=(l["qty"] or 0) * n / n_tot,
                      mv_lakh=(l["mv_lakh"] or 0) * w, pct=(l["pct"] or 0) * w)
            if not nl["pct"]:  # premium rounds to 0.00% in the file: keep the sign (as for Apex's notes)
                nl["pct"] = -1e-4 if (nl["qty"] or 0) < 0 else 1e-4
            nl = classify(nl)
            nl["under"] = under
            out.append(nl)
    lines[:] = out


NOTE_SEC = re.compile(r"^(?:\(([a-e])\)|([a-e])[.)])\s*(other than )?hedging positions? through (?:put |call )?(futures|options|swaps)", re.I)


def derivative_notes(rows: list[tuple], scale: float) -> list[dict]:
    """Derivative positions that some AMCs (e.g. Aditya Birla Sun Life for Apex) disclose only in the notes below
    GRAND TOTAL, in SEBI's note (3): (a) hedging futures, (b) other futures, (c) hedging options, (d) other options.
    Each line gives the underlying and Long/Short, and from mid-2026 a '% to Net Assets' column (futures: notional;
    options: premium value). No quantities. Where the column is missing, a futures section's stated total
    ('Total percentage of existing assets ... is 1.65%') is split evenly over its lines, and options get a
    negligible premium (0.0001% of NAV) so they still mark the stock as 'options written'.
    Returned in the main table's units (fraction or percent, per scale), signed: Short < 0, Long > 0."""
    out, sec, hdr, cur = [], None, None, []

    def flush():
        if not cur:
            return
        have = [x for x in cur if x["pct"] is not None]
        for x in cur:
            if x["pct"] is None:
                if sec == "fut" and x.get("sec_total") is not None and not have:
                    x["pct"] = x["sec_total"] / len(cur)
                else:
                    x["pct"] = 1e-4 / scale if sec == "opt" else 0.0  # 0.0001% of NAV, in table units
            x["pct"] = abs(x["pct"]) * (-1 if x.pop("side") == "short" else 1)
            x.pop("sec_total", None)
        out.extend(cur)
        cur.clear()

    for r in rows:
        cells = [c for c in r if c is not None and str(c).strip() != ""]
        if not cells:
            continue
        first = str(cells[0]).strip()
        m = NOTE_SEC.match(first)
        if m:
            flush()
            sec = {"futures": "fut", "options": "opt"}.get(m.group(4).lower())
            sec = None if re.search(r"\bis\s+nil\b", first, re.I) else sec
            hdr = None
            continue
        if sec is None:
            continue
        low = first.lower()
        if low.startswith("underlying"):
            hdr = [str(c).lower() if c is not None else "" for c in r]
            continue
        if low.startswith("total percentage"):
            t = re.search(r"([0-9.]+)\s*%", first)
            if t and cur:
                for x in cur:  # stated in percent; the main table is in fractions when scale == 100
                    x["sec_total"] = float(t.group(1)) / scale
            flush()
            sec = None if hdr is None else sec
            hdr = None
            continue
        if hdr is None:
            continue
        iu = 0
        H_ = [h.replace(" ", "") for h in hdr]
        il = next((i for i, h in enumerate(H_) if "long/short" in h), None)
        icp = next((i for i, h in enumerate(H_) if "call/put" in h), None)
        ip = next((i for i, h in enumerate(hdr) if "% to net" in h), None)
        iq = next((i for i, h in enumerate(hdr) if h.strip().startswith("quantity")), None)
        iv = next((i for i, h in enumerate(hdr) if "market" in h or "fair value" in h), None)
        side = str(r[il]).strip().lower() if il is not None and il < len(r) and r[il] is not None else ""
        cp = str(r[icp]).strip().lower() if icp is not None and icp < len(r) and r[icp] is not None else ""
        if side not in ("long", "short") and sec == "opt" and cp in ("call", "put"):
            # Call/Put given, Long/Short not (Mirae, Platinum): calls written, puts bought, as Groww shows for
            # Platinum on 30 Sep 2026 (23 calls written, 23 puts bought). Our assumption for this layout.
            side = "short" if cp == "call" else "long"
        if side not in ("long", "short"):
            continue
        und = str(r[iu]).strip() if r[iu] is not None else first
        pct = num(r[ip]) if ip is not None and ip < len(r) else None
        qty = num(r[iq]) if iq is not None and iq < len(r) else None
        mv = num(r[iv]) if iv is not None and iv < len(r) else None
        kind_ = "Futures" if sec == "fut" else ("Call Option" if cp == "call" else "Put Option" if cp == "put" else "Options")
        out_name = f"{und} {kind_}"  # suffixes underlying_name() strips
        cur.append(dict(name=out_name, isin="", ind="", qty=qty, mv_lakh=mv, pct=pct, section=sec, side=side))
    flush()
    return out


def classify(l: dict) -> dict:
    name, sec = l["name"], l["section"]
    ib = index_band(name)
    ot = opt_type(name)
    if sec == "equity":
        kind = "EQ"
    elif sec in ("deriv", "fut", "opt"):
        if ot or sec == "opt":
            kind = "IDXOPT" if ib else "OPT"
        else:
            kind = "IDXFUT" if ib else "FUT"
    elif sec in ("debt",):
        kind = "GSEC" if (l.get("ind", "").lower() == "sovereign") else "DEBT"
    elif sec in ("gsec",):
        kind = "GSEC"
    elif sec in ("mm", "tbill"):
        kind = "MM"
    elif sec == "treps":
        kind = "CASH"
    elif sec == "reit":
        kind = "REIT"
    elif sec == "mf":
        kind = "MF"
    elif sec == "irs":
        kind = "IRS"
    elif sec == "comm":
        kind = "COMM"
    elif sec == "commfut":
        kind = "COMMFUT"
    elif sec == "pref":
        kind = "EQ"
    else:
        kind = "CASH"
    l["kind"] = kind
    l["opt"] = ot or ""
    l["under"] = underlying_name(name) if kind in ("FUT", "OPT", "IDXFUT", "IDXOPT") else name
    return l


# ---------- Groww snapshot reader ----------
GROWW_KIND = {"Equity": "EQ", "Futures": "FUT", "PutOption": "OPT", "CallOption": "OPT", "IndexDeriv": "IDXFUT",
              "IndexFutures": "IDXFUT", "IndexOptions": "IDXOPT", "IndexPutLong": "IDXOPT", "REIT": "REIT",
              "InvIT": "REIT", "DebtMF": "MF"}


def parse_groww(path: Path, fund: str):
    lines = []
    for raw in path.read_text().splitlines():
        p = [x.strip() for x in raw.split("|")]
        if len(p) < 3:
            continue
        try:
            pct = float(p[2])
        except ValueError:
            continue
        kind = GROWW_KIND.get(p[1], "OTHER")
        ot = "P" if p[1] in ("PutOption", "IndexPutLong") else "C" if p[1] == "CallOption" else opt_type(p[0]) or ""
        lines.append(dict(name=p[0], isin="", ind="", qty=None, mv_lakh=None, pct=pct, section="", kind=kind, opt=ot,
                          under=underlying_name(p[0]) if kind in ("FUT", "OPT", "IDXFUT", "IDXOPT") else p[0]))
    return dict(fund=fund, asof="2026-09-30", net_assets_cr=None, lines=lines, source="groww_page", file=path.name)


# ---------- Groww scheme-record snapshot ----------
def groww_kind(inst: str, nature: str, name: str):
    ib, ot = index_band(name), opt_type(name)
    if nature == "REALEST":
        return "REIT", ""
    if nature == "MF":
        return "MF", ""
    if nature == "CASH" or inst == "CBLO":
        return "CASH", ""
    if nature == "DEBT":
        if inst == "Interest Rate Swap":
            return "IRS", ""
        if inst in ("GOI Securities", "State Development Loan"):
            return "GSEC", ""
        if inst in ("Treasury Bills", "Certificate of Deposit", "Commercial Paper"):
            return "MM", ""
        return "DEBT", ""
    if inst == "Equity":
        return "EQ", ""
    if inst in ("Call Option", "Put Option", "Options"):
        o = "C" if inst == "Call Option" else "P" if inst == "Put Option" else (ot or "")
        return ("IDXOPT" if ib else "OPT"), o
    if inst == "Index Derivatives":
        return ("IDXOPT", ot) if ot else ("IDXFUT", "")
    if inst == "Futures":
        return ("IDXFUT" if ib else "FUT"), ""
    return "EQ", ""


def parse_groww_api(path: Path, fund: str):
    import json
    d = json.loads(path.read_text())
    lines = []
    for h in d["holdings"]:
        name = h["company_name"] or ""
        base = norm(underlying_name(name))
        if base in GROWW_RENAME:
            name = name.replace(re.match(r"\s*tata motors( ltd\.?| limited)?", name, re.I).group(0), GROWW_RENAME[base])
        kind, ot = groww_kind(h["instrument_name"] or "", h["nature_name"] or "", name)
        lines.append(dict(name=name, isin="", ind=h.get("sector_name") or "", qty=None,
                          mv_lakh=(h["market_value"] or 0) * 100, pct=h["corpus_per"] or 0.0, section="", kind=kind, inst=h["instrument_name"] or "",
                          opt=ot, under=underlying_name(name) if kind in ("FUT", "OPT", "IDXFUT", "IDXOPT") else name))
    unsigned_futures_fix(lines, f"{fund} {path.name}")
    # net assets = the portfolio's own market values summed (Groww's 'aum' field can move to a later month-end)
    net = sum((h.get("market_value") or 0) for h in d["holdings"]) or d.get("aum")
    return dict(fund=fund, asof=d["portfolio_date"], net_assets_cr=net, lines=lines, source="groww",
                file=path.name)


def unsigned_futures_fix(lines: list[dict], label: str) -> int:
    """Some copies list every futures line as a positive value (RedHex 31 Oct 2026 on Groww: 61 futures, all
    positive, each 0.5-1% above the same stock's value; NAV beta 0.05). Groww normally signs shorts negative.
    A file is treated as unsigned only when it has no negative stock futures at all and at least 80% of its
    positive stock futures sit at 99-104% of a held position in the same stock (stock plus its futures premium):
    then every positive stock future in that file is read as a short (arbitrage leg). Isolated matches in signed
    files are left alone. Returns the number of lines flipped."""
    fut = [l for l in lines if l["kind"] == "FUT"]
    pos = [l for l in fut if l["pct"] > 0]
    if not pos or any(l["pct"] < 0 for l in fut):
        return 0
    eq: dict[str, float] = {}
    for l in lines:
        if l["kind"] == "EQ":
            k = norm(l["under"]); eq[k] = eq.get(k, 0.0) + l["pct"]
    paired = sum(1 for l in pos if eq.get(norm(l["under"]), 0) > 0 and 0.99 <= l["pct"] / eq[norm(l["under"])] <= 1.04)
    if paired < 0.8 * len(pos):
        return 0
    for l in pos:
        l["pct"] = -l["pct"]
        if l.get("mv_lakh"):
            l["mv_lakh"] = -l["mv_lakh"]
    print(f"  {label}: {len(pos)} futures listed without sign, {paired} paired with an equal stock; read as short")
    return len(pos)


# ---------- analytics ----------
def band_of(l: dict, eq_by_under: dict):
    if l["kind"] in ("IDXFUT", "IDXOPT"):
        return index_band(l["name"]) or "Large"
    if l.get("isin") and l["isin"] in CAP_ISIN:
        return CAP_ISIN[l["isin"]]["band"]
    e = eq_by_under.get(ukey(l["under"]))
    if e and e.get("isin") in CAP_ISIN:
        return CAP_ISIN[e["isin"]]["band"]
    rec = cap_by_name(l["under"]) or (cap_by_name(e["name"]) if e else None) or cap_by_name(l["name"])
    return rec["band"] if rec else "Unclassified"


def summarise(p: dict) -> tuple[dict, list[dict]]:
    L = p["lines"]
    eq = [l for l in L if l["kind"] == "EQ"]
    eq_by_under = {ukey(l["name"]): l for l in eq}
    agg = defaultdict(float)
    for l in L:
        agg[l["kind"]] += l["pct"]
        l["band"] = band_of(l, eq_by_under) if l["kind"] in ("EQ", "FUT", "OPT", "IDXFUT", "IDXOPT") else ""
    # same-stock hedge: futures on a stock the fund also holds
    fut_by = defaultdict(float)
    for l in L:
        if l["kind"] == "FUT":
            fut_by[ukey(l["under"])] += l["pct"]
    # stocks with a call written on them (covered calls) and with a put written (extra long exposure)
    call_written = {ukey(l["under"]) for l in L if l["kind"] == "OPT" and l["pct"] < 0 and l.get("opt") == "C"}
    put_written = {ukey(l["under"]) for l in L if l["kind"] == "OPT" and l["pct"] < 0 and l.get("opt") == "P"}
    opt_untyped = {ukey(l["under"]) for l in L if l["kind"] == "OPT" and l["pct"] < 0 and not l.get("opt")}
    hedged = unhedged = unhedged_cc = unhedged_ow = 0.0
    for l in eq:
        k = ukey(l["name"])
        f = fut_by.get(k, 0.0)
        h = max(min(l["pct"], -f) if f < 0 else 0.0, 0)
        hedged += h
        unhedged += l["pct"] - h
        if k in call_written:
            unhedged_cc += l["pct"] - h
        elif k in opt_untyped:          # source does not say call or put (Groww's generic "Options" lines)
            unhedged_ow += l["pct"] - h
    naked_short = sum(v for k, v in fut_by.items() if v < 0 and k not in eq_by_under)
    long_fut = sum(v for v in fut_by.values() if v > 0)
    longs = sorted((l["pct"] for l in eq), reverse=True)
    eq_tot = sum(longs) or 1e-9
    w = [x / eq_tot for x in longs]
    net_by_stock = defaultdict(float)
    for l in eq:
        net_by_stock[ukey(l["name"])] += l["pct"]
    for k, v in fut_by.items():
        net_by_stock[k] += v
    net_sorted = sorted(net_by_stock.values(), key=abs, reverse=True)
    band_long, band_net = defaultdict(float), defaultdict(float)
    for l in L:
        if l["kind"] == "EQ":
            band_long[l["band"]] += l["pct"]
            band_net[l["band"]] += l["pct"]
        elif l["kind"] in ("FUT", "IDXFUT"):
            band_net[l["band"]] += l["pct"]
    opt = [l for l in L if l["kind"] in ("OPT", "IDXOPT")]
    debt_rating = defaultdict(float)
    for l in (L if p["source"] == "official" else []):  # Groww carries no ratings
        if l["kind"] in ("DEBT", "GSEC", "MM"):
            r = (l.get("ind") or "").upper()
            b = "Sovereign" if ("SOVEREIGN" in r or l["kind"] == "GSEC") else "AAA / A1+" if ("AAA" in r or "A1+" in r) \
                else "AA" if "AA" in r else "Below AA / unrated" if r else "Unrated"
            debt_rating[b] += l["pct"]
    stocks_etc = agg["EQ"] + agg["REIT"] + agg["MF"] + agg["OPT"] + agg["IDXOPT"] + agg["COMM"]
    # ---- trading strategies, stock by stock: every rupee of a held stock lands in exactly one bucket ----
    pos = defaultdict(lambda: defaultdict(float))   # key -> {fs: short fut, fl: long fut, cw, pw, cb, pb, uw, ub}
    for l in L:
        if l["kind"] == "FUT":
            pos[ukey(l["under"])]["fs" if l["pct"] < 0 else "fl"] += l["pct"]
        elif l["kind"] == "OPT":
            t = l.get("opt") or "u"
            side = "w" if l["pct"] < 0 else "b"
            pos[ukey(l["under"])][(t.lower() if t != "u" else "u") + side] += l["pct"]
    eqw = defaultdict(float)
    eqname, eqisin = {}, {}
    for l in eq:
        eqw[ukey(l["name"])] += l["pct"]
        eqname.setdefault(ukey(l["name"]), l["name"])
        if l.get("isin"):
            eqisin.setdefault(ukey(l["name"]), l["isin"])
    eqband = {ukey(l["name"]): (l.get("band") or "Unclassified").lower() for l in eq}
    st = defaultdict(float)
    for k, wk in eqw.items():
        q = pos.get(k, {})
        # F&O stock: on NSE's stock-futures list at that month-end, or carrying its own future / option line here
        fno = bool(q) or is_fno(eqname.get(k, ""), eqisin.get(k, ""), p.get("asof") or "")
        st[("fno_" if fno else "nonfno_") + eqband.get(k, "unclassified")] += wk
        arb = max(min(wk, -q.get("fs", 0.0)), 0.0)
        st["arb"] += arb
        r = wk - arb
        if is_ipo(eqname.get(k, ""), p.get("asof") or "", eqisin.get(k, "")):
            st["ipo"] += r             # IPO / new listing, the part not held against a future
            st["n_ipo"] += 1
            st["ipo_total"] += wk
            if fno:                    # an F&O new listing held without its own future or option is plain long
                st["fno_plain"] += r; st["fno_strategy"] += arb
            continue
        cw, pw, cb, pb, uw = q.get("cw", 0) < 0, q.get("pw", 0) < 0, q.get("cb", 0) > 0, q.get("pb", 0) > 0, q.get("uw", 0) < 0
        if cw and pw:
            st["cc_put"] += r          # stock + call written + put written (covered strangle)
        elif cw and pb:
            st["collar"] += r          # stock + call written + put bought
        elif cw:
            st["cc"] += r              # covered call
        elif pb:
            st["prot_put"] += r        # stock + put bought
        elif pw:
            st["put_on_held"] += r     # stock + put written: adds downside
        elif uw:
            st["opt_untyped"] += r     # options written, type not disclosed
        else:
            st["plain"] += r
        if fno:                        # F&O stock: in a strategy (own future sold, option written/bought) vs plain long
            plain_part = r if not (cw or pw or pb or uw) else 0.0
            st["fno_plain"] += plain_part; st["fno_strategy"] += wk - plain_part
        if q.get("fs", 0.0) < -wk:     # more futures sold than stock held: the excess is a naked short
            st["ov_short_fut"] += q.get("fs", 0.0) + wk
    for k, q in pos.items():
        if k in eqw:
            st["ov_long_fut"] += q.get("fl", 0.0)
            continue
        st["ov_long_fut"] += q.get("fl", 0.0)
        st["ov_short_fut"] += q.get("fs", 0.0)
        if q.get("cw", 0) < 0 and q.get("pw", 0) < 0:
            st["n_short_strangle"] += 1; st["prem_short_strangle"] += q["cw"] + q["pw"]
        elif q.get("pw", 0) < 0:
            st["n_naked_put"] += 1; st["prem_naked_put"] += q["pw"]
        elif q.get("cw", 0) < 0:
            st["n_naked_call"] += 1; st["prem_naked_call"] += q["cw"]
        if q.get("uw", 0) < 0:
            st["n_untyped_unheld"] += 1; st["prem_untyped_unheld"] += q["uw"]
    for l in L:
        if l["kind"] == "IDXOPT":
            t, side = (l.get("opt") or "u"), ("bought" if l["pct"] > 0 else "written")
            st[f"n_idx_{t.lower()}_{side}"] += 1
            st[f"prem_idx_{t.lower()}_{side}"] += l["pct"]
    s = dict(
        fund=p["fund"], asof=p["asof"], source=p["source"], file=p["file"],
        aum_cr=round(p["net_assets_cr"], 2) if p["net_assets_cr"] else None,
        equity_long=agg["EQ"], stock_fut_short=sum(v for v in fut_by.values() if v < 0), stock_fut_long=long_fut,
        index_fut=agg["IDXFUT"], options_premium=agg["OPT"] + agg["IDXOPT"],
        n_opt_written=sum(1 for l in opt if l["pct"] < 0), n_opt_bought=sum(1 for l in opt if l["pct"] > 0),
        n_calls_written=sum(1 for l in opt if l["pct"] < 0 and l["opt"] == "C"),
        n_puts_written=sum(1 for l in opt if l["pct"] < 0 and l["opt"] == "P"),
        index_put_bought=any(l["kind"] == "IDXOPT" and l["pct"] > 0 for l in opt),
        debt=agg["DEBT"] + agg["GSEC"], money_market=agg["MM"],
        # Groww lists futures at notional with an offsetting cash line; cash is therefore the residual after stocks,
        # options, debt, money market, REITs/InvITs and fund units (the project's convention), as for official files.
        cash=(100 - stocks_etc - agg["DEBT"] - agg["GSEC"] - agg["MM"] - agg["IRS"]) if p["source"] == "groww" else agg["CASH"],
        reit_invit=agg["REIT"], commodity=agg["COMM"], commodity_fut=agg["COMMFUT"],
        mf_units=agg["MF"], irs=agg["IRS"],
        debt_cash_residual=(100 - stocks_etc) if p["source"] == "groww_page" else None,
        hedged_same_stock=hedged, unhedged_long=unhedged, naked_stock_short=naked_short,
        # trading-strategy decomposition (% of NAV; the s_ and f_ fields add to 100)
        s_arb=st["arb"], s_cc=st["cc"], s_cc_put=st["cc_put"], s_collar=st["collar"], s_prot_put=st["prot_put"],
        s_put_on_held=st["put_on_held"], s_opt_untyped=st["opt_untyped"], s_plain=st["plain"],
        s_ipo=st["ipo"], n_ipo=int(st["n_ipo"]), ipo_total=st["ipo_total"],
        **{k: st[k] for k in FNO_FIELDS},
        s_opt_premium=agg["OPT"] + agg["IDXOPT"],
        f_gsec=agg["GSEC"], f_corp=agg["DEBT"], f_mm=agg["MM"], f_reit=agg["REIT"], f_units=agg["MF"],
        f_tbill=sum(l["pct"] for l in L if l["kind"] == "MM" and is_tbill(l)),
        f_cash=((100 - stocks_etc - agg["DEBT"] - agg["GSEC"] - agg["MM"] - agg["IRS"]) if p["source"] == "groww" else agg["CASH"]) + agg["IRS"],
        ov_long_fut=st["ov_long_fut"], ov_short_fut=st["ov_short_fut"], ov_idx_fut=agg["IDXFUT"],
        **{k: st[k] for k in ("n_naked_put", "prem_naked_put", "n_naked_call", "prem_naked_call", "n_short_strangle",
                               "prem_short_strangle", "n_untyped_unheld", "prem_untyped_unheld")},
        **{k: v for k, v in st.items() if k.startswith(("n_idx_", "prem_idx_"))},
        unhedged_covered_call=unhedged_cc, unhedged_opt_untyped=unhedged_ow, unhedged_plain=unhedged - unhedged_cc - unhedged_ow,
        n_put_written_stocks=len(put_written),
        opt_written_premium=sum(l["pct"] for l in opt if l["pct"] < 0), opt_bought_premium=sum(l["pct"] for l in opt if l["pct"] > 0),
        hedged_share=hedged / eq_tot * 100 if eq else 0,
        net_equity=agg["EQ"] + agg["FUT"] + agg["IDXFUT"],
        gross_equity=agg["EQ"] + sum(abs(l["pct"]) for l in L if l["kind"] in ("FUT", "IDXFUT")),
        n_stocks=len(eq), top10_long=sum(longs[:10]), top10_share=sum(w[:10]) * 100,
        hhi_long=sum(x * x for x in w) * 10000, eff_n=1 / sum(x * x for x in w) if w else 0,
        top10_net=sum(abs(x) for x in net_sorted[:10]),
        long_large=band_long["Large"], long_mid=band_long["Mid"], long_small=band_long["Small"],
        long_unclassified=band_long["Unclassified"],
        net_large=band_net["Large"], net_mid=band_net["Mid"], net_small=band_net["Small"],
        net_unclassified=band_net["Unclassified"],
        **{f"debt_{k.split()[0].lower().replace('/', '')}": v for k, v in debt_rating.items()},
    )
    return s, L


def trades(prev: dict, cur: dict) -> list[dict]:
    """Quantity changes between two official files of one fund (equity and stock futures)."""
    def book(p):
        b = {}
        for l in p["lines"]:
            if l["kind"] not in ("EQ", "FUT") or l["qty"] is None:
                continue
            k = (l["kind"], l["isin"] or norm(l["under"]))
            e = b.setdefault(k, dict(name=l["under"] if l["kind"] == "FUT" else l["name"], qty=0.0, pct=0.0, mv=0.0,
                                     band=l.get("band", "")))
            e["qty"] += l["qty"]
            e["pct"] += l["pct"]
            e["mv"] += l["mv_lakh"] or 0
        return b
    a, b = book(prev), book(cur)
    out = []
    for k in set(a) | set(b):
        pa, pb = a.get(k), b.get(k)
        qa, qb = (pa or {}).get("qty", 0.0), (pb or {}).get("qty", 0.0)
        if abs(qb - qa) < 1e-9:
            continue
        ref = pb or pa
        status = "new" if not pa else "exited" if not pb else ("added" if abs(qb) > abs(qa) else "reduced")
        px = (pb["mv"] / pb["qty"] * 1e5) if pb and pb["qty"] else (pa["mv"] / pa["qty"] * 1e5 if pa and pa["qty"] else 0)
        out.append(dict(fund=cur["fund"], from_date=prev["asof"], to_date=cur["asof"], leg="Stock" if k[0] == "EQ" else "Future",
                        name=ref["name"], band=ref.get("band", ""), qty_from=qa, qty_to=qb, qty_change=qb - qa,
                        pct_from=(pa or {}).get("pct", 0.0), pct_to=(pb or {}).get("pct", 0.0),
                        trade_value_cr=round((qb - qa) * px / 1e7, 3), status=status))
    out.sort(key=lambda r: -abs(r["trade_value_cr"]))
    return out


# Other strategies whose books sit in a multi-strategy AMC workbook already fetched for the hybrid fund:
# strategy key -> (folder holding the workbooks, regex naming the strategy's sheet). Sheet titles read 23 Dec 2026.
OFFICIAL_SHEETS = {
    "sif-163": ("altiva", r"altiva equity long-short fund"),      # AEEQLS
    "sif-120": ("altiva", r"altiva equity ex-top 100"),           # AEXTLS
    "sif-1": ("qsif", r"qsif equity long short fund"),            # qSIF1
    "sif-23": ("qsif", r"qsif equity ex top 100"),                # qSIF3
    "sif-90": ("qsif", r"qsif active asset allocator"),           # qSIF4
    "sif-116": ("qsif", r"qsif sector rotation"),                 # qSIF5
    "sif-99": ("titanium", r"titanium equity long"),              # TELSFSIF
    "sif-167": ("titanium", r"titanium active asset allocator"),  # TAAALSSIF
    "sif-159": ("magnum", r"magnum equity ex-top 100"),           # SIFMEEX100LSF
}


COMMODITY = re.compile(r"\b(gold|silver|crude|natural gas|copper|zinc|aluminium|etcd)\b", re.I)


def commodity_fix(p: dict) -> dict:
    """Exchange-traded commodity lines (gold, silver, ETCDs) that a source files under equity or stock futures.
    COMMFUT: commodity futures / ETCDs (exposure, no capital); COMM: physical commodity (a funded holding).
    Gold and silver ETFs stay as fund units."""
    for l in p["lines"]:
        if l["kind"] in ("EQ", "FUT") and COMMODITY.search(l["name"]) and not re.search(r"\b(etf|fund|bees|ltd|limited|co|corp|corporation|company|industries|finance|india)\b", l["name"], re.I):
            l["kind"] = "COMMFUT" if re.search(r"future|etcd|\bfut\b", l["name"] + " " + l.get("inst", ""), re.I) else "COMM"
    return p


def net_assets_fix(p: dict) -> dict:
    """Net assets implied by the file's own lines: each line's market value / its % of NAV. Where at least ten
    stock lines agree on one figure and the stated net assets differ from it by more than 2%, the stated figure was
    taken from the wrong place (qsif, Mar 2026: one workbook, the three strategies' totals cross-read) and the
    implied figure is used. The original is kept as net_assets_stated_cr."""
    import statistics
    na = p.get("net_assets_cr") or 0
    if p.get("source") != "official":
        return p
    imp = [l["mv_lakh"] / l["pct"] for l in p["lines"]
           if l["kind"] == "EQ" and l.get("mv_lakh") and l.get("pct") and abs(l["pct"]) >= 0.3]
    if len(imp) < 10:
        return p
    med = statistics.median(imp)          # lakh per 1% of NAV = net assets in crore
    agree = sum(1 for v in imp if abs(v / med - 1) <= 0.005) / len(imp)
    if agree >= 0.7 and med > 0 and (na <= 0 or abs(na / med - 1) > 0.02):
        p["net_assets_stated_cr"] = na
        p["net_assets_cr"] = med
        p["net_assets_note"] = f"stated net assets Rs {na:,.1f} cr replaced by Rs {med:,.1f} cr implied by {len(imp)} stock lines (value / % of NAV)"
    return p


def fill_option_values(off: dict, gp: dict) -> int:
    """Official files that list stock options only as placeholders (e.g. Platinum: +/-0.0001%, no value): take the
    values from Groww's copy of the same month, per underlying and option type, split evenly across the file's lines."""
    from collections import defaultdict
    opts = [l for l in off["lines"] if l["kind"] == "OPT"]
    types = defaultdict(set)   # call / put type the file leaves out: take Groww's when it shows one type for the stock
    for l in gp["lines"]:
        if l["kind"] == "OPT" and l.get("opt"):
            types[ukey(l["under"])].add(l["opt"])
    for l in opts:
        t = types.get(ukey(l["under"]))
        if not l.get("opt") and t and len(t) == 1:
            l["opt"] = next(iter(t))
            l["type_from"] = "groww"
    if not opts or any(l.get("mv_lakh") or abs(l["pct"] or 0) > 2e-4 for l in opts):
        return 0
    gv = defaultdict(float)
    for l in gp["lines"]:
        if l["kind"] == "OPT" and l.get("opt"):
            gv[(ukey(l["under"]), l["opt"])] += l["pct"] or 0.0
    by = defaultdict(list)
    for l in opts:
        by[(ukey(l["under"]), l.get("opt") or "")].append(l)
    n = 0
    for k, ls in by.items():
        v = gv.get(k)
        if v is None:
            continue
        for l in ls:
            l["pct"] = v / len(ls)
            l["mv_lakh"] = l["pct"] * off["net_assets_cr"] if off.get("net_assets_cr") else None   # cr x % = lakh
            l["value_from"] = "groww"
            n += 1
    off["option_values_from_groww"] = n
    return n


def collect(fund: str) -> list:
    """Every month-end book for one strategy, oldest first: official AMC files win; Groww fills months without one."""
    ports = []
    own = sorted((PORT / fund).glob(f"{fund}_hybrid_*.xlsx")) if (PORT / fund).exists() else []
    own += sorted((PORT / fund).glob(f"{fund}_official_*.xlsx")) if (PORT / fund).exists() else []
    for f in own:
        try:
            ports.append(parse_official(f, fund))
        except Exception as exc:  # report and continue; a new AMC layout needs a look
            print(f"  ! {f.name}: {exc}")
    if fund in OFFICIAL_SHEETS:
        folder, want = OFFICIAL_SHEETS[fund]
        for f in sorted((PORT / folder).glob(f"{folder}_hybrid_*.xlsx")) if (PORT / folder).exists() else []:
            try:
                ports.append(parse_official(f, fund, want))
            except ValueError:
                pass  # this month's workbook has no sheet for the strategy (not launched yet)
            except Exception as exc:
                print(f"  ! {f.name} [{fund}]: {exc}")
    have = {(p["asof"] or "")[:7] for p in ports}  # an official file for the month wins
    for gf in sorted((PORT / fund).glob("groww_*.json")) if (PORT / fund).exists() else []:
        gp = parse_groww_api(gf, fund)
        if gp["asof"][:7] not in have:
            ports.append(gp)
            have.add(gp["asof"][:7])
        else:
            for p in ports:
                if (p["asof"] or "")[:7] == gp["asof"][:7] and p["source"] == "official":
                    fill_option_values(p, gp)
    g = GROWW / f"{fund}.txt"
    if g.exists() and "2026-09" not in have:
        ports.append(parse_groww(g, fund))
    ports.sort(key=lambda p: p["asof"] or "")
    return [net_assets_fix(commodity_fix(p)) for p in ports]


def main() -> None:
    OUT.mkdir(parents=True, exist_ok=True)
    summaries, all_lines, changes, srcs = [], [], [], []
    for fund, (code, brand, page, category) in all_funds().items():
        ports = collect(fund)
        for p in ports:
            s, L = summarise(p)
            s["brand"], s["code"], s["category"] = brand, code, category
            summaries.append(s)
        latest = ports[-1] if ports else None
        if latest:
            for l in latest["lines"]:
                all_lines.append(dict(fund=fund, brand=brand, asof=latest["asof"], source=latest["source"], name=l["name"],
                                      isin=l["isin"], industry=l["ind"], kind=l["kind"], opt=l["opt"], underlying=l["under"],
                                      band=l.get("band", ""), qty=l["qty"], mv_lakh=l["mv_lakh"], pct=round(l["pct"], 4),
                                      listed=listed_on(l["name"]) if l["kind"] == "EQ" else "",
                                      ipo=is_ipo(l["name"], latest["asof"], l.get("isin") or "") if l["kind"] == "EQ" else False))
        off = [p for p in ports if p["source"] == "official"]
        for a, b in zip(off, off[1:]):
            for t in trades(a, b):
                t["brand"] = brand
                changes.append(t)
        srcs.append(dict(fund=fund, brand=brand, code=code, disclosure_page=page,
                         official_months=";".join(p["asof"] for p in off), latest_asof=latest["asof"] if latest else "",
                         latest_source=latest["source"] if latest else "none",
                         automated="yes (AMC file)" if fund == "arudha" else "yes (Groww)" if latest and latest["source"] == "groww"
                         else "no (drop the AMC file in data/monitor/portfolios/%s/)" % fund))
        print(f"  {brand:9s} {len(ports)} portfolio(s): " + ", ".join(f"{p['asof']}[{p['source'][0]}]" for p in ports))

    def write(name, rows):
        if not rows:
            return
        keys = []
        for r in rows:
            for k in r:
                if k not in keys:
                    keys.append(k)
        with open(OUT / name, "w", newline="") as f:
            w = csv.DictWriter(f, fieldnames=keys)
            w.writeheader()
            for r in rows:
                w.writerow({k: (round(v, 4) if isinstance(v, float) else v) for k, v in r.items()})
    write("hold_summary.csv", summaries)
    write("hold_lines.csv", all_lines)
    write("hold_changes.csv", changes)
    write("hold_sources.csv", srcs)
    print(f"summaries {len(summaries)}, lines {len(all_lines)}, trades {len(changes)}")


if __name__ == "__main__":
    main()
