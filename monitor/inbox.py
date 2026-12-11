"""Portfolio inbox: one folder per hybrid fund where every month-end portfolio file sits, fetched or dropped by hand.

    python3 monitor/inbox.py --inbox <folder>        (or set SIF_INBOX)

1. Fetch: runs every automatic AMC source (fetch_portfolios.amc_files(): Arudha, iSIF, Infinity, qsif).
2. Import: any file dropped into <folder>/<Fund>/ under any name (.xlsx, .xls or the AMC's .zip) is read, dated from
   its own 'as on' line (or its file name), and saved in the monitor as
   data/monitor/portfolios/<fund>/<fund>_hybrid_<YYYY-MM>.xlsx. .xls files are converted with LibreOffice. A zip with
   one workbook per strategy keeps the hybrid one. A month the monitor already holds is left as it is.
3. Mirror: every official file the monitor holds is copied to <folder>/<Fund>/<Fund>_<YYYY-MM>.xlsx, so each folder
   shows the full set. Dropped originals are never moved or deleted.
4. Status: <folder>/STATUS.md lists, for each fund, the months held and where each came from, and what is missing.
"""
from __future__ import annotations

import argparse
import io
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import zipfile
from datetime import date
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import fetch_portfolios as FP  # noqa: E402
import holdings as H  # noqa: E402

PORT = H.PORT
LOG = PORT / "inbox_log.json"  # month file -> how it arrived (auto / dropped / hand)
AUTO = {"arudha", "isif", "infinity", "qsif", "prism", "titanium", "platinum", "eminence"}
CANON = re.compile(r"^(?P<b>[A-Za-z]+)_(?P<ym>20\d\d-\d\d)\.xlsx$")
MON = {m: i + 1 for i, m in enumerate(["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"])}
BIMONTHLY = {"infinity", "qsif", "titanium"}  # observed: full portfolio every two months (Jan, Mar, May, Jul, Sep, Nov)
HALFYEARLY: set[str] = set()
PAGE = {  # monthly-portfolio pages as AMFI lists them (amfiindia.com/sif/sif-online-center/portfolio-disclosure)
    "apex": "http://apexsif.adityabirlacapital.com/download-resource?tab=portfolio",
    "infinity": "https://infinitysif.kotakmf.com (Portfolio; kotakmf.com/sif/ runs a bot check)",
}


def launches() -> dict[str, str]:
    """First AMFI NAV date per AMFI code (raw/sif_nav.csv)."""
    import csv
    out = {}
    p = H.ROOT / "data" / "monitor" / "raw" / "sif_nav.csv"
    if p.exists():
        for r in csv.DictReader(p.open()):
            if r["code"] not in out or r["date"] < out[r["code"]]:
                out[r["code"]] = r["date"]
    return out


def funds() -> dict[str, tuple]:
    return {k: v for k, v in H.all_funds().items() if v[3] == H.HYBRID}


def month_from_name(name: str) -> str | None:
    n = name.lower()
    m = re.search(r"(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[\s_.-]*(\d{1,2})?(?:st|nd|rd|th)?[\s,_.-]*(20\d\d)", n)
    if m:
        return f"{m.group(3)}-{MON[m.group(1)]:02d}"
    m = re.search(r"(\d{1,2})[./-](\d{1,2})[./-](20\d\d)", n) or re.search(r"(\d{2})(\d{2})(20\d\d)", n)
    if m and 1 <= int(m.group(2)) <= 12:
        return f"{m.group(3)}-{int(m.group(2)):02d}"
    return None


def to_xlsx(data: bytes, suffix: str, tmp: Path) -> Path | None:
    """Bytes of an .xlsx or .xls workbook -> path of an .xlsx file in tmp."""
    src = tmp / f"in{len(list(tmp.iterdir()))}{suffix}"
    src.write_bytes(data)
    if data.startswith(b"PK"):
        out = src.with_suffix(".xlsx")
        if out != src:
            src.rename(out)
        return out
    if data.startswith(b"\xd0\xcf\x11\xe0"):
        exe = shutil.which("soffice") or shutil.which("libreoffice") or "/Applications/LibreOffice.app/Contents/MacOS/soffice"
        if not Path(exe).exists() and not shutil.which(exe):
            print(f"    ! {src.name}: .xls needs LibreOffice to convert")
            return None
        subprocess.run([exe, "--headless", "--convert-to", "xlsx", "--outdir", str(tmp), str(src)],
                       check=True, capture_output=True, timeout=300)
        out = src.with_suffix(".xlsx")
        return out if out.exists() else None
    return None


