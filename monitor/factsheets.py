"""Monthly factsheets of the hybrid long-short SIFs, kept in a local folder (not in this repo: PDFs, ~1 MB each).

    python3 monitor/factsheets.py --dir <folder>        (or env SIF_FACTSHEETS)

Saves <folder>/<Fund>/<Fund>_<YYYY-MM>.pdf for every month an automatic source lists, and writes
<folder>/STATUS.md (months held per fund). A file already there is kept, so a factsheet dropped in by hand
under that name is never overwritten. Sources are the factsheet pages AMFI lists at
amfiindia.com/sif/sif-online-center/download-factsheets:

  Arudha     arudhasif.com/downloads/                plain links
  qsif       qsif.com/downloads/factsheet            plain links
  Infinity   infinitysif.kotakmf.com                 Kotak's public forms API, header 7 ('Factsheet - <Month>')
  Prism      jioblackrockamc.com/prismsif/...        the page's own list action (list 'factsheet')
  RedHex     assetmanagement.hsbc.co.in/en/redhex-sif/investor-resources   plain links in the document library
  Platinum   platinumsif.miraeassetmf.co.in          the downloads page's JSON call (named by publishing month)
  iSIF       icicipruamc.com/blob/.../sif-monthly-product-notes/   'Monthly Product Notes' (named by publishing month)

In a browser, then drop into the fund's folder: Altiva, Magnum (their sites refuse scripts or encrypt the list
call), Apex ('Empower', named by publishing month), Titanium (list shows only in a browser). Eminence: none
published yet (checked 11 Dec 2026). The month is the factsheet's data month ('as on 31 October 2026' -> 2026-10); qsif names its files by the
publishing month, one month later, and is shifted back.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.request
from datetime import date
from pathlib import Path
from urllib.parse import quote, unquote

sys.path.insert(0, str(Path(__file__).parent))
import sources as S  # noqa: E402

MON = {m: i + 1 for i, m in enumerate(["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"])}
FUNDS = ["Altiva", "Apex", "Arudha", "Eminence", "Infinity", "iSIF", "Magnum", "Platinum", "Prism", "qsif", "RedHex",
         "Titanium"]
AUTO = {"Arudha", "qsif", "Infinity", "Prism", "RedHex", "Platinum", "iSIF"}


def month_in(text: str) -> str | None:
    """'Factsheet_August_2026', 'as on - October 2026', 'SIF Factsheet October 2026' -> '2026-08' etc."""
    m = re.search(r"(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\s_\-.,]*(20\d\d)", text, re.I)
    return f"{m.group(2)}-{MON[m.group(1).lower()]:02d}" if m else None


def prev(ym: str | None) -> str | None:
    if not ym:
        return None
    y, m = map(int, ym.split("-"))
    return f"{y - 1}-12" if m == 1 else f"{y}-{m - 1:02d}"


def save(folder: Path, fund: str, ym: str | None, url: str, got: list[str]) -> None:
    if not ym:
        return
    dest = folder / fund / f"{fund}_{ym}.pdf"
    if dest.exists():
        return
    try:
        data = S.get(url)
    except Exception as exc:  # one broken link does not stop the rest
        print(f"  ! {fund} {ym}: {exc}")
        return
    if not data.startswith(b"%PDF"):
        print(f"  ! {fund} {ym}: not a PDF")
        return
    dest.parent.mkdir(parents=True, exist_ok=True)
    dest.write_bytes(data)
    got.append(dest.name)
    time.sleep(0.5)


def arudha(folder: Path, got: list[str]) -> None:
    html = S.get("https://arudhasif.com/downloads/").decode("utf-8", "replace")
    for href in sorted(set(re.findall(r'href=["\']([^"\']*factsheet[^"\']*\.pdf)["\']', html, re.I))):
        save(folder, "Arudha", month_in(unquote(href)), "https://arudhasif.com/downloads/" + quote(href.lstrip("/"), safe="/"), got)


def qsif(folder: Path, got: list[str]) -> None:
    html = S.get("https://www.qsif.com/downloads/factsheet").decode("utf-8", "replace")
    for href in sorted(set(re.findall(r'href=["\']([^"\']*factsheet[^"\']*\.pdf)["\']', html, re.I))):
        path = re.sub(r"^(\.\./)+", "", href)
        # qsif names a factsheet by the month it is published: 'January_2026' holds data to 31 Dec 2025,
        # 'December_2026' data to 30 Nov 2026 (checked against the dates inside the PDFs, Dec 2026)
        save(folder, "qsif", prev(month_in(unquote(path))), "https://www.qsif.com/" + quote(path, safe="/"), got)


def infinity(folder: Path, got: list[str]) -> None:
    d = json.loads(S.get("https://infinitysif.kotakmf.com/sif/kotakapi/sif-forms/user/getsubheaderList/7"))
    for x in d.get("subHeaderList") or []:
        if "factsheet" not in (x.get("subHeaderTitle") or "").lower() or not x.get("content"):
            continue
        ym = month_in(f"{x['subHeaderTitle']} {x.get('headerTitle', '')}")
        save(folder, "Infinity", ym, "https://vatseelabs-s3.kotakmf.com/" + quote(x["content"], safe="/"), got)


def prism(folder: Path, got: list[str]) -> None:
    page = "https://www.jioblackrockamc.com/prismsif/statutory-disclosure/fund-document/factsheet"
    html = S.get(page).decode("utf-8", "replace")
    aid = None
    for js in dict.fromkeys(re.findall(r'/_next/static/chunks/[^"]+\.js', html)):
        m = re.search(r'createServerReference\)\("([0-9a-f]{20,})"[^;]{0,120}"getDisclosureL3Data"',
                      S.get("https://www.jioblackrockamc.com" + js).decode("utf-8", "replace"))
        if m:
            aid = m.group(1)
            break
    if not aid:
        raise RuntimeError("Prism: list action not found in the page scripts")
    today = date.today()
    fy0 = today.year if today.month >= 4 else today.year - 1
    for fy in (fy0 - 1, fy0):
        for mon in ("April", "May", "June", "July", "August", "September", "October", "November", "December",
                    "January", "February", "March"):
            body = json.dumps(["factsheet", {"year": f"FI{fy}-{fy + 1}", "month": mon}, "SIF"]).encode()
            req = urllib.request.Request(page, data=body, method="POST", headers={
                "User-Agent": S.UA, "Next-Action": aid, "Accept": "text/x-component",
                "Content-Type": "text/plain;charset=UTF-8"})
            with urllib.request.urlopen(req, timeout=60) as r:
                line = next((l[2:] for l in r.read().decode("utf-8", "replace").splitlines() if l.startswith("1:")), "")
            for d in (json.loads(line).get("data") or []) if line else []:
                url = (d.get("file") or {}).get("url", "")
                if url.endswith(".pdf"):
                    save(folder, "Prism", month_in(d.get("title", "")), url, got)
            time.sleep(0.3)


def redhex(folder: Path, got: list[str]) -> None:
    html = S.get("https://www.assetmanagement.hsbc.co.in/en/redhex-sif/investor-resources").decode("utf-8", "replace")
    for href in sorted(set(re.findall(r'href=["\']([^"\']*redhex-sif-factsheet[^"\']*\.pdf)["\']', html, re.I))):
        url = href if href.startswith("http") else "https://www.assetmanagement.hsbc.co.in" + href
        save(folder, "RedHex", month_in(href.replace("-", " ")), url, got)


def platinum(folder: Path, got: list[str]) -> None:
    url = ("https://platinumsif.miraeassetmf.co.in/api/sif-dynamic-get?endpoint="
           + quote("download-forms-sub?mainLink=product-literature&sideLink=factsheet&pageNo=1&NoOfRows=100", safe="")
           + "&noCache=true")
    for ch in json.loads(S.get(url)).get("children") or []:
        for f in ch.get("forms") or []:
            # labelled by publishing month: 'November 2026' holds data to 31 Oct 2026 (checked in the PDFs, Dec 2026)
            if f.get("link", "").endswith(".pdf"):
                save(folder, "Platinum", prev(month_in(f.get("label", ""))), f["link"], got)


def isif(folder: Path, got: list[str]) -> None:
    """iSIF (ICICI): 'Monthly Product Notes' per strategy, at a public address named by publishing month
    ('iSIF Hybrid Long-Short Fund Nov 2026.pdf' holds data as on 31 Oct 2026). The month is written several ways
    (Jun / June, Sep / Sept), so each spelling is tried for the last 14 publishing months."""
    base = "https://www.icicipruamc.com/blob/downloads/Files/sif-monthly-product-notes/hybrid-long-short-fund/"
    spell = {1: ["Jan", "January"], 2: ["Feb", "February"], 3: ["Mar", "March"], 4: ["Apr", "April"], 5: ["May"],
             6: ["June", "Jun"], 7: ["July", "Jul"], 8: ["Aug", "August"], 9: ["Sept", "Sep", "September"],
             10: ["Oct", "October"], 11: ["Nov", "November"], 12: ["Dec", "December"]}
    y, m = date.today().year, date.today().month
    for _ in range(14):
        data_ym = prev(f"{y}-{m:02d}")
        if not (folder / "iSIF" / f"iSIF_{data_ym}.pdf").exists():
            for w in spell[m]:
                url = base + quote(f"iSIF Hybrid Long-Short Fund {w} {y}.pdf")
                try:
                    req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": S.UA})
                    urllib.request.urlopen(req, timeout=30)
                except Exception:
                    continue
                save(folder, "iSIF", data_ym, url, got)
                break
        y, m = (y - 1, 12) if m == 1 else (y, m - 1)


def status(folder: Path) -> None:
    months = []
    y, m = 2025, 10
    today = date.today()
    while (y, m) < (today.year, today.month):
        months.append(f"{y}-{m:02d}")
        y, m = (y + 1, 1) if m == 12 else (y, m + 1)
    rows = ["# Factsheets held", "", f"Updated {today.isoformat()}. X = held. Folder per fund; files named "
            "<Fund>_YYYY-MM.pdf (data month).", "",
            "| Fund | " + " | ".join(m[2:] for m in months) + " | Source |",
            "|---" * (len(months) + 2) + "|"]
    for f in FUNDS:
        have = {p.stem.split("_")[-1] for p in (folder / f).glob(f"{f}_*.pdf")} if (folder / f).exists() else set()
        rows.append(f"| {f} | " + " | ".join("X" if m in have else " " for m in months) + " | "
                    + ("automatic" if f in AUTO else "by hand") + " |")
    (folder / "STATUS.md").write_text("\n".join(rows) + "\n")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dir", default=os.environ.get("SIF_FACTSHEETS"))
    a = ap.parse_args()
    if not a.dir:
        sys.exit("give --dir <folder> or set SIF_FACTSHEETS")
    folder = Path(a.dir).expanduser()
    for f in FUNDS:
        (folder / f).mkdir(parents=True, exist_ok=True)
    got: list[str] = []
    for fn in (arudha, qsif, infinity, prism, redhex, platinum, isif):
        try:
            fn(folder, got)
        except Exception as exc:
            print(f"  ! {fn.__name__}: {exc}")
    status(folder)
    print("new factsheets:", ", ".join(got) if got else "none")


if __name__ == "__main__":
    main()
