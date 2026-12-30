"""Strategy insight: what each SIF strategy is built to earn, how it carries risk, and what kind of stocks it uses.

Runs on the line-by-line decomposition in structures.py (rows = one line per underlying, comps = economic components).
Every number is from a disclosed book or a public reference file; inferred readings are labelled 'inferred'.

Per fund and month-end book:
  engines    gross and delta of each return engine: carry (cash-futures arbitrage), option income (covered calls,
             collars, written options), directional equity, long-short book, event / special situations, index overlay
  posture    net delta, beta-adjusted delta (point-in-time 120-day beta to the Nifty 50), index hedge
  stocks     per engine: sector (NSE industry lists, then the fund's own reported industry), AMFI size band (rank in AMFI's
             Jan-Jun 2026 average market-cap list: 1-100 large, 101-250 mid, 251+ small), F&O eligibility that month,
             style percentiles among Nifty 500 names (3- and 6-month momentum, 60-day volatility), recent listings
  bets       sector active weight of the net-delta book against the Nifty 500 (full market-cap weights from the AMFI list)
  change     one-way turnover on stock gross, names added and dropped, option-name persistence
  limits     use of the 25% unhedged-short limit (approximate: short futures beyond shares held, written options not
             covering a long, index shorts); top-100 exposure for ex-top-100 strategies
  text       headline, return engine, exposure, stocks, shorts, options, sector bets, change, inferred motive

Writes dash/insight_book.csv, dash/insight_prof.csv, dash/insight_cover.csv.
"""
from __future__ import annotations

import json
import re
from pathlib import Path

import numpy as np
import pandas as pd

ROOT = Path(__file__).resolve().parents[1]
DASH = ROOT / "data" / "monitor" / "dash"
REF = ROOT / "data" / "monitor" / "ref"
RAW = ROOT / "data" / "monitor" / "raw"

ENGINE = {
    "Arbitrage": "Carry (arbitrage)", "Commodity arbitrage": "Carry (arbitrage)",
    "Merger arbitrage": "Event / special situations",
    "Relative-value pair": "Long-short book",
    "Long-short: long leg (futures)": "Long-short book", "Long-short: short leg (futures)": "Long-short book",
    "Covered call": "Option income", "Collar": "Option income", "Option selling on stocks": "Option income",
    "Protected long": "Directional equity", "Cash long (no derivative)": "Directional equity",
    "Directional long via futures": "Directional equity", "Futures hedge on held stock": "Stock hedges",
    "Option buying on stocks": "Option buying", "Index overlay": "Index overlay",
    "Commodity exposure": "Commodity", "Other": "Other",
}
ENGINES = ["Carry (arbitrage)", "Option income", "Directional equity", "Long-short book", "Event / special situations",
           "Stock hedges", "Option buying", "Index overlay", "Commodity", "Other"]
# stock groups profiled one by one
GROUPS = {
    "Long stock book": ["Cash long (no derivative)", "Directional long via futures", "Protected long", "Covered call", "Collar",
                        "Long-short: long leg (futures)", "Merger arbitrage", "Relative-value pair"],
    "Directional long": ["Cash long (no derivative)", "Directional long via futures", "Protected long"],
    "Option income names": ["Covered call", "Collar", "Option selling on stocks"],
    "Arbitrage names": ["Arbitrage"],
    "Long-short: longs": ["Long-short: long leg (futures)"],
    "Shorts (beyond shares held)": ["Long-short: short leg (futures)"],
}
SIZE_ORDER = ["Large (1-100)", "Mid (101-250)", "Small (251-500)", "Small (501+)", "Not on AMFI list"]
SIZE_SHORT = {"Large (1-100)": "large", "Mid (101-250)": "mid", "Small (251-500)": "small 251-500",
              "Small (501+)": "small 501+", "Not on AMFI list": "not on AMFI list (new or unlisted)"}
SHORT_CAP = 25.0   # SEBI SIF: unhedged short exposure, % of NAV (Master Circular ch. 21; FAQ B25, B28-29)


# ---------------------------------------------------------------- reference data
def _industry_maps(rows: pd.DataFrame):
    """sector: NSE industry per symbol (Nifty 500 list wins, then Total Market and Microcap 250 lists).
    For symbols on none of them, the fund's own reported industry is mapped to the NSE sector most often seen with
    that label among symbols that have both (learned from the books, no hand mapping)."""
    nse = {}
    for f in ("nse_industry_list.csv", "nse_nifty500_list.csv"):
        p = REF / f
        if p.exists():
            s = pd.read_csv(p)
            nse.update(dict(zip(s.Symbol, s.Industry)))
    r = rows[~rows.is_index.astype(bool)].copy()
    r["industry"] = r["industry"].fillna("").astype(str).str.strip()
    r = r[(r.industry != "") & ~r.industry.str.lower().isin(["unspecified", "nan", "none", "-"])]
    r["nse"] = r.underlying.map(nse)
    both = r[r.nse.notna()]
    lab_map = both.groupby("industry").nse.agg(lambda x: x.value_counts().index[0]).to_dict()
    lab_n = both.groupby("industry").size().to_dict()
    # the fund's own label per symbol: official files first (AMFI industry names), else Groww's sector name
    r["off"] = (r.source != "groww").astype(int)
    own = (r.sort_values(["off"], ascending=False).groupby("underlying").industry
           .agg(lambda x: x.value_counts().index[0]).to_dict())
    return nse, own, lab_map, lab_n


