"""What each SIF is actually doing, read line by line from its month-end book and netted stock by stock.

For every portfolio (official AMC file preferred, Groww otherwise) and every underlying:
  legs    shares, futures, and each option (call/put, written/bought); with quantities where the source gives them
  match   each option line with a quantity is matched to NSE's month-end F&O bhavcopy: the contract whose close (or
          settlement) price equals the line's own value per unit gives type, strike and expiry, and confirms the side.
          Lines the source mislabels (e.g. a Nifty put listed under an unlisted company's name) are recovered the
          same way: an exact price match on an index chain, where no stock chain exists.
  delta   Black-76 at the implied vol of that price, on the same-expiry future. Options without a quantity (Groww,
          some AMC files) are sized as covered (quantity = shares held) only where a held stock is written against,
          and their strike recovered from premium per share; otherwise their delta is left unknown (premium only).
  label   the structure (arbitrage, covered call, collar, hedged stock with an option overlay, long or short via
          futures, written puts, spreads, ...), the sleeve it belongs to, and its net delta as % of NAV.
Then per portfolio: sleeve totals, the long-short book test (are there many single-stock shorts, are they paired
with longs in the same sector, how dollar- and beta-neutral is it), and the index overlay.

Writes data/monitor/dash/structures.csv (one row per fund, month and underlying), sleeves.csv, lsbook.csv,
overlay.csv. Every row says how it was established ('matched to NSE price', 'from value only', 'assumed covered').
"""
from __future__ import annotations

import math
import re
from collections import defaultdict
from pathlib import Path

import numpy as np
import pandas as pd

import holdings as H
import nse

ROOT = Path(__file__).resolve().parents[1]
DASH = ROOT / "data" / "monitor" / "dash"
SECTORS = ROOT / "data" / "monitor" / "ref" / "nse_nifty500_list.csv"   # NSE's Nifty 500 list: Industry per symbol
SECTORS_WIDE = ROOT / "data" / "monitor" / "ref" / "nse_industry_list.csv"   # Nifty 500 + Total Market + Microcap 250 lists (niftyindices.com)
BENCH = ROOT / "data" / "monitor" / "raw" / "bench.csv"
PX = ROOT / "data" / "monitor" / "raw" / "stock_px.csv"
DEALS = ROOT / "data" / "monitor" / "ref" / "merger_arb_opportunities.csv"   # sourced merger list (swap ratios)
R = 0.065                      # rate for Black-76 discounting (T-bill area; the result is insensitive to it)
INDEX = {"NIFTY": r"\bnifty\s*(50)?\b(?!.*(bank|fin|mid|next|nxt))|cnx nifty", "BANKNIFTY": r"bank\s*nifty|nifty\s*bank|cnx\s*bank",
         "FINNIFTY": r"fin\s*nifty|nifty\s*fin", "MIDCPNIFTY": r"midcap\s*select|midcp\s*nifty|nifty\s*mid\s*select",
         "NIFTYNXT50": r"nifty\s*n(e)?xt\s*50"}
_N = lambda x: 0.5 * (1 + math.erf(x / math.sqrt(2)))


# ---------- option maths ----------
def b76(F, K, T, v, cp):
    d1 = (math.log(F / K) + 0.5 * v * v * T) / (v * math.sqrt(T)); d2 = d1 - v * math.sqrt(T); D = math.exp(-R * T)
    if cp == "C":
        return D * (F * _N(d1) - K * _N(d2)), D * _N(d1)
    return D * (K * _N(-d2) - F * _N(-d1)), -D * _N(-d1)


def delta_of(F, K, T, px, cp):
    """(delta, implied vol). Below intrinsic or at expiry: delta 1/0 by moneyness."""
    if not (F and K and T and px) or T <= 0:
        itm = (F > K) if cp == "C" else (F < K)
        return ((1.0 if cp == "C" else -1.0) if itm else 0.0), None
    if px <= max(0.0, (F - K) if cp == "C" else (K - F)) * math.exp(-R * T) + 1e-9:
        return (1.0 if cp == "C" else -1.0) if ((F > K) if cp == "C" else (F < K)) else 0.0, None
    lo, hi = 0.005, 4.0
    for _ in range(70):
        m = (lo + hi) / 2
        if b76(F, K, T, m, cp)[0] > px:
            hi = m
        else:
            lo = m
    v = (lo + hi) / 2
    return b76(F, K, T, v, cp)[1], v