def workbooks(path: Path, tmp: Path) -> list[tuple[str, Path]]:
    """(label, xlsx path) for a dropped file; a zip yields its hybrid workbook(s), or all if none is named hybrid."""
    data = path.read_bytes()
    if path.suffix.lower() == ".zip" or (data.startswith(b"PK") and zipfile.is_zipfile(io.BytesIO(data))
                                         and not any(n.startswith("xl/") for n in zipfile.ZipFile(io.BytesIO(data)).namelist())):
        z = zipfile.ZipFile(io.BytesIO(data))
        names = [n for n in z.namelist() if n.lower().endswith((".xlsx", ".xls")) and not n.startswith("__MACOSX")]
        pick = [n for n in names if re.search(r"hybrid", n, re.I)] or names
        out = []
        for n in pick:
            x = to_xlsx(z.read(n), Path(n).suffix.lower(), tmp)
            if x:
                out.append((f"{path.name}:{Path(n).name}", x))
        return out
    x = to_xlsx(data, path.suffix.lower(), tmp)
    return [(path.name, x)] if x else []


def import_drops(inbox: Path, fs: dict, log: dict) -> list[str]:
    done = []
    for fund, v in fs.items():
        d = inbox / v[1]
        if not d.exists():
            continue
        for f in sorted(d.iterdir()):
            if f.name.startswith(".") or f.is_dir() or CANON.match(f.name) or \
                    f.suffix.lower() not in (".xlsx", ".xls", ".zip", ".xlsm"):
                continue
            with tempfile.TemporaryDirectory() as td:
                for label, x in workbooks(f, Path(td)):
                    try:
                        p = H.parse_official(x, fund)
                    except Exception as exc:
                        print(f"    ! {v[1]}/{label}: layout not recognised ({exc})")
                        continue
                    if len(p["lines"]) < 5:
                        print(f"    ! {v[1]}/{label}: no hybrid portfolio found in it")
                        continue
                    ym = (p["asof"] or "")[:7] or month_from_name(label)
                    if not ym:
                        print(f"    ! {v[1]}/{label}: cannot tell the month; put it in the file name, e.g. Nov 2026")
                        continue
                    dest = PORT / fund / f"{fund}_hybrid_{ym}.xlsx"
                    if dest.exists():
                        continue
                    dest.parent.mkdir(parents=True, exist_ok=True)
                    shutil.copyfile(x, dest)
                    log[dest.name] = f"dropped ({f.name}, {date.today().isoformat()})"
                    done.append(f"{v[1]} {ym}")
    return done


def mirror(inbox: Path, fs: dict, log: dict) -> int:
    n = 0
    for fund, v in fs.items():
        d = inbox / v[1]
        d.mkdir(parents=True, exist_ok=True)
        for f in sorted((PORT / fund).glob(f"{fund}_hybrid_*.xlsx")) if (PORT / fund).exists() else []:
            ym = f.stem.rsplit("_", 1)[-1]
            log.setdefault(f.name, "automatic" if fund in AUTO else "added by hand")
            t = d / f"{v[1]}_{ym}.xlsx"
            if not t.exists() or t.stat().st_size != f.stat().st_size:
                shutil.copyfile(f, t)
                n += 1
    return n


