"""Robustness audit: every month-end disclosure tested line by line and against independent sources.

    python3 monitor/audit.py        (run.py calls main() after build)

Writes
  dash/audit_checks.csv  one row per book and check: status ok / warn / fail, the value, the limit, the reason
  dash/audit_books.csv   one row per book: worst status and the list of warnings and failures
  dash/audit_cover.csv   per family and month: AUM of the books we hold against AMFI's own category total

Checks (a failure means the number on the dashboard cannot be trusted as read; a warning means it is unusual
and was looked at, or the source itself is incomplete):
  A1 one book per strategy and month-end          A2 book dated at a month-end
  B1 holdings add up to the fund (sum of %)       B2 rupee values add up to the stated net assets
  B3 each line's % agrees with its rupee value    B4 stocks mapped to an AMFI size band
  C1 derivatives present when neighbours hedge    C2 option lines priced from NSE, not estimated
  D1 net assets agree with Groww's record          D2 AUM path agrees with the NAV path (implied flows)
  E1 unhedged short within SEBI's 25%             E2 asset mix inside the family's SEBI band
  F1 net exposure jump month on month            G1 book exposure matches the NAV's daily beta after it
  G2 the book replayed on its stocks' daily prices tracks the NAV (slope near 1)
"""
from __future__ import annotations

import calendar
import json
import re
import sys
from pathlib import Path

import pandas as pd

HERE = Path(__file__).resolve().parent
ROOT = HERE.parent
DATA = ROOT / "data" / "monitor"
DASH, RAW, OUT = DATA / "dash", DATA / "raw", DATA / "out"
NONDERIV = ("EQ", "DEBT", "MM", "CASH", "REIT", "GSEC", "MF", "COMM")
DERIV = ("FUT", "OPT", "IDXFUT", "IDXOPT", "COMMFUT", "IRS")

# SEBI SIF framework (Master Circular for Mutual Funds, 20 Mar 2026, ch. 21; the AMFI scheme documents repeat it):
# minimum allocation by family, and unhedged short exposure up to 25% of net assets in every family.
BANDS = {
    "Hybrid long-short": "equity and equity-related at least 25% and debt at least 25% of net assets",
    "Equity long-short": "equity and equity-related at least 80% of net assets",
    "Ex-top 100 long-short": "equity outside the top 100 at least 65%; top-100 equity at most 35% of net assets",
    "Sector rotation": "equity and equity-related at least 80% of net assets",
    "Active asset allocator": "no minimum by asset class",
}


def _f(x, d=0.0):
    try:
        v = float(x)
        return d if v != v else v
    except (TypeError, ValueError):
        return d


def _month_end(asof: str) -> bool:
    y, m, d = int(asof[:4]), int(asof[5:7]), int(asof[8:10])
    return d >= calendar.monthrange(y, m)[1] - 3   # last trading day can fall up to 3 days before the calendar end


def _nav_at(nav: pd.DataFrame, code: str, day: str):
    s = nav.get(code)
    if s is None:
        return None
    s = s[s.index <= day]
    return float(s.iloc[-1]) if len(s) else None