# ---------- market data for one date ----------
class Market:
    def __init__(self, asof):
        d = nse.day_data(asof)
        self.ok = d is not None
        if not self.ok:
            return
        self.fo, self.cm, self.day = d
        cm = self.cm
        self.spot = dict(zip(cm.symbol, cm.close))
        self.isin_sym = dict(zip(cm["isin"], cm["symbol"]))
        self.name_sym = {H.norm(n): s for n, s in zip(cm["name"].fillna(""), cm["symbol"])}
        fo = self.fo
        fut = fo[fo.instrument.isin(["STF", "IDF"])]
        self.fut = {(s, e): c for s, e, c in zip(fut.symbol, fut.expiry, fut.close)}
        self.front = fut.sort_values("expiry").groupby("symbol").first()
        self.opt = fo[fo.instrument.isin(["STO", "IDO"])]
        self.by_sym = {s: g for s, g in self.opt.groupby("symbol")}
        self.fno = set(fo[fo.instrument == "STF"].symbol)

    def fut_px(self, sym, exp=None):
        if exp is not None and (sym, exp) in self.fut:
            return self.fut[(sym, exp)]
        if sym in self.front.index:
            return float(self.front.loc[sym, "close"])
        return self.spot.get(sym)

    def match_option(self, sym, unit, cp=None, exp=None, tol=None):
        """Contracts of sym whose close or settlement equals unit (to the tick). Returns list of (cp, K, expiry, how)."""
        g = self.by_sym.get(sym)
        if g is None or not unit:
            return []
        tol = max(0.006, 0.0005 * unit, tol or 0)
        hit = g[((g.close - unit).abs() <= tol) | ((g.settle - unit).abs() <= tol)]
        if cp:
            h2 = hit[hit.option_type == ("CE" if cp == "C" else "PE")]
            if len(h2):
                hit = h2
        if exp is not None and len(hit) > 1:
            h2 = hit[hit.expiry == exp]
            if len(h2):
                hit = h2
        if len(hit) > 1:   # prefer the nearest expiry, then the closer close (not settle) match
            hit = hit.assign(e=(hit.close - unit).abs()).sort_values(["expiry", "e"])
            first = hit.iloc[0]
            same = hit[(hit.expiry == first.expiry)]
            hit = same.iloc[:1] if len(same) == 1 else same
        return [("C" if r.option_type == "CE" else "P", float(r.strike), r.expiry, "matched to NSE price") for r in hit.itertuples()]

    def contract_from_name(self, sym, name, cp=None):
        """Type, strike and expiry written in the line's name (Groww and some AMC files), checked against the NSE chain.
        Returns (cp, K, expiry, close) or None."""
        g = self.by_sym.get(sym)
        if g is None or not name:
            return None
        n = name.upper()
        if not cp:
            if re.search(r"\bCALL\b|OPT\s*C\b|\bCE\b", n): cp = "C"
            elif re.search(r"\bPUT\b|OPT\s*P\b|\bPE\b", n): cp = "P"
        if not cp:
            return None
        g = g[(g.option_type == ("CE" if cp == "C" else "PE")) & (g.expiry > self.day)]
        exp = expiry_in(name)
        mon = re.search(r"(JAN|FEB|MAR|APR|MAY|JUN|JUL|AUG|SEP|OCT|NOV|DEC)[A-Z]*[ -]?(20\d\d)", n) or \
            re.search(r"\b(\d{1,2})/(20\d\d)\b", n)
        if exp is not None and (g.expiry == exp).any():
            g = g[g.expiry == exp]
        elif mon:
            mo = mon.group(1)
            mo = int(mo) if mo.isdigit() else ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"].index(mo) + 1
            gm = g[(g.expiry.dt.month == mo) & (g.expiry.dt.year == int(mon.group(2)))]
            g = gm[gm.expiry == gm.expiry.max()] if len(gm) else gm   # the monthly contract
        else:
            g = g[g.expiry == g.expiry.min()] if len(g) else g
        if not len(g):
            return None
        txt = re.sub(r"\d{1,2}[./-]\d{1,2}[./-]\d{2,4}|\d{1,2}[- ]?[A-Z]{3}[A-Z]*[- ]?20\d\d|20\d\d", " ", n)
        for x in re.findall(r"\d+(?:\.\d+)?", txt):
            k = float(x)
            h = g[g.strike == k]
            if len(h) == 1 and h.iloc[0].close > 0:
                return cp, k, h.iloc[0].expiry, float(h.iloc[0].close)
        return None

    def atm_call(self, sym, exp=None):
        """Estimate only: the first call strike at or above the future, front month (or the given expiry)."""
        g = self.by_sym.get(sym)
        if g is None:
            return None
        g = g[(g.option_type == "CE") & (g.expiry > self.day) & (g.close > 0)]
        if exp is not None and (g.expiry == exp).any():
            g = g[g.expiry == exp]
        elif len(g):
            g = g[g.expiry == g.expiry.min()]
        F = self.fut_px(sym, g.expiry.iloc[0]) if len(g) else None
        if not len(g) or not F:
            return None
        up = g[g.strike >= F]
        r = up.sort_values("strike").iloc[0] if len(up) else g.sort_values("strike").iloc[-1]
        return "C", float(r.strike), r.expiry, float(r.close), F


# ---------- resolving lines ----------
def index_symbol(name: str):
    n = (name or "").lower()
    for s, pat in INDEX.items():
        if re.search(pat, n):
            return s
    return None


def expiry_in(name: str):
    m = re.search(r"(\d{1,2})[./-](\d{1,2})[./-](\d{2,4})", name or "")
    if m:
        d, mo, y = int(m.group(1)), int(m.group(2)), int(m.group(3))
        y = y + 2000 if y < 100 else y
        try:
            return pd.Timestamp(year=y, month=mo, day=d)
        except ValueError:
            return None
    m = re.search(r"(\d{1,2})[- ]?(jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*[- ]?(\d{2,4})", name or "", re.I)
    if m:
        y = int(m.group(3)); y = y + 2000 if y < 100 else y
        try:
            return pd.Timestamp(f"{int(m.group(1))} {m.group(2)} {y}")
        except ValueError:
            return None
    return None


def resolve_symbol(l: dict, mk: Market, eq_sym: dict):
    if l["kind"] == "EQ":
        if l.get("isin") and l["isin"] in mk.isin_sym:
            return mk.isin_sym[l["isin"]]
        rec = H.cap_by_name(l["name"])
        if rec and rec.get("nse"):
            return re.sub(r"\s", "", rec["nse"])
        return mk.name_sym.get(H.norm(l["name"]))
    if l["kind"] in ("IDXFUT", "IDXOPT"):
        return index_symbol(l["name"]) or index_symbol(l.get("under", ""))
    k = H.ukey(l.get("under") or l["name"])
    if k in eq_sym:
        return eq_sym[k]
    rec = H.cap_by_name(l.get("under") or l["name"])
    if rec and rec.get("nse"):
        s = re.sub(r"\s", "", rec["nse"])
        if s in mk.fno:
            return s
    s = mk.name_sym.get(H.norm(H.underlying_name(l.get("under") or l["name"])))
    return s


def unit_price(l: dict, nav_lakh: float):
    q = l.get("qty")
    if not q:
        return None
    mv = l.get("mv_lakh")
    if mv is None and l.get("pct") is not None and nav_lakh:
        return None   # % of NAV is rounded in most files: too coarse to identify a contract
    return abs(mv) * 1e5 / abs(q) if mv else None