def status(inbox: Path, fs: dict, log: dict) -> None:
    today = date.today()
    last = (today.year, today.month - 1) if today.month > 1 else (today.year - 1, 12)  # latest month-end passed
    rows = ["# Portfolio inbox: status", "",
            f"Updated {today.isoformat()} by `monitor/inbox.py`. Drop any AMC portfolio file (.xlsx, .xls or .zip, any name) "
            "into the fund's folder and run the inbox again; it is dated from its own 'as on' line.", "",
            "Codes: **A** fetched automatically, **D** dropped by you, **H** added by hand earlier, "
            "**g** Groww's copy only (no quantities, so no trades), **-** not held, blank: before launch "
            "(first AMFI NAV).", ""]
    months = [f"2026-{m:02d}" for m in range(1, 13) if (2026, m) <= last]
    launch = launches()
    ends = []
    y, mo = 2025, 1
    while (y, mo) <= last:
        ends.append(f"{y}-{mo:02d}")
        y, mo = (y + 1, 1) if mo == 12 else (y, mo + 1)
    rows.append("| Fund | Launched | " + " | ".join(m[5:] for m in months) + " | Latest official | Missing official files (2026 months unless dated) | Disclosure page |")
    rows.append("|---|---|" + "---|" * len(months) + "---|---|---|")
    for fund, v in fs.items():
        offs = {f.stem.rsplit("_", 1)[-1] for f in (PORT / fund).glob(f"{fund}_hybrid_*.xlsx")} if (PORT / fund).exists() else set()
        grow = {f.stem.split("_", 1)[1][:7] for f in (PORT / fund).glob("groww_*.json")} if (PORT / fund).exists() else set()
        first = launch.get(v[0], "")[:7] or None  # month of the first NAV: its month-end portfolio is the first due
        cells, missing = [], []
        for m in months:
            how = log.get(f"{fund}_hybrid_{m}.xlsx", "")
            c = ("D" if how.startswith("dropped") else "A" if how == "automatic" else "H") if m in offs else "g" if m in grow else "-"
            cells.append(c if first and m >= first else " ")
        for m in ends:
            due = first is not None and m >= first and (fund not in BIMONTHLY or int(m[5:]) % 2 == 1) and fund not in HALFYEARLY
            if due and m not in offs:
                missing.append(m if m < "2026-01" else m[5:])
        page = PAGE.get(fund) or v[2] or "AMFI lists none"
        rows.append(f"| {v[1]} | {launch.get(v[0], 'not yet')} | " + " | ".join(cells) + f" | {max(offs) if offs else 'none'} | "
                    f"{', '.join(missing) if missing else ('half-yearly only' if fund in HALFYEARLY else 'none')} | {page} |")
    rows += ["", "Notes:",
             "- Infinity, qsif and Titanium publish a full portfolio every two months (Jan, Mar, May, Jul, Sep, Nov), so only those months are due.",
             "- Titanium publishes its full portfolio every two months (Jan, Mar, May, Jul, Sep, Nov) on its downloads page (Portfolio tab).",
             "- 'Missing' counts every month-end from launch (first AMFI NAV) to the last month-end; a Groww copy does not count.",
             "- Automatic: Arudha, iSIF, Infinity, qsif, Prism, Platinum, Eminence. In a browser, then drop in: Altiva, Magnum, "
             "Apex, Titanium (its list shows only in a browser). RedHex publishes no portfolio file."]
    (inbox / "STATUS.md").write_text("\n".join(rows) + "\n")


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--inbox", default=os.environ.get("SIF_INBOX"), help="inbox folder (or set SIF_INBOX)")
    ap.add_argument("--no-fetch", action="store_true", help="skip the automatic AMC sources")
    a = ap.parse_args()
    if not a.inbox:
        sys.exit("give --inbox <folder> or set SIF_INBOX")
    inbox = Path(a.inbox).expanduser()
    inbox.mkdir(parents=True, exist_ok=True)
    fs = funds()
    log = json.loads(LOG.read_text()) if LOG.exists() else {}
    if not a.no_fetch:
        got = FP.amc_files()
        for g in got:
            log[g] = "automatic"
        print("fetched:", ", ".join(got) or "nothing new")
    got = import_drops(inbox, fs, log)
    print("imported from inbox:", ", ".join(got) or "nothing new")
    print("mirrored to inbox:", mirror(inbox, fs, log), "file(s)")
    LOG.write_text(json.dumps(dict(sorted(log.items())), indent=1) + "\n")
    status(inbox, fs, log)
    print("status:", inbox / "STATUS.md")


if __name__ == "__main__":
    main()