def _amfi():
    p = REF / "amfi_mcap_jun2026.xlsx"
    if not p.exists():
        return {}, {}
    m = pd.read_excel(p, header=1)
    m = m[pd.to_numeric(m["Sr. No."], errors="coerce").notna()]
    rank, cap = {}, {}
    for _, x in m.iterrows():
        for col in ("NSE Symbol", "BSE Symbol"):
            s = str(x[col]).strip()
            if s and s != "-" and s != "nan" and s not in rank:
                rank[s] = int(x["Sr. No."])
                cap[s] = float(pd.to_numeric(x["Average of All Exchanges (Rs. Cr.)"], errors="coerce") or 0)
    return rank, cap


def size_band(rk):
    if rk is None or (isinstance(rk, float) and np.isnan(rk)):
        return "Not on AMFI list"
    return ("Large (1-100)" if rk <= 100 else "Mid (101-250)" if rk <= 250 else
            "Small (251-500)" if rk <= 500 else "Small (501+)")


def _fno():
    p = REF / "fno_universe.csv"
    if not p.exists():
        return {}
    f = pd.read_csv(p)
    return {m: set(g.symbol) for m, g in f.groupby("month")}


def _listing():
    p = REF / "listing_dates.json"
    if not p.exists():
        return {}
    j = json.load(p.open())
    return {k.replace(".NS", ""): pd.Timestamp(v) for k, v in j.items() if re.match(r"\d{4}-\d{2}-\d{2}$", v)}


def _bench_weights(nse, cap):
    """Nifty 500 sector weights on full average market cap (AMFI list): an approximation of the free-float index."""
    p = REF / "nse_nifty500_list.csv"
    if not p.exists():
        return {}
    s = pd.read_csv(p)
    s["cap"] = s.Symbol.map(cap).fillna(0)
    w = s.groupby("Industry").cap.sum()
    return (w / w.sum()).to_dict()


class Style:
    """Point-in-time price factors from the monitor's adjusted daily closes (raw/stock_px.csv)."""

    def __init__(self, n500: set):
        p, b = RAW / "stock_px.csv", RAW / "bench.csv"
        self.ok = p.exists() and b.exists()
        if not self.ok:
            return
        px = pd.read_csv(p, parse_dates=["date"]).set_index("date").sort_index()
        px.columns = [c.replace(".NS", "") for c in px.columns]
        self.px = px
        self.ret = px.pct_change(fill_method=None)
        bn = pd.read_csv(b, parse_dates=["date"])
        bn = bn[bn.series == "nifty50"].set_index("date")["value"].sort_index()
        self.nret = bn.pct_change()
        self.n500 = [c for c in px.columns if c in n500]
        self.cache = {}

    def at(self, asof: str) -> pd.DataFrame:
        if not self.ok:
            return pd.DataFrame()
        if asof in self.cache:
            return self.cache[asof]
        t = pd.Timestamp(asof)
        px = self.px[self.px.index <= t]
        if len(px) < 45:
            self.cache[asof] = pd.DataFrame()
            return self.cache[asof]
        last = px.ffill().iloc[-1]
        out = pd.DataFrame(index=px.columns)
        out["mom3"] = last / px.ffill().iloc[-min(63, len(px))] - 1 if len(px) >= 60 else np.nan
        out["mom6"] = last / px.ffill().iloc[0] - 1 if len(px) >= 115 else np.nan
        r = self.ret[self.ret.index <= t].iloc[-60:]
        out["vol60"] = r.std() * np.sqrt(252)
        j = self.ret[self.ret.index <= t].iloc[-120:].join(self.nret.rename("_n"), how="inner")
        nv = j["_n"].var()
        out["beta"] = [float(np.cov(j[c][m], j["_n"][m])[0, 1] / j["_n"][m].var()) if (m := j[c].notna() & j["_n"].notna()).sum() >= 40 else np.nan
                       for c in px.columns] if nv and nv > 0 else np.nan
        ref = out.loc[[c for c in self.n500 if c in out.index]]
        for k in ("mom3", "mom6", "vol60"):
            v = ref[k].dropna().sort_values().values
            out[k + "_pct"] = [float(np.searchsorted(v, x, side="right") / len(v) * 100) if (len(v) >= 100 and pd.notna(x)) else np.nan
                               for x in out[k]]
        self.cache[asof] = out
        return out