# ---------- one portfolio ----------
def read(p: dict, brand: str, category: str, beta: dict, sector: dict):
    mk = Market(p["asof"])
    nav_lakh = (p.get("net_assets_cr") or 0) * 100
    L = [dict(l) for l in p["lines"]]
    asof = pd.Timestamp(p["asof"])
    src = p["source"]
    eq_sym = {}
    if mk.ok:
        for l in L:
            if l["kind"] == "EQ":
                s = resolve_symbol(l, mk, {})
                l["symbol"] = s
                if s:
                    eq_sym[H.ukey(l["name"])] = s
    legs = defaultdict(lambda: dict(eq=0.0, eq_qty=0.0, fut=0.0, fut_qty=0.0, opts=[], names=set(), industry=""))
    notes = []
    metals = defaultdict(lambda: [0.0, 0.0])   # commodity -> [physical %, futures %]
    for l in L:
        if l["kind"] in ("COMM", "COMMFUT"):
            m = re.search(r"gold|silver|crude|natural gas|copper|zinc|aluminium", l["name"], re.I)
            metals[m.group(0).lower() if m else "commodity"][0 if l["kind"] == "COMM" else 1] += l["pct"] or 0.0
            continue
        if l["kind"] == "EQ" and (l["pct"] or 0) < 0 and re.search(r"national stock exchange", l["name"], re.I):
            # a short 'equity' line cannot be cash stock; the source files an index derivative under the exchange's name
            l = dict(l, kind="IDXFUT")
            notes.append(f"{l['name']} {l['pct']:+.2f}%: negative equity line read as an index future (index not named)")
        if l["kind"] not in ("EQ", "FUT", "OPT", "IDXFUT", "IDXOPT"):
            continue
        sym = l.get("symbol") if l["kind"] == "EQ" else (resolve_symbol(l, mk, eq_sym) if mk.ok else None)
        kind = l["kind"]
        unit = unit_price(l, nav_lakh) if kind in ("FUT", "OPT", "IDXOPT", "IDXFUT") else None
        if mk.ok and kind == "FUT" and not sym and unit:     # futures named oddly: identify by price
            c = [s for (s, e), px in mk.fut.items() if px and abs(px - unit) <= max(0.05, 1e-4 * unit)]
            if len(set(c)) == 1:
                sym = c[0]
        opt = None
        if kind in ("OPT", "IDXOPT"):
            cp = l.get("opt") or None
            exp = expiry_in(l["name"])
            how = "from value only"
            m = mk.match_option(sym, unit, cp, exp) if (mk.ok and sym and unit) else []
            if mk.ok and sym and unit and not m:
                # value rounded in the file (e.g. Rs 0.01 lakh): widen to that rounding, accept only a unique contract
                mv = abs(l.get("mv_lakh") or 0)
                d = next((k for k in range(7) if abs(mv - round(mv, k)) < 1e-9), 6)
                m2 = mk.match_option(sym, unit, cp, exp, tol=0.5 * 10 ** -d * 1e5 / abs(l["qty"]))
                g_ = mk.by_sym.get(sym)
                if len(m2) == 1 and g_ is not None:
                    t2 = 0.5 * 10 ** -d * 1e5 / abs(l["qty"])
                    n_hit = (((g_.close - unit).abs() <= t2) & (g_.option_type == ("CE" if cp == "C" else "PE") if cp else True)).sum()
                    if n_hit == 1:
                        m = [(m2[0][0], m2[0][1], m2[0][2], "matched to NSE price within the file's rounding")]
            if mk.ok and unit and not m:
                # mislabelled index options: unlisted name, or no stock chain match, but an exact index-chain match
                for ix in ("NIFTY", "BANKNIFTY", "FINNIFTY", "MIDCPNIFTY", "NIFTYNXT50"):
                    mi = mk.match_option(ix, unit, cp, exp)
                    if len(mi) == 1 and (not sym or sym not in mk.by_sym):
                        notes.append(f"{l['name']}: priced as {ix} {mi[0][0]} {mi[0][1]:.0f} (index option, label in file differs)")
                        sym, kind, m = ix, "IDXOPT", mi
                        break
            K = None
            qty = abs(l["qty"]) if l.get("qty") else None
            if len(m) == 1:
                cp, K, exp, how = m[0]
            elif len(m) > 1:
                how = f"price matches {len(m)} contracts"
            if not K and mk.ok and l.get("mv_lakh"):
                ix = index_symbol(l["name"]) if not sym else None
                c = mk.contract_from_name(sym or ix, l["name"], cp)
                if c:
                    cp, K, exp, unit = c
                    if ix:
                        sym, kind = ix, "IDXOPT"
                    if not qty:
                        qty = abs(l["mv_lakh"]) * 1e5 / unit
                        how = "strike and expiry from the name; quantity from value / NSE close"
                    else:
                        how = "strike and expiry from the name"
                    F_ = mk.fut_px(sym, exp)
                    side_ = "written" if (l.get("pct") or 0) < 0 else "bought"
                    if side_ == "written" and F_ and nav_lakh and qty * F_ / 1e5 / nav_lakh * 100 > 25:
                        # a written option this large would break SEBI's 25% unhedged-short cap: the value is a futures
                        # position under an option label (Groww's 30 Sep 2026 'PUT NIFTY 27-Oct-2026 24000' lines)
                        notes.append(f"{l['name']} {l['pct']:+.2f}%: as a written option it implies "
                                     f"{qty * F_ / 1e5 / nav_lakh * 100:.0f}% notional (> 25% cap); read as a future")
                        kind = "IDXFUT" if kind == "IDXOPT" else "FUT"
                        c = None
            side = "written" if (l.get("pct") or 0) < 0 or (l.get("mv_lakh") or 0) < 0 else "bought"
            opt = None if kind in ("FUT", "IDXFUT") else dict(cp=cp, side=side, qty=qty, K=K, exp=exp, how=how, mv=l.get("mv_lakh"),
                       prem_pct=l.get("pct") or 0.0, unit=unit, name=l["name"])
        if opt is not None:
            opt["named"] = how.startswith("strike and expiry from the name") and not l.get("qty")
        if kind in ("IDXFUT", "IDXOPT"):
            if not sym and re.search(r"national stock exchange", l["name"], re.I):
                sym = "INDEX (not named)"
            key = "IDX:" + (sym or (l.get("under") or l["name"]))
        else:
            key = sym or ("?" + H.ukey(l.get("under") or l["name"]))
        g = legs[key]
        g["names"].add(l["name"]); g["symbol"] = sym; g["index"] = kind.startswith("IDX")
        if l.get("ind") and kind == "EQ":
            g["industry"] = l["ind"]
        if kind == "EQ":
            g["eq"] += l["pct"] or 0.0; g["eq_qty"] += l.get("qty") or 0.0
        elif kind in ("FUT", "IDXFUT"):
            g["fut"] += l["pct"] or 0.0
            q = l.get("qty") or 0.0
            g["fut_qty"] += (-abs(q) if (l["pct"] or 0) < 0 else abs(q))
        else:
            g["opts"].append(opt)
    rows = []
    T0 = mk.day if mk.ok else asof
    # Some sources (Groww for some funds) give an option's underlying notional, not its premium. A premium of half the
    # value of the shares it is written on is not plausible for a listed monthly option, so a median ratio >= 0.5 over
    # written options on held stocks marks the whole file as notional-valued.
    rat = [abs(o["prem_pct"]) / g["eq"] for g in legs.values() if g["eq"] > 0 and not g["index"]
           for o in g["opts"] if o["side"] == "written" and not o["qty"] and not o["K"]]
    notional_mode = bool(rat) and float(np.median(rat)) >= 0.5
    if notional_mode:
        notes.append(f"option values read as underlying notional, not premium (median value / shares {np.median(rat):.2f})")
    for key, g in legs.items():
        sym = g.get("symbol")
        spot = (mk.spot.get(sym) if not g["index"] else (mk.front.loc[sym, "underlying"] if mk.ok and sym in mk.front.index else None)) if mk.ok else None
        o_exp, o_desc, conf = 0.0, [], set()
        unknown_opt = 0.0
        # written options with no quantity (or no type) on a held stock: read as covered calls on the shares.
        # Basis: Apex's untyped written options matched NSE call prices (docs/apex_portfolio_study.md, 3 Dec 2026).
        cov_lines = [o for o in g["opts"] if (o["qty"] is None or not o["cp"]) and o["side"] == "written"
                     and o["cp"] in ("C", None) and not o["K"]]
        tot_prem = sum(abs(o["prem_pct"]) for o in cov_lines)
        for o in g["opts"]:
            if notional_mode and o.get("named") and o["K"]:
                F_ = mk.fut_px(sym, o["exp"]) if mk.ok and sym else None
                if F_:
                    o["qty"] = abs(o["mv"]) * 1e5 / F_
                    o["how"] = "strike and expiry from the name; quantity from value (notional) / future"
            q, cp, K = o["qty"], o["cp"], o["K"]
            sgn = -1 if o["side"] == "written" else 1
            if o in cov_lines and mk.ok and spot and g["eq"] > 0 and not g["index"] and tot_prem:
                tag = "" if o["cp"] else " (type not disclosed)"
                tot_mv = sum(abs(x.get("mv") or 0) for x in cov_lines)
                m = (mk.match_option(sym, tot_mv * 1e5 / g["eq_qty"], "C") if (g["eq_qty"] and tot_mv and len(cov_lines) == 1)
                     else [])
                if len(m) == 1 and m[0][0] == "C":   # exact: one call line whose quantity equals the shares held
                    cp, K, o["exp"], _ = m[0]
                    q = g["eq_qty"]
                    o["how"] = "assumed covered (quantity = shares); strike matched to NSE price" + tag
                else:
                    a = mk.atm_call(sym, o["exp"])
                    if a:
                        cp, K, o["exp"], c, Fa = a
                        o["unit"] = c
                        if notional_mode:
                            o["notional"] = abs(o["prem_pct"])
                            o["how"] = "estimated: at-the-money front-month call; value is the notional" + tag
                        else:
                            o["notional"] = abs(o["prem_pct"]) * Fa / c   # % of NAV the premium buys at that strike
                            o["how"] = "estimated: at-the-money front-month call, notional from premium" + tag
                    q = None
                o["cp"] = cp
            F = mk.fut_px(sym, o["exp"]) if mk.ok and sym else None
            T = ((o["exp"] - T0).days / 365) if o["exp"] is not None else None
            d = None
            if K and F and cp:
                d, _ = delta_of(F, K, T, o["unit"] if o["unit"] else None, cp) if o["unit"] else delta_of(F, K, T, None, cp)
                if not o["unit"]:   # no unit price: delta from the matched contract's own close
                    g_ = mk.by_sym.get(sym)
                    px = g_[(g_.strike == K) & (g_.option_type == ("CE" if cp == "C" else "PE")) & (g_.expiry == o["exp"])].close
                    d, _ = delta_of(F, K, T, float(px.iloc[0]) if len(px) else None, cp)
            if d is not None and q and F and nav_lakh:
                e = sgn * q * d * F / 1e5 / nav_lakh * 100
            elif d is not None and o.get("notional"):
                e = sgn * d * o["notional"]
            else:
                e = None
            if e is None:
                unknown_opt += o["prem_pct"]
            else:
                o_exp += e
            o["delta"] = d; o["exp_pct"] = e
            # notional the option covers, % of NAV (written calls / bought puts against a long)
            o["cover_pct"] = (q * F / 1e5 / nav_lakh * 100 if (q and F and nav_lakh) else
                              o["notional"] if o.get("notional") else
                              g["eq"] if (not q and g["eq"] > 0 and o["side"] == "written" and cp in ("C", None)) else None)
            conf.add(o["how"])
            mny = f"{(K / F - 1) * 100:+.1f}%" if (K and F) else "strike n/a"
            o_desc.append(f"{o['side']} {('call' if cp == 'C' else 'put' if cp == 'P' else 'option')} {mny}"
                          + (f" x{q / g['eq_qty']:.2f} of shares" if (q and g["eq_qty"]) else ""))
        net = g["eq"] + g["fut"] + o_exp
        label, sleeve = classify(g, o_exp)
        rows.append(dict(fund=p["fund"], brand=brand, category=category, asof=p["asof"], source=src,
                         underlying=sym or key.lstrip("?"), is_index=g["index"],
                         name=sorted(g["names"])[0] if g["names"] else "", sector=sector.get(sym, "") if sym else "",
                         industry=g["industry"], shares_pct=g["eq"], fut_pct=g["fut"], opt_delta_pct=o_exp,
                         opt_premium_pct=sum(o["prem_pct"] for o in g["opts"]), opt_delta_unknown_premium=unknown_opt,
                         net_delta_pct=net, beta=beta.get(sym, np.nan) if sym else np.nan,
                         shares_qty=g["eq_qty"] or None, fut_qty=g["fut_qty"] or None,
                         options="; ".join(o_desc), how="; ".join(sorted(conf)) or ("NSE symbol" if sym else "name only"),
                         label=label, sleeve=sleeve, n_opt=len(g["opts"]),
                         _g=g, _oexp=o_exp, _fut_qty=g["fut_qty"], _eq_qty=g["eq_qty"]))
    # ---- pass 2: does the fund run its own single-stock futures book (longs and shorts with no shares held)?
    n_fl = sum(1 for r in rows if not r["is_index"] and r["shares_pct"] <= 0 and r["fut_pct"] > 0.01)
    n_fs = sum(1 for r in rows if not r["is_index"] and r["shares_pct"] <= 0 and r["fut_pct"] < -0.01)
    fbook = n_fl >= 10 and n_fs >= 10
    comps = []
    for r in rows:
        g, oexp = r.pop("_g"), r.pop("_oexp")
        fq, eqq = r.pop("_fut_qty"), r.pop("_eq_qty")
        for sl, gross, dl, what in components(r, g, oexp, fbook, fq, eqq):
            comps.append(dict(fund=r["fund"], brand=brand, category=category, asof=r["asof"], source=src,
                              underlying=r["underlying"], sector=r["sector"], beta=r["beta"], sleeve=sl,
                              gross_pct=gross, delta_pct=dl, what=what))
    comps = pair_trades(comps, rows)
    for metal, (ph, fu) in metals.items():
        arb = ph > 0 and fu < 0 and abs(ph + fu) <= 0.15 * ph
        comps.append(dict(fund=p["fund"], brand=brand, category=category, asof=p["asof"], source=src, underlying=metal.upper(),
                          sector="Commodity", beta=np.nan, sleeve="Commodity arbitrage" if arb else "Commodity exposure",
                          gross_pct=ph if arb else ph + abs(fu), delta_pct=ph + fu,
                          what=f"physical {ph:.2f}%, futures {fu:+.2f}%"))
    for r in rows:
        r["sleeve"] = max((c for c in comps if c["underlying"] == r["underlying"] and c["fund"] == r["fund"]),
                          key=lambda c: abs(c["gross_pct"]) + abs(c["delta_pct"]), default={"sleeve": r["sleeve"]})["sleeve"]
    return rows, notes, comps, dict(futures_book=fbook, n_fut_only_long=n_fl, n_fut_only_short=n_fs)


