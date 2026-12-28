"""
Daybook router.
"""
import asyncio
import time
from fastapi import APIRouter, HTTPException, Query, Depends, Request
from typing import Optional, List, Dict, Any
from datetime import datetime, timezone, date, timedelta
import uuid
import re
from bson import ObjectId
from motor.motor_asyncio import AsyncIOMotorDatabase
from .deps import get_db, get_current_user_dep
from data_quality import round_money, determine_payment_status, build_payment_mode_label
import auth as auth_module
from auth import audit_log
from .models import TallyRequest

router = APIRouter()

_daybook_dates_cache: list = []
_daybook_dates_cache_time: float = 0.0
_DAYBOOK_DATES_TTL: float = 60.0

async def _build_daybook_entries(db, date_filter: Optional[str] = None):
    """Helper function to build daybook entries - shared between endpoints."""
    # Default to last 12 months when no date filter specified (prevents unbounded scans)
    if not date_filter or date_filter == "All":
        twelve_months_ago = (datetime.now(timezone.utc) - timedelta(days=365)).strftime("%Y-%m-%d")
    else:
        twelve_months_ago = None
    
    # Key: (date, ref) — each unique pay-date × ref combination is a separate row
    entries = {}

    def get_or_create(date, ref, name):
        key = (date, ref)
        if key not in entries:
            entries[key] = {
                "date": date,
                "ref": ref,
                "name": name,
                "fabric": 0, "tailoring": 0, "embroidery": 0, "addon": 0, "advance": 0, "total": 0,
                "modes": {"fabric": "", "tailoring": "", "embroidery": "", "addon": "", "advance": ""},
                # FIX: Initialize tally_status to True so AND logic works correctly across
                # multiple items sharing the same (ref, date). All items must be tallied
                # for the entry to be considered tallied.
                "tally_status": {"fabric": True, "tailoring": True, "embroidery": True, "addon": True, "advance": True},
            }
        elif name and not entries[key]["name"]:
            entries[key]["name"] = name
        return entries[key]

    item_query = {"cancelled": {"$ne": True}}
    pay_date_fields = ["fabric_pay_date", "tailoring_pay_date", "embroidery_pay_date", "addon_pay_date"]
    specific_date = bool(date_filter and date_filter != "All")
    if specific_date:
        item_query["$or"] = [{f: date_filter} for f in pay_date_fields]
    elif twelve_months_ago:
        # Restrict to last 12 months of payment dates
        item_query["$or"] = [{f: {"$gte": twelve_months_ago}} for f in pay_date_fields]

    categories = [
        ("fabric",     "fabric_pay_date",     "fabric_received",     "fabric_pay_mode",     "tally_fabric"),
        ("tailoring",  "tailoring_pay_date",  "tailoring_received",  "tailoring_pay_mode",  "tally_tailoring"),
        ("embroidery", "embroidery_pay_date", "embroidery_received", "embroidery_pay_mode", "tally_embroidery"),
        ("addon",      "addon_pay_date",      "addon_received",      "addon_pay_mode",      "tally_addon"),
    ]

    # Group per (pay_date, ref, category) inside MongoDB instead of shipping every
    # matching item doc to Python. Semantics mirror the old per-item loop:
    #  - contributors: pay_date present and != "N/A" (null/"" dates still count,
    #    matching item.get(date_field, "N/A") which only maps *missing* to "N/A"),
    #    received truthy (missing/null/0/""/False excluded),
    #  - received sums into the entry amount and total,
    #  - tally ANDs across contributing items ($min of per-item tallied flag),
    #  - a single non-empty pay_mode per group is kept for display.
    def _cat_pipeline(pay_date_f, received_f, mode_f, tally_f):
        pd_match = date_filter if specific_date else {"$exists": True, "$ne": "N/A"}
        return [
            {"$match": {
                pay_date_f: pd_match,
                received_f: {"$exists": True, "$nin": [0, None, "", False]},
            }},
            {"$group": {
                "_id": {"d": f"${pay_date_f}", "r": "$ref"},
                "total": {"$sum": f"${received_f}"},
                "all_tallied": {"$min": {"$cond": [{"$eq": [f"${tally_f}", True]}, 1, 0]}},
                "mode": {"$max": {"$ifNull": [f"${mode_f}", ""]}},
                "name": {"$max": {"$ifNull": ["$name", ""]}},
            }},
        ]

    facet = {cat: _cat_pipeline(pd, rec, mode, tally) for cat, pd, rec, mode, tally in categories}
    agg_res = await db.items.aggregate([{"$match": item_query}, {"$facet": facet}]).to_list(1)
    grouped = agg_res[0] if agg_res else {}

    for cat_name, *_ in categories:
        for row in grouped.get(cat_name, []):
            key = row.get("_id") or {}
            pay_date = key.get("d")
            ref = key.get("r") or ""
            e = get_or_create(pay_date, ref, row.get("name") or "")
            amount = row.get("total") or 0
            e[cat_name] += amount
            e["total"]   += amount
            e["tally_status"][cat_name] = e["tally_status"][cat_name] and bool(row.get("all_tallied"))
            if row.get("mode"):
                e["modes"][cat_name] = row["mode"]

    # FIX: Apply the same 12-month restriction to advances when no date_filter is given.
    # Previously adv_query was {} (fetch all), while items were restricted to 12 months,
    # causing old advance records to create ghost entries in the pending tab.
    adv_query = {}
    if date_filter and date_filter != "All":
        adv_query["date"] = date_filter
    elif twelve_months_ago:
        adv_query["date"] = {"$gte": twelve_months_ago}

    advances = await db.advances.find(adv_query, {"_id": 0}).to_list(None)
    for adv in advances:
        amount = adv.get("amount", 0)
        if not amount:
            continue
        ref      = adv.get("ref", "")
        adv_date = adv.get("date", "")
        if not adv_date:
            continue
        if date_filter and date_filter != "All" and adv_date != date_filter:
            continue

        e = get_or_create(adv_date, ref, adv.get("name", ""))
        e["advance"] += amount
        e["total"]   += amount
        e["tally_status"]["advance"] = e["tally_status"]["advance"] and bool(adv.get("tally"))
        mode = adv.get("mode", "")
        if mode:
            e["modes"]["advance"] = mode

    return list(entries.values())