# ---------------------------------------------------------------- per book
def _asset_mix(p: dict) -> dict:
    a = dict(equity=0.0, debt=0.0, money_market=0.0, fund_units=0.0, reit=0.0, commodity=0.0)
    for l in p["lines"]:
        k, v = l["kind"], l.get("pct") or 0.0
        if k == "EQ":
            a["equity"] += v
        elif k in ("DEBT", "GSEC"):
            a["debt"] += v
        elif k == "MM":
            a["money_market"] += v
        elif k == "MF":
            a["fund_units"] += v
        elif k == "REIT":
            a["reit"] += v
        elif k == "COMM":
            a["commodity"] += v
    s = sum(a.values())
    a["cash_residual"] = 100 - s   # cash is the residual: keeps futures-margin lines from inflating cash
    return a


def _wavg(x, w):
    m = pd.notna(x) & pd.notna(w) & (w > 0)
    return float(np.average(x[m], weights=w[m])) if m.any() and w[m].sum() > 0 else np.nan


def _moneyness(opt_text: str, side: str, cp: str):
    out = []
    for m in re.finditer(rf"{side} {cp} ([+-]\d+\.\d)%", opt_text or ""):
        out.append(float(m.group(1)))
    return out


def profile_book(fund, asof, R, C, ctx):
    """R: rows of one book; C: its components. Returns (metrics dict, profile rows)."""
    nse, own, lab_map, rank, fno, lst, st, bw = (ctx[k] for k in ("nse", "own", "lab_map", "rank", "fno", "lst", "style", "bw"))
    C = C.copy()
    C["engine"] = C.sleeve.map(ENGINE).fillna("Other")
    C["is_idx"] = C.underlying.isin(set(R[R.is_index.astype(bool)].underlying))
    stk = C[~C.is_idx & (C.sector != "Commodity")].copy()

    def sector_of(u):
        if u in nse:
            return nse[u], "NSE list"
        lab = own.get(u, "")
        if lab and lab in lab_map:
            return lab_map[lab], "fund's file"
        return "Unclassified", "none"

    sec = {u: sector_of(u) for u in stk.underlying.unique()}
    stk["sector"] = stk.underlying.map(lambda u: sec[u][0])
    stk["sec_src"] = stk.underlying.map(lambda u: sec[u][1])
    stk["industry"] = stk.underlying.map(lambda u: own.get(u, ""))
    stk["rank"] = stk.underlying.map(rank)
    stk["size"] = stk["rank"].map(size_band)
    fm = fno.get(asof[:7], set())
    stk["fno"] = stk.underlying.isin(fm) if fm else np.nan
    t = pd.Timestamp(asof)
    stk["recent_ipo"] = stk.underlying.map(lambda u: (u in lst) and (t - lst[u]).days <= 365 and lst[u] <= t)
    sty = st.at(asof)
    for k in ("beta", "mom3_pct", "mom6_pct", "vol60_pct"):
        stk[k] = stk.underlying.map(sty[k]) if len(sty) and k in sty else np.nan

    m = dict(fund=fund, asof=asof)
    # engines
    for e in ENGINES:
        g = C[C.engine == e]
        m[f"g_{e}"] = round(float(g.gross_pct.abs().sum()), 2)
        m[f"d_{e}"] = round(float(g.delta_pct.sum()), 2)
    m["stock_delta"] = float(stk.delta_pct.sum())
    ix = C[C.is_idx]
    m["index_delta"] = float(ix.delta_pct.sum())
    m["commodity_delta"] = float(C[C.sector == "Commodity"].delta_pct.sum())
    m["net_delta"] = m["stock_delta"] + m["index_delta"]
    b = stk.beta.fillna(1.0)
    m["beta_adj_delta"] = float((stk.delta_pct * b).sum() + m["index_delta"])
    m["beta_missing_share"] = float(stk[stk.beta.isna()].delta_pct.abs().sum() / max(stk.delta_pct.abs().sum(), 1e-9))
    if m["beta_missing_share"] > 0.5:   # no price history for most of the book (books before Aug 2026): not measurable
        m["beta_adj_delta"] = np.nan
    # unhedged short use (approx.)
    sh = C[C.sleeve == "Long-short: short leg (futures)"].gross_pct.abs().sum()
    osell = C[C.sleeve == "Option selling on stocks"].gross_pct.abs().sum()
    ishort = max(0.0, -m["index_delta"])
    m["unhedged_short"] = float(sh + osell + ishort)
    # concentration of the stock book (gross notional)
    w = stk.groupby("underlying").gross_pct.sum().abs().sort_values(ascending=False)
    m["n_stocks"] = int((w > 0.01).sum())
    m["top10_share"] = float(w.iloc[:10].sum() / w.sum()) if w.sum() else np.nan
    m["eff_n"] = float(1 / ((w / w.sum()) ** 2).sum()) if w.sum() else np.nan
    m["top_names"] = ", ".join(f"{u} {v:.1f}" for u, v in w.iloc[:5].items())
    # top-100 exposure (ex-top-100 mandate check): long delta in AMFI top 100 plus long index delta
    lt = stk[stk.delta_pct > 0]
    m["top100_long"] = float(lt[lt["rank"].fillna(9999) <= 100].delta_pct.sum() + max(0.0, m["index_delta"]))
    m["recent_ipo_long"] = float(lt[lt.recent_ipo].delta_pct.sum())
    m["nonfno_long"] = float(lt[lt.fno == False].delta_pct.sum()) if fm else np.nan  # noqa: E712
    m["unclassified_share"] = float(stk[stk.sector == "Unclassified"].gross_pct.abs().sum() / max(stk.gross_pct.abs().sum(), 1e-9))
    m["sector_from_file_share"] = float(stk[stk.sec_src == "fund's file"].gross_pct.abs().sum() / max(stk.gross_pct.abs().sum(), 1e-9))

    prof = []
    for gname, sls in GROUPS.items():
        g = stk[stk.sleeve.isin(sls)]
        if gname == "Long stock book":
            g = g[g.delta_pct > 0]
        wt = g.gross_pct.abs()
        tot = float(wt.sum())
        m[f"grp_{gname}"] = tot
        if tot <= 0.05:
            continue
        for dim, col in (("Sector", "sector"), ("Size", "size")):
            for k, v in g.assign(w=wt).groupby(col).w.sum().sort_values(ascending=False).items():
                prof.append(dict(fund=fund, asof=asof, group=gname, dim=dim, bucket=k, pct_nav=round(v, 2), share=round(v / tot, 4)))
        if fm:
            for k, v in g.assign(w=wt).groupby(g.fno.map({True: "F&O", False: "Not F&O"})).w.sum().items():
                prof.append(dict(fund=fund, asof=asof, group=gname, dim="F&O", bucket=k, pct_nav=round(v, 2), share=round(v / tot, 4)))
        for k in ("beta", "mom3_pct", "mom6_pct", "vol60_pct"):
            v = _wavg(g[k], wt)
            cov = float(wt[g[k].notna()].sum() / tot)
            prof.append(dict(fund=fund, asof=asof, group=gname, dim="Style", bucket=k, pct_nav=round(v, 3) if pd.notna(v) else np.nan,
                             share=round(cov, 3)))
        ipo = float(wt[g.recent_ipo].sum())
        prof.append(dict(fund=fund, asof=asof, group=gname, dim="Listing", bucket="Listed in last 12 months", pct_nav=round(ipo, 2),
                         share=round(ipo / tot, 4)))
        top = g.assign(w=wt).groupby("underlying").w.sum().sort_values(ascending=False).iloc[:8]
        prof.append(dict(fund=fund, asof=asof, group=gname, dim="Names", bucket=", ".join(f"{u} {v:.1f}" for u, v in top.items()),
                         pct_nav=round(tot, 2), share=int(g.underlying.nunique())))
        for k in ("beta", "mom3_pct", "mom6_pct", "vol60_pct"):
            m[f"{gname}|{k}"] = _wavg(g[k], wt)
        for k, v in g.assign(w=wt).groupby("size").w.sum().items():
            m[f"{gname}|size|{k}"] = v / tot
        m[f"{gname}|sectors"] = ", ".join(f"{k} {v / tot * 100:.0f}%" for k, v in
                                          g.assign(w=wt).groupby("sector").w.sum().sort_values(ascending=False).iloc[:3].items())
        m[f"{gname}|names"] = int(g.underlying.nunique())
    # sector active weight of the net-delta stock book vs the Nifty 500 (scaled to the same net delta)
    nd = stk.groupby("sector").delta_pct.sum()
    tot_nd = float(nd.sum())
    act = {s: nd.get(s, 0.0) - tot_nd * bw.get(s, 0.0) for s in set(nd.index) | set(bw)}
    act = pd.Series(act).drop(labels=["Unclassified"], errors="ignore").sort_values()
    m["active_share_sector"] = float(act.abs().sum() / 2 / tot_nd * 100) if tot_nd > 1 else np.nan
    m["over"] = ", ".join([f"{k} {v:+.1f}" for k, v in act.iloc[::-1].items() if v >= 1.0][:4])
    m["under"] = ", ".join([f"{k} {v:+.1f}" for k, v in act.items() if v <= -1.0][:4])
    for k, v in act.items():
        prof.append(dict(fund=fund, asof=asof, group="Net book vs Nifty 500", dim="Sector active", bucket=k, pct_nav=round(v, 2),
                         share=round(nd.get(k, 0.0), 2)))
    # options on stocks: moneyness of written calls, written puts
    calls, puts, pairs = [], [], 0
    for o in R[~R.is_index.astype(bool)].options.fillna(""):
        c_, p_ = _moneyness(o, "written", "call"), _moneyness(o, "written", "put")
        calls += c_
        puts += p_
        pairs += bool(re.search(r"written call", o) and re.search(r"written put", o))
    m["n_pair_names"] = pairs
    ixo = " ".join(R[R.is_index.astype(bool)].options.fillna(""))
    m["index_options"] = ", ".join(f"{k} {len(re.findall(k, ixo))}" for k in ("written call", "written put", "bought call", "bought put")
                                   if re.search(k, ixo))
    m["n_calls_written"], m["n_puts_written"] = len(calls), len(puts)
    m["call_otm_median"] = float(np.median(calls)) if calls else np.nan
    m["put_otm_median"] = float(np.median(puts)) if puts else np.nan
    cov_long = C[C.sleeve.isin(["Covered call", "Collar"])].gross_pct.sum()
    long_stock = stk[stk.sleeve.isin(["Covered call", "Collar", "Cash long (no derivative)", "Protected long",
                                      "Directional long via futures"])].gross_pct.sum()
    m["cover_ratio"] = float(cov_long / long_stock) if long_stock > 0 else np.nan
    m["fut_long_dir"] = float(C[C.sleeve.isin(["Directional long via futures", "Long-short: long leg (futures)"])].gross_pct.sum()
                              + max(0.0, m["index_delta"]))
    m["_optnames"] = sorted(set(stk[stk.engine == "Option income"].underlying))
    m["_w"] = stk.groupby("underlying").gross_pct.sum().abs().to_dict()
    return m, prof