def _deals():
    if not DEALS.exists():
        return []
    d = pd.read_csv(DEALS)
    d = d[d.target_nse_symbol.notna() & d.acquirer_nse_symbol.notna() & d.category.str.contains("Merger", na=False)]
    return list(d[["deal_id", "target_nse_symbol", "acquirer_nse_symbol", "swap_ratio_acq_per_target", "status"]].itertuples(index=False))


def pair_trades(comps, rows):
    """Cross-stock hedges: a cash long in one stock against short futures in another.
    1. Merger arbitrage: target long, acquirer short, from the sourced deal list.
    2. Same-industry pair of similar size (0.75-1.33x) with no sourced deal: relative-value pair, inferred (possible special situation)."""
    ind = {r["underlying"]: (r["industry"] or r["sector"] or "") for r in rows}
    longs = [c for c in comps if c["sleeve"] in ("Cash long (no derivative)",)]
    shorts = [c for c in comps if c["sleeve"] in ("Long-short: short leg (futures)",)]
    used = set()
    for deal, tgt, acq, ratio, status in _deals():
        L = [c for c in longs if c["underlying"] == tgt]
        S = [c for c in shorts if c["underlying"] == acq]   # one acquirer short can hedge several targets
        if L and S:
            for c in L + S:
                tag = f"{tgt}->{acq} ({deal}, {ratio:g} {acq} per {tgt}; {status})"
                c["sleeve"] = "Merger arbitrage"
                c["what"] = (c["what"] + "; " + tag) if id(c) in used else (("long target " if c in L else "short acquirer ") + tag)
                used.add(id(c))
    for sh in [c for c in shorts if id(c) not in used]:
        cand = [c for c in longs if id(c) not in used and ind.get(c["underlying"]) and
                ind.get(c["underlying"]) == ind.get(sh["underlying"]) and 0.75 <= c["gross_pct"] / sh["gross_pct"] <= 1.33]
        if cand:
            lg = max(cand, key=lambda c: c["gross_pct"])
            for c in (lg, sh):
                c["sleeve"] = "Relative-value pair"
                c["what"] = (f"long {lg['underlying']} vs short {sh['underlying']} ({ind.get(sh['underlying'])}); "
                             "inferred: same industry, similar size; no deal in the sourced list")
                used.add(id(c))
    return comps


