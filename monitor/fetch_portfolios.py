"""Download new official monthly portfolio files where the AMC publishes plain links.

Automated today (amc_files()): Arudha (plain links on arudhasif.com/downloads/), iSIF (ICICI's public downloads API),
Infinity (Kotak's public forms API), qsif, Prism, Platinum and Eminence (each disclosure page's own list), Titanium
(half-yearly full portfolio, plain links); the pages are the ones AMFI lists
at amfiindia.com/sif/sif-online-center/portfolio-disclosure. The others block scripts, use token-gated APIs or load
their lists in the browser, so their files are added by hand to data/monitor/portfolios/<fund>/ as
<fund>_hybrid_<YYYY-MM>.xlsx (see monitor/README.md for each AMC's page).

groww() snapshots every hybrid fund's latest portfolio and AUM from Groww's scheme record (same AMFI code) into
data/monitor/portfolios/<fund>/groww_<portfolio date>.json. Groww shows only the latest portfolio, so each run keeps
any new one; the history builds up from the first run (30 Sep 2026). AUM readings go to raw/groww_aum.csv.
"""
from __future__ import annotations

import csv
import json
import re
import sys
import time
from datetime import date, datetime
from pathlib import Path
from urllib.parse import quote

sys.path.insert(0, str(Path(__file__).parent))
import sources as S  # noqa: E402

ROOT = Path(__file__).resolve().parent.parent
PORT = ROOT / "data" / "monitor" / "portfolios"
IDS = ROOT / "data" / "monitor" / "ref" / "groww_ids.json"
AUMLOG = ROOT / "data" / "monitor" / "raw" / "groww_aum.csv"
WBSEEN = ROOT / "data" / "monitor" / "ref" / "wayback_seen.json"
MONTHS = {m: i + 1 for i, m in enumerate(["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"])}


def month_of(fname: str) -> str | None:
    f = fname.lower()
    m = re.search(r"(\d{1,2})-(\d{1,2})-(20\d\d)", f)
    if m:
        return f"{m.group(3)}-{int(m.group(2)):02d}"
    m = re.search(r"(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[-_ ]+(20\d\d)", f)
    if m:
        return f"{m.group(2)}-{MONTHS[m.group(1)]:02d}"
    return None


def arudha() -> list[str]:
    base = "https://arudhasif.com/downloads/"
    html = S.get(base).decode("utf-8", "replace")
    links = set(re.findall(r'(?:href|src)="([^"]*portfolio/month/[^"]*\.xlsx)"', html))
    got = []
    out = PORT / "arudha"
    out.mkdir(parents=True, exist_ok=True)
    for link in sorted(links):
        name = link.rsplit("/", 1)[-1]
        if "hybrid" not in name.lower() and "asif01" not in name.lower():
            continue
        ym = month_of(name)
        if not ym:
            print(f"  ? cannot date {name}")
            continue
        dest = out / f"arudha_hybrid_{ym}.xlsx"
        if dest.exists():
            continue
        url = base + quote(link, safe="/")
        data = S.get(url)
        if not data.startswith(b"PK"):
            print(f"  ! not an xlsx: {url}")
            continue
        dest.write_bytes(data)
        got.append(dest.name)
    return got