# ---------------------------------------------------------------- text
def _pp(x):
    return f"{x:.1f}%"


def archetype(m: dict, category: str) -> str:
    g = lambda e: m.get(f"g_{e}", 0.0)  # noqa: E731
    nd, carry, oi = m["net_delta"], g("Carry (arbitrage)"), g("Option income")
    ls_long = m.get("grp_Long-short: longs", 0.0)
    ls_short = m.get("grp_Shorts (beyond shares held)", 0.0)
    if carry >= 50 and abs(nd) <= 6:
        return "Arbitrage carry fund: cash-futures spread on hedged stock, near-zero market exposure"
    if ls_long >= 8 and ls_short >= 8 and abs(nd) <= 20:
        return ("Market-neutral long-short with option income: paired single-stock futures books plus premium written"
                if oi >= 15 else "Market-neutral long-short: paired single-stock futures books, low net exposure")
    if oi >= 20 and nd <= 45:
        extra = " plus merger arbitrage" if g("Event / special situations") >= 5 else ""
        return f"Option-income fund{extra}: premium written on a hedged stock book, low net exposure"
    if category == "Active asset allocator":
        return f"Asset allocator: {nd:.0f}% net equity alongside debt and other assets"
    if nd >= 70 and m["index_delta"] >= 10:
        return f"Long-biased: stock book plus {m['index_delta']:.0f}% long index futures"
    if nd >= 70 and m["unhedged_short"] < 5:
        return "Long-only in practice: stock picking with little use of the short book"
    if nd >= 70:
        return "Long-biased stock picker with a small short sleeve"
    if m["index_delta"] <= -8:
        return "Hedged stock book: long stocks, index derivatives cut the net exposure"
    if 20 <= nd < 70:
        return "Moderate-net equity: directional stock book partly offset by hedges"
    return "Low-net hybrid: mostly debt and hedged positions"