SLEEVES = ["Arbitrage", "Merger arbitrage", "Relative-value pair", "Covered call", "Collar", "Protected long", "Cash long (no derivative)",
           "Long-short: long leg (futures)", "Long-short: short leg (futures)", "Futures hedge on held stock",
           "Directional long via futures", "Option selling on stocks", "Option buying on stocks", "Index overlay", "Commodity arbitrage",
           "Commodity exposure", "Other"]


def components(r, g, oexp, fbook, fq, eqq):
    """Split one underlying into economic components: (sleeve, gross % of NAV, delta % of NAV, description).
    Gross is the notional the component controls; delta its share-equivalent exposure."""
    S, Fu = r["shares_pct"], r["fut_pct"]
    if r["is_index"]:
        return [("Index overlay", abs(Fu) + sum(abs(o.get("cover_pct") or 0) for o in g["opts"]), Fu + oexp, r["label"])]
    out = []
    opts = g["opts"]
    ex = lambda o: o.get("exp_pct") or 0.0
    cv = lambda o: abs(o.get("cover_pct") or 0.0)
    full = S > 0 and Fu < 0 and ((abs(eqq + fq) <= 0.02 * eqq) if (eqq and fq) else abs(S + Fu) <= 0.06 * S)
    short_f = -min(Fu, 0.0); long_f = max(Fu, 0.0)
    # 1. cash-futures arbitrage: shares fully hedged (inside a futures book only when no options sit on the name)
    if full and (not opts or not fbook):
        resid = S * (eqq + fq) / eqq if (eqq and fq) else S + Fu   # quantities first: some files value futures at MTM
        out.append(("Arbitrage", S, resid, "shares hedged by futures" + ("; options on top" if opts else "")))
        base, long_f, short_f = 0.0, 0.0, 0.0
    # 2. futures: to the long-short book if the fund runs one, else a hedge on (or addition to) the held stock
    elif fbook:
        if long_f: out.append(("Long-short: long leg (futures)", long_f, long_f, "long futures"))
        if short_f: out.append(("Long-short: short leg (futures)", short_f, -short_f, "short futures"))
        base, long_f = S, 0.0
    else:
        hedge = min(S, short_f) if S > 0 else 0.0
        # the hedged shares and their short futures together: gross = hedged notional, delta nil
        if hedge: out.append(("Futures hedge on held stock", hedge, 0.0, "shares hedged by short futures (partial hedge)"))
        if short_f - hedge > 1e-9:
            out.append(("Long-short: short leg (futures)", short_f - hedge, -(short_f - hedge), "short futures beyond shares"))
        base = S - hedge
    # 3. options: those covering or protecting the long first, the rest is option selling or buying
    wc = [o for o in opts if o["side"] == "written" and o["cp"] == "C"]
    bp = [o for o in opts if o["side"] == "bought" and o["cp"] == "P"]
    rest = [o for o in opts if o not in wc and o not in bp]
    under = base + long_f
    left_fut = long_f
    if under > 1e-9 and (wc or bp):
        cw, pb = sum(map(cv, wc)), sum(map(cv, bp))
        cov = min(under, max(cw, pb)) if (cw or pb) else under   # size unknown: the option is taken to cover the long
        if under - cov <= 0.02 * under:   # lot rounding between option and share quantities
            cov = under
        fw = min(1.0, cov / cw) if cw else 1.0     # share of the written calls that is covered
        fp = min(1.0, cov / pb) if pb else 1.0     # share of the bought puts that protects the long
        sl = "Collar" if (wc and bp) else "Covered call" if wc else "Protected long"
        out.append((sl, cov, cov + fw * sum(map(ex, wc)) + fp * sum(map(ex, bp)),
                    sl.lower() + (" on futures" if cov > base + 1e-9 else "")))
        left_fut = max(0.0, long_f - max(0.0, cov - base))
        if base - min(cov, base) > 1e-9:
            out.append(("Cash long (no derivative)", base - min(cov, base), base - min(cov, base), "shares beyond option cover"))
        sell = [(o, 1 - fw) for o in wc if fw < 1]
        buy = [(o, 1 - fp) for o in bp if fp < 1]
    else:
        if base > 1e-9:
            out.append(("Cash long (no derivative)", base, base, "shares"))
        sell, buy = [(o, 1.0) for o in wc], [(o, 1.0) for o in bp]
    if left_fut > 1e-9:
        out.append(("Directional long via futures", left_fut, left_fut, "long futures"))
    sell += [(o, 1.0) for o in rest if o["side"] == "written"]
    buy += [(o, 1.0) for o in rest if o["side"] == "bought"]

    def what(lst, verb):
        t = {o["cp"] for o, _ in lst}
        if t == {"C", "P"}: return f"{verb} calls and puts" + (" (short strangle / straddle)" if verb == "written" else "")
        if t == {"P"}: return f"{verb} puts"
        if t == {"C"}: return f"{verb} calls" + (" beyond the shares held (naked)" if verb == "written" else "")
        return f"{verb} options, type not disclosed"
    if sell:
        out.append(("Option selling on stocks", sum(cv(o) * f for o, f in sell), sum(ex(o) * f for o, f in sell), what(sell, "written")))
    if buy:
        out.append(("Option buying on stocks", sum(cv(o) * f for o, f in buy), sum(ex(o) * f for o, f in buy), what(buy, "bought")))
    out = [c for c in out if abs(c[1]) >= 0.01 or abs(c[2]) >= 0.01]   # lot-rounding residues
    if not out:
        out.append(("Other", abs(S) + abs(Fu), r["net_delta_pct"], r["label"]))
    return out