@router.get("/daybook")
async def get_daybook(db: AsyncIOMotorDatabase = Depends(get_db), date_filter: Optional[str] = None, current_user: dict = Depends(get_current_user_dep)):
    entries = await _build_daybook_entries(db, date_filter)
    return {"entries": entries}

@router.get("/daybook/dates")
async def get_daybook_dates(db: AsyncIOMotorDatabase = Depends(get_db), current_user: dict = Depends(get_current_user_dep)):
    global _daybook_dates_cache, _daybook_dates_cache_time
    if _daybook_dates_cache and (time.monotonic() - _daybook_dates_cache_time) < _DAYBOOK_DATES_TTL:
        return _daybook_dates_cache
    pipeline = [
        {"$match": {"cancelled": {"$ne": True}}},
        {"$project": {"dates": ["$fabric_pay_date", "$tailoring_pay_date", "$embroidery_pay_date", "$addon_pay_date"]}},
        {"$unwind": "$dates"},
        {"$match": {"dates": {"$nin": [None, "", "N/A"]}}},
        {"$group": {"_id": "$dates"}},
    ]
    item_dates_res, adv_dates_res = await asyncio.gather(
        db.items.aggregate(pipeline).to_list(2000),
        db.advances.distinct("date"),
    )
    dates = set(r["_id"] for r in item_dates_res)
    for v in adv_dates_res:
        if v:
            dates.add(v)
    result = sorted(list(dates), reverse=True)
    _daybook_dates_cache = result
    _daybook_dates_cache_time = time.monotonic()
    return result