def _strike(x, cp):
    if pd.isna(x):
        return ""
    itm = (x < 0) if cp == "call" else (x > 0)
    return f"{abs(x):.1f}% {'below' if x < 0 else 'above'} the future ({'in' if itm else 'out of'} the money)"


def _tilt(m, gl):
    t = []
    b = m.get(f"{gl}|beta")
    if pd.notna(b):
        t.append(f"beta {b:.2f}")
    mo = m.get(f"{gl}|mom6_pct")
    lab = "6-month"
    if pd.isna(mo):
        mo, lab = m.get(f"{gl}|mom3_pct"), "3-month"
    if pd.notna(mo):
        t.append(("recent winners" if mo >= 60 else "recent laggards" if mo <= 40 else "no momentum tilt")
                 + f" ({lab} momentum percentile {mo:.0f})")
    vo = m.get(f"{gl}|vol60_pct")
    if pd.notna(vo):
        t.append(("high-volatility names" if vo >= 60 else "low-volatility names" if vo <= 40 else "average volatility")
                 + f" (volatility percentile {vo:.0f})")
    return t


def narrative(m: dict, prev: dict | None, category: str) -> dict:
    g = lambda e: m.get(f"g_{e}", 0.0)  # noqa: E731
    out = {}
    out["headline"] = archetype(m, category)
    eng = [(e, g(e), m.get(f"d_{e}", 0.0)) for e in ENGINES if g(e) >= 1.0 and e != "Stock hedges"]
    eng.sort(key=lambda x: -x[1])
    mix = []
    for k, lab in (("debt", "debt"), ("money_market", "money market and T-bills"), ("cash_residual", "cash and margin"),
                   ("reit", "REITs/InvITs"), ("fund_units", "fund units")):
        if m.get(k, 0) >= 2:
            mix.append(f"{lab} {_pp(m[k])}")
    out["engine"] = ("; ".join(f"{e} {_pp(gr)} gross (delta {d:+.1f})" for e, gr, d in eng) or "no derivative-based engine") + \
        (f". Non-equity: {', '.join(mix)}" if mix else "")
    if m.get("fut_long_dir", 0) >= 5 and m.get("cash_residual", 0) >= 5:
        out["engine"] += f" (cash backs {_pp(m['fut_long_dir'])} of long futures)"
    s = (f"Net equity delta {m['net_delta']:+.1f}% of NAV (stocks {m['stock_delta']:+.1f}, index {m['index_delta']:+.1f}); "
         + (f"beta-adjusted {m['beta_adj_delta']:+.1f}%" if pd.notna(m['beta_adj_delta']) else "beta-adjusted n/a (no price history)"))
    if g("Stock hedges") >= 1:
        s += f"; short futures against held stock {_pp(g('Stock hedges'))}"
    if m.get("index_options"):
        s += f"; index options: {m['index_options']}"
    s += f"; unhedged short use about {_pp(m['unhedged_short'])} of the {SHORT_CAP:.0f}% limit"
    if category == "Ex-top 100 long-short":
        s += (f"; top-100 exposure {_pp(m['top100_long'])} of NAV (AMFI rank 1-100 stocks plus long index futures)"
              + (f"; stated allocation: {m['allocation']}" if m.get("allocation") else ""))
    out["exposure"] = s
    # what it buys: the whole long stock book (ex-arbitrage), then the unhedged part
    gl = "Long stock book"
    if m.get(f"grp_{gl}", 0) > 1:
        sz = {k: m.get(f"{gl}|size|{k}", 0) for k in SIZE_ORDER}
        size_txt = ", ".join(f"{SIZE_SHORT[k]} {v * 100:.0f}%" for k, v in sz.items() if v >= 0.03)
        s = (f"Long stock book (ex-arbitrage) {_pp(m[f'grp_{gl}'])} of NAV in {m.get(f'{gl}|names', 0)} names: {size_txt}; "
             f"top sectors {m.get(f'{gl}|sectors', '')}")
        t = _tilt(m, gl)
        if t:
            s += "; " + ", ".join(t)
        if m.get("grp_Directional long", 0) >= 1:
            s += f". Unhedged part {_pp(m['grp_Directional long'])} in {m.get('Directional long|names', 0)} names ({m.get('Directional long|sectors', '')})"
        if m.get("recent_ipo_long", 0) >= 1:
            s += f"; {_pp(m['recent_ipo_long'])} in stocks listed in the last 12 months"
        if pd.notna(m.get("nonfno_long")) and m["nonfno_long"] >= 1:
            s += f"; {_pp(m['nonfno_long'])} in stocks without F&O (cannot be hedged stock by stock)"
        out["stocks"] = s
    else:
        out["stocks"] = "No material long stock book outside arbitrage"
    # shorts
    gs = "Shorts (beyond shares held)"
    if m.get(f"grp_{gs}", 0) > 0.5:
        s = f"{_pp(m[f'grp_{gs}'])} short in {m.get(f'{gs}|names', 0)} names; sectors {m.get(f'{gs}|sectors', '')}"
        ref = "Long-short: longs" if m.get("grp_Long-short: longs", 0) > 1 else "Long stock book"
        ms, ml = m.get(f"{gs}|mom3_pct"), m.get(f"{ref}|mom3_pct")
        if pd.notna(ms) and pd.notna(ml):
            s += (f"; shorts lag the longs on 3-month momentum (percentile {ms:.0f} vs {ml:.0f}): shorting losers"
                  if ms + 10 < ml else
                  f"; shorts beat the longs on 3-month momentum (percentile {ms:.0f} vs {ml:.0f}): shorting recent winners"
                  if ms > ml + 10 else f"; no momentum gap between shorts and longs (percentile {ms:.0f} vs {ml:.0f})")
        bs, bl = m.get(f"{gs}|beta"), m.get(f"{ref}|beta")
        if pd.notna(bs) and pd.notna(bl):
            s += f"; beta of shorts {bs:.2f} vs longs {bl:.2f}"
        out["shorts"] = s
    else:
        out["shorts"] = "No single-stock shorts beyond shares held"
    # options
    if m["n_calls_written"] or m["n_puts_written"] or g("Option income") >= 1:
        s = f"Option income {_pp(g('Option income'))} gross"
        if m["n_calls_written"]:
            s += f"; {m['n_calls_written']} written calls, median strike {_strike(m['call_otm_median'], 'call')}"
        if m["n_puts_written"]:
            s += f"; {m['n_puts_written']} written puts, median strike {_strike(m['put_otm_median'], 'put')}"
        if m.get("n_pair_names", 0) >= 3:
            s += (f"; calls and puts both written on {m['n_pair_names']} stocks (a short call plus short put on the same name "
                  "is a synthetic short future when strikes match, a short strangle when they differ)")
        if pd.notna(m.get("cover_ratio")) and m["cover_ratio"] > 0:
            s += f"; {m['cover_ratio'] * 100:.0f}% of the long stock book has calls written or puts bought against it"
        on = "Option income names"
        if m.get(f"grp_{on}", 0) > 1:
            s += f"; names: {m.get(f'{on}|sectors', '')}"
            fl = m.get(f"{on}|size|Large (1-100)")
            if fl is not None:
                s += f", {fl * 100:.0f}% large caps"
        out["options"] = s
    else:
        out["options"] = "No stock options"
    out["bets"] = (f"Against the Nifty 500 at the same net exposure: over {m['over'] or 'none above 1 pt'}; "
                   f"under {m['under'] or 'none above 1 pt'} (pts of NAV)") if m["net_delta"] > 5 else \
        "Net exposure too small for sector bets to matter"
    # change vs previous book
    if prev:
        a, b = m["_w"], prev["_w"]
        keys = set(a) | set(b)
        to = 0.5 * sum(abs(a.get(k, 0) - b.get(k, 0)) for k in keys)
        add = [k for k in a if k not in b and a[k] >= 0.5]
        drop = [k for k in b if k not in a and b[k] >= 0.5]
        ch = []
        for e in ENGINES:
            d = g(e) - prev.get(f"g_{e}", 0.0)
            if abs(d) >= 3:
                ch.append(f"{e} {d:+.1f} pts")
        dn = m["net_delta"] - prev["net_delta"]
        s = f"Since {prev['asof']}: net delta {dn:+.1f} pts; stock turnover {to:.1f}% of NAV one-way"
        if add:
            s += f"; added {len(add)} names ({', '.join(sorted(add, key=lambda k: -a[k])[:5])})"
        if drop:
            s += f"; exited {len(drop)} ({', '.join(sorted(drop, key=lambda k: -b[k])[:5])})"
        if ch:
            s += "; " + ", ".join(ch)
        po, pn = set(prev["_optnames"]), set(m["_optnames"])
        if po and pn:
            s += f"; {len(po & pn) / len(po) * 100:.0f}% of last month's option names kept"
        if prev.get("source") != m.get("source"):
            s += f" (source changed {prev.get('source')} to {m.get('source')}: part of the change may be the source)"
        out["change"] = s
        m["turnover"] = to
    else:
        out["change"] = "First book on record"
        m["turnover"] = np.nan
    out["motive"] = motive(m, category)
    return out