def main(books: list[tuple] | None = None) -> pd.DataFrame:
    sys.path.insert(0, str(HERE))
    import holdings
    if books is None:
        books = [(p, b, c) for f, (code, b, page, c) in holdings.all_funds().items() for p in holdings.collect(f)]
    codes = {f: code for f, (code, b, page, c) in holdings.all_funds().items()}
    _nm = lambda s: re.sub(r"\b(ltd|limited|the|india|co|company)\b|[^a-z0-9]", "", str(s).lower())
    norm_sym = {}
    for n_, s_ in holdings.NAME_SYM.items():
        norm_sym.setdefault(_nm(n_), s_)
    hs = pd.read_csv(OUT / "hold_summary.csv")
    ins = pd.read_csv(DASH / "insight_book.csv") if (DASH / "insight_book.csv").exists() else pd.DataFrame()
    sb = pd.read_csv(DASH / "strat_book.csv") if (DASH / "strat_book.csv").exists() else pd.DataFrame()
    sl = pd.read_csv(DASH / "strat_lines.csv") if (DASH / "strat_lines.csv").exists() else pd.DataFrame()
    gw = pd.read_csv(RAW / "groww_aum.csv") if (RAW / "groww_aum.csv").exists() else pd.DataFrame()
    nv = pd.read_csv(RAW / "sif_nav.csv", usecols=["date", "code", "nav"])
    nav = {c: g.set_index("date")["nav"].sort_index() for c, g in nv.groupby("code")}
    key = lambda d: {(str(r["fund"]), str(r["asof"])[:10]): r for _, r in d.iterrows()} if len(d) else {}
    INS, SB = key(ins), key(sb)

    # option lines per book: how each was sized (NSE price match vs estimate)
    optq = {}
    if len(sl):
        o = sl[sl["options"].fillna("").astype(str).str.len() > 0] if "options" in sl else sl.iloc[0:0]
        for (f, a), g in o.groupby(["fund", "asof"]):
            h = g["how"].fillna("").astype(str)
            optq[(f, a)] = (len(g), int(h.str.contains("estimated").sum()))

    rows = []
    chk = lambda b, cid, name, st, val, lim, why: rows.append(dict(
        fund=b["fund"], code=b["code"], brand=b["brand"], category=b["category"], asof=b["asof"], source=b["source"],
        check=cid, name=name, status=st, value=val, limit=lim, detail=why))

    meta = []
    for p, brand, category in books:
        f, asof = p["fund"], str(p["asof"])[:10]
        code = codes.get(f, str(f).upper())
        b = dict(fund=f, code=code, brand=brand, category=category, asof=asof, source=p["source"])
        L = p.get("lines") or []
        na = _f(p.get("net_assets_cr"))
        meta.append(dict(b, nav_cr=na, n_lines=len(L)))
        # A2 month-end
        chk(b, "A2", "Dated at a month-end", "ok" if _month_end(asof) else "warn", asof, "last 4 days of the month",
            "" if _month_end(asof) else "book is not a month-end snapshot (fortnightly or mid-month copy)")
        # B1 holdings add up: cash, debt, stock, REIT/InvIT and fund units (derivatives carry only their MTM)
        # two conventions: AMC files total cash-type lines plus option premiums (futures sit outside the total at
        # notional); Groww's copies total every line (the cash line carries the futures notional back)
        s_nd = sum(_f(l.get("pct")) for l in L if l.get("kind") in NONDERIV)
        s_a = s_nd + sum(_f(l.get("pct")) for l in L if l.get("kind") in ("OPT", "IDXOPT"))
        s_all = sum(_f(l.get("pct")) for l in L)
        s_u = s_a + sum(abs(_f(l.get("pct"))) for l in L if l.get("kind") in ("FUT", "IDXFUT", "COMMFUT"))
        conv = (s_a, s_all, s_u) if p["source"] != "official" else (s_a, s_all)   # s_u: Groww listed futures unsigned; the reader signed them
        best = min(conv, key=lambda v: abs(v - 100))
        gap = best - 100
        st = "ok" if abs(gap) <= 2 else "warn" if abs(gap) <= 6 else "fail"
        chk(b, "B1", "Holdings add up to 100% of NAV", st, round(best, 2), "100 ± 2",
            "" if st == "ok" else f"lines add to {s_a:.1f}% (cash-type plus options) or {s_all:.1f}% (all lines): " +
            ("lines missing or a block read twice" if abs(gap) > 6 else "rounding, margin or a net-current-assets line outside the table"))
        # B2 rupee values add up to the stated net assets (AMC files carry market values)
        mv = [_f(l.get("mv_lakh")) for l in L if l.get("mv_lakh") not in (None, "")]
        if na > 0 and len(mv) >= 0.8 * len(L) and p["source"] == "official":
            t1 = sum(_f(l.get("mv_lakh")) for l in L if l.get("kind") in NONDERIV + ("OPT", "IDXOPT")) / 100
            t2 = sum(mv) / 100
            t3 = sum(_f(l.get("mv_lakh")) for l in L if l.get("kind") in NONDERIV) / 100   # options stated at notional (Tata, May 2026)
            tot = min((t1, t2, t3), key=lambda v: abs(v / na - 1))
            r = tot / na - 1
            st = "ok" if abs(r) <= 0.02 else "warn" if abs(r) <= 0.06 else "fail"
            chk(b, "B2", "Rupee values add up to net assets", st, round(100 * r, 2), "± 2%",
                "" if st == "ok" else f"lines total ₹{tot:,.0f} cr against stated net assets ₹{na:,.0f} cr" +
                (" (futures listed at notional, or a units error)" if abs(r) > 0.06 else ""))
        else:
            chk(b, "B2", "Rupee values add up to net assets", "n/a", None, "± 2%", "Groww copy or no values in the file")
        # B3 each line: % of NAV = market value / net assets
        if na > 0 and p["source"] == "official":
            bad = [l for l in L if l.get("kind") in NONDERIV and _f(l.get("mv_lakh")) and abs(_f(l.get("pct")) - _f(l.get("mv_lakh")) / na) > max(0.06, 0.03 * abs(_f(l.get("pct"))))]
            st = "ok" if not bad else "warn" if len(bad) <= 3 else "fail"
            chk(b, "B3", "Each line's % agrees with its value", st, len(bad), "0 lines off by > 0.06 pp",
                "" if not bad else f"{len(bad)} lines off, e.g. {bad[0].get('name', '')[:40]} {_f(bad[0].get('pct')):.2f}% vs {_f(bad[0].get('mv_lakh')) / na:.2f}% from value")
        # B4 size band coverage. A stock with no rank in AMFI's Jan-Jun 2026 list is either a company listed after
        # that period (ranked only from AMFI's next list), one held before its listing or unlisted, or a name the
        # reader failed to match. Only the last is a reading gap.
        eqs = [l for l in L if l.get("kind") == "EQ"]
        eq_by = {holdings.ukey(l["name"]): l for l in eqs}
        lg = sum(_f(l.get("pct")) for l in eqs)
        new = pre = miss = 0.0
        miss_n = []
        for l in eqs:
            try:
                bd = holdings.band_of(dict(l, under=l.get("under") or l["name"]), eq_by)
            except Exception:
                bd = "Unclassified"
            if bd != "Unclassified":
                continue
            sym = holdings.NAME_SYM.get(l["name"]) or holdings.NAME_SYM.get(holdings.ukey(l["name"])) or norm_sym.get(_nm(l["name"]))
            ld = holdings.LISTED.get(sym) if sym else None
            v = _f(l.get("pct"))
            if ld and ld[:4].isdigit() and ld > asof:
                pre += v
            elif ld and ld[:4].isdigit() and ld > "2026-06-30":
                new += v
            elif not sym and re.search(r"national stock exchange|\bnse\b|eaaa|unlisted", l["name"], re.I):
                pre += v
            else:
                miss += v
                miss_n.append(l["name"][:30])
        if lg > 0.5:
            sh = 100 * miss / lg
            st = "ok" if sh <= 3 else "warn" if sh <= 10 else "fail"
            parts = [f"{x:.1f}% of NAV {t_}" for x, t_ in ((new, "listed after Jun 2026 (no AMFI rank yet)"), (pre, "held before listing or unlisted"),
                                                           (miss, "name not matched" + (": " + ", ".join(miss_n[:3]) if miss_n else ""))) if x >= 0.05]
            chk(b, "B4", "Stocks mapped to an AMFI size band", st, round(sh, 1), "unmatched ≤ 3% of stock held", "; ".join(parts))
        # C1 missing derivatives (strategy map compares neighbouring books)
        s2 = SB.get((f, asof))
        note = str(s2.get("data_note", "")) if s2 is not None else ""
        chk(b, "C1", "Derivatives present when neighbours hedge", "fail" if "missing" in note else "ok", None, "",
            note if "missing" in note else "")
        # C2 option sizing
        n_o, n_e = optq.get((f, asof), (0, 0))
        if n_o:
            sh = 100 * n_e / n_o
            st = "ok" if sh <= 10 else "warn"
            chk(b, "C2", "Options priced from NSE, not estimated", st, round(sh, 0), "≤ 10% of option lines estimated",
                "" if st == "ok" else f"{n_e} of {n_o} option lines sized by assumption (file gives no type or strike); delta is an estimate")
        else:
            chk(b, "C2", "Options priced from NSE, not estimated", "n/a", None, "", "no stock options")
        # E1 / E2 mandate, from the strategy insight profile of the same book
        r = INS.get((f, asof))
        if r is not None:
            us = _f(r.get("unhedged_short"))
            st = "ok" if us <= 25 else "warn" if us <= 30 else "fail"
            chk(b, "E1", "Unhedged short within 25% of NAV", st, round(us, 1), "≤ 25",
                "" if st == "ok" else f"{us:.0f}% of NAV unhedged short as read (short futures and written options beyond shares held, net index shorts); above SEBI's 25% cap unless the AMC's own file shows the legs differently (see G2 for whether the NAV confirms the short book)")
            eq, debt = _f(r.get("equity")), _f(r.get("debt")) + _f(r.get("money_market")) + _f(r.get("cash_residual"))
            st, why, val = "ok", "", round(eq, 1)
            if category == "Hybrid long-short":
                if eq < 25 or debt < 25:
                    st, why = "warn", f"equity {eq:.0f}%, debt and cash {debt:.0f}%"
                val = f"{eq:.0f} / {debt:.0f}"
            elif category in ("Equity long-short", "Sector rotation"):
                if eq < 80:
                    st, why = "warn", f"stock held {eq:.0f}% of NAV (long futures, index exposure or a ramp-up month can explain it)"
            elif category == "Ex-top 100 long-short":
                t100 = _f(r.get("top100_long"))
                val = f"{eq:.0f} / top-100 {t100:.0f}"
                if t100 > 35:
                    st, why = "warn", f"top-100 exposure {t100:.0f}% (stock ranked 1–100 plus long index futures) above 35%"
            chk(b, "E2", "Asset mix inside the SEBI band", st, val, BANDS.get(category, ""), why)

    C = pd.DataFrame(rows)
    M = pd.DataFrame(meta)
    # A1 one book per strategy per month (what the month-by-month charts rely on)
    M["month"] = M["asof"].str[:7]
    dup = M[M.duplicated(["code", "month"], keep=False)]
    for _, b in M.iterrows():
        d = dup[(dup["code"] == b["code"]) & (dup["month"] == b["month"])]
        rows.append(dict(fund=b["fund"], code=b["code"], brand=b["brand"], category=b["category"], asof=b["asof"], source=b["source"],
                         check="A1", name="One book per strategy and month", status="fail" if len(d) else "ok", value=len(d) or 1, limit="1",
                         detail=("also " + ", ".join(sorted(set(d["asof"]) - {b["asof"]}))) if len(d) else ""))
    # D1 Groww's record of net assets. Groww updates its AUM before its portfolio, so a snapshot labelled with a
    # portfolio date can carry the next month's AUM: the book passes if Groww's figure equals this book's net assets
    # or the next book's (same strategy), within 1%.
    if len(gw):
        G = gw.dropna(subset=["aum_cr"])
        for c, g in M.sort_values("asof").groupby("code"):
            g = g.reset_index(drop=True)
            for i, b in g.iterrows():
                vals = G[(G["code"] == c) & (G["portfolio_date"] == b["asof"])]["aum_cr"].astype(float).unique()
                if not len(vals) or b["nav_cr"] <= 0:
                    continue
                nxt = float(g.loc[i + 1, "nav_cr"]) if i + 1 < len(g) else None
                ok = [v for v in vals if abs(b["nav_cr"] / v - 1) <= 0.01 or (nxt and abs(nxt / v - 1) <= 0.01)]
                st = "ok" if ok else "warn"
                rows.append(dict(fund=b["fund"], code=c, brand=b["brand"], category=b["category"], asof=b["asof"], source=b["source"],
                                 check="D1", name="Net assets agree with Groww", status=st, value=round(100 * (b["nav_cr"] / vals[0] - 1), 2),
                                 limit="equal to this or the next book within 1%",
                                 detail="" if ok else f"book ₹{b['nav_cr']:,.0f} cr; Groww showed " + ", ".join(f"₹{v:,.0f} cr" for v in vals[:3]) + " for this portfolio date"))
    # D2 AUM path vs NAV path: implied net flow between consecutive books
    for c, g in M.sort_values("asof").groupby("code"):
        g = g[g["nav_cr"] > 0]
        prev = None
        for _, b in g.iterrows():
            if prev is not None:
                n0, n1 = _nav_at(nav, c, prev["asof"]), _nav_at(nav, c, b["asof"])
                if n0 and n1:
                    grow = b["nav_cr"] / prev["nav_cr"]
                    flow = (b["nav_cr"] - prev["nav_cr"] * n1 / n0) / prev["nav_cr"]
                    st = "ok" if -0.35 <= flow <= 3 else "warn" if -0.6 <= flow <= 10 else "fail"
                    rows.append(dict(fund=b["fund"], code=c, brand=b["brand"], category=b["category"], asof=b["asof"], source=b["source"],
                                     check="D2", name="AUM path agrees with NAV path", status=st, value=round(100 * flow, 1), limit="net flow −35% to +300% a month",
                                     detail="" if st == "ok" else f"AUM ×{grow:.2f} while NAV ×{n1 / n0:.3f}: net flow {100 * flow:+.0f}% of last month's AUM"))
            prev = b
    # F1 net exposure jump
    if len(ins):
        I = ins.copy(); I["asof"] = I["asof"].astype(str).str[:10]
        for f, g in I.sort_values("asof").groupby("fund"):
            prev = None
            for _, r in g.iterrows():
                if prev is not None and pd.notna(r["net_delta"]) and pd.notna(prev["net_delta"]):
                    j = float(r["net_delta"]) - float(prev["net_delta"])
                    st = "ok" if abs(j) <= 25 else "warn"
                    mm = M[(M["fund"] == f) & (M["asof"] == r["asof"])]
                    if len(mm):
                        b = mm.iloc[0]
                        rows.append(dict(fund=f, code=b["code"], brand=b["brand"], category=b["category"], asof=r["asof"], source=b["source"],
                                         check="F1", name="Net exposure jump month on month", status=st, value=round(j, 1), limit="± 25 pp",
                                         detail="" if st == "ok" else f"net delta {float(prev['net_delta']):.0f}% → {float(r['net_delta']):.0f}%: a real repositioning or a reading change; see the book"))
                prev = r
    # G1 the book's market exposure against the NAV's: daily beta to the Nifty 50 TRI over the trading days after the
    # book (to the next book, at most 23 days), set against the book's beta-adjusted net delta (net delta where stock
    # betas are missing). The NAV is the fund's own record, so a wide gap means the book was misread or is incomplete.
    bx = pd.read_csv(RAW / "bench.csv")
    nt = bx[bx["series"] == "nifty_tri"].set_index("date")["value"].sort_index()
    mret = nt.pct_change()
    if len(ins):
        I = ins.copy(); I["asof"] = I["asof"].astype(str).str[:10]
        for c, g in M.sort_values("asof").groupby("code"):
            s = nav.get(c)
            if s is None:
                continue
            g = g.reset_index(drop=True)
            for i, b in g.iterrows():
                r = INS.get((b["fund"], b["asof"]))
                if r is None:
                    continue
                end = g.loc[i + 1, "asof"] if i + 1 < len(g) else "9999"
                w = s[(s.index > b["asof"]) & (s.index <= end)]
                fr = s.pct_change().reindex(w.index).dropna()
                d = pd.concat([fr, mret.reindex(fr.index)], axis=1).dropna().iloc[:23]
                if len(d) < 12:
                    continue
                x, y = d.iloc[:, 1], d.iloc[:, 0]
                vx = float(x.var())
                beta = float(((x - x.mean()) * (y - y.mean())).sum() / ((len(x) - 1) * vx))
                res = y - y.mean() - beta * (x - x.mean())
                se = float((res.var() / ((len(x) - 1) * vx)) ** 0.5)
                bad = _f(r.get("beta_adj_delta"), None)
                imp = (bad if bad is not None else _f(r.get("net_delta"))) / 100
                gap = beta - imp
                tz = abs(gap) / se if se > 0 else 0
                st = "ok" if abs(gap) <= 0.2 or tz < 3 else "fail" if abs(gap) > 0.4 and tz >= 4 else "warn"
                rows.append(dict(fund=b["fund"], code=c, brand=b["brand"], category=b["category"], asof=b["asof"], source=b["source"],
                                 check="G1", name="Book exposure matches NAV behaviour", status=st, value=f"{imp:.2f} vs {beta:.2f}",
                                 limit="gap ≤ 0.20, or within 3 standard errors",
                                 detail="" if st == "ok" else f"book implies beta {imp:.2f}; NAV moved with beta {beta:.2f} ± {se:.2f} over the next {len(d)} sessions" +
                                 (": the book's net exposure is misread or lines are missing" if st == "fail" else ": the position changed within the month, or the reading is off")))
    # G2 the book, held still, replayed on its own stocks' daily prices (net delta per stock from the strategy map,
    # index lines on the Nifty 50) over the sessions after the book, against the NAV: a correct reading gives a
    # slope near 1. Short options shrink the slope (their delta falls as the market moves), so option-income books
    # get a warning, not a failure, below 1. Needs stock prices (from 1 Jun 2026) and a net exposure of 15% or more.
    if len(sl) and (RAW / "stock_px.csv").exists():
        px = pd.read_csv(RAW / "stock_px.csv").set_index("date").sort_index()
        px.columns = [c[:-3] if c.endswith(".NS") else c for c in px.columns]
        rt = px.pct_change(fill_method=None)
        n50 = bx[bx["series"] == "nifty50"].set_index("date")["value"].sort_index().pct_change()
        for c, g in M.sort_values("asof").groupby("code"):
            s = nav.get(c)
            if s is None:
                continue
            g = g.reset_index(drop=True)
            for i, b in g.iterrows():
                L2 = sl[(sl["fund"] == b["fund"]) & (sl["asof"] == b["asof"])]
                if not len(L2) or b["asof"] < str(px.index[0]):
                    continue
                stk = L2[L2["is_index"] != True]
                w = (stk["net_delta_pct"].astype(float) / 100).values
                u = stk["underlying"].astype(str).values
                have = [k for k, x in enumerate(u) if x in rt.columns]
                tot = abs(w).sum() + abs(L2.loc[L2["is_index"] == True, "net_delta_pct"].astype(float).sum()) / 100
                cov = (abs(w[have]).sum() + abs(L2.loc[L2["is_index"] == True, "net_delta_pct"].astype(float).sum()) / 100) / tot if tot else 0
                net = L2["net_delta_pct"].astype(float).sum()
                end = g.loc[i + 1, "asof"] if i + 1 < len(g) else "9999"
                days = [d for d in s.index if b["asof"] < d <= end][:23]
                if abs(net) < 15 or cov < 0.8 or len(days) < 12:
                    continue
                R = (rt.reindex(days)[u[have]].fillna(0) * w[have]).sum(axis=1) + \
                    L2.loc[L2["is_index"] == True, "net_delta_pct"].astype(float).sum() / 100 * n50.reindex(days).fillna(0)
                d = pd.concat([s.pct_change().reindex(days), R], axis=1).dropna()
                x, y = d.iloc[:, 1], d.iloc[:, 0]
                if x.std() < 1e-5:
                    continue
                vx = float(x.var())
                sl_ = float(((x - x.mean()) * (y - y.mean())).sum() / ((len(x) - 1) * vx))
                res = y - y.mean() - sl_ * (x - x.mean())
                se = float((res.var() / ((len(x) - 1) * vx)) ** 0.5)
                corr = float(x.corr(y))
                r = INS.get((b["fund"], b["asof"]))
                opt = _f(r.get("g_Option income")) if r is not None else 0
                tz = abs(sl_ - 1) / se if se > 0 else 0
                nx = INS.get((b["fund"], end)) if end != "9999" else None
                nxn = _f(nx.get("net_delta"), None) if nx is not None else None
                impl = sl_ * net                     # net exposure the NAV behaved like
                if abs(sl_ - 1) <= 0.35 or tz < 3:
                    st, why = "ok", ""
                elif optq.get((b["fund"], b["asof"]), (0, 0))[1] >= 0.5 * max(1, optq.get((b["fund"], b["asof"]), (0, 0))[0]) and sl_ < 1:
                    st, why = "warn", f"NAV behaved like {impl:.0f}% net against {net:.0f}% as read: most option lines in this source carry no usable value or type, so the written options' delta is missing from the reading"
                elif nxn is not None and abs(impl - nxn) < abs(impl - net) and abs(impl - nxn) <= 15:
                    st, why = "warn", f"NAV behaved like {impl:.0f}% net against {net:.0f}% in this book and {nxn:.0f}% in the next: repositioned during the month (ramp-up or a new hedge), the reading holds"
                elif opt >= 15 and 0.2 <= sl_ < 1:
                    st, why = "warn", f"NAV moved {sl_:.2f}× the replayed book (corr {corr:.2f}); {opt:.0f}% of NAV in option income, whose short options cut the effective delta"
                elif abs(sl_ - 1) > 0.5 and tz >= 4:
                    st, why = "fail", f"NAV moved {sl_:.2f}× the replayed book (± {se:.2f}, corr {corr:.2f}) over {len(d)} sessions: net exposure as read ({net:.0f}%) is not what the fund held; lines missing or misread, or repositioned early in the month"
                else:
                    st, why = "warn", f"NAV moved {sl_:.2f}× the replayed book (± {se:.2f}, corr {corr:.2f}): partly repositioned within the month, or part of the reading is off"
                rows.append(dict(fund=b["fund"], code=c, brand=b["brand"], category=b["category"], asof=b["asof"], source=b["source"],
                                 check="G2", name="Book replayed on stock prices tracks the NAV", status=st, value=f"slope {sl_:.2f}, corr {corr:.2f}",
                                 limit="slope 1 ± 0.35, or within 3 standard errors", detail=why))
    # G2 uses the fund's own stocks, G1 only the Nifty 50: where the replay passes, a G1 gap is the stocks moving
    # apart from the index (mid and small caps), not a misread book
    g2ok = {(r["code"], r["asof"]) for r in rows if r["check"] == "G2" and r["status"] == "ok"}
    for r in rows:
        if r["check"] == "G1" and r["status"] != "ok" and (r["code"], r["asof"]) in g2ok:
            r["status"], r["detail"] = "ok", "beta to the Nifty 50 differs, but the book replayed on its own stocks tracks the NAV (G2): its stocks moved apart from the index"
    C = pd.DataFrame(rows).sort_values(["category", "brand", "code", "asof", "check"]).reset_index(drop=True)
    C.to_csv(DASH / "audit_checks.csv", index=False)
    rank = {"fail": 2, "warn": 1, "ok": 0, "n/a": 0}
    B = []
    for (c, a), g in C.groupby(["code", "asof"]):
        w = g[g["status"].isin(["warn", "fail"])]
        B.append(dict(fund=g["fund"].iloc[0], code=c, brand=g["brand"].iloc[0], category=g["category"].iloc[0], asof=a, source=g["source"].iloc[0],
                      status=max(g["status"], key=lambda s: rank.get(s, 0)), n_checks=int((g["status"] != "n/a").sum()),
                      n_warn=int((g["status"] == "warn").sum()), n_fail=int((g["status"] == "fail").sum()),
                      issues="; ".join(f"{r.check} {r.name}: {r.detail}" for r in w.itertuples())))
    B = pd.DataFrame(B)
    B.to_csv(DASH / "audit_books.csv", index=False)
    cover(M)
    t = C[C["status"] != "n/a"].groupby(["check", "status"]).size().unstack(fill_value=0)
    print(f"  audit: {len(B)} books, {len(C)} checks; " + ", ".join(f"{k} {int(v)}" for k, v in C["status"].value_counts().items()))
    return t