def classify(g, o_exp):
    """Structure on one underlying. Returns (label, sleeve)."""
    S, Fu = g["eq"], g["fut"]
    w = [o for o in g["opts"] if o["side"] == "written"]; b = [o for o in g["opts"] if o["side"] == "bought"]
    cw = any(o["cp"] == "C" for o in w); pw = any(o["cp"] == "P" for o in w)
    cb = any(o["cp"] == "C" for o in b); pb = any(o["cp"] == "P" for o in b)
    uw = any(not o["cp"] for o in w); ub = any(not o["cp"] for o in b)
    if g["index"]:
        parts = []
        if Fu > 0.01: parts.append("long index futures")
        if Fu < -0.01: parts.append("short index futures (hedge)")
        if pb and pw: parts.append("put spread")
        elif pb: parts.append("bought puts (protection)")
        elif pw: parts.append("written puts")
        if cw and cb: parts.append("call spread")
        elif cw: parts.append("written calls")
        elif cb: parts.append("bought calls")
        if cw and pw and not (cb or pb): parts = [p for p in parts if p not in ("written puts", "written calls")] + ["short strangle/straddle"]
        if cw and pw and cb and pb: parts = ["iron condor / butterfly"] + [p for p in parts if "futures" in p]
        if uw or ub: parts.append("options, type not disclosed")
        return ", ".join(parts) or "index position", "Index overlay"
    hedged = S > 0 and Fu < 0 and abs(S + Fu) <= 0.06 * S
    if g["eq_qty"] and g["fut_qty"] and S > 0:
        hedged = abs(g["eq_qty"] + g["fut_qty"]) <= 0.02 * g["eq_qty"]
    if S > 0:
        if hedged and not g["opts"]:
            return "Cash-futures arbitrage", "Arbitrage"
        if hedged and g["opts"]:
            if cw and pb: return "Hedged stock + written call + bought put: net short (risk reversal)", "Long-short: short leg"
            if cw: return "Hedged stock + written call: short call", "Option trades on stocks"
            if pw: return "Hedged stock + written put: short put", "Option trades on stocks"
            if pb: return "Hedged stock + bought put: net short", "Long-short: short leg"
            if cb: return "Hedged stock + bought call: long call", "Option trades on stocks"
            return "Hedged stock + options", "Option trades on stocks"
        if Fu < 0 and S + Fu < -0.06 * S:
            return "Stock with more futures sold than held: net short", "Long-short: short leg"
        if Fu < 0:
            base = "Partly hedged stock"
        elif Fu > 0:
            base = "Stock plus long futures"
        else:
            base = ""
        if cw and pb: lab, sl = "Collar (stock + written call + bought put)", "Collar / protected long"
        elif cw and pw: lab, sl = "Covered strangle (stock + written call + written put)", "Covered call / option income"
        elif cw: lab, sl = "Covered call", "Covered call / option income"
        elif uw: lab, sl = "Stock + options written, type not disclosed", "Covered call / option income"
        elif pb: lab, sl = "Protective put (stock + bought put)", "Collar / protected long"
        elif pw: lab, sl = "Stock + written put (adds downside)", "Covered call / option income"
        elif cb: lab, sl = "Stock + bought call", "Directional long"
        else: lab, sl = "Long stock, no derivative", "Directional long"
        if base:
            lab = base + ("; " + lab if lab != "Long stock, no derivative" else "")
        if g.get("ipo"):
            sl = "Special situations"
        return lab, sl
    # no shares held
    if Fu > 0:
        if cw: return "Long futures + written call (covered call on futures)", "Covered call / option income"
        if pb: return "Long futures + bought put", "Long-short: long leg"
        return "Long via futures", "Long-short: long leg"
    if Fu < 0:
        if pw: return "Short futures + written put", "Long-short: short leg"
        if cb: return "Short futures + bought call", "Long-short: short leg"
        return "Short via futures (no shares held)", "Long-short: short leg"
    if cw and pw: return "Short strangle/straddle (no stock)", "Option trades on stocks"
    if pw and pb: return "Put spread", "Option trades on stocks"
    if cw and cb: return "Call spread", "Option trades on stocks"
    if pw: return "Written put, no stock (cash-secured or naked)", "Option trades on stocks"
    if cw: return "Written call, no stock (naked)", "Option trades on stocks"
    if pb: return "Bought put, no stock (bearish)", "Long-short: short leg" if o_exp < 0 else "Option trades on stocks"
    if cb: return "Bought call, no stock (bullish)", "Option trades on stocks"
    if g["opts"]: return "Options, type not disclosed", "Option trades on stocks"
    return "Other", "Other"