def motive(m: dict, category: str) -> str:
    """Inferred: what the book is built to earn and what it gives up. Rules on the numbers above, labelled inferred."""
    g = lambda e: m.get(f"g_{e}", 0.0)  # noqa: E731
    parts = []
    nd, bad = m["net_delta"], m["beta_adj_delta"] if pd.notna(m["beta_adj_delta"]) else m["net_delta"]
    carry, oi, ls = g("Carry (arbitrage)"), g("Option income"), g("Long-short book")
    if carry >= 20:
        parts.append(f"earn the futures carry on {_pp(carry)} hedged stock (a money-market-like return with equity taxation)")
    if oi >= 10:
        cm = m.get("call_otm_median")
        parts.append(f"collect option premium on {_pp(oi)} of NAV" + (f", calls written {_strike(cm, 'call')}" if pd.notna(cm) else "")
                     + ": earns most in flat markets, gives up upside in sharp rallies and loses on large moves (short volatility)")
    if ls >= 10:
        parts.append(f"take stock-specific views through a {_pp(ls)} long-short futures book")
    if g("Event / special situations") >= 2:
        parts.append(f"capture deal spreads ({_pp(g('Event / special situations'))} in merger arbitrage)")
    if m.get("recent_ipo_long", 0) >= 3:
        parts.append(f"hold recent listings ({_pp(m['recent_ipo_long'])} of NAV)")
    if m.get("grp_Directional long", 0) >= 10:
        parts.append(f"own a {_pp(m['grp_Directional long'])} unhedged stock book for equity return")
    if m["index_delta"] <= -3:
        parts.append(f"cut market risk with index shorts ({m['index_delta']:+.1f}%)")
    if category in ("Equity long-short", "Ex-top 100 long-short", "Sector rotation") and m["unhedged_short"] < 5:
        parts.append(f"use under {_pp(max(m['unhedged_short'], 0.1))} of the {SHORT_CAP:.0f}% short allowance, so returns will track a long-only fund")
    risk = ("market beta is the main risk" if bad >= 60 else "market risk is moderate" if bad >= 25 else
            "market risk is small; the risk is in spreads, option gamma and stock selection")
    lab = "Beta-adjusted delta" if pd.notna(m["beta_adj_delta"]) else "Net delta"
    return "Inferred: built to " + "; ".join(parts or ["hold a mostly unhedged equity book"]) + f". {lab} {bad:+.0f}%: {risk}."