def _post_json(url: str, body: dict) -> dict:
    import urllib.request
    req = urllib.request.Request(url, data=json.dumps(body).encode(), method="POST",
                                 headers={"User-Agent": S.UA, "Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=60) as r:
        return json.loads(r.read())


def isif() -> list[str]:
    """iSIF (ICICI Prudential): the downloads page (linked from AMFI's SIF portfolio-disclosure page) lists files
    through the site's public API: POST nms/v1/downloads/files with the 'Monthly Portfolio Disclosures'
    sub-category id. Each month is a zip with one workbook per strategy; the hybrid one is kept."""
    import io
    import zipfile
    from urllib.parse import unquote
    body = {"categoryId": "e8b2e4cf-cf3b-29f1-6afe-7e7a25c3014b", "schemeCategory": "", "userType": "Investor",
            "fileType": "All", "page": "1", "size": "50", "filter": []}
    files = (_post_json("https://apimf.icicipruamc.com/sif/nms/v1/downloads/files", body).get("success") or {}) \
        .get("data", {}).get("files") or []
    out = PORT / "isif"
    out.mkdir(parents=True, exist_ok=True)
    got = []
    for f in files:
        ym = datetime.fromtimestamp(f["fileDate"] / 1000 + 19800).strftime("%Y-%m")  # fileDate: IST midnight
        dest = out / f"isif_hybrid_{ym}.xlsx"
        if dest.exists() or not f.get("url"):
            continue
        data = S.get("https://www.icicipruamc.com/blob" + quote(unquote(f["url"]), safe="/"))
        if not data.startswith(b"PK"):
            print(f"  ! iSIF {ym}: not a zip")
            continue
        z = zipfile.ZipFile(io.BytesIO(data))
        hy = [n for n in z.namelist() if re.search(r"hybrid", n, re.I) and n.lower().endswith(".xlsx")]
        if not hy:
            print(f"  ! iSIF {ym}: no hybrid workbook in {z.namelist()}")
            continue
        dest.write_bytes(z.read(hy[0]))
        got.append(dest.name)
    return got


def infinity() -> list[str]:
    """Infinity (Kotak Mahindra): infinitysif.kotakmf.com lists documents through its public forms API; header 15 is
    'Portfolio' (Infinity discloses every two months: Jul, Sep, Nov 2026). Files are on vatseelabs-s3.kotakmf.com.
    Old .xls files are converted with LibreOffice when it is installed."""
    d = json.loads(S.get("https://infinitysif.kotakmf.com/sif/kotakapi/sif-forms/user/getsubheaderList/15"))
    out = PORT / "infinity"
    out.mkdir(parents=True, exist_ok=True)
    got = []
    for x in d.get("subHeaderList") or []:
        m = re.search(r"(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(20\d\d)", x.get("subHeaderTitle", ""), re.I)
        if not m or not x.get("content"):
            continue
        ym = f"{m.group(2)}-{MONTHS[m.group(1).lower()]:02d}"
        dest = out / f"infinity_hybrid_{ym}.xlsx"
        if dest.exists():
            continue
        data = S.get("https://vatseelabs-s3.kotakmf.com/" + quote(x["content"], safe="/"))
        if data.startswith(b"PK"):
            dest.write_bytes(data)
            got.append(dest.name)
        elif data.startswith(b"\xd0\xcf\x11\xe0"):  # legacy .xls
            import shutil
            import subprocess
            import tempfile
            exe = shutil.which("soffice") or shutil.which("libreoffice")
            if not exe:
                print(f"  ! Infinity {ym}: .xls file and no LibreOffice to convert it")
                continue
            with tempfile.TemporaryDirectory() as td:
                src = Path(td) / "in.xls"
                src.write_bytes(data)
                subprocess.run([exe, "--headless", "--convert-to", "xlsx", "--outdir", td, str(src)],
                               check=True, capture_output=True, timeout=180)
                dest.write_bytes((Path(td) / "in.xlsx").read_bytes())
            got.append(dest.name)
        else:
            print(f"  ! Infinity {ym}: not a spreadsheet")
    return got


def _fix_styles(data: bytes) -> bytes:
    """Some AMC workbooks (qsif, Nov 2026) carry font 'family' codes above 14, which openpyxl rejects. Drop those
    attributes from xl/styles.xml; cell values are untouched."""
    import io
    import zipfile
    zin = zipfile.ZipFile(io.BytesIO(data))
    if "xl/styles.xml" not in zin.namelist():
        return data
    st = zin.read("xl/styles.xml").decode("utf-8", "replace")
    fixed = re.sub(r'<family val="(\d+)"\s*/>', lambda m: "" if int(m.group(1)) > 14 else m.group(0), st)
    if fixed == st:
        return data
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
        for i in zin.infolist():
            z.writestr(i, fixed.encode() if i.filename == "xl/styles.xml" else zin.read(i.filename))
    return out.getvalue()


def _is_portfolio(data: bytes) -> bool:
    """True if some sheet has a SEBI-format holdings header ('Name of the Instrument' and '% to Net Assets' or similar)."""
    import io
    import openpyxl
    try:
        wb = openpyxl.load_workbook(io.BytesIO(data), read_only=True, data_only=True)
    except Exception:
        return False
    for ws in wb.worksheets:
        for r in ws.iter_rows(max_row=40, values_only=True):
            t = " ".join(str(c) for c in r if c is not None).lower()
            if "instrument" in t and ("net asset" in t or "% to nav" in t or "% of nav" in t):
                return True
    return False


def qsif() -> list[str]:
    """qsif (quant): the statutory-disclosures page loads its 'MONTHLY PORTFOLIO' list from a page method
    (POST statutorydisclosures.aspx/displaydisclouser, one call per year). One workbook holds every qsif strategy;
    holdings.parse_official picks the hybrid sheet."""
    out = PORT / "qsif"
    out.mkdir(parents=True, exist_ok=True)
    got = []
    for yr in sorted({str(date.today().year - 1), str(date.today().year)}):
        html = _post_json("https://www.qsif.com/statutorydisclosures.aspx/displaydisclouser",
                          {"id": yr, "cat": "MONTHLY PORTFOLIO"}).get("d") or ""
        for href, text in re.findall(r'href=["\']([^"\']+\.xlsx)["\'][^>]*>(.*?)</a>', html, re.S | re.I):
            m = re.search(r"(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+(20\d\d)",
                          re.sub(r"<[^>]+>", " ", text), re.I)
            if not m:
                continue
            ym = f"{m.group(2)}-{MONTHS[m.group(1).lower()]:02d}"
            dest = out / f"qsif_hybrid_{ym}.xlsx"
            if dest.exists():
                continue
            data = S.get("https://www.qsif.com" + quote(href if href.startswith("/") else "/" + href, safe="/"))
            if not data.startswith(b"PK"):
                print(f"  ! qsif {ym}: not an xlsx")
                continue
            data = _fix_styles(data)
            if not _is_portfolio(data):   # the list has carried expense-ratio (TER) files at times (seen 11 Dec 2026)
                print(f"  ! qsif {ym}: not a portfolio file (no holdings header), skipped")
                continue
            dest.write_bytes(data)
            got.append(dest.name)
    return got


def prism() -> list[str]:
    """Prism (Jio BlackRock): the monthly-portfolio page fills its list from a Next.js server action
    (getDisclosureL3Data), called with the fiscal year ('FI2026-2027') and month name, exactly as the page's own
    dropdowns do. The action id is read from the page's scripts each run, so a site redeploy does not break it."""
    import urllib.request
    page = "https://www.jioblackrockamc.com/prismsif/statutory-disclosure/disclosures/monthly-portfolio-disclosure"
    html = S.get(page).decode("utf-8", "replace")
    aid = None
    for js in dict.fromkeys(re.findall(r'/_next/static/chunks/[^"]+\.js', html)):
        t = S.get("https://www.jioblackrockamc.com" + js).decode("utf-8", "replace")
        m = re.search(r'createServerReference\)\("([0-9a-f]{20,})"[^;]{0,120}"getDisclosureL3Data"', t)
        if m:
            aid = m.group(1)
            break
    if not aid:
        raise RuntimeError("Prism: list action not found in the page scripts")
    out = PORT / "prism"
    out.mkdir(parents=True, exist_ok=True)
    today, got = date.today(), []
    fy0 = today.year if today.month >= 4 else today.year - 1
    for fy in (fy0 - 1, fy0):
        for mon in ("April", "May", "June", "July", "August", "September", "October", "November", "December",
                    "January", "February", "March"):
            body = json.dumps(["monthly-portfolio-disclosure", {"year": f"FI{fy}-{fy + 1}", "month": mon}, "SIF"])
            req = urllib.request.Request(page, data=body.encode(), method="POST", headers={
                "User-Agent": S.UA, "Next-Action": aid, "Accept": "text/x-component",
                "Content-Type": "text/plain;charset=UTF-8"})
            with urllib.request.urlopen(req, timeout=60) as r:
                txt = r.read().decode("utf-8", "replace")
            line = next((l[2:] for l in txt.splitlines() if l.startswith("1:")), "")
            for d in (json.loads(line).get("data") or []) if line else []:
                m = re.search(r"(\d{2})-(\d{2})-(20\d\d)$", d.get("title", ""))
                url = (d.get("file") or {}).get("url", "")
                if not m or "hybrid" not in d.get("title", "").lower() or not url.endswith((".xlsx", ".xls")):
                    continue
                ym = f"{m.group(3)}-{m.group(2)}"
                dest = out / f"prism_hybrid_{ym}.xlsx"
                if dest.exists():
                    continue
                data = S.get(url)
                if not data.startswith(b"PK"):
                    print(f"  ! prism {ym}: not an xlsx")
                    continue
                dest.write_bytes(data)
                got.append(dest.name)
            time.sleep(0.3)
    return got


def titanium() -> list[str]:
    """Titanium (Tata): the statutory-disclosures page carries plain links. Monthly files are top-10 holdings only;
    the full portfolio is the half-yearly file ('Half Yearly Portfolio-SIF as on 31st March 2026.xlsx')."""
    from urllib.parse import unquote
    html = S.get("https://www.tatamutualfund.com/titanium-sif/statutory-disclosures").decode("utf-8", "replace")
    out = PORT / "titanium"
    out.mkdir(parents=True, exist_ok=True)
    got = []
    for url in dict.fromkeys(re.findall(r'https://www\.tatamutualfund\.com/system/files/[^"\\ ]+\.xlsx?', html, re.I)):
        name = unquote(url.rsplit("/", 1)[-1])
        if not re.search(r"half\s*yearly\s*portfolio", name, re.I):
            continue
        m = re.search(r"(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\W*(20\d\d)", name, re.I)
        if not m:
            continue
        ym = f"{m.group(2)}-{MONTHS[m.group(1).lower()]:02d}"
        dest = out / f"titanium_hybrid_{ym}.xlsx"
        if dest.exists():
            continue
        data = S.get(url)
        if not data.startswith(b"PK"):
            print(f"  ! titanium {ym}: not an xlsx")
            continue
        dest.write_bytes(data)
        got.append(dest.name)
    return got


def amfi_monthly() -> list[str]:
    """AMFI's monthly SIF report (amfiindia.com/sif/sif-monthly): one .xls per month with each SIF category's schemes,
    folios, funds mobilised, redemptions, net flow, AUM and average AUM (Rs crore), plus the month's new schemes.
    Saves new months to raw/amfi_monthly/ and rebuilds raw/amfi_sif_monthly.csv (one row per month and category)."""
    import subprocess
    import openpyxl
    html = S.get("https://www.amfiindia.com/sif/sif-monthly").decode("utf-8", "replace")
    out = ROOT / "data" / "monitor" / "raw" / "amfi_monthly"
    out.mkdir(parents=True, exist_ok=True)
    got = []
    for mon, yr in sorted(set(re.findall(r"sif_am([a-z]{3})(20\d\d)repo\.xls", html))):
        ym = f"{yr}-{MONTHS[mon]:02d}"
        dest = out / f"amfi_sif_{ym}.xls"
        if dest.exists():
            continue
        data = S.get(f"https://portal.amfiindia.com/spages/sif_am{mon}{yr}repo.xls")
        if not data.startswith(b"\xd0\xcf\x11\xe0") and not data.startswith(b"PK"):
            print(f"  ! AMFI monthly {ym}: not a spreadsheet")
            continue
        dest.write_bytes(data)
        got.append(dest.name)
    rows = []
    for x in sorted(out.glob("amfi_sif_*.xls")):
        xl = x.with_suffix(".xlsx")
        if not xl.exists() or xl.stat().st_mtime < x.stat().st_mtime:
            try:  # LibreOffice converts .xls; where it is missing (CI) the month waits for a local run
                subprocess.run(["soffice", "--headless", "--convert-to", "xlsx", "--outdir", str(out), str(x)],
                               capture_output=True, timeout=120)
            except (FileNotFoundError, subprocess.TimeoutExpired):
                print(f"  ? AMFI monthly {x.stem}: no LibreOffice to convert the .xls")
        if not xl.exists():
            continue
        ws = openpyxl.load_workbook(xl, data_only=True).worksheets[0]
        group = ""
        for r in ws.iter_rows(values_only=True):
            r = [c for c in r]
            a, b = str(r[0] or "").strip(), str(r[1] or "").strip() if len(r) > 1 else ""
            if a in ("A", "B", "C", "D") and b:
                group = re.sub(r"\s+", " ", b)
                continue
            nums = [c for c in r[2:11]] if len(r) > 10 else []
            if b and len(nums) == 9 and all(isinstance(c, (int, float)) or str(c).replace(".", "", 1).replace("-", "", 1).isdigit() for c in nums[:8]):
                f = [float(c) for c in nums]
                cat = re.sub(r"\s+", " ", b)
                rows.append(dict(month=x.stem[-7:], group="All" if cat.lower().startswith("grand total") else group,
                                 category=cat, schemes=int(f[0]),
                                 folios=int(f[1]), mobilised_cr=round(f[2], 2), redeemed_cr=round(f[3], 2),
                                 net_flow_cr=round(f[4], 2), aum_cr=round(f[5], 2), avg_aum_cr=round(f[6], 2)))
            elif a.lower().startswith("grand total") and len(r) > 9:
                f = [float(c or 0) for c in r[1:10]]
                rows.append(dict(month=x.stem[-7:], group="All", category="Grand Total", schemes=int(f[0]),
                                 folios=int(f[1]), mobilised_cr=round(f[2], 2), redeemed_cr=round(f[3], 2),
                                 net_flow_cr=round(f[4], 2), aum_cr=round(f[5], 2), avg_aum_cr=round(f[6], 2)))
    if rows:
        with open(ROOT / "data" / "monitor" / "raw" / "amfi_sif_monthly.csv", "w", newline="") as fh:
            w = csv.DictWriter(fh, fieldnames=list(rows[0]))
            w.writeheader()
            w.writerows(rows)
    return got


def platinum() -> list[str]:
    """Platinum (Mirae Asset): the site's downloads page fills its lists from a public JSON call
    (/api/sif-dynamic-get?endpoint=download-forms-sub?mainLink=regulatory&sideLink=portfolio). One workbook per
    month (sheet SIFLS); the date is in each label ('... 30th November , 2026')."""
    url = ("https://platinumsif.miraeassetmf.co.in/api/sif-dynamic-get?endpoint="
           + quote("download-forms-sub?mainLink=regulatory&sideLink=portfolio&pageNo=1&NoOfRows=100", safe="") + "&noCache=true")
    d = json.loads(S.get(url))
    out = PORT / "platinum"
    out.mkdir(parents=True, exist_ok=True)
    got = []
    for ch in d.get("children") or []:
        for f in ch.get("forms") or []:
            m = re.search(r"(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\W*(20\d\d)", f.get("label", ""), re.I)
            link = f.get("link", "")
            if not m or "hybrid" not in f.get("label", "").lower() or not link.endswith(".xlsx"):
                continue
            dest = out / f"platinum_hybrid_{m.group(2)}-{MONTHS[m.group(1).lower()]:02d}.xlsx"
            if dest.exists():
                continue
            data = S.get(link)
            if data.startswith(b"PK"):
                dest.write_bytes(data)
                got.append(dest.name)
    return got


def eminence() -> list[str]:
    """Eminence (AlphaGrep): the disclosures page reads docs/portfolio/files.json, a plain list keyed '01_MM_YYYY'
    -> file name (.xls). Converted to .xlsx with LibreOffice (missing in CI: the month waits for a local run)."""
    import subprocess
    import tempfile
    base = "https://www.eminencesif.ai/docs/portfolio/"
    files = json.loads(S.get(base + "files.json"))
    out = PORT / "eminence"
    out.mkdir(parents=True, exist_ok=True)
    got = []
    for key, names in files.items():
        m = re.match(r"\d{2}_(\d{2})_(20\d\d)$", key)
        if not m:
            continue
        dest = out / f"eminence_hybrid_{m.group(2)}-{m.group(1)}.xlsx"
        if dest.exists():
            continue
        name = names[0] if isinstance(names, list) else names
        data = S.get(base + quote(name))
        with tempfile.TemporaryDirectory() as td:
            src = Path(td) / ("in" + Path(name).suffix.lower())
            src.write_bytes(data)
            if src.suffix == ".xlsx":
                dest.write_bytes(data)
            else:
                try:
                    subprocess.run(["soffice", "--headless", "--convert-to", "xlsx", "--outdir", td, str(src)],
                                   capture_output=True, timeout=120)
                except (FileNotFoundError, subprocess.TimeoutExpired):
                    print(f"  ? eminence {dest.stem}: no LibreOffice to convert the .xls")
                    continue
                conv = Path(td) / "in.xlsx"
                if conv.exists():
                    dest.write_bytes(conv.read_bytes())
        if dest.exists():
            got.append(dest.name)
    return got


def amc_files() -> list[str]:
    """Every automated AMC source; one failing source does not stop the others."""
    got = []
    for fn in (arudha, isif, infinity, qsif, prism, titanium, platinum, eminence):
        try:
            got += fn()
        except Exception as exc:
            print(f"  ! {fn.__name__}: {exc}")
    return got


def groww(funds: dict[str, tuple]) -> list[str]:
    """funds: fund -> (AMFI code, brand, ...). Saves new Groww portfolio snapshots; logs AUM each run."""
    ids = json.loads(IDS.read_text()) if IDS.exists() else {}
    got, log = [], []
    for fund, (code, brand, *_rest) in funds.items():
        doc = None
        if fund in ids:
            doc = S.groww_scheme(ids[fund])
        else:
            for sid in S.groww_search(f"{brand} hybrid long short fund"):
                d = S.groww_scheme(sid)
                time.sleep(0.3)
                if d.get("scheme_code") == code:
                    ids[fund], doc = sid, d
                    break
        time.sleep(0.3)
        if not doc or doc.get("scheme_code") != code:
            print(f"  ? Groww: no scheme record for {brand} ({code})")
            continue
        H = doc.get("holdings") or []
        pdates = sorted({h["portfolio_date"] for h in H if h.get("portfolio_date")})
        pdate = S.datetime.fromisoformat(pdates[-1].replace("Z", "+00:00")).astimezone(S.IST).date().isoformat() if pdates else ""
        log.append(dict(fetched=date.today().isoformat(), fund=fund, code=code, aum_cr=doc.get("aum"),
                        nav=doc.get("nav"), nav_date=doc.get("nav_date"), portfolio_date=pdate, lines=len(H)))
        if not H:
            continue
        dest = PORT / fund / f"groww_{pdate}.json"
        if dest.exists():
            continue
        dest.parent.mkdir(parents=True, exist_ok=True)
        keep = {k: doc.get(k) for k in ("scheme_code", "scheme_name", "isin", "aum", "nav", "nav_date", "search_id")}
        keep.update(portfolio_date=pdate, fetched=datetime.now().isoformat(timespec="seconds"),
                    source=f"{S.GROWW}/data/mf/web/v4/scheme/search/{ids[fund]}", holdings=H)
        dest.write_text(json.dumps(keep, indent=1))
        got.append(dest.name if fund in dest.name else f"{fund}/{dest.name}")
    IDS.parent.mkdir(parents=True, exist_ok=True)
    IDS.write_text(json.dumps(ids, indent=1, sort_keys=True))
    new_file = not AUMLOG.exists()
    with open(AUMLOG, "a", newline="") as f:
        w = csv.DictWriter(f, fieldnames=list(log[0]))
        if new_file:
            w.writeheader()
        w.writerows(log)
    return got


def wayback(funds: dict[str, tuple]) -> list[str]:
    """Past portfolios from Internet Archive (web.archive.org) copies of each fund's Groww page. Each archived page
    embeds the portfolio Groww showed that day (same fields as the live API). Saved as groww_<portfolio date>.json
    unless that month is already held. Archive timestamps already read are remembered in ref/wayback_seen.json."""
    ids = json.loads(IDS.read_text()) if IDS.exists() else {}
    seen = set(json.loads(WBSEEN.read_text())) if WBSEEN.exists() else set()
    got = []
    for fund, (code, brand, *_rest) in funds.items():
        sid = ids.get(fund)
        if not sid:
            continue
        cdx = ("https://web.archive.org/cdx/search/cdx?output=json&fl=timestamp&filter=statuscode:200"
               f"&url=groww.in/mutual-funds/{sid}")
        try:
            rows = json.loads(S.get(cdx) or b"[]")[1:]
        except Exception as exc:
            print(f"  ? archive index {fund}: {exc}")
            continue
        time.sleep(1)
        have = {p.stem.split("_")[1][:7] for p in (PORT / fund).glob("groww_*.json")} if (PORT / fund).exists() else set()
        have |= {re.search(r"(\d{4}-\d{2})", p.name).group(1) for p in (PORT / fund).glob(f"{fund}_hybrid_*.xlsx")} if (PORT / fund).exists() else set()
        for (ts,) in rows:
            key = f"{fund}/{ts}"
            if key in seen:
                continue
            url = f"https://web.archive.org/web/{ts}id_/https://groww.in/mutual-funds/{sid}"
            try:
                html = S.get(url).decode("utf-8", "replace")
            except Exception as exc:
                print(f"  ? archive page {key}: {exc}")
                continue
            time.sleep(1)
            seen.add(key)
            m = re.search(r'<script id="__NEXT_DATA__"[^>]*>(.*?)</script>', html, re.S)
            doc = (json.loads(m.group(1)).get("props", {}).get("pageProps", {}).get("mfServerSideData") or {}) if m else {}
            H = doc.get("holdings") or []
            if doc.get("scheme_code") != code or not H:
                continue
            pd_ = max(h["portfolio_date"] for h in H if h.get("portfolio_date"))
            pdate = S.datetime.fromisoformat(pd_.replace("Z", "+00:00")).astimezone(S.IST).date().isoformat()
            if pdate[:7] in have:
                continue
            implied = sorted(h["market_value"] / (h["corpus_per"] / 100) for h in H
                             if h.get("corpus_per") and abs(h["corpus_per"]) > 2 and h.get("market_value"))
            aum = doc.get("aum") or (round(implied[len(implied) // 2], 2) if implied else None)
            keep = {k: doc.get(k) for k in ("scheme_code", "scheme_name", "isin", "nav", "nav_date", "search_id")}
            keep.update(aum=aum, portfolio_date=pdate, fetched=datetime.now().isoformat(timespec="seconds"),
                        source=f"Internet Archive copy of Groww's page, {ts}: {url}", holdings=H)
            dest = PORT / fund / f"groww_{pdate}.json"
            dest.parent.mkdir(parents=True, exist_ok=True)
            dest.write_text(json.dumps(keep, indent=1))
            have.add(pdate[:7])
            got.append(f"{fund}/{dest.name}")
    WBSEEN.write_text(json.dumps(sorted(seen), indent=0))
    return got


if __name__ == "__main__":
    new = arudha()
    print("new files:", ", ".join(new) if new else "none")


def fno_universe() -> list[str]:
    """Add each completed month-end's F&O stock list to ref/fno_universe.csv from NSE's F&O bhavcopy (UDiFF):
    stocks with stock futures (FinInstrmTp STF) on the month's last trading day. Used to split each fund's
    stocks into F&O (hedgeable with their own future/options) and non-F&O."""
    import csv as _csv
    import io
    import zipfile
    from datetime import timedelta
    f = ROOT / "data" / "monitor" / "ref" / "fno_universe.csv"
    have = set()
    if f.exists():
        have = {r["month"] for r in _csv.DictReader(f.open())}
    today = date.today()
    first_of_month = today.replace(day=1)
    added = []
    m = first_of_month - timedelta(days=1)                      # last completed month
    for _ in range(3):                                          # look back up to three completed months
        ym = m.strftime("%Y-%m")
        if ym not in have:
            d = m
            for _ in range(8):                                  # last trading day: step back over weekends/holidays
                url = f"https://nsearchives.nseindia.com/content/fo/BhavCopy_NSE_FO_0_0_0_{d:%Y%m%d}_F_0000.csv.zip"
                try:
                    data = S.get(url)
                    z = zipfile.ZipFile(io.BytesIO(data))
                    rows = list(_csv.DictReader(io.TextIOWrapper(z.open(z.namelist()[0]), "utf-8")))
                    syms = sorted({r["TckrSymb"] for r in rows if r.get("FinInstrmTp") == "STF"})
                    if syms:
                        new = not f.exists()
                        with f.open("a", newline="") as fh:
                            w = _csv.writer(fh)
                            if new:
                                w.writerow(["month", "bhavcopy_date", "symbol"])
                            for s_ in syms:
                                w.writerow([ym, d.isoformat(), s_])
                        added.append(f"{ym} ({len(syms)} stocks, {d})")
                        break
                except Exception:
                    pass
                d -= timedelta(days=1)
        m = m.replace(day=1) - timedelta(days=1)
    return added
