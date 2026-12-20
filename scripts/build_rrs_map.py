"""Build data/rrs_map.json: symbol -> sector ETF + industry ETF for the chart RRS boxes.

Custom (Dale). The dashboard reads this file at build time, so after running this
script rebuild the dashboard:  npm --prefix dashboard-v2 run build

Sources (in this order, later ones win):
  1. data/sector_map.csv           symbol -> sector ETF (the scanner's own list)
  2. data/fundamentals.json        Yahoo industry name -> industry ETF via INDUSTRY_ETF below
                                   (optional: skipped if the file is missing, e.g. on Alpaca only)
  3. data/rrs_map_overrides.csv    optional hand-made rows: symbol,sector_etf,industry_etf
                                   (blank cell = keep what the steps above found; "-" = none)

Standard library only. Run from the scanner folder:
    .venv\\Scripts\\python scripts\\build_rrs_map.py
"""
import csv
import json
from datetime import date
from pathlib import Path

DATA = Path(__file__).resolve().parent.parent / "data"
SECTOR_CSV = DATA / "sector_map.csv"
FUND_JSON = DATA / "fundamentals.json"
OVERRIDES = DATA / "rrs_map_overrides.csv"
OUT = DATA / "rrs_map.json"

# Yahoo industry name -> liquid industry ETF. Industries with no good ETF are left out
# (the chart then shows "No ind. ETF"). Edit freely, then re-run this script.
INDUSTRY_ETF = {
    # Technology
    "Semiconductors": "SMH", "Semiconductor Equipment & Materials": "SMH",
    "Software - Application": "IGV", "Software - Infrastructure": "IGV", "Solar": "TAN",
    # Healthcare
    "Biotechnology": "XBI", "Drug Manufacturers - General": "XPH", "Drug Manufacturers - Specialty & Generic": "XPH",
    "Medical Devices": "IHI", "Medical Instruments & Supplies": "IHI", "Diagnostics & Research": "IHI",
    "Healthcare Plans": "IHF", "Medical Care Facilities": "IHF", "Medical Distribution": "IHF",
    # Financials
    "Banks - Regional": "KRE", "Banks - Diversified": "KBE", "Capital Markets": "IAI",
    "Financial Data & Stock Exchanges": "IAI", "Asset Management": "IAI",
    "Insurance - Property & Casualty": "KIE", "Insurance - Life": "KIE", "Insurance - Diversified": "KIE",
    "Insurance - Reinsurance": "KIE", "Insurance - Specialty": "KIE", "Insurance Brokers": "KIE",
    # Energy
    "Oil & Gas E&P": "XOP", "Oil & Gas Equipment & Services": "OIH", "Oil & Gas Midstream": "AMLP", "Uranium": "URA",
    # Industrials
    "Aerospace & Defense": "ITA", "Airlines": "JETS", "Railroads": "IYT", "Trucking": "IYT",
    "Integrated Freight & Logistics": "IYT", "Engineering & Construction": "PAVE",
    "Building Products & Equipment": "XHB", "Electrical Equipment & Parts": "GRID",
    # Materials
    "Gold": "GDX", "Copper": "COPX", "Other Industrial Metals & Mining": "XME", "Steel": "XME", "Aluminum": "XME",
    # Consumer
    "Residential Construction": "ITB", "Internet Retail": "FDN", "Specialty Retail": "XRT", "Apparel Retail": "XRT",
    "Department Stores": "XRT", "Discount Stores": "XRT", "Home Improvement Retail": "XRT", "Grocery Stores": "XRT",
    # Communication
    "Internet Content & Information": "FDN", "Electronic Gaming & Multimedia": "ESPO", "Telecom Services": "IYZ",
}


def main() -> None:
    rows: dict[str, dict] = {}

    if SECTOR_CSV.exists():
        with open(SECTOR_CSV, newline="", encoding="utf-8") as f:
            for r in csv.DictReader(f):
                sym = (r.get("symbol") or "").strip().upper()
                etf = (r.get("sector_etf") or "").strip().upper()
                if sym:
                    rows.setdefault(sym, {})["sector"] = etf or None

    unmapped: dict[str, int] = {}
    if FUND_JSON.exists():
        fund = json.loads(FUND_JSON.read_text(encoding="utf-8")).get("symbols", {})
        for sym, v in fund.items():
            ind = (v or {}).get("industry")
            if not ind:
                continue
            row = rows.setdefault(sym.upper(), {})
            row["industry_name"] = ind
            row["industry"] = INDUSTRY_ETF.get(ind)
            if ind not in INDUSTRY_ETF:
                unmapped[ind] = unmapped.get(ind, 0) + 1

    if OVERRIDES.exists():
        with open(OVERRIDES, newline="", encoding="utf-8") as f:
            for r in csv.DictReader(f):
                sym = (r.get("symbol") or "").strip().upper()
                if not sym:
                    continue
                row = rows.setdefault(sym, {})
                for col, key in (("sector_etf", "sector"), ("industry_etf", "industry")):
                    val = (r.get(col) or "").strip().upper()
                    if val == "-":
                        row[key] = None
                    elif val:
                        row[key] = val

    out = {
        "built": date.today().isoformat(),
        "symbols": {s: {"sector": r.get("sector"), "industry": r.get("industry")}
                    for s, r in sorted(rows.items())},
    }
    OUT.write_text(json.dumps(out, indent=0), encoding="utf-8")

    n = len(out["symbols"])
    n_sec = sum(1 for r in out["symbols"].values() if r["sector"])
    n_ind = sum(1 for r in out["symbols"].values() if r["industry"])
    print(f"Wrote {OUT}")
    print(f"  {n} symbols | {n_sec} with a sector ETF | {n_ind} with an industry ETF")
    if unmapped:
        print("  Industries with no ETF (shown as 'No ind. ETF'):")
        for ind, c in sorted(unmapped.items(), key=lambda x: -x[1]):
            print(f"    {c:3d}  {ind}")
    print("Now rebuild the dashboard:  npm --prefix dashboard-v2 run build")


if __name__ == "__main__":
    main()