# ---------------------------------------------------------------- main
def coverage(books: pd.DataFrame) -> pd.DataFrame:
    """Which strategy families each AMC has launched (families.csv), and what its latest book shows."""
    f = DASH / "families.csv"
    if not f.exists():
        return pd.DataFrame()
    fam = pd.read_csv(f)
    last = books.sort_values("asof").groupby("fund").tail(1)
    code2fund = {}
    for k, v in _fund_codes().items():
        code2fund[v.upper()] = k
    rows = []
    for _, r in fam.iterrows():
        fund = code2fund.get(str(r.code).upper())
        b = last[last.fund == fund] if fund else pd.DataFrame()
        rows.append(dict(family=r.family, amc=r.amc, code=r.code, category=r.category, strategy=r.strategy,
                         first_nav=r.first_nav, aum_cr=r.aum_latest_cr if pd.notna(r.aum_latest_cr) else
                         (b.nav_cr.iloc[0] if len(b) else np.nan), fund=fund or "",
                         book=b["asof"].iloc[0] if len(b) else "", headline=b.headline.iloc[0] if len(b) else "",
                         net_delta=b.net_delta.iloc[0] if len(b) else np.nan,
                         allocation=r.allocation if isinstance(r.allocation, str) else ""))
    out = pd.DataFrame(rows)
    nfam = out.groupby("family").category.nunique()
    out["families_launched"] = out.family.map(nfam)
    return out


