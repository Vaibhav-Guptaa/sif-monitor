"""NSE month-end market data for reading derivative lines: F&O and cash bhavcopies for each portfolio date.

Kept in data/monitor/ref/nse/{fo,cm}_<YYYY-MM-DD>.csv.gz (encrypted with the rest of ref/). One file per trading
day that some portfolio is dated on (or the last trading day before it). Sources, in order:
1. a local NSE bhavcopy archive (parquet, the research project's fno_n_cash_data/), if NSE_ARCHIVE points to it;
2. NSE's public UDiFF bhavcopies: https://nsearchives.nseindia.com/content/{fo,cm}/BhavCopy_NSE_{FO,CM}_0_0_0_<YYYYMMDD>_F_0000.csv.zip
Columns kept, F&O: instrument (STF/STO/IDF/IDO), symbol, expiry, strike, option_type, close, settle, underlying, lot_size, oi.
Cash: symbol, series, isin, close, name."""
from __future__ import annotations

import io
import os
import urllib.request
import zipfile
from pathlib import Path

import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
DIR = ROOT / "data" / "monitor" / "ref" / "nse"
ARCHIVE = Path(os.environ["NSE_ARCHIVE"]) if os.environ.get("NSE_ARCHIVE") else None   # optional local parquet archive
UA = {"User-Agent": "Mozilla/5.0 (sif-monitor research)"}
FO_COLS = ["instrument", "symbol", "expiry", "strike", "option_type", "close", "settle", "underlying", "lot_size", "oi"]
CM_COLS = ["symbol", "series", "isin", "close", "name"]
UDIFF = {"FinInstrmTp": "instrument", "TckrSymb": "symbol", "XpryDt": "expiry", "StrkPric": "strike", "OptnTp": "option_type",
         "ClsPric": "close", "SttlmPric": "settle", "UndrlygPric": "underlying", "NewBrdLotQty": "lot_size", "OpnIntrst": "oi",
         "SctySrs": "series", "ISIN": "isin", "FinInstrmNm": "name"}
_cache: dict = {}


def _from_archive(day: pd.Timestamp):
    import pyarrow.dataset as ds
    out = {}
    for seg, cols, filt in (("fo", FO_COLS, None), ("cm", CM_COLS, ("series", ["EQ", "BE"]))):
        name = "fo" if seg == "fo" else "cash"
        parts = []
        for f in (ARCHIVE / f"{name}.parquet", ARCHIVE / f"{name}_ext.parquet"):
            if f.exists():
                flt = ds.field("date") == day
                if filt:
                    flt = flt & ds.field(filt[0]).isin(filt[1])
                parts.append(ds.dataset(f).to_table(columns=cols, filter=flt).to_pandas())
        x = pd.concat(parts, ignore_index=True) if parts else pd.DataFrame(columns=cols)
        if x.empty:
            return None
        out[seg] = x.drop_duplicates()
    return out


def _from_nse(day: pd.Timestamp):
    out = {}
    for seg, cols in (("fo", FO_COLS), ("cm", CM_COLS)):
        url = f"https://nsearchives.nseindia.com/content/{seg}/BhavCopy_NSE_{seg.upper()}_0_0_0_{day:%Y%m%d}_F_0000.csv.zip"
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=UA), timeout=60) as r:
                z = zipfile.ZipFile(io.BytesIO(r.read()))
        except Exception:
            return None
        x = pd.read_csv(z.open(z.namelist()[0]), low_memory=False).rename(columns=UDIFF)
        if seg == "cm":
            x = x[x.series.isin(["EQ", "BE"])]
        out[seg] = x[cols]
    return out


def _tidy(d):
    fo, cm = d["fo"].copy(), d["cm"].copy()
    fo["expiry"] = pd.to_datetime(fo.expiry, errors="coerce")
    for c in ("strike", "close", "settle", "underlying", "lot_size", "oi"):
        fo[c] = pd.to_numeric(fo[c], errors="coerce")
    cm["close"] = pd.to_numeric(cm.close, errors="coerce")
    return fo, cm


def day_data(asof, write: bool = True):
    """(fo, cm, trading_day) for the last trading day on or before asof; None if nothing can be found."""
    asof = pd.Timestamp(asof).normalize()
    if asof in _cache:
        return _cache[asof]
    for back in range(0, 8):
        day = asof - pd.Timedelta(days=back)
        if day.weekday() >= 5:
            continue
        f_fo, f_cm = DIR / f"fo_{day:%Y-%m-%d}.csv.gz", DIR / f"cm_{day:%Y-%m-%d}.csv.gz"
        if f_fo.exists() and f_cm.exists():
            d = {"fo": pd.read_csv(f_fo), "cm": pd.read_csv(f_cm)}
        else:
            d = (_from_archive(day) if (ARCHIVE and ARCHIVE.exists()) else None) or _from_nse(day)
            if d is None:
                continue
            if write:
                DIR.mkdir(parents=True, exist_ok=True)
                d["fo"].to_csv(f_fo, index=False, compression="gzip")
                d["cm"].to_csv(f_cm, index=False, compression="gzip")
        fo, cm = _tidy(d)
        _cache[asof] = (fo, cm, day)
        return _cache[asof]
    _cache[asof] = None
    return None