def cover(M: pd.DataFrame) -> None:
    """AUM of books held against AMFI's monthly category total: below 100% = books missing; above = double count."""
    f = RAW / "amfi_sif_monthly.csv"
    if not f.exists():
        return
    a = pd.read_csv(f)
    amap = {"Equity Long-Short Fund": "Equity long-short", "Equity Ex-Top 100 Long-Short Fund": "Ex-top 100 long-short",
            "Sector Rotation Long-Short Fund": "Sector rotation", "Active Asset Allocator Long-Short Fund": "Active asset allocator",
            "Hybrid Long-Short Fund": "Hybrid long-short"}
    a = a[a["category"].isin(amap)].assign(family=lambda d: d["category"].map(amap))
    M = M.assign(month=M["asof"].str[:7])
    held = M[M["nav_cr"] > 0].groupby(["category", "month"]).agg(books=("code", "nunique"), held_cr=("nav_cr", "sum")).reset_index()
    out = a.merge(held, left_on=["family", "month"], right_on=["category", "month"], how="left", suffixes=("_amfi", ""))
    out = out.assign(books=out["books"].fillna(0).astype(int), held_cr=out["held_cr"].fillna(0))
    out["cover_pct"] = (100 * out["held_cr"] / out["aum_cr"]).where(out["aum_cr"] > 0)
    out["status"] = out["cover_pct"].map(lambda v: "n/a" if v != v else "fail" if v > 103 else "ok" if v >= 97 else "warn")
    out[["family", "month", "schemes", "books", "aum_cr", "held_cr", "cover_pct", "status"]].rename(columns={"aum_cr": "amfi_aum_cr"}) \
        .sort_values(["family", "month"]).to_csv(DASH / "audit_cover.csv", index=False, float_format="%.2f")


if __name__ == "__main__":
    print(main())