def _fund_codes() -> dict:
    import holdings as H
    return {f: v[0] for f, v in H.all_funds().items()}


def main(portfolios: list[tuple], rows: pd.DataFrame, comps: pd.DataFrame, books: pd.DataFrame):
    if rows is None or not len(rows):
        print("  ! insight: no rows")
        return
    nse, own, lab_map, lab_n = _industry_maps(rows)
    rank, cap = _amfi()
    n500 = set(pd.read_csv(REF / "nse_nifty500_list.csv").Symbol) if (REF / "nse_nifty500_list.csv").exists() else set()
    ctx = dict(nse=nse, own=own, lab_map=lab_map, rank=rank, fno=_fno(), lst=_listing(), style=Style(n500),
               bw=_bench_weights(nse, cap))
    mix = {(p["fund"], p["asof"]): _asset_mix(p) for p, b, c in portfolios}
    alloc = {}
    fp = DASH / "families.csv"
    if fp.exists():
        fam = pd.read_csv(fp)
        c2a = {str(c).upper(): re.sub(r"\s+", " ", str(x)).strip()[:240] for c, x in zip(fam.code, fam.allocation) if isinstance(x, str)}
        alloc = {f: c2a.get(str(c).upper(), "") for f, c in _fund_codes().items()}
    meta = {(r.fund, r.asof): r for r in books.itertuples()}
    out, prof = [], []
    for (fund, asof), R in rows.groupby(["fund", "asof"]):
        C = comps[(comps.fund == fund) & (comps["asof"] == asof)]
        if not len(C):
            continue
        m, pr = profile_book(fund, asof, R, C, ctx)
        bk = meta.get((fund, asof))
        m.update(mix.get((fund, asof), {}))
        m["allocation"] = alloc.get(fund, "")
        m.update(dict(brand=bk.brand if bk else "", category=bk.category if bk else "", source=bk.source if bk else "",
                      nav_cr=bk.nav_cr if bk else np.nan))
        out.append(m)
        prof += pr
    out.sort(key=lambda x: (x["fund"], x["asof"]))
    prev = {}
    for m in out:
        p = prev.get(m["fund"])
        m.update(narrative(m, p, m["category"]))
        prev[m["fund"]] = m
    B = pd.DataFrame(out).drop(columns=["_optnames", "_w"])
    keep = ["fund", "asof", "brand", "category", "source", "nav_cr", "headline", "engine", "exposure", "stocks", "shorts",
            "options", "bets", "change", "motive", "net_delta", "stock_delta", "index_delta", "beta_adj_delta", "unhedged_short",
            "equity", "debt", "money_market", "cash_residual", "reit", "fund_units", "commodity",
            "n_stocks", "eff_n", "top10_share", "top_names", "top100_long", "recent_ipo_long", "nonfno_long", "turnover",
            "active_share_sector", "over", "under", "n_calls_written", "n_puts_written", "call_otm_median", "put_otm_median",
            "cover_ratio", "unclassified_share", "sector_from_file_share", "beta_missing_share"] + \
        [f"g_{e}" for e in ENGINES] + [f"d_{e}" for e in ENGINES] + \
        [f"{gname}|{k}" for gname in GROUPS for k in ("beta", "mom3_pct", "mom6_pct", "vol60_pct")]
    B = B[[k for k in keep if k in B.columns]]
    DASH.mkdir(parents=True, exist_ok=True)
    B.to_csv(DASH / "insight_book.csv", index=False, float_format="%.2f")
    PR = pd.DataFrame(prof)
    if len(PR):   # site file, kept small: the unhedged group keeps names and style only; tiny active weights dropped
        PR = PR[~((PR.group == "Directional long") & PR.dim.isin(["Sector", "Size", "F&O", "Listing"]))]
        PR = PR[~((PR.dim == "Sector active") & (pd.to_numeric(PR.pct_nav, errors="coerce").abs() < 0.3))]
        PR["group"] = PR.group.map({"Long stock book": "long", "Directional long": "unhedged", "Option income names": "options",
                                    "Arbitrage names": "arb", "Long-short: longs": "lslong", "Shorts (beyond shares held)": "shorts",
                                    "Net book vs Nifty 500": "net"}).fillna(PR.group)
    PR.to_csv(DASH / "insight_prof.csv", index=False, float_format="%.3g")
    cv = coverage(B)
    cv.to_csv(DASH / "insight_cover.csv", index=False, float_format="%.2f")
    print(f"insight: {len(B)} books, {len(prof)} profile rows, {len(cv)} strategies in the family map; "
          f"file-label sector map learned on {len(lab_map)} labels")
    return B
