"""One command for the whole refresh:  python3 monitor/run.py

1. fetch_nav          AMFI SIF universe + full daily NAV history + benchmarks; Groww NAV cross-check and fill
2. fetch_portfolios   new official portfolio files from AMC sites that serve them to scripts (Arudha, iSIF, Infinity, qsif);
                      Groww snapshot of every hybrid fund's latest portfolio and AUM
3. analytics          returns, volatility, beta, alpha, drawdown, capture
4. holdings           construction, cap split, concentration, trades; structures: sleeves decoded line by line
5. build              dashboard files in data/monitor/dash/
"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
import analytics  # noqa: E402
import build  # noqa: E402
import fetch_nav  # noqa: E402
import fetch_portfolios  # noqa: E402
import fetch_schemes  # noqa: E402
import holdings  # noqa: E402
import llm_assist  # noqa: E402
import prices  # noqa: E402
import attribution  # noqa: E402
import structures  # noqa: E402
import insight  # noqa: E402
import audit  # noqa: E402
import importlib  # noqa: E402

if __name__ == "__main__":
    print("1/5 NAVs");          fetch_nav.main()
    print("2/5 portfolios");    print("   new AMC files:", fetch_portfolios.amc_files() or "none")
    print("   new Groww snapshots:", fetch_portfolios.groww(holdings.FUNDS) or "none")
    print("   new archived snapshots:", fetch_portfolios.wayback(holdings.FUNDS) or "none")
    print("   F&O universe:", fetch_portfolios.fno_universe() or "up to date")
    try:
        print("   AMFI monthly SIF report:", fetch_portfolios.amfi_monthly() or "up to date")
    except Exception as exc:
        print(f"  ! AMFI monthly SIF report: {exc}")
    fetch_schemes.main()  # AUM of every SIF strategy (Groww) and official facts (AMFI summary documents, weekly)
    print("3/5 analytics");     analytics.main()
    print("4/5 holdings");      holdings.main()
    prices.main()                                     # stock prices and first trading dates (IPO / new listing)
    importlib.reload(holdings); holdings.main()       # re-run with listing dates
    # optional LLM upkeep (needs ANTHROPIC_API_KEY): settle unmatched stock names, fetch AMFI industry totals
    known = {}
    for d_, lab, v in build.INDUSTRY:
        known.setdefault(d_, {})[lab] = v
    got = llm_assist.main(known)
    if got["names"]:
        importlib.reload(holdings); holdings.main()   # re-band the newly matched stocks
    attribution.main()                                # what drove each fund's return since its last disclosure
    try:                                              # strategy map: every book split into sleeves (NSE bhavcopy matched)
        books_ = [(p, b, c) for f, (code, b, page, c) in holdings.all_funds().items() for p in holdings.collect(f)]
        out_ = structures.main(books_)
        try:                                          # strategy insight: engines, exposure, stock profile, motive
            insight.main(books_, *out_)
        except Exception as exc:
            print(f"  ! insight: {exc}")
    except Exception as exc:
        print(f"  ! structures: {exc}")
    print("5/5 build");         build.main()
    try:                                              # robustness audit: every book tested line by line and against the NAV
        audit.main(books_ if "books_" in dir() else None)
    except Exception as exc:
        print(f"  ! audit: {exc}")