@router.get("/daybook/pending-count")
async def get_daybook_pending_count(db: AsyncIOMotorDatabase = Depends(get_db), current_user: dict = Depends(get_current_user_dep)):
    """Return the number of untallied payment entries across all dates.
    Uses the exact same logic as the daybook endpoint and frontend isFullyTallied,
    but computed as a compact aggregation — only pending (date, ref) keys are
    returned instead of rebuilding every entry document.
    """
    # Same 12-month window as _build_daybook_entries(date_filter=None)
    twelve_months_ago = (datetime.now(timezone.utc) - timedelta(days=365)).strftime("%Y-%m-%d")

    # An entry is pending for a category when the summed received != 0 AND at
    # least one contributing item is untallied (tally AND-logic across items).
    def _cat_pipeline(pay_date_f, received_f, tally_f):
        return [
            # Contributors: non-zero received with a usable pay date.
            # "$ne": "N/A" also matches missing fields in Mongo, so require $exists.
            {"$match": {
                pay_date_f: {"$exists": True, "$ne": "N/A"},
                received_f: {"$exists": True, "$nin": [0, None, ""]},
            }},
            {"$group": {
                "_id": {"d": f"${pay_date_f}", "r": "$ref"},
                "total": {"$sum": f"${received_f}"},
                "untallied": {"$max": {"$cond": [{"$eq": [f"${tally_f}", True]}, 0, 1]}},
            }},
            {"$match": {"total": {"$ne": 0}, "untallied": 1}},
            {"$project": {"_id": 0, "d": "$_id.d", "r": "$_id.r"}},
        ]

    item_match = {
        "cancelled": {"$ne": True},
        "$or": [
            {"fabric_pay_date":     {"$gte": twelve_months_ago}},
            {"tailoring_pay_date":  {"$gte": twelve_months_ago}},
            {"embroidery_pay_date": {"$gte": twelve_months_ago}},
            {"addon_pay_date":      {"$gte": twelve_months_ago}},
        ],
    }
    items_pipeline = [{"$match": item_match}, {"$facet": {
        "fabric":     _cat_pipeline("fabric_pay_date",     "fabric_received",     "tally_fabric"),
        "tailoring":  _cat_pipeline("tailoring_pay_date",  "tailoring_received",  "tally_tailoring"),
        "embroidery": _cat_pipeline("embroidery_pay_date", "embroidery_received", "tally_embroidery"),
        "addon":      _cat_pipeline("addon_pay_date",      "addon_received",      "tally_addon"),
    }}]

    # Advances: entry pending when summed amount != 0 and at least one advance
    # is untallied. Python skips falsy dates/amounts; "N/A" dates are truthy
    # and kept, matching get_or_create behavior.
    advances_pipeline = [
        {"$match": {
            "date": {"$gte": twelve_months_ago},
            "amount": {"$exists": True, "$nin": [0, None, ""]},
        }},
        {"$group": {
            "_id": {"d": "$date", "r": "$ref"},
            "total": {"$sum": "$amount"},
            "untallied": {"$max": {"$cond": [{"$eq": ["$tally", True]}, 0, 1]}},
        }},
        {"$match": {"total": {"$ne": 0}, "untallied": 1}},
        {"$project": {"_id": 0, "d": "$_id.d", "r": "$_id.r"}},
    ]

    items_res, adv_res = await asyncio.gather(
        db.items.aggregate(items_pipeline).to_list(1),
        db.advances.aggregate(advances_pipeline).to_list(5000),
    )

    pending_keys = set()
    r = items_res[0] if items_res else {}
    for cat in ("fabric", "tailoring", "embroidery", "addon"):
        for row in r.get(cat, []):
            # Python keys entries by (pay_date, ref); only "N/A"/missing pay
            # dates and falsy received are skipped upstream — "" and null
            # dates still form entries, so add every surviving group.
            pending_keys.add((row["d"], row.get("r") or ""))
    for row in adv_res:
        if row.get("d"):
            pending_keys.add((row["d"], row.get("r") or ""))

    return {"count": len(pending_keys)}

@router.post("/daybook/tally")
async def tally_entries(req: TallyRequest, db: AsyncIOMotorDatabase = Depends(get_db), current_user: dict = Depends(get_current_user_dep)):
    tally_value = req.action == "tally"

    date_field_map = {
        "fabric":     ("tally_fabric",     "fabric_pay_date"),
        "tailoring":  ("tally_tailoring",  "tailoring_pay_date"),
        "embroidery": ("tally_embroidery", "embroidery_pay_date"),
        "addon":      ("tally_addon",      "addon_pay_date"),
    }

    refs = req.entry_ids
    
    # CRITICAL: Date is REQUIRED to prevent accidental mass tally/untally across all dates
    if not req.date:
        raise HTTPException(status_code=400, detail="Date is required for tally operations to prevent accidental mass updates")
    
    if req.category == "advance":
        adv_query = {"ref": {"$in": refs}, "date": req.date}
        await db.advances.update_many(adv_query, {"$set": {"tally": tally_value}})
    elif req.category == "all":
        coros = []
        for cat, (tally_field, pay_date_field) in date_field_map.items():
            item_query = {"ref": {"$in": refs}, pay_date_field: req.date}
            coros.append(db.items.update_many(item_query, {"$set": {tally_field: tally_value}}))
        adv_query = {"ref": {"$in": refs}, "date": req.date}
        coros.append(db.advances.update_many(adv_query, {"$set": {"tally": tally_value}}))
        await asyncio.gather(*coros)
    elif req.category in date_field_map:
        tally_field, pay_date_field = date_field_map[req.category]
        item_query = {"ref": {"$in": refs}, pay_date_field: req.date}
        await db.items.update_many(item_query, {"$set": {tally_field: tally_value}})
    else:
        raise HTTPException(status_code=400, detail=f"Unknown tally category: {req.category}")

    # Audit log the tally action
    await audit_log(db, req.action, current_user, "daybook", ",".join(req.entry_ids[:10]),  # Limit to first 10 refs
                    {"category": req.category, "date": req.date, "count": len(req.entry_ids)})

    return {"message": f"{len(req.entry_ids)} entries {req.action}ed"}

# ==========================================
# LABOUR PAYMENTS
# ==========================================