# ---------- book level ----------
def book(rows: list[dict], comps: list[dict], meta: dict):
    """Sleeve totals and the long-short book test for one portfolio, from the components."""
    df = pd.DataFrame(rows)
    c = pd.DataFrame(comps)
    sl = c.groupby("sleeve").agg(gross=("gross_pct", "sum"), delta=("delta_pct", "sum"),
                                 n=("underlying", "nunique")).reindex(SLEEVES).dropna(how="all").reset_index()
    sl = sl[(sl.gross.abs() > 1e-6) | (sl.delta.abs() > 1e-6)]
    L = c[c.sleeve == "Long-short: long leg (futures)"]
    S = c[c.sleeve == "Long-short: short leg (futures)"]
    lg, sg = L.gross_pct.sum(), S.gross_pct.sum()
    secs = set(L.sector) | set(S.sector)
    matched = sum(min(L[L.sector == x].gross_pct.sum(), S[S.sector == x].gross_pct.sum()) for x in secs if x)
    sec_net = (L.groupby("sector").gross_pct.sum().sub(S.groupby("sector").gross_pct.sum(), fill_value=0))
    st = df[~df.is_index]
    out = dict(futures_book=meta["futures_book"], n_long=L.underlying.nunique(), long_gross=lg,
               n_short=S.underlying.nunique(), short_gross=sg, ls_dollar_net=lg - sg,
               ls_beta_net=(L.gross_pct * L.beta.fillna(1)).sum() - (S.gross_pct * S.beta.fillna(1)).sum(),
               sector_matched_share=(matched / min(lg, sg)) if min(lg, sg) > 0 else np.nan,
               sector_net_abs=sec_net.abs().sum() if len(sec_net) else np.nan,
               n_both=len(set(L.underlying) & set(S.underlying)),
               stock_net_delta=st.net_delta_pct.sum(), index_delta=df[df.is_index].net_delta_pct.sum())
    out["total_net_delta"] = out["stock_net_delta"] + out["index_delta"]
    out["commodity_delta"] = c[c.sector == "Commodity"].delta_pct.sum()
    if meta["futures_book"]:
        v = "Long-short book in single-stock futures"
    elif out["n_short"] >= 10 and sg >= 2:
        v = "Single-stock shorts against a cash long book"
    elif out["n_short"] >= 1:
        v = "A few single-stock shorts"
    else:
        v = "No single-stock shorts"
    out["ls_verdict"] = v
    # one-line fund structure: the sleeves carrying 2% of NAV or more, largest first
    big = sl[sl.gross.abs() >= 2].sort_values("gross", ascending=False)
    out["structure"] = "; ".join(f"{r.sleeve} {r.gross:.1f}% ({int(r.n)})" for r in big.itertuples())
    ix = df[df.is_index]
    if len(ix):
        out["structure"] += "; index: " + ", ".join(f"{u} {lab} (delta {d:+.1f}%)" for u, lab, d in
                                                     zip(ix.underlying, ix.label, ix.net_delta_pct))
    return sl, out


def betas():
    """6-month daily beta of each stock to the Nifty 50, from the monitor's own price files (Yahoo closes, NSE index)."""
    try:
        px = pd.read_csv(PX, parse_dates=["date"]).set_index("date")
        bn = pd.read_csv(BENCH, parse_dates=["date"])
        bn = bn[bn.series == "nifty50"].set_index("date")["value"]
        n = bn.sort_index().pct_change()
        r = px.sort_index().pct_change(fill_method=None)
        j = r.join(n.rename("_n"), how="inner").iloc[-126:]
        out = {}
        for c in px.columns:
            m = j[c].notna() & j["_n"].notna()
            if m.sum() > 60:
                out[c.replace(".NS", "")] = float(np.cov(j[c][m], j["_n"][m])[0, 1] / j["_n"][m].var())
        return out
    except Exception as exc:
        print(f"  ! structures: betas unavailable ({exc})")
        return {}


def main(portfolios: list[tuple]):
    """portfolios: (p, brand, category) for every parsed portfolio."""
    sector = {}
    for f in (SECTORS_WIDE, SECTORS):   # the Nifty 500 list wins where both have a symbol
        if f.exists():
            s = pd.read_csv(f)
            sector.update(dict(zip(s.Symbol, s.Industry)))
    bt = betas()
    allrows, allcomps, sleeves, books, notes = [], [], [], [], []
    for p, brand, category in portfolios:
        try:
            rows, nt, comps, meta = read(p, brand, category, bt, sector)
        except Exception as exc:
            print(f"  ! structures {p['fund']} {p['asof']}: {exc}")
            continue
        if not rows:
            continue
        allrows += rows
        allcomps += comps
        notes += [dict(fund=p["fund"], asof=p["asof"], note=n) for n in nt]
        sl, bk = book(rows, comps, meta)
        sl["fund"], sl["asof"], sl["brand"], sl["category"], sl["source"] = p["fund"], p["asof"], brand, category, p["source"]
        sleeves.append(sl)
        nder = sum(1 for l in p["lines"] if l["kind"] in ("FUT", "OPT", "IDXFUT", "IDXOPT", "COMMFUT"))
        books.append(dict(fund=p["fund"], asof=p["asof"], brand=brand, category=category, source=p["source"],
                          nav_cr=p.get("net_assets_cr"), n_deriv_lines=nder,
                          arb_gross=float(sl.loc[sl.sleeve == "Arbitrage", "gross"].sum()), data_note="", **bk))
    # a source month with no derivative lines next to months that are mostly hedged: the derivatives are missing
    bdf = pd.DataFrame(books)
    for f, g in bdf.groupby("fund"):
        g = g.sort_values("asof")
        for k, (i, r) in enumerate(g.iterrows()):
            if r.n_deriv_lines == 0 and r.source == "groww":
                near = g.iloc[max(0, k - 1):k + 2]
                if (near.arb_gross >= 10).any():
                    books[i]["data_note"] = ("no derivative lines in this source month while the next or previous book is "
                                             "largely hedged: the derivatives are likely missing from the source")
    DASH.mkdir(parents=True, exist_ok=True)
    # site files, kept small: every dash/*.csv ships inside the locked page
    L = pd.DataFrame(allrows)
    C = pd.DataFrame(allcomps)
    if len(C):
        C["c"] = C.sleeve + "|" + C.gross_pct.round(2).astype(str) + "|" + C.delta_pct.round(2).astype(str) + "|" + C.what.fillna("")
        cj = C.groupby(["fund", "asof", "underlying"]).c.agg(" ;; ".join).rename("components").reset_index()
        L = L.merge(cj, on=["fund", "asof", "underlying"], how="left")
        com = C[C.sector == "Commodity"][["fund", "asof", "underlying", "sleeve", "gross_pct", "delta_pct", "what"]]
        if len(com):   # commodity lines are components only; give them a line of their own
            L = pd.concat([L, com.assign(is_index=False, shares_pct=np.nan, fut_pct=np.nan, opt_delta_pct=np.nan,
                                         net_delta_pct=com.delta_pct, options=com.what, how="",
                                         label="Commodity", sector="Commodity",
                                         components=com.sleeve + "|" + com.gross_pct.round(2).astype(str) + "|" +
                                         com.delta_pct.round(2).astype(str) + "|" + com.what)], ignore_index=True)
    keep = ["fund", "asof", "underlying", "is_index", "sector", "shares_pct", "fut_pct", "opt_delta_pct", "net_delta_pct",
            "beta", "options", "how", "label", "sleeve", "components"]
    L[[k for k in keep if k in L.columns]].to_csv(DASH / "strat_lines.csv", index=False, float_format="%.2f")
    (pd.concat(sleeves) if sleeves else pd.DataFrame()).to_csv(DASH / "strat_sleeves.csv", index=False, float_format="%.3f")
    pd.DataFrame(books).to_csv(DASH / "strat_book.csv", index=False, float_format="%.3f")
    pd.DataFrame(notes).to_csv(DASH / "strat_notes.csv", index=False)
    for old in ("structures.csv", "components.csv", "sleeves.csv", "lsbook.csv", "structure_notes.csv"):
        (DASH / old).unlink(missing_ok=True)
    print(f"structures: {len(books)} portfolios, {len(allrows)} positions, {len(notes)} relabelled lines")
    return pd.DataFrame(allrows), pd.DataFrame(allcomps), pd.DataFrame(books)